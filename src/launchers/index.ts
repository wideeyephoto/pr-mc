import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';
import { saveConfig, writeFileSafe } from '../core/config.js';
import type { TelemetryDatabase } from '../core/db.js';
import { externalHolder, roleLabel } from '../core/external.js';
import { hydrateSetupScript } from '../core/templates.js';
import type {
  AgentClientId,
  AppConfig,
  LaunchExecutionMode,
  RepoConfig,
  RoleLease,
  RoleType,
} from '../core/types.js';
import type { GitHubClient } from '../github/client.js';
import { ensureRoleWorktree } from '../github/worktrees.js';
import { resolveClientBinary } from './preflight.js';

export interface ConsoleLogLine {
  id: string;
  repoId: string;
  role: RoleType;
  client: AgentClientId;
  leaseId: string;
  stream: 'stdout' | 'stderr' | 'system';
  text: string;
  at: string;
}

export interface LaunchParams {
  repo: RepoConfig;
  lease: RoleLease;
  wakeReason?: string;
  previousHandoffSummary?: string;
  executionModeOverride?: LaunchExecutionMode;
  dryRunOnly?: boolean;
}

export interface LaunchOutcome {
  launched: boolean;
  mode:
    | 'managed_subprocess'
    | 'interactive_terminal'
    | 'antigravity_api'
    | 'github_issue'
    | 'dry_run_artifact'
    | 'external_holder';
  /** True when the launch was attempted and failed (as opposed to a deliberate dry run). */
  failed?: boolean;
  sessionId?: string;
  pid?: number;
  worktreePath?: string;
  promptFilePath: string;
  detail: string;
}

const RATE_LIMIT_RE = /rate.?limit|quota.?exceeded|429\b|overloaded|usage.?limit|credit balance/i;

/**
 * Muse runs with --yolo and never asks, so its runbook is its only guardrail. `muse exec` cannot
 * resume a session, so every start (first launch or wake) gets the full hydrated runbook file,
 * which already carries the wake reason in its snapshot, never a one-line wake prompt.
 */
/** Readable role log on disk, so a person can watch a headless agent: <dataDir>/logs/<owner>-<repo>/<role>.log */
export function roleLogPath(dataDir: string, repoId: string, role: RoleType): string {
  return path.join(dataDir, 'logs', repoId.replace(/[^a-zA-Z0-9._-]/g, '-'), `${role}.log`);
}

const ROLE_LOG_MAX_BYTES = 5 * 1024 * 1024;

const TEXT_KEYS = ['text', 'delta', 'content', 'message', 'summary'];

function findString(value: unknown, keys: string[], depth = 4): string | undefined {
  if (!value || typeof value !== 'object' || depth < 0) return undefined;
  const obj = value as Record<string, unknown>;
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  for (const v of Object.values(obj)) {
    const found = findString(v, keys, depth - 1);
    if (found) return found;
  }
  return undefined;
}

/** Bookkeeping events from Muse's event stream that say nothing a person needs to see. */
const QUIET_MUSE_EVENTS = new Set([
  'runtime.command.accepted',
  'session.run.linked',
  'run.model.configured',
  'session.workspace_branch.observed',
  'turn.input.user',
  'task.stream.linked',
  'task.lifecycle.accepted',
  'task.lifecycle.scheduled',
  'task.lifecycle.started',
  'task.lifecycle.status',
  'task.lifecycle.completed',
  'task.lifecycle.side_effect_intent',
]);

const shortTool = (name: string): string =>
  name.replace(/^tool[.:]/, '').replace(/^mcp__pr_mc__/, 'pr-mc ').replace(/^mcp__/, '');

/** Muse's `--json` stream: one event per line with `payload_type` and `payload`. Null means skip the line. */
export function museEventLine(event: Record<string, unknown>): string | null {
  const type = typeof event.payload_type === 'string' ? event.payload_type : '';
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  const inner = (payload.event ?? {}) as Record<string, unknown>;
  if (type === 'run.lifecycle.started') return 'started on the runbook';
  if (type === 'task.lifecycle.proposed') {
    const kind = typeof inner.task_kind === 'string' ? inner.task_kind : '';
    return kind.startsWith('tool.') ? `tool ${shortTool(kind)}` : null;
  }
  if (type === 'task.lifecycle.output') {
    const chunk = typeof inner.chunk === 'string' ? inner.chunk : '';
    let command: string | undefined;
    try {
      command = findString(JSON.parse(chunk), ['command'], 1);
    } catch {
      // The chunk is plain output
    }
    return command ? `ran ${command}` : `out ${chunk.slice(0, 200)}`;
  }
  if (type === 'tool.result') {
    const facts = (payload.correlation_facts ?? {}) as Record<string, unknown>;
    const outcome = String(facts.outcome ?? '');
    if (outcome === 'success') return null;
    return `FAIL ${shortTool(String(facts.tool_name ?? 'tool'))} ${outcome}`.trim();
  }
  if (QUIET_MUSE_EVENTS.has(type) || event.record_type === 'reconciliation') return null;
  const said = findString(payload, TEXT_KEYS);
  if (said) return `${type.startsWith('turn.output') || type.includes('assistant') ? 'says' : `${type}:`} ${said}`;
  return type ? type : null;
}

/** One readable line per output line, or null to leave it out of the role log. */
export function readableLogLine(line: ConsoleLogLine): string | null {
  let text = line.text;
  if (text.startsWith('{')) {
    try {
      const event = JSON.parse(text) as Record<string, unknown>;
      if ('payload_type' in event) {
        const museLine = museEventLine(event);
        if (museLine === null) return null;
        text = museLine;
      } else {
        const pick = (v: unknown): string | undefined =>
          typeof v === 'string' && v.trim() ? v.trim() : undefined;
        const nested = (event.item ?? event.message ?? event.data) as Record<string, unknown> | undefined;
        const kind = pick(event.type) ?? pick(event.event) ?? pick(nested?.type) ?? 'event';
        const body =
          pick(event.text) ??
          pick(event.message) ??
          pick(event.content) ??
          pick(event.command) ??
          pick(nested?.text) ??
          pick(nested?.content) ??
          pick(nested?.command) ??
          text;
        text = `${kind}: ${body}`;
      }
    } catch {
      // Not JSON after all; keep the raw line
    }
  }
  const time = line.at.slice(11, 19);
  return `${time} ${line.stream.padEnd(6)} ${text.replace(/\s+/g, ' ').slice(0, 600)}`;
}

export function museExecArgs(promptFilePath: string, cwd: string, model?: string): string[] {
  const modelArgs = model ? ['--model', model] : [];
  return ['exec', '--prompt-file', promptFilePath, '--workspace', cwd, '--json', '--yolo', '--disable-request-user-input', ...modelArgs];
}

export class HybridLauncherSupervisor {
  private readonly processes = new Map<string, ChildProcess>();
  /** Last time each lease's subprocess wrote any output (in-memory liveness signal). */
  private readonly lastOutputAt = new Map<string, string>();
  private readonly consoleBuffer: ConsoleLogLine[] = [];
  private readonly listeners = new Set<(line: ConsoleLogLine) => void>();
  /** Roles whose live-output window this server already opened (one per role per server run). */
  private readonly liveWindows = new Set<string>();

  constructor(
    private readonly getAppConfig: () => AppConfig,
    private readonly db: TelemetryDatabase,
    private readonly github: GitHubClient,
    private readonly onRateLimitOrCrash?: (repo: RepoConfig, lease: RoleLease, reason: string) => void,
    /** A headless runner finished cleanly (exit 0) while its lease is still active. */
    private readonly onCleanExit?: (repo: RepoConfig, lease: RoleLease, runSeconds: number) => void,
  ) {}

  private procKey(repoId: string, role: RoleType): string {
    return `${repoId}:${role}`;
  }

  private writeRoleLog(entry: ConsoleLogLine): void {
    try {
      const file = roleLogPath(this.getAppConfig().dataDir, entry.repoId, entry.role);
      mkdirSync(path.dirname(file), { recursive: true });
      if (existsSync(file) && statSync(file).size > ROLE_LOG_MAX_BYTES) {
        renameSync(file, `${file}.1`);
      }
      const readable = readableLogLine(entry);
      if (readable === null) return;
      appendFileSync(file, `${readable}\n`, 'utf8');
    } catch {
      // The on-disk log is a convenience; never let it stop a launch
    }
  }

  /** Windows: open one window per role that follows the role log. Closing it never stops the agent. */
  private openLiveWindow(repoId: string, role: RoleType, client: AgentClientId): void {
    if (process.platform !== 'win32') return;
    if (this.getAppConfig().clients[client]?.liveWindow === false) return;
    const key = this.procKey(repoId, role);
    if (this.liveWindows.has(key)) return;
    this.liveWindows.add(key);
    const file = roleLogPath(this.getAppConfig().dataDir, repoId, role);
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      appendFileSync(file, '', 'utf8');
    } catch {
      // Get-Content waits for the file either way
    }
    const title = `PR-MC live: ${role === 'pr_mc' ? 'PR MC' : 'Migration Owner'} (${repoId})`;
    const command = `$Host.UI.RawUI.WindowTitle = '${title.replace(/'/g, "''")}'; Get-Content -LiteralPath '${file.replace(/'/g, "''")}' -Tail 80 -Wait`;
    try {
      const child = spawn('cmd.exe', ['/c', 'start', '""', 'powershell.exe', '-NoExit', '-NoProfile', '-Command', command], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.unref();
    } catch {
      this.liveWindows.delete(key);
    }
  }

  public noteKeepAlive(repoId: string, lease: RoleLease, delaySeconds: number, runSeconds: number): void {
    this.appendLog(
      repoId,
      lease.role,
      lease.client,
      lease.leaseId,
      'system',
      `${lease.client} finished its run after ${runSeconds}s; starting it again in ${delaySeconds}s (keepAliveSeconds).`,
    );
  }

  public subscribeConsole(listener: (line: ConsoleLogLine) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public getConsoleLines(repoId?: string, limit = 250): ConsoleLogLine[] {
    const filtered = repoId
      ? this.consoleBuffer.filter((l) => l.repoId === repoId)
      : this.consoleBuffer;
    return filtered.slice(-limit);
  }

  private appendLog(
    repoId: string,
    role: RoleType,
    client: AgentClientId,
    leaseId: string,
    stream: ConsoleLogLine['stream'],
    text: string,
  ): void {
    const entry: ConsoleLogLine = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      repoId,
      role,
      client,
      leaseId,
      stream,
      text: text.slice(0, 4000),
      at: new Date().toISOString(),
    };
    this.consoleBuffer.push(entry);
    // The role log gets the whole line, so long JSON events still parse into a readable line.
    this.writeRoleLog({ ...entry, text });
    if (this.consoleBuffer.length > 1200) {
      this.consoleBuffer.splice(0, this.consoleBuffer.length - 1200);
    }
    for (const listener of this.listeners) {
      try {
        listener(entry);
      } catch {
        // Ignore broken SSE subscriber
      }
    }
  }

  public getLastOutputAt(leaseId: string): string | undefined {
    return this.lastOutputAt.get(leaseId);
  }

  public isRunning(repoId: string, role: RoleType): { running: boolean; pid?: number } {
    const proc = this.processes.get(this.procKey(repoId, role));
    if (!proc || proc.killed || proc.exitCode !== null) return { running: false };
    return { running: true, pid: proc.pid };
  }

  public killProcess(repoId: string, role: RoleType, reason = 'Operator requested stop'): boolean {
    const key = this.procKey(repoId, role);
    const proc = this.processes.get(key);
    if (!proc) return false;
    try {
      proc.kill('SIGTERM');
      setTimeout(() => {
        if (proc.exitCode === null) {
          try {
            proc.kill('SIGKILL');
          } catch {
            // already exited
          }
        }
      }, 3000).unref();
    } catch {
      // ignore
    }
    this.processes.delete(key);
    const lease = this.db.getCurrentLease(repoId, role);
    if (lease) {
      this.appendLog(repoId, role, lease.client, lease.leaseId, 'system', `Process stopped: ${reason}`);
    }
    return true;
  }

  public async retireAntigravityConversation(conversationId: string, role: RoleType): Promise<void> {
    const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
    const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
    if (!addr || !csrf || !conversationId) return;
    try {
      await fetch(`http://${addr}/product.v1.ConversationService/UpdateConversation`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrf,
        },
        body: JSON.stringify({
          conversationId,
          annotations: {
            title: `Retired ${role === 'pr_mc' ? 'PR MC' : 'Migration Owner'}`,
            archived: true,
          },
        }),
      });
    } catch {
      // Non-fatal if Antigravity LS is not running
    }
  }

  public async launchOrWake(params: LaunchParams): Promise<LaunchOutcome> {
    try {
      return await this.launchOrWakeUnguarded(params);
    } catch (err) {
      // A launch that throws must report a failure (so a switch is rolled back), never a 500 with a lease nobody runs.
      const detail = `Could not start ${params.lease.client}: ${(err as Error).message}`.slice(0, 600);
      this.appendLog(params.repo.id, params.lease.role, params.lease.client, params.lease.leaseId, 'stderr', detail);
      return { launched: false, mode: 'dry_run_artifact', failed: true, promptFilePath: '', detail };
    }
  }

  private async launchOrWakeUnguarded(params: LaunchParams): Promise<LaunchOutcome> {
    const { repo, lease, wakeReason, previousHandoffSummary, dryRunOnly = false } = params;
    const app = this.getAppConfig();
    const clientCfg = app.clients[lease.client];
    const mode = params.executionModeOverride ?? clientCfg.executionMode;

    // 0. A role held by an external agent (for example a cloud thread) is never launched locally.
    const external = externalHolder(repo, lease.role);
    if (external) {
      const msg = `${roleLabel(lease.role)} is held externally by ${external.label || 'an external agent'}; PR-MC will not start a local agent for it.`;
      this.appendLog(repo.id, lease.role, lease.client, lease.leaseId, 'system', msg);
      return {
        launched: false,
        mode: 'external_holder',
        promptFilePath: '',
        detail: msg,
      };
    }

    // 1. Prepare isolated worktree (or API-only)
    const wt = ensureRoleWorktree(app, repo, lease.role);
    const cwd = wt.path && existsSync(wt.path) ? wt.path : repo.localRepoPath || process.cwd();

    // 2. Hydrate prompt-injection-safe setup/wake script
    const rt = this.db.getRepoRuntime(repo.id);
    const mcpHost = app.bindAddress === '0.0.0.0' || app.bindAddress === '::' ? '127.0.0.1' : app.bindAddress;
    const mcpEndpoint = `http://${mcpHost}:${app.port}/mcp`;
    const promptText = hydrateSetupScript({
      repo,
      role: lease.role,
      lease,
      mainSha: rt.mainSha,
      autopilotEnabled: rt.autopilotEnabled,
      mcpEndpoint,
      openPrs: this.db.listPrSnapshots(repo.id, 'open'),
      migrations: this.db.listMigrations(repo.id, 100),
      previousHandoffSummary,
      wakeReason,
    });

    // Save hydrated prompt artifact to ~/.pr-mc/prompts/ (safe for auditing & terminal handoff)
    const promptDir = path.join(app.dataDir, 'prompts', repo.owner, repo.name);
    mkdirSync(promptDir, { recursive: true });
    const promptFilePath = path.join(promptDir, `${lease.leaseId}.md`);
    writeFileSafe(promptFilePath, promptText);

    if (dryRunOnly || repo.writeMode === 'read_only') {
      const msg =
        repo.writeMode === 'read_only'
          ? `Dry-run (read_only mode): saved hydrated ${lease.client} prompt to ${promptFilePath}. Enable Live Write Sync to auto-spawn.`
          : `Dry-run test: hydrated ${lease.client} prompt saved to ${promptFilePath}.`;
      this.appendLog(repo.id, lease.role, lease.client, lease.leaseId, 'system', msg);
      return {
        launched: false,
        mode: 'dry_run_artifact',
        worktreePath: wt.path,
        promptFilePath,
        detail: msg,
      };
    }

    // 3. Client-specific dispatch
    if (lease.client === 'antigravity') {
      return this.launchAntigravity(repo, lease, promptText, promptFilePath, wt.path);
    }
    if (lease.client === 'github') {
      return this.launchGitHubAgent(repo, lease, promptText, promptFilePath, wakeReason);
    }

    // Claude / Codex / Grok Build CLI adapters
    // Re-discover at launch time so programs installed after the server started are found.
    const bin = resolveClientBinary(app, lease.client);
    if (bin && bin !== clientCfg.binaryPath) {
      clientCfg.binaryPath = bin;
      try {
        saveConfig(app);
      } catch {
        // Non-fatal: the path is still used for this launch
      }
      this.appendLog(repo.id, lease.role, lease.client, lease.leaseId, 'system', `Found ${lease.client} at ${bin} and saved it to Settings.`);
    }
    if (!bin) {
      const msg = `${lease.client} binary not found (configure path in Settings). Hydrated prompt saved at ${promptFilePath}.`;
      this.appendLog(repo.id, lease.role, lease.client, lease.leaseId, 'stderr', msg);
      return {
        launched: false,
        mode: 'dry_run_artifact',
        failed: true,
        worktreePath: wt.path,
        promptFilePath,
        detail: msg,
      };
    }

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...(clientCfg.env ?? {}),
      PR_MC_REPO: repo.id,
      PR_MC_ROLE: lease.role,
      PR_MC_CLIENT: lease.client,
      PR_MC_LEASE_ID: lease.leaseId,
      PR_MC_MCP_URL: mcpEndpoint,
      PR_MC_DATA_DIR: app.dataDir,
    };

    if (mode === 'interactive') {
      return this.popOutInteractiveTerminal(repo, lease, bin, cwd, promptFilePath, childEnv);
    }

    return this.spawnHeadlessCli(repo, lease, bin, cwd, promptText, promptFilePath, childEnv, wakeReason);
  }

  private async launchAntigravity(
    repo: RepoConfig,
    lease: RoleLease,
    promptText: string,
    promptFilePath: string,
    worktreePath?: string,
  ): Promise<LaunchOutcome> {
    const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
    const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
    const app = this.getAppConfig();
    if (addr && csrf) {
      try {
        const res = await fetch(`http://${addr}/product.v1.ConversationService/CreateConversation`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': csrf,
          },
          body: JSON.stringify({
            title: `${lease.role === 'pr_mc' ? 'PR MC' : 'Migration Owner'}: ${repo.id} (${lease.leaseId})`,
            model: app.clients.antigravity.model || 'pro',
            projectId: app.clients.antigravity.targetId || process.env.ANTIGRAVITY_PROJECT_ID || undefined,
            tags: ['pr-mc', lease.role, repo.id],
            prompt: [{ text: promptText }],
          }),
        });
        if (res.ok) {
          const data = (await res.json()) as { conversation?: { id?: string } };
          const convId = data.conversation?.id;
          if (convId) {
            this.db.upsertLease({ ...lease, sessionId: convId, worktreePath });
          }
          const detail = `Created Antigravity conversation ${convId ?? '(id pending)'} via ConversationService.`;
          this.appendLog(repo.id, lease.role, lease.client, lease.leaseId, 'system', detail);
          return {
            launched: true,
            mode: 'antigravity_api',
            sessionId: convId,
            worktreePath,
            promptFilePath,
            detail,
          };
        }
      } catch (err) {
        this.appendLog(
          repo.id,
          lease.role,
          lease.client,
          lease.leaseId,
          'stderr',
          `Antigravity ConversationService call failed: ${(err as Error).message}`,
        );
      }
    }

    const detail = `Antigravity LS env unavailable outside host IDE; hydrated prompt ready at ${promptFilePath} and MCP inbox updated.`;
    this.appendLog(repo.id, lease.role, lease.client, lease.leaseId, 'system', detail);
    return {
      launched: false,
      mode: 'dry_run_artifact',
      failed: true,
      worktreePath,
      promptFilePath,
      detail,
    };
  }

  private async launchGitHubAgent(
    repo: RepoConfig,
    lease: RoleLease,
    promptText: string,
    promptFilePath: string,
    wakeReason?: string,
  ): Promise<LaunchOutcome> {
    try {
      // Reuse existing lease tracking issue if already created; otherwise open a fresh lease issue
      if (lease.sessionId && /^\d+$/.test(lease.sessionId)) {
        const issueNum = Number(lease.sessionId);
        await this.github.request(
          `repos/${repo.owner}/${repo.name}/issues/${issueNum}/comments`,
          {
            method: 'POST',
            body: {
              body: `@copilot Wake event for lease \`${lease.leaseId}\`: ${wakeReason ?? 'Queue update'}.\n\nRead \`roles.json\` on \`${repo.preset.stateBranch}\` and advance the queue according to the lease runbook.`,
            },
          },
        );
        const detail = `Posted @copilot wake comment to GitHub lease issue #${issueNum}.`;
        this.appendLog(repo.id, lease.role, lease.client, lease.leaseId, 'system', detail);
        return {
          launched: true,
          mode: 'github_issue',
          sessionId: String(issueNum),
          promptFilePath,
          detail,
        };
      }

      const created = await this.github.request<{ number: number; html_url: string }>(
        `repos/${repo.owner}/${repo.name}/issues`,
        {
          method: 'POST',
          body: {
            title: `[PR-MC] ${lease.role === 'pr_mc' ? 'PR Merge Coordinator' : 'Migration Owner'} Lease ${lease.leaseId}`,
            body: `@copilot\n\n${promptText}`,
          },
        },
      );
      const issueNum = created.data?.number;
      if (issueNum) {
        this.db.upsertLease({ ...lease, sessionId: String(issueNum) });
      }
      const detail = `Opened GitHub Copilot lease issue #${issueNum ?? '?'} (${created.data?.html_url ?? ''}).`;
      this.appendLog(repo.id, lease.role, lease.client, lease.leaseId, 'system', detail);
      return {
        launched: true,
        mode: 'github_issue',
        sessionId: issueNum ? String(issueNum) : undefined,
        promptFilePath,
        detail,
      };
    } catch (err) {
      const detail = `GitHub Agent dispatch failed: ${(err as Error).message}. Prompt saved at ${promptFilePath}.`;
      this.appendLog(repo.id, lease.role, lease.client, lease.leaseId, 'stderr', detail);
      return {
        launched: false,
        mode: 'dry_run_artifact',
        failed: true,
        promptFilePath,
        detail,
      };
    }
  }

  private popOutInteractiveTerminal(
    repo: RepoConfig,
    lease: RoleLease,
    bin: string,
    cwd: string,
    promptFilePath: string,
    env: NodeJS.ProcessEnv,
  ): LaunchOutcome {
    const title = `PR-MC ${lease.role} (${lease.client}) - ${repo.id}`;
    let child: ChildProcess;
    if (process.platform === 'win32') {
      const cliCmd =
        lease.client === 'grok'
          ? `"${bin}" --cwd "${cwd}"`
          : lease.client === 'muse'
            ? `"${bin}" --workspace "${cwd}"`
            : `"${bin}"`;
      child = spawn(
        'cmd.exe',
        ['/c', 'start', title, 'cmd.exe', '/k', `cd /d "${cwd}" && echo Hydrated prompt: ${promptFilePath} && ${cliCmd}`],
        { env, detached: true, stdio: 'ignore' },
      );
    } else {
      child = spawn(bin, [], { cwd, env, detached: true, stdio: 'ignore' });
    }
    child.unref();
    const detail = `Popped out interactive terminal for ${lease.client} in ${cwd} (prompt: ${promptFilePath}).`;
    this.appendLog(repo.id, lease.role, lease.client, lease.leaseId, 'system', detail);
    return {
      launched: true,
      mode: 'interactive_terminal',
      pid: child.pid,
      worktreePath: cwd,
      promptFilePath,
      detail,
    };
  }

  private spawnHeadlessCli(
    repo: RepoConfig,
    lease: RoleLease,
    bin: string,
    cwd: string,
    promptText: string,
    promptFilePath: string,
    env: NodeJS.ProcessEnv,
    wakeReason?: string,
  ): LaunchOutcome {
    const key = this.procKey(repo.id, lease.role);
    const existing = this.processes.get(key);
    if (existing && existing.exitCode === null) {
      const msg = `${lease.client} process (PID ${existing.pid}) is already active for ${lease.leaseId}; queued wake in MCP inbox instead of spawning duplicate.`;
      this.appendLog(repo.id, lease.role, lease.client, lease.leaseId, 'system', msg);
      return {
        launched: false,
        mode: 'managed_subprocess',
        pid: existing.pid,
        sessionId: lease.sessionId,
        worktreePath: cwd,
        promptFilePath,
        detail: msg,
      };
    }

    const wakePrompt =
      lease.sessionId && wakeReason
        ? `Wake event for lease ${lease.leaseId}: ${wakeReason}. Call read_agent_inbox and check_authority on pr-mc MCP before acting.`
        : promptText;

    let args: string[];
    const clientCfg = this.getAppConfig().clients[lease.client];
    if (lease.client === 'claude') {
      args = lease.sessionId
        ? ['--resume', lease.sessionId, '-p', wakePrompt, '--output-format', 'stream-json']
        : ['-p', wakePrompt, '--output-format', 'stream-json'];
    } else if (lease.client === 'codex') {
      args = lease.sessionId
        ? ['exec', 'resume', lease.sessionId, wakePrompt]
        : ['exec', wakePrompt];
    } else if (lease.client === 'muse') {
      args = museExecArgs(promptFilePath, cwd, clientCfg.model);
    } else {
      // Grok Build CLI: a bare prompt opens the interactive TUI, which never runs without a terminal.
      // Use single-turn headless mode with machine-readable output and auto-approved tools.
      const modelArgs = clientCfg.model ? ['--model', clientCfg.model] : [];
      const headless = ['--output-format', 'stream-json', '--always-approve', ...modelArgs];
      args = lease.sessionId && wakeReason
        ? ['--cwd', cwd, '--resume', lease.sessionId, '--single', wakePrompt, ...headless]
        : ['--cwd', cwd, '--prompt-file', promptFilePath, ...headless];
    }

    const extra = clientCfg.extraArgs ?? [];
    const child = spawn(bin, [...extra, ...args], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin),
    });

    this.processes.set(key, child);
    this.db.upsertLease({ ...lease, processPid: child.pid, worktreePath: cwd });
    this.openLiveWindow(repo.id, lease.role, lease.client);
    this.appendLog(
      repo.id,
      lease.role,
      lease.client,
      lease.leaseId,
      'system',
      `Spawned ${lease.client} headless runner (PID ${child.pid ?? '?'}) in ${cwd}${lease.sessionId ? ` [resuming ${lease.sessionId}]` : ''}.`,
    );

    let rateLimitHit = false;

    const handleChunk = (stream: 'stdout' | 'stderr', buf: Buffer) => {
      this.lastOutputAt.set(lease.leaseId, new Date().toISOString());
      const lines = buf.toString('utf8').split(/\r?\n/).filter((l) => l.length > 0);
      for (const line of lines) {
        this.appendLog(repo.id, lease.role, lease.client, lease.leaseId, stream, line);

        // Parse Claude stream-json session_id & cost/token telemetry automatically
        if (stream === 'stdout' && line.startsWith('{')) {
          try {
            const parsed = JSON.parse(line) as {
              session_id?: string;
              sessionId?: string;
              total_cost_usd?: number;
              usage?: { input_tokens?: number; output_tokens?: number; inputTokens?: number; outputTokens?: number };
            };
            const currentLease = this.db.getLease(lease.leaseId);
            if (currentLease) {
              const tokens =
                (parsed.usage?.input_tokens ?? parsed.usage?.inputTokens ?? 0) +
                (parsed.usage?.output_tokens ?? parsed.usage?.outputTokens ?? 0);
              const cost = parsed.total_cost_usd ?? 0;
              const sid = parsed.session_id ?? parsed.sessionId;
              if (sid || tokens > 0 || cost > 0) {
                this.db.upsertLease({
                  ...currentLease,
                  sessionId: sid ?? currentLease.sessionId,
                  estimatedTokens: currentLease.estimatedTokens + tokens,
                  estimatedCostUsd: Number((currentLease.estimatedCostUsd + cost).toFixed(4)),
                  lastHeartbeatAt: new Date().toISOString(),
                });
              }
            }
          } catch {
            // Plain text line
          }
        }

        // Only stderr counts: agents' normal stdout (JSON events, tool output) often mentions "rate limit".
        if (!rateLimitHit && stream === 'stderr' && RATE_LIMIT_RE.test(line)) {
          rateLimitHit = true;
          const currentLease = this.db.getLease(lease.leaseId);
          if (currentLease) {
            this.db.upsertLease({ ...currentLease, quotaWarning: true });
            this.onRateLimitOrCrash?.(repo, currentLease, `Rate-limit or quota error detected in ${lease.client} output: ${line.slice(0, 160)}`);
          }
        }
      }
    };

    child.stdout?.on('data', (b: Buffer) => handleChunk('stdout', b));
    child.stderr?.on('data', (b: Buffer) => handleChunk('stderr', b));

    const startedAtMs = Date.now();
    child.on('exit', (code, signal) => {
      if (this.processes.get(key) === child) {
        this.processes.delete(key);
      }
      this.appendLog(
        repo.id,
        lease.role,
        lease.client,
        lease.leaseId,
        code === 0 ? 'system' : 'stderr',
        `${lease.client} exited (code=${code ?? 'null'}, signal=${signal ?? 'none'}).`,
      );
      if (code && code !== 0 && !rateLimitHit) {
        const currentLease = this.db.getLease(lease.leaseId);
        if (currentLease && currentLease.status === 'active') {
          this.onRateLimitOrCrash?.(
            repo,
            currentLease,
            `${lease.client} runner exited unexpectedly with code ${code}.`,
          );
        }
      }
      if (code === 0 && !rateLimitHit) {
        const currentLease = this.db.getLease(lease.leaseId);
        if (currentLease && currentLease.status === 'active') {
          this.onCleanExit?.(repo, currentLease, Math.round((Date.now() - startedAtMs) / 1000));
        }
      }
    });

    return {
      launched: true,
      mode: 'managed_subprocess',
      pid: child.pid,
      sessionId: lease.sessionId,
      worktreePath: cwd,
      promptFilePath,
      detail: `Spawned ${lease.client} headless subprocess (PID ${child.pid ?? '?'}).`,
    };
  }
}
