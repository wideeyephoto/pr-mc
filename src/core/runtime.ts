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
import { externalHolder, roleLabel } from './external.js';
import { RoleStateMachine } from './state-machine.js';
import { computeOverviewCard, computeRepoFullStats } from './stats-engine.js';
import type {
  AgentClientId,
  AppConfig,
  ClientPreflightResult,
  LaunchExecutionMode,
  RepoConfig,
  RoleLease,
  RoleLiveness,
  RoleType,
} from './types.js';
import { GitHubClient } from '../github/client.js';
import { GitHubPoller } from '../github/poller.js';
import { DualWriteStateSync, type SyncOutcome } from '../github/state-sync.js';
import { HybridLauncherSupervisor, type ConsoleLogLine, type LaunchOutcome } from '../launchers/index.js';
import { isPidAlive, LOCAL_CLI_CLIENTS, preflightClient } from '../launchers/preflight.js';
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
  private readonly preflightCache = new Map<string, ClientPreflightResult>();
  /** Lease ids already failed over by the liveness check, and when liveness failovers happened per repo. */
  private readonly livenessHandled = new Set<string>();
  private readonly livenessFailoverTimes = new Map<string, number[]>();
  /** Recent automatic failovers per repo+role, to stop runaway failover loops. */
  private readonly failoverTimes = new Map<string, number[]>();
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
      (repo, lease, runSeconds) => {
        this.scheduleKeepAlive(repo, lease, runSeconds);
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
    /** Operator escape hatch: assign the role even if the preflight check fails. */
    skipPreflight?: boolean;
  }): Promise<{
    mode: 'immediate' | 'draining';
    generation: number;
    activeLease: ReturnType<RoleStateMachine['switchRole']>['activeLease'];
    sync: SyncOutcome;
    launch?: LaunchOutcome;
    preflight?: ClientPreflightResult;
    rolledBack?: { reason: string; restoredLeaseId?: string; restoredClient?: AgentClientId };
  }> {
    const repo = this.requireRepo(params.repoId);

    if (params.role === 'migration_owner' && repo.externalMigrationOwner?.enabled) {
      throw new Error(
        `The Migration Owner is held externally by ${repo.externalMigrationOwner.label || 'an external agent'}. Turn off "Held by an external agent" first if you really want a local agent to take over; otherwise two agents could apply the same migration.`,
      );
    }

    // An externally held PR MC is never launched by PR-MC, so there is no local program to check.
    const prMcExternal = params.role === 'pr_mc' && Boolean(externalHolder(repo, 'pr_mc'));
    let preflight: ClientPreflightResult | undefined;
    if (repo.writeMode === 'live' && !params.skipPreflight && !prMcExternal) {
      preflight = await this.preflight(params.client, true);
      if (!preflight.ok) {
        throw new Error(`Can't hand ${params.role === 'pr_mc' ? 'PR MC' : 'Migration Owner'} to ${params.client}: ${preflight.detail}`);
      }
    }

    const result = this.stateMachine.switchRole({
      repo,
      role: params.role,
      client: params.client,
      actor: params.actor ?? 'operator:ui',
      reason: params.reason ?? `Operator designated ${params.client} as ${params.role}`,
      force: params.force,
    });

    if (params.force && result.previousLease && !result.unchanged) {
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
    let rolledBack: { reason: string; restoredLeaseId?: string; restoredClient?: AgentClientId } | undefined;
    if (result.needsLaunch) {
      launch = await this.launchers.launchOrWake({
        repo,
        lease: result.activeLease,
        wakeReason: params.reason ?? 'operator_switch',
        previousHandoffSummary: result.previousLease?.handoffSummary,
        executionModeOverride: params.executionModeOverride,
      });

      // Never leave an "active" lease that nobody is running: undo the switch when the launch failed.
      if (launch.failed && repo.writeMode === 'live') {
        const { restoredLease } = this.stateMachine.rollbackFailedLaunch({
          repo,
          role: params.role,
          failedLease: result.activeLease,
          previousLease: result.previousLease,
          reason: launch.detail,
          actor: params.actor ?? 'operator:ui',
        });
        rolledBack = {
          reason: launch.detail,
          restoredLeaseId: restoredLease?.leaseId,
          restoredClient: restoredLease?.client,
        };
        const rollbackRoles = this.stateMachine.buildCanonicalRolesFile(
          repo,
          'pr-mc:launch-rollback',
          `rollback ${params.role} switch to ${params.client}`,
        );
        await this.stateSync.syncRoles(repo, rollbackRoles);
      }
    }

    await this.alerts.dispatch(repo, {
      repoId: repo.id,
      event: 'switch',
      severity: 'info',
      title: rolledBack
        ? `${params.role === 'pr_mc' ? 'PR MC' : 'Migration Owner'} switch to ${params.client} failed and was rolled back`
        : `${params.role === 'pr_mc' ? 'PR MC' : 'Migration Owner'} -> ${params.client} (${result.mode})`,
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
      preflight,
      rolledBack,
    };
  }

  public clearPreflightCache(): void {
    this.preflightCache.clear();
  }

  /** Cached (60s) preflight check for a client; `fresh` forces a new check. */
  public async preflight(client: AgentClientId, fresh = false, binaryPathOverride?: string): Promise<ClientPreflightResult> {
    if (!fresh && !binaryPathOverride) {
      const cached = this.preflightCache.get(client);
      if (cached && Date.now() - Date.parse(cached.checkedAt) < 60_000) return cached;
    }
    const result = await preflightClient(this.config, client, { binaryPathOverride });
    if (!binaryPathOverride) this.preflightCache.set(client, result);
    return result;
  }

  /** Is the agent holding this role actually running? */
  public getRoleLiveness(repo: RepoConfig, role: RoleType, nowMs = Date.now()): RoleLiveness {
    const lease = this.db.getCurrentLease(repo.id, role);
    const external = externalHolder(repo, role);
    if (external) {
      return {
        role,
        leaseId: lease?.leaseId,
        client: lease?.client,
        state: 'external',
        notRunning: false,
        lastHeartbeatAt: lease?.lastHeartbeatAt,
        detail: `Held externally by ${external.label || 'an external agent'}; PR-MC does not launch or watch it.`,
      };
    }
    if (!lease) {
      return { role, state: 'none', notRunning: true, detail: `No ${role} is assigned.` };
    }
    const graceMs = Math.max(1, repo.launchGraceMinutes ?? 3) * 60_000;
    const staleMs = Math.max(graceMs, repo.stallTimeoutMinutes * 60_000);
    const ageMinutes = Math.round((nowMs - Date.parse(lease.startedAt)) / 60_000);
    const lastOutputAt = this.launchers.getLastOutputAt(lease.leaseId);
    const running = this.launchers.isRunning(repo.id, role);
    const pid = running.pid ?? lease.processPid;
    const processAlive = running.running || isPidAlive(pid);
    const base = {
      role,
      leaseId: lease.leaseId,
      client: lease.client,
      lastHeartbeatAt: lease.lastHeartbeatAt,
      lastOutputAt,
      processPid: pid,
      processAlive,
      ageMinutes,
    };
    const latestSignal = Math.max(
      lease.lastHeartbeatAt ? Date.parse(lease.lastHeartbeatAt) : 0,
      lastOutputAt ? Date.parse(lastOutputAt) : 0,
    );

    if (!LOCAL_CLI_CLIENTS.has(lease.client)) {
      if (latestSignal > 0) {
        const recent = nowMs - latestSignal < staleMs;
        return {
          ...base,
          state: recent ? 'alive' : 'stale',
          notRunning: false,
          detail: recent ? 'Checked in recently.' : 'Has not checked in for a while.',
        };
      }
      return {
        ...base,
        state: 'remote',
        notRunning: false,
        detail: `${lease.client} runs outside this machine, so PR-MC cannot see a local process.`,
      };
    }

    if (latestSignal > 0 && nowMs - latestSignal < staleMs) {
      return { ...base, state: 'alive', notRunning: false, detail: 'Checked in recently.' };
    }
    if (latestSignal > 0) {
      return {
        ...base,
        state: processAlive ? 'stale' : 'process_exited',
        notRunning: !processAlive,
        detail: processAlive
          ? `Last checked in ${Math.round((nowMs - latestSignal) / 60_000)}m ago.`
          : 'The agent process has exited.',
      };
    }
    if (!pid) {
      return nowMs - Date.parse(lease.startedAt) < graceMs
        ? { ...base, state: 'starting', notRunning: false, detail: 'Launching; no check-in yet.' }
        : { ...base, state: 'never_launched', notRunning: true, detail: `No ${lease.client} process was ever started for this lease.` };
    }
    if (!processAlive) {
      return { ...base, state: 'process_exited', notRunning: true, detail: `The ${lease.client} process (PID ${pid}) exited without ever checking in.` };
    }
    if (nowMs - Date.parse(lease.startedAt) < graceMs) {
      return { ...base, state: 'starting', notRunning: false, detail: `Process ${pid} is starting; no check-in yet.` };
    }
    return {
      ...base,
      state: 'never_checked_in',
      notRunning: true,
      detail: `Process ${pid} is alive but has never checked in or written any output in ${ageMinutes}m.`,
    };
  }

  /**
   * Fast failure detection: an agent that never checks in within the launch grace period is
   * flagged right away. The PR MC fails over (at most 3 times an hour per repo); the Migration
   * Owner is only alerted, because auto-starting a migration agent risks a second owner.
   */
  public async sweepLiveness(repo: RepoConfig): Promise<void> {
    const rt = this.db.getRepoRuntime(repo.id);
    if (rt.activeHostId && rt.activeHostId !== this.config.hostId) return;
    if (repo.writeMode !== 'live') return;
    const nowIso = new Date().toISOString();
    const open = this.db.listAuditFindings(repo.id, 'open').filter((f) => f.kind === 'agent_not_running');

    for (const role of ['pr_mc', 'migration_owner'] as RoleType[]) {
      const liv = this.getRoleLiveness(repo, role);
      const findingId = liv.leaseId ? `agent-not-running-${liv.leaseId}` : `agent-not-running-${repo.id}-${role}`;

      // Resolve findings for this role whose lease recovered or was replaced
      for (const f of open) {
        if (!f.id.startsWith('agent-not-running-')) continue;
        const belongsToRole = f.title.includes(role === 'pr_mc' ? 'PR MC' : 'Migration Owner');
        if (belongsToRole && (f.id !== findingId || !liv.notRunning)) {
          this.db.upsertAuditFinding({ ...f, status: 'resolved', resolvedAt: nowIso });
        }
      }

      if (!liv.notRunning || !liv.leaseId || liv.state === 'none') continue;
      const roleName = role === 'pr_mc' ? 'PR MC' : 'Migration Owner';
      const already = open.find((f) => f.id === findingId);
      this.db.upsertAuditFinding({
        id: findingId,
        repoId: repo.id,
        kind: 'agent_not_running',
        severity: 'critical',
        title: `${roleName} ${liv.client} is not running`,
        detail: `${liv.detail} Lease ${liv.leaseId}.`,
        status: 'open',
        detectedAt: already?.detectedAt ?? nowIso,
      });
      if (!already) {
        await this.alerts.dispatch(
          repo,
          {
            repoId: repo.id,
            event: 'audit_finding',
            severity: 'critical',
            title: `${roleName} ${liv.client} is not running`,
            body: liv.detail,
          },
          findingId,
        );
      }

      if (role !== 'pr_mc' || this.livenessHandled.has(liv.leaseId) || repo.fallbackChain.length < 2) continue;
      const hourAgo = Date.now() - 3_600_000;
      const recent = (this.livenessFailoverTimes.get(repo.id) ?? []).filter((t) => t > hourAgo);
      if (recent.length >= 3) continue;
      this.livenessHandled.add(liv.leaseId);
      recent.push(Date.now());
      this.livenessFailoverTimes.set(repo.id, recent);
      await this.handleAutoFailover(repo, 'pr_mc', `Liveness check: ${liv.client} ${liv.detail}`);
    }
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
    const external = externalHolder(repo, role);
    if (external) {
      this.db.recordAuditEvent(
        repo.id,
        'rotation_skipped',
        'pr-mc:rotation-engine',
        `Skipped ${roleLabel(role)} rotation because it is held externally (${external.label || 'an external agent'}): ${reason}`.slice(0, 600),
      );
      return;
    }
    await this.switchRole({
      repoId: repo.id,
      role,
      client: current.client,
      actor: 'pr-mc:rotation-engine',
      reason: `Adaptive rotation triggered: ${reason}`,
      force: false,
    });
  }

  public async handleAutoFailover(staleRepo: RepoConfig, role: RoleType, reason: string): Promise<void> {
    // Callers (process exit handlers, timers) can hold an old copy of the repo config; always use the live one.
    const repo = this.findRepo(staleRepo.id) ?? staleRepo;
    if (repo.writeMode !== 'live') {
      this.db.recordAuditEvent(repo.id, 'failover_skipped', 'pr-mc:watchdog', `Skipped ${role} failover because the repo is read-only: ${reason}`.slice(0, 600));
      return;
    }
    const external = externalHolder(repo, role);
    if (external) {
      this.db.recordAuditEvent(
        repo.id,
        'failover_skipped',
        'pr-mc:watchdog',
        `Skipped ${roleLabel(role)} failover because it is held externally (${external.label || 'an external agent'}): ${reason}`.slice(0, 600),
      );
      return;
    }
    const loopKey = `${repo.id}:${role}`;
    const tenMinAgo = Date.now() - 10 * 60_000;
    const recentFailovers = (this.failoverTimes.get(loopKey) ?? []).filter((t) => t > tenMinAgo);
    if (recentFailovers.length >= 3) {
      const findingId = `failover-loop-${repo.id}-${role}`;
      this.db.upsertAuditFinding({
        id: findingId,
        repoId: repo.id,
        kind: 'agent_not_running',
        severity: 'critical',
        title: `${role === 'pr_mc' ? 'PR MC' : 'Migration Owner'} failover loop stopped`,
        detail: `${recentFailovers.length} automatic failovers in 10 minutes; PR-MC stopped failing over. Last reason: ${reason}`.slice(0, 600),
        status: 'open',
        detectedAt: new Date().toISOString(),
      });
      this.launchers.killProcess(repo.id, role, `Failover loop stopped: ${reason}`);
      await this.alerts.dispatch(
        repo,
        { repoId: repo.id, event: 'failover', severity: 'critical', title: 'Failover loop stopped', body: reason },
        findingId,
      );
      return;
    }
    recentFailovers.push(Date.now());
    this.failoverTimes.set(loopKey, recentFailovers);
    this.launchers.killProcess(repo.id, role, `Failover: ${reason}`);
    const excludeClients = await this.unreadyFailoverClients(repo);
    const { failedLease, newLease } = this.stateMachine.triggerFailover({
      repo,
      role,
      reason,
      excludeClients,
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

  /**
   * Clients in the fallback chain that should be skipped: ones that fail the preflight check,
   * and ones that hit a rate-limit or quota error in the last hour.
   */
  private async unreadyFailoverClients(repo: RepoConfig): Promise<AgentClientId[]> {
    const excluded = new Set<AgentClientId>();
    const hourAgo = Date.now() - 3_600_000;
    for (const lease of this.db.listLeases(repo.id, undefined, 50) as RoleLease[]) {
      if (lease.quotaWarning && Date.parse(lease.endedAt ?? lease.startedAt) > hourAgo) {
        excluded.add(lease.client);
      }
    }
    for (const client of repo.fallbackChain) {
      if (excluded.has(client)) continue;
      const pf = await this.preflight(client);
      if (!pf.ok) excluded.add(client);
    }
    // Never exclude everything: if nothing is ready, fall back to the chain as configured.
    return excluded.size >= repo.fallbackChain.length ? [] : [...excluded];
  }

  /**
   * Keep a headless agent running: when its run ends cleanly and it still holds the lease, start it
   * again after `keepAliveSeconds` (default 60; 0 turns this off). A run shorter than a minute waits
   * 10 minutes instead, so an agent that exits at once never loops.
   */
  public scheduleKeepAlive(staleRepo: RepoConfig, lease: RoleLease, runSeconds: number): void {
    const repo = this.findRepo(staleRepo.id) ?? staleRepo;
    const delaySeconds = keepAliveDelaySeconds(repo, runSeconds);
    if (delaySeconds === null) return;
    this.launchers.noteKeepAlive(repo.id, lease, delaySeconds, runSeconds);
    const timer = setTimeout(() => {
      const current = this.db.getCurrentLease(repo.id, lease.role);
      if (!current || current.leaseId !== lease.leaseId || current.status !== 'active') return;
      if (this.launchers.isRunning(repo.id, lease.role).running) return;
      void this.wakeActiveRole(repo, lease.role, `keep_alive: previous run ended after ${runSeconds}s`).catch(() => {
        // A failed relaunch is logged by the launcher; the liveness sweep takes it from there
      });
    }, delaySeconds * 1000);
    timer.unref();
  }

  public async wakeActiveRole(staleRepo: RepoConfig, role: RoleType, reason: string): Promise<void> {
    const repo = this.findRepo(staleRepo.id) ?? staleRepo;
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
    try {
      await this.sweepLiveness(repo);
    } catch {
      // Liveness is best-effort; never block the sync loop
    }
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

/** Seconds to wait before restarting a runner that ended cleanly, or null for no restart. */
export function keepAliveDelaySeconds(repo: RepoConfig, runSeconds: number): number | null {
  if (repo.writeMode !== 'live') return null;
  const configured = repo.keepAliveSeconds ?? 60;
  if (configured <= 0) return null;
  return runSeconds < 60 ? Math.max(configured, 600) : configured;
}
