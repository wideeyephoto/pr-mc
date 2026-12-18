import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { AlertDispatcher } from './alerts.js';
import { ContinuousQueueAuditor } from './auditor.js';
import {
  createDefaultRepoConfig,
  defaultDataDir,
  loadLocalPresetFile,
  loadOrCreateConfig,
  saveConfig,
} from './config.js';
import { TelemetryDatabase } from './db.js';
import { RoleStateMachine } from './state-machine.js';
import { computeOverviewCard, computeRepoFullStats } from './stats-engine.js';
import type {
  AgentClientId,
  AppConfig,
  LaunchExecutionMode,
  RepoConfig,
  RoleType,
} from './types.js';
import { GitHubClient } from '../github/client.js';
import { GitHubPoller } from '../github/poller.js';
import { DualWriteStateSync, type SyncOutcome } from '../github/state-sync.js';
import { HybridLauncherSupervisor, type ConsoleLogLine, type LaunchOutcome } from '../launchers/index.js';
import { CrossAgentMessageBus } from '../mcp/message-bus.js';
import type { McpRuntimeContext } from '../mcp/server.js';

export interface SseEvent {
  type: 'state_changed' | 'console_line' | 'tunnel_changed';
  repoId?: string;
  payload: unknown;
}

export class PrMcRuntime {
  public config: AppConfig;
  public readonly db: TelemetryDatabase;
  public readonly github: GitHubClient;
  public readonly stateMachine: RoleStateMachine;
  public readonly stateSync: DualWriteStateSync;
  public readonly poller: GitHubPoller;
  public readonly alerts: AlertDispatcher;
  public readonly bus: CrossAgentMessageBus;
  public readonly launchers: HybridLauncherSupervisor;
  public readonly auditor: ContinuousQueueAuditor;

  private readonly sseListeners = new Set<(ev: SseEvent) => void>();
  private readonly pollTimers = new Map<string, NodeJS.Timeout>();
  private tunnelProc: ChildProcess | null = null;
  public tunnelUrl: string | null = null;

  constructor(dataDir = defaultDataDir(), githubToken?: string) {
    this.config = loadOrCreateConfig(dataDir);
    this.db = new TelemetryDatabase(path.join(this.config.dataDir, 'telemetry.sqlite'));
    this.github = new GitHubClient(githubToken);
    this.stateMachine = new RoleStateMachine(this.db, () => this.config);
    this.stateSync = new DualWriteStateSync(this.github, this.db, this.config.dataDir);
    this.poller = new GitHubPoller(this.github, this.db, this.config.dataDir);
    this.alerts = new AlertDispatcher(() => this.config);

    this.bus = new CrossAgentMessageBus(this.db, this.github, (repoId, role, reason) => {
      this.emitSse({ type: 'state_changed', repoId, payload: { reason } });
      const repo = this.findRepo(repoId);
      if (repo) {
        void this.wakeActiveRole(repo, role, reason);
      }
    });

    this.launchers = new HybridLauncherSupervisor(
      () => this.config,
      this.db,
      this.github,
      (repo, lease, reason) => {
        void this.handleAutoFailover(repo, lease.role, reason);
      },
    );
    this.launchers.subscribeConsole((line: ConsoleLogLine) => {
      this.emitSse({ type: 'console_line', repoId: line.repoId, payload: line });
    });

    this.auditor = new ContinuousQueueAuditor(
      this.db,
      this.stateMachine,
      this.alerts,
      async (repo, reason) => {
        await this.handleAutoFailover(repo, 'pr_mc', reason);
      },
      async (repo, reason) => {
        await this.initiateScheduledRotation(repo, 'pr_mc', reason);
      },
    );
  }

  public subscribeSse(listener: (ev: SseEvent) => void): () => void {
    this.sseListeners.add(listener);
    return () => this.sseListeners.delete(listener);
  }

  public emitSse(ev: SseEvent): void {
    for (const listener of this.sseListeners) {
      try {
        listener(ev);
      } catch {
        // drop broken client
      }
    }
  }

  public findRepo(repoId?: string): RepoConfig | undefined {
    if (!repoId) return this.config.repos[0];
    return this.config.repos.find((r) => r.id.toLowerCase() === repoId.toLowerCase());
  }

  public requireRepo(repoId?: string): RepoConfig {
    const repo = this.findRepo(repoId);
    if (!repo) {
      throw new Error(
        repoId
          ? `Repository "${repoId}" is not connected in PR-MC.`
          : 'No repositories connected in PR-MC yet. Add one via the dashboard or `pr-mc init`.',
      );
    }
    return repo;
  }

  public createMcpContext(): McpRuntimeContext {
    return {
      getAppConfig: () => this.config,
      getRepo: (repoId?: string) => this.requireRepo(repoId),
      db: this.db,
      stateMachine: this.stateMachine,
      stateSync: this.stateSync,
      bus: this.bus,
      onHandoffCompleted: async (repo, role, newLeaseId, summary) => {
        const newLease = this.db.getLease(newLeaseId);
        if (newLease) {
          await this.launchers.launchOrWake({
            repo,
            lease: newLease,
            wakeReason: 'graceful_handoff_successor',
            previousHandoffSummary: summary,
          });
        }
        this.emitSse({ type: 'state_changed', repoId: repo.id, payload: { role, newLeaseId } });
      },
      onRotationNeeded: (repo, role, reason) => {
        void this.initiateScheduledRotation(repo, role, reason);
      },
    };
  }

  public addRepo(params: {
    owner: string;
    name: string;
    defaultBranch?: string;
    presetName?: string;
    overrides?: Partial<RepoConfig>;
  }): RepoConfig {
    const existing = this.findRepo(`${params.owner}/${params.name}`);
    if (existing) return existing;

    const localPreset = params.presetName
      ? loadLocalPresetFile(this.config.dataDir, params.presetName)
      : null;

    const repo = createDefaultRepoConfig(params.owner, params.name, {
      defaultBranch: params.defaultBranch ?? localPreset?.defaultBranch ?? 'main',
      ...(localPreset ?? {}),
      ...(params.overrides ?? {}),
      preset: {
        ...createDefaultRepoConfig(params.owner, params.name).preset,
        ...(localPreset?.preset ?? {}),
        ...(params.overrides?.preset ?? {}),
      },
    });
    repo.id = `${params.owner}/${params.name}`;
    repo.owner = params.owner;
    repo.name = params.name;

    this.config.repos.push(repo);
    saveConfig(this.config);
    this.startPollingRepo(repo);
    this.emitSse({ type: 'state_changed', repoId: repo.id, payload: { added: true } });
    return repo;
  }

  public updateRepo(repoId: string, patch: Partial<RepoConfig>): RepoConfig {
    const idx = this.config.repos.findIndex((r) => r.id === repoId);
    if (idx === -1) throw new Error(`Repo ${repoId} not found.`);
    const prev = this.config.repos[idx];
    const next: RepoConfig = {
      ...prev,
      ...patch,
      id: prev.id,
      owner: prev.owner,
      name: prev.name,
      rotationPolicy: { ...prev.rotationPolicy, ...(patch.rotationPolicy ?? {}) },
      migrationRotationPolicy: {
        ...prev.migrationRotationPolicy,
        ...(patch.migrationRotationPolicy ?? {}),
      },
      frictionWeights: { ...prev.frictionWeights, ...(patch.frictionWeights ?? {}) },
      preset: { ...prev.preset, ...(patch.preset ?? {}) },
      customScripts: patch.customScripts ?? prev.customScripts,
      updatedAt: new Date().toISOString(),
    };
    this.config.repos[idx] = next;
    saveConfig(this.config);
    this.startPollingRepo(next);
    this.emitSse({ type: 'state_changed', repoId: next.id, payload: { updated: true } });
    return next;
  }

  public removeRepo(repoId: string): void {
    const timer = this.pollTimers.get(repoId);
    if (timer) {
      clearInterval(timer);
      this.pollTimers.delete(repoId);
    }
    this.config.repos = this.config.repos.filter((r) => r.id !== repoId);
    saveConfig(this.config);
    this.emitSse({ type: 'state_changed', repoId, payload: { removed: true } });
  }

  public async switchRole(params: {
    repoId: string;
    role: RoleType;
    client: AgentClientId;
    actor?: string;
    reason?: string;
    force?: boolean;
    executionModeOverride?: LaunchExecutionMode;
  }): Promise<{
    mode: 'immediate' | 'draining';
    generation: number;
    activeLease: ReturnType<RoleStateMachine['switchRole']>['activeLease'];
    sync: SyncOutcome;
    launch?: LaunchOutcome;
  }> {
    const repo = this.requireRepo(params.repoId);
    const result = this.stateMachine.switchRole({
      repo,
      role: params.role,
      client: params.client,
      actor: params.actor ?? 'operator:ui',
      reason: params.reason ?? `Operator designated ${params.client} as ${params.role}`,
      force: params.force,
    });

    if (params.force && result.previousLease) {
      this.launchers.killProcess(repo.id, params.role, `Force cutover to ${params.client}`);
      if (result.previousLease.client === 'antigravity' && result.previousLease.sessionId) {
        void this.launchers.retireAntigravityConversation(result.previousLease.sessionId, params.role);
      }
    }

    const roles = this.stateMachine.buildCanonicalRolesFile(
      repo,
      params.actor ?? 'operator:ui',
      params.reason ?? `switch ${params.role} -> ${params.client}`,
    );
    const sync = await this.stateSync.syncRoles(repo, roles);

    let launch: LaunchOutcome | undefined;
    if (result.needsLaunch) {
      launch = await this.launchers.launchOrWake({
        repo,
        lease: result.activeLease,
        wakeReason: params.reason ?? 'operator_switch',
        previousHandoffSummary: result.previousLease?.handoffSummary,
        executionModeOverride: params.executionModeOverride,
      });
    }

    await this.alerts.dispatch(repo, {
      repoId: repo.id,
      event: 'switch',
      severity: 'info',
      title: `${params.role === 'pr_mc' ? 'PR MC' : 'Migration Owner'} -> ${params.client} (${result.mode})`,
      body: `Generation ${result.generation}. ${launch?.detail ?? 'Graceful drain initiated.'}`,
    });

    this.emitSse({
      type: 'state_changed',
      repoId: repo.id,
      payload: { role: params.role, client: params.client, mode: result.mode },
    });

    return {
      mode: result.mode,
      generation: result.generation,
      activeLease: result.activeLease,
      sync,
      launch,
    };
  }

  public async rotateNow(repoId: string, role: RoleType, force = false): Promise<unknown> {
    const repo = this.requireRepo(repoId);
    const current = this.db.getCurrentLease(repo.id, role);
    if (!current) {
      throw new Error(`No active ${role} lease to rotate for ${repo.id}.`);
    }
    return this.switchRole({
      repoId: repo.id,
      role,
      client: current.client,
      actor: 'operator:rotate',
      reason: `Manual fresh-session rotation (${current.releasesCompleted}/${current.dynamicTarget} releases)`,
      force,
    });
  }

  public async initiateScheduledRotation(repo: RepoConfig, role: RoleType, reason: string): Promise<void> {
    const current = this.db.getCurrentLease(repo.id, role);
    if (!current || current.status !== 'active') return;
    await this.switchRole({
      repoId: repo.id,
      role,
      client: current.client,
      actor: 'pr-mc:rotation-engine',
      reason: `Adaptive rotation triggered: ${reason}`,
      force: false,
    });
  }

  public async handleAutoFailover(repo: RepoConfig, role: RoleType, reason: string): Promise<void> {
    this.launchers.killProcess(repo.id, role, `Failover: ${reason}`);
    const { failedLease, newLease } = this.stateMachine.triggerFailover({
      repo,
      role,
      reason,
    });
    const roles = this.stateMachine.buildCanonicalRolesFile(
      repo,
      'pr-mc:watchdog',
      `auto-failover ${role} -> ${newLease.client}`,
    );
    await this.stateSync.syncRoles(repo, roles);
    await this.launchers.launchOrWake({
      repo,
      lease: newLease,
      wakeReason: `auto_failover: ${reason}`,
      previousHandoffSummary: failedLease?.handoffSummary,
    });
    await this.alerts.dispatch(
      repo,
      {
        repoId: repo.id,
        event: 'failover',
        severity: 'critical',
        title: `Auto-failover: ${failedLease?.client ?? 'none'} -> ${newLease.client}`,
        body: reason,
      },
      `failover-${newLease.leaseId}`,
    );
    this.emitSse({
      type: 'state_changed',
      repoId: repo.id,
      payload: { failover: true, role, client: newLease.client },
    });
  }

  public async wakeActiveRole(repo: RepoConfig, role: RoleType, reason: string): Promise<void> {
    const lease = this.db.getCurrentLease(repo.id, role);
    if (!lease || lease.status !== 'active') return;
    const rt = this.db.getRepoRuntime(repo.id);
    // Respect multi-machine host_id lock: only active host spawns local agents
    if (rt.activeHostId && rt.activeHostId !== this.config.hostId) return;
    // When Autopilot Assist is ON, keep AI PR MC quiet on routine green queue advances
    if (role === 'pr_mc' && rt.autopilotEnabled && /turned green/i.test(reason)) {
      return;
    }
    await this.launchers.launchOrWake({
      repo,
      lease,
      wakeReason: reason,
    });
  }

  public async syncAndAuditRepo(repoId: string, forceBackfill = false): Promise<void> {
    const repo = this.requireRepo(repoId);
    const wakes = await this.poller.syncRepo(repo, { forceBackfill });
    await this.auditor.sweep(repo);
    for (const wake of wakes) {
      await this.wakeActiveRole(repo, wake.role, wake.reason);
    }
    this.emitSse({ type: 'state_changed', repoId: repo.id, payload: { synced: true } });
  }

  public startPollingRepo(repo: RepoConfig): void {
    const existing = this.pollTimers.get(repo.id);
    if (existing) clearInterval(existing);
    const intervalMs = Math.max(10, repo.pollIntervalSeconds) * 1000;
    const timer = setInterval(() => {
      void this.syncAndAuditRepo(repo.id).catch(() => {
        // Error recorded into repo_runtime.lastSyncError
      });
    }, intervalMs);
    timer.unref();
    this.pollTimers.set(repo.id, timer);
  }

  public startAllPollers(): void {
    for (const repo of this.config.repos) {
      this.startPollingRepo(repo);
      void this.syncAndAuditRepo(repo.id).catch(() => {
        // Non-fatal on startup
      });
    }
  }

  public getMcpHost(): string {
    return this.config.bindAddress === '0.0.0.0' || this.config.bindAddress === '::'
      ? '127.0.0.1'
      : this.config.bindAddress;
  }

  public getOverview() {
    return {
      hostId: this.config.hostId,
      hostName: this.config.hostName,
      port: this.config.port,
      localUrl: `http://localhost:${this.config.port}`,
      lanUrls: this.getLanUrls(),
      tunnelUrl: this.tunnelUrl,
      tunnelEnabled: this.config.tunnelEnabled,
      tunnelReadOnly: this.config.tunnelReadOnly,
      mcpUrl: `http://${this.getMcpHost()}:${this.config.port}/mcp`,
      clients: this.config.clients,
      repos: this.config.repos.map((r) => computeOverviewCard(this.db, r)),
    };
  }

  public getFullRepoStats(repoId: string, window: '24h' | '7d' | '30d' | 'all' = '7d') {
    const repo = this.requireRepo(repoId);
    return computeRepoFullStats(this.db, repo, window);
  }

  public getLanUrls(): string[] {
    const urls: string[] = [];
    const ifaces = os.networkInterfaces();
    for (const list of Object.values(ifaces)) {
      for (const info of list ?? []) {
        if (info.family === 'IPv4' && !info.internal) {
          urls.push(`http://${info.address}:${this.config.port}`);
        }
      }
    }
    return urls;
  }

  public setTunnelPin(pin: string): void {
    const hash = crypto.createHash('sha256').update(pin.trim()).digest('hex');
    this.config.tunnelPinHash = hash;
    saveConfig(this.config);
  }

  public verifyTunnelPin(pin: string): boolean {
    if (!this.config.tunnelPinHash) return false;
    const hash = crypto.createHash('sha256').update(pin.trim()).digest('hex');
    return crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(this.config.tunnelPinHash));
  }

  public async startTunnel(): Promise<{ url: string | null; bearerToken: string }> {
    if (this.tunnelProc && this.tunnelUrl) {
      return { url: this.tunnelUrl, bearerToken: this.config.tunnelBearerToken! };
    }
    this.config.tunnelEnabled = true;
    saveConfig(this.config);

    return new Promise((resolve) => {
      const child = spawn(
        'cloudflared',
        ['tunnel', '--url', `http://127.0.0.1:${this.config.port}`],
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
      );
      this.tunnelProc = child;
      let resolved = false;
      const done = (url: string | null) => {
        if (resolved) return;
        resolved = true;
        this.tunnelUrl = url;
        this.emitSse({ type: 'tunnel_changed', payload: { url } });
        resolve({ url, bearerToken: this.config.tunnelBearerToken! });
      };

      const scan = (buf: Buffer) => {
        const text = buf.toString('utf8');
        const match = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
        if (match) done(match[0]);
      };
      child.stdout?.on('data', scan);
      child.stderr?.on('data', scan);
      child.on('exit', () => {
        this.tunnelProc = null;
        this.tunnelUrl = null;
        this.emitSse({ type: 'tunnel_changed', payload: { url: null } });
        done(null);
      });
      setTimeout(() => done(this.tunnelUrl), 12_000).unref();
    });
  }

  public stopTunnel(): void {
    if (this.tunnelProc) {
      try {
        this.tunnelProc.kill();
      } catch {
        // ignore
      }
      this.tunnelProc = null;
    }
    this.tunnelUrl = null;
    this.config.tunnelEnabled = false;
    saveConfig(this.config);
    this.emitSse({ type: 'tunnel_changed', payload: { url: null } });
  }

  public shutdown(): void {
    for (const timer of this.pollTimers.values()) clearInterval(timer);
    this.pollTimers.clear();
    this.stopTunnel();
    this.db.close();
  }
}
