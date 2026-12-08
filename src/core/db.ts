import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AgentClientId,
  AgentMessage,
  AuditFinding,
  MigrationRecord,
  PullRequestSnapshot,
  ReleaseRecord,
  RoleLease,
  RoleType,
  TaskClaimItem,
} from './types.js';

export interface CiJobRunRecord {
  id: string;
  repoId: string;
  prNumber: number;
  headSha: string;
  jobName: string;
  conclusion: 'success' | 'failure' | 'cancelled' | 'timed_out' | 'skipped' | 'neutral';
  queueWaitSeconds: number;
  durationSeconds: number;
  attempt: number;
  completedAt: string;
}

export interface AuditEventRecord {
  id: string;
  repoId: string;
  kind: string;
  actor: string;
  summary: string;
  metadataJson: string;
  createdAt: string;
}

export interface AgentPresenceRecord {
  key: string;
  repoId: string;
  agentId: string;
  client: AgentClientId;
  role: string;
  leaseId?: string;
  activePrNumber?: number;
  status: string;
  lastSeenAt: string;
}

export interface RepoRuntimeState {
  repoId: string;
  mainSha?: string;
  stateBranchSha?: string;
  autopilotEnabled: boolean;
  lastSyncAt?: string;
  lastSyncError?: string;
  lastBackfillAt?: string;
  rateLimitRemaining?: number;
  rateLimitLimit?: number;
  rateLimitResetAt?: string;
  activeHostId?: string;
  activeHostName?: string;
  hostHeartbeatAt?: string;
  generation: number;
  claims: TaskClaimItem[];
}

export class TelemetryDatabase {
  public readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS repo_runtime (
        repo_id TEXT PRIMARY KEY,
        main_sha TEXT,
        state_branch_sha TEXT,
        autopilot_enabled INTEGER NOT NULL DEFAULT 0,
        last_sync_at TEXT,
        last_sync_error TEXT,
        last_backfill_at TEXT,
        rate_limit_remaining INTEGER,
        rate_limit_limit INTEGER,
        rate_limit_reset_at TEXT,
        active_host_id TEXT,
        active_host_name TEXT,
        host_heartbeat_at TEXT,
        generation INTEGER NOT NULL DEFAULT 0,
        claims_json TEXT NOT NULL DEFAULT '[]'
      );

      CREATE TABLE IF NOT EXISTS leases (
        lease_id TEXT PRIMARY KEY,
        repo_id TEXT NOT NULL,
        role TEXT NOT NULL,
        client TEXT NOT NULL,
        status TEXT NOT NULL,
        generation INTEGER NOT NULL,
        session_id TEXT,
        process_pid INTEGER,
        worktree_path TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        last_heartbeat_at TEXT,
        last_action_at TEXT,
        active_pr_number INTEGER,
        pending_successor TEXT,
        pending_reason TEXT,
        releases_completed INTEGER NOT NULL DEFAULT 0,
        migrations_completed INTEGER NOT NULL DEFAULT 0,
        dynamic_target INTEGER NOT NULL DEFAULT 25,
        friction_score REAL NOT NULL DEFAULT 0,
        quota_warning INTEGER NOT NULL DEFAULT 0,
        opening_bookend_at TEXT,
        closing_bookend_at TEXT,
        last_drift_count INTEGER,
        estimated_tokens INTEGER NOT NULL DEFAULT 0,
        estimated_cost_usd REAL NOT NULL DEFAULT 0,
        handoff_summary TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_leases_repo_role_status ON leases(repo_id, role, status);

      CREATE TABLE IF NOT EXISTS releases (
        id TEXT PRIMARY KEY,
        repo_id TEXT NOT NULL,
        lease_id TEXT NOT NULL,
        client TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        head_sha TEXT NOT NULL,
        merged_at TEXT NOT NULL,
        cycle_minutes REAL NOT NULL,
        handoff_to_queue_minutes REAL,
        queue_wait_minutes REAL,
        ci_runner_wait_minutes REAL,
        ci_duration_minutes REAL,
        deploy_minutes REAL,
        ci_retries INTEGER NOT NULL DEFAULT 0,
        had_conflict INTEGER NOT NULL DEFAULT 0,
        was_parked INTEGER NOT NULL DEFAULT 0,
        failed_verification INTEGER NOT NULL DEFAULT 0,
        changed_files INTEGER NOT NULL DEFAULT 0,
        lines_changed INTEGER NOT NULL DEFAULT 0,
        push_count INTEGER NOT NULL DEFAULT 1,
        ci_minutes_used REAL NOT NULL DEFAULT 0,
        estimated_ci_cost_usd REAL NOT NULL DEFAULT 0,
        clean_first_try INTEGER NOT NULL DEFAULT 1
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_releases_repo_pr ON releases(repo_id, pr_number);
      CREATE INDEX IF NOT EXISTS idx_releases_lease ON releases(lease_id);
      CREATE INDEX IF NOT EXISTS idx_releases_merged ON releases(repo_id, merged_at);

      CREATE TABLE IF NOT EXISTS pr_snapshots (
        repo_id TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        state TEXT NOT NULL,
        is_queued INTEGER NOT NULL DEFAULT 0,
        is_blocked INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (repo_id, pr_number)
      );
      CREATE INDEX IF NOT EXISTS idx_pr_snapshots_repo_state ON pr_snapshots(repo_id, state);

      CREATE TABLE IF NOT EXISTS ci_job_runs (
        id TEXT PRIMARY KEY,
        repo_id TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        head_sha TEXT NOT NULL,
        job_name TEXT NOT NULL,
        conclusion TEXT NOT NULL,
        queue_wait_seconds REAL NOT NULL DEFAULT 0,
        duration_seconds REAL NOT NULL DEFAULT 0,
        attempt INTEGER NOT NULL DEFAULT 1,
        completed_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ci_job_runs_repo_completed ON ci_job_runs(repo_id, completed_at);

      CREATE TABLE IF NOT EXISTS migrations (
        repo_id TEXT NOT NULL,
        version TEXT NOT NULL,
        filename TEXT NOT NULL,
        pr_number INTEGER,
        merged_at TEXT,
        staging_applied_at TEXT,
        prod_applied_at TEXT,
        prod_receipt_url TEXT,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (repo_id, version)
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        repo_id TEXT NOT NULL,
        from_agent TEXT NOT NULL,
        to_role TEXT,
        to_client TEXT,
        kind TEXT NOT NULL,
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        pr_number INTEGER,
        read_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_repo_created ON messages(repo_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS audit_findings (
        id TEXT PRIMARY KEY,
        repo_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        severity TEXT NOT NULL,
        pr_number INTEGER,
        migration_version TEXT,
        title TEXT NOT NULL,
        detail TEXT NOT NULL,
        status TEXT NOT NULL,
        detected_at TEXT NOT NULL,
        resolved_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_audit_findings_repo_status ON audit_findings(repo_id, status);

      CREATE TABLE IF NOT EXISTS audit_events (
        id TEXT PRIMARY KEY,
        repo_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        actor TEXT NOT NULL,
        summary TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_events_repo_created ON audit_events(repo_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS agent_presence (
        key TEXT PRIMARY KEY,
        repo_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        client TEXT NOT NULL,
        role TEXT NOT NULL,
        lease_id TEXT,
        active_pr_number INTEGER,
        status TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_presence_repo ON agent_presence(repo_id, last_seen_at DESC);
    `);
  }

  public close(): void {
    this.db.close();
  }

  // ---- Repo Runtime ----
  public getRepoRuntime(repoId: string): RepoRuntimeState {
    const row = this.db
      .prepare('SELECT * FROM repo_runtime WHERE repo_id = ?')
      .get(repoId) as Record<string, unknown> | undefined;
    if (!row) {
      return {
        repoId,
        autopilotEnabled: false,
        generation: 0,
        claims: [],
      };
    }
    return {
      repoId: String(row.repo_id),
      mainSha: (row.main_sha as string | null) ?? undefined,
      stateBranchSha: (row.state_branch_sha as string | null) ?? undefined,
      autopilotEnabled: Boolean(row.autopilot_enabled),
      lastSyncAt: (row.last_sync_at as string | null) ?? undefined,
      lastSyncError: (row.last_sync_error as string | null) ?? undefined,
      lastBackfillAt: (row.last_backfill_at as string | null) ?? undefined,
      rateLimitRemaining: (row.rate_limit_remaining as number | null) ?? undefined,
      rateLimitLimit: (row.rate_limit_limit as number | null) ?? undefined,
      rateLimitResetAt: (row.rate_limit_reset_at as string | null) ?? undefined,
      activeHostId: (row.active_host_id as string | null) ?? undefined,
      activeHostName: (row.active_host_name as string | null) ?? undefined,
      hostHeartbeatAt: (row.host_heartbeat_at as string | null) ?? undefined,
      generation: Number(row.generation ?? 0),
      claims: JSON.parse(String(row.claims_json || '[]')) as TaskClaimItem[],
    };
  }

  public upsertRepoRuntime(state: RepoRuntimeState): void {
    this.db
      .prepare(`
        INSERT INTO repo_runtime (
          repo_id, main_sha, state_branch_sha, autopilot_enabled, last_sync_at, last_sync_error,
          last_backfill_at, rate_limit_remaining, rate_limit_limit, rate_limit_reset_at,
          active_host_id, active_host_name, host_heartbeat_at, generation, claims_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(repo_id) DO UPDATE SET
          main_sha = excluded.main_sha,
          state_branch_sha = excluded.state_branch_sha,
          autopilot_enabled = excluded.autopilot_enabled,
          last_sync_at = excluded.last_sync_at,
          last_sync_error = excluded.last_sync_error,
          last_backfill_at = excluded.last_backfill_at,
          rate_limit_remaining = excluded.rate_limit_remaining,
          rate_limit_limit = excluded.rate_limit_limit,
          rate_limit_reset_at = excluded.rate_limit_reset_at,
          active_host_id = excluded.active_host_id,
          active_host_name = excluded.active_host_name,
          host_heartbeat_at = excluded.host_heartbeat_at,
          generation = excluded.generation,
          claims_json = excluded.claims_json
      `)
      .run(
        state.repoId,
        state.mainSha ?? null,
        state.stateBranchSha ?? null,
        state.autopilotEnabled ? 1 : 0,
        state.lastSyncAt ?? null,
        state.lastSyncError ?? null,
        state.lastBackfillAt ?? null,
        state.rateLimitRemaining ?? null,
        state.rateLimitLimit ?? null,
        state.rateLimitResetAt ?? null,
        state.activeHostId ?? null,
        state.activeHostName ?? null,
        state.hostHeartbeatAt ?? null,
        state.generation,
        JSON.stringify(state.claims ?? []),
      );
  }

  // ---- Leases ----
  private mapLease(row: Record<string, unknown>): RoleLease {
    return {
      leaseId: String(row.lease_id),
      repoId: String(row.repo_id),
      role: row.role as RoleType,
      client: row.client as AgentClientId,
      status: row.status as RoleLease['status'],
      generation: Number(row.generation),
      sessionId: (row.session_id as string | null) ?? undefined,
      processPid: (row.process_pid as number | null) ?? undefined,
      worktreePath: (row.worktree_path as string | null) ?? undefined,
      startedAt: String(row.started_at),
      endedAt: (row.ended_at as string | null) ?? undefined,
      lastHeartbeatAt: (row.last_heartbeat_at as string | null) ?? undefined,
      lastActionAt: (row.last_action_at as string | null) ?? undefined,
      activePrNumber: (row.active_pr_number as number | null) ?? undefined,
      pendingSuccessor: (row.pending_successor as AgentClientId | null) ?? undefined,
      pendingReason: (row.pending_reason as string | null) ?? undefined,
      releasesCompleted: Number(row.releases_completed ?? 0),
      migrationsCompleted: Number(row.migrations_completed ?? 0),
      dynamicTarget: Number(row.dynamic_target ?? 25),
      frictionScore: Number(row.friction_score ?? 0),
      quotaWarning: Boolean(row.quota_warning),
      openingBookendAt: (row.opening_bookend_at as string | null) ?? undefined,
      closingBookendAt: (row.closing_bookend_at as string | null) ?? undefined,
      lastDriftCount: (row.last_drift_count as number | null) ?? undefined,
      estimatedTokens: Number(row.estimated_tokens ?? 0),
      estimatedCostUsd: Number(row.estimated_cost_usd ?? 0),
      handoffSummary: (row.handoff_summary as string | null) ?? undefined,
    };
  }

  public upsertLease(lease: RoleLease): void {
    this.db
      .prepare(`
        INSERT INTO leases (
          lease_id, repo_id, role, client, status, generation, session_id, process_pid, worktree_path,
          started_at, ended_at, last_heartbeat_at, last_action_at, active_pr_number, pending_successor,
          pending_reason, releases_completed, migrations_completed, dynamic_target, friction_score,
          quota_warning, opening_bookend_at, closing_bookend_at, last_drift_count,
          estimated_tokens, estimated_cost_usd, handoff_summary
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(lease_id) DO UPDATE SET
          status = excluded.status,
          generation = excluded.generation,
          session_id = excluded.session_id,
          process_pid = excluded.process_pid,
          worktree_path = excluded.worktree_path,
          ended_at = excluded.ended_at,
          last_heartbeat_at = excluded.last_heartbeat_at,
          last_action_at = excluded.last_action_at,
          active_pr_number = excluded.active_pr_number,
          pending_successor = excluded.pending_successor,
          pending_reason = excluded.pending_reason,
          releases_completed = excluded.releases_completed,
          migrations_completed = excluded.migrations_completed,
          dynamic_target = excluded.dynamic_target,
          friction_score = excluded.friction_score,
          quota_warning = excluded.quota_warning,
          opening_bookend_at = excluded.opening_bookend_at,
          closing_bookend_at = excluded.closing_bookend_at,
          last_drift_count = excluded.last_drift_count,
          estimated_tokens = excluded.estimated_tokens,
          estimated_cost_usd = excluded.estimated_cost_usd,
          handoff_summary = excluded.handoff_summary
      `)
      .run(
        lease.leaseId,
        lease.repoId,
        lease.role,
        lease.client,
        lease.status,
        lease.generation,
        lease.sessionId ?? null,
        lease.processPid ?? null,
        lease.worktreePath ?? null,
        lease.startedAt,
        lease.endedAt ?? null,
        lease.lastHeartbeatAt ?? null,
        lease.lastActionAt ?? null,
        lease.activePrNumber ?? null,
        lease.pendingSuccessor ?? null,
        lease.pendingReason ?? null,
        lease.releasesCompleted,
        lease.migrationsCompleted,
        lease.dynamicTarget,
        lease.frictionScore,
        lease.quotaWarning ? 1 : 0,
        lease.openingBookendAt ?? null,
        lease.closingBookendAt ?? null,
        lease.lastDriftCount ?? null,
        lease.estimatedTokens,
        lease.estimatedCostUsd,
        lease.handoffSummary ?? null,
      );
  }

  public getLease(leaseId: string): RoleLease | null {
    const row = this.db
      .prepare('SELECT * FROM leases WHERE lease_id = ?')
      .get(leaseId) as Record<string, unknown> | undefined;
    return row ? this.mapLease(row) : null;
  }

  public getCurrentLease(repoId: string, role: RoleType): RoleLease | null {
    const row = this.db
      .prepare(
        `SELECT * FROM leases
         WHERE repo_id = ? AND role = ? AND status IN ('active', 'draining')
         ORDER BY generation DESC, started_at DESC LIMIT 1`,
      )
      .get(repoId, role) as Record<string, unknown> | undefined;
    return row ? this.mapLease(row) : null;
  }

  public listLeases(repoId: string, role?: RoleType, limit = 100): RoleLease[] {
    const rows = (role
      ? this.db
          .prepare('SELECT * FROM leases WHERE repo_id = ? AND role = ? ORDER BY started_at DESC LIMIT ?')
          .all(repoId, role, limit)
      : this.db
          .prepare('SELECT * FROM leases WHERE repo_id = ? ORDER BY started_at DESC LIMIT ?')
          .all(repoId, limit)) as Record<string, unknown>[];
    return rows.map((r) => this.mapLease(r));
  }

  // ---- Releases ----
  private mapRelease(row: Record<string, unknown>): ReleaseRecord {
    return {
      id: String(row.id),
      repoId: String(row.repo_id),
      leaseId: String(row.lease_id),
      client: row.client as AgentClientId,
      prNumber: Number(row.pr_number),
      headSha: String(row.head_sha),
      mergedAt: String(row.merged_at),
      cycleMinutes: Number(row.cycle_minutes),
      handoffToQueueMinutes: (row.handoff_to_queue_minutes as number | null) ?? undefined,
      queueWaitMinutes: (row.queue_wait_minutes as number | null) ?? undefined,
      ciRunnerWaitMinutes: (row.ci_runner_wait_minutes as number | null) ?? undefined,
      ciDurationMinutes: (row.ci_duration_minutes as number | null) ?? undefined,
      deployMinutes: (row.deploy_minutes as number | null) ?? undefined,
      ciRetries: Number(row.ci_retries ?? 0),
      hadConflict: Boolean(row.had_conflict),
      wasParked: Boolean(row.was_parked),
      failedVerification: Boolean(row.failed_verification),
      changedFiles: Number(row.changed_files ?? 0),
      linesChanged: Number(row.lines_changed ?? 0),
      pushCount: Number(row.push_count ?? 1),
      ciMinutesUsed: Number(row.ci_minutes_used ?? 0),
      estimatedCiCostUsd: Number(row.estimated_ci_cost_usd ?? 0),
      cleanFirstTry: Boolean(row.clean_first_try),
    };
  }

  public upsertRelease(record: ReleaseRecord): void {
    this.db
      .prepare(`
        INSERT INTO releases (
          id, repo_id, lease_id, client, pr_number, head_sha, merged_at, cycle_minutes,
          handoff_to_queue_minutes, queue_wait_minutes, ci_runner_wait_minutes,
          ci_duration_minutes, deploy_minutes, ci_retries, had_conflict, was_parked,
          failed_verification, changed_files, lines_changed, push_count,
          ci_minutes_used, estimated_ci_cost_usd, clean_first_try
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(repo_id, pr_number) DO UPDATE SET
          lease_id = CASE WHEN excluded.lease_id != 'historical-backfill' THEN excluded.lease_id ELSE releases.lease_id END,
          client = CASE WHEN excluded.lease_id != 'historical-backfill' THEN excluded.client ELSE releases.client END,
          head_sha = excluded.head_sha,
          merged_at = excluded.merged_at,
          cycle_minutes = excluded.cycle_minutes,
          handoff_to_queue_minutes = COALESCE(excluded.handoff_to_queue_minutes, releases.handoff_to_queue_minutes),
          queue_wait_minutes = COALESCE(excluded.queue_wait_minutes, releases.queue_wait_minutes),
          ci_runner_wait_minutes = COALESCE(excluded.ci_runner_wait_minutes, releases.ci_runner_wait_minutes),
          ci_duration_minutes = COALESCE(excluded.ci_duration_minutes, releases.ci_duration_minutes),
          deploy_minutes = COALESCE(excluded.deploy_minutes, releases.deploy_minutes),
          ci_retries = MAX(releases.ci_retries, excluded.ci_retries),
          had_conflict = MAX(releases.had_conflict, excluded.had_conflict),
          was_parked = MAX(releases.was_parked, excluded.was_parked),
          failed_verification = MAX(releases.failed_verification, excluded.failed_verification),
          changed_files = excluded.changed_files,
          lines_changed = excluded.lines_changed,
          push_count = excluded.push_count,
          ci_minutes_used = MAX(releases.ci_minutes_used, excluded.ci_minutes_used),
          estimated_ci_cost_usd = MAX(releases.estimated_ci_cost_usd, excluded.estimated_ci_cost_usd),
          clean_first_try = excluded.clean_first_try
      `)
      .run(
        record.id,
        record.repoId,
        record.leaseId,
        record.client,
        record.prNumber,
        record.headSha,
        record.mergedAt,
        record.cycleMinutes,
        record.handoffToQueueMinutes ?? null,
        record.queueWaitMinutes ?? null,
        record.ciRunnerWaitMinutes ?? null,
        record.ciDurationMinutes ?? null,
        record.deployMinutes ?? null,
        record.ciRetries,
        record.hadConflict ? 1 : 0,
        record.wasParked ? 1 : 0,
        record.failedVerification ? 1 : 0,
        record.changedFiles,
        record.linesChanged,
        record.pushCount,
        record.ciMinutesUsed,
        record.estimatedCiCostUsd,
        record.cleanFirstTry ? 1 : 0,
      );
  }

  public listReleasesByLease(leaseId: string): ReleaseRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM releases WHERE lease_id = ? ORDER BY merged_at ASC')
      .all(leaseId) as Record<string, unknown>[];
    return rows.map((r) => this.mapRelease(r));
  }

  public listReleases(repoId: string, sinceIso?: string, limit = 1000): ReleaseRecord[] {
    const rows = (sinceIso
      ? this.db
          .prepare('SELECT * FROM releases WHERE repo_id = ? AND merged_at >= ? ORDER BY merged_at DESC LIMIT ?')
          .all(repoId, sinceIso, limit)
      : this.db
          .prepare('SELECT * FROM releases WHERE repo_id = ? ORDER BY merged_at DESC LIMIT ?')
          .all(repoId, limit)) as Record<string, unknown>[];
    return rows.map((r) => this.mapRelease(r));
  }

  // ---- PR Snapshots ----
  public replaceOpenPrSnapshots(repoId: string, openPrs: PullRequestSnapshot[]): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`DELETE FROM pr_snapshots WHERE repo_id = ? AND state = 'open'`).run(repoId);
      const stmt = this.db.prepare(`
        INSERT INTO pr_snapshots (repo_id, pr_number, payload_json, state, is_queued, is_blocked, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(repo_id, pr_number) DO UPDATE SET
          payload_json = excluded.payload_json,
          state = excluded.state,
          is_queued = excluded.is_queued,
          is_blocked = excluded.is_blocked,
          updated_at = excluded.updated_at
      `);
      for (const pr of openPrs) {
        stmt.run(
          repoId,
          pr.prNumber,
          JSON.stringify(pr),
          pr.state,
          pr.isQueued ? 1 : 0,
          pr.isBlocked ? 1 : 0,
          pr.updatedAt,
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public listPrSnapshots(repoId: string, state: 'open' | 'all' = 'open'): PullRequestSnapshot[] {
    const rows = (state === 'open'
      ? this.db
          .prepare(`SELECT payload_json FROM pr_snapshots WHERE repo_id = ? AND state = 'open' ORDER BY pr_number ASC`)
          .all(repoId)
      : this.db
          .prepare(`SELECT payload_json FROM pr_snapshots WHERE repo_id = ? ORDER BY updated_at DESC LIMIT 200`)
          .all(repoId)) as { payload_json: string }[];
    return rows.map((r) => JSON.parse(r.payload_json) as PullRequestSnapshot);
  }

  // ---- CI Job Runs ----
  public upsertCiJobRun(run: CiJobRunRecord): void {
    this.db
      .prepare(`
        INSERT INTO ci_job_runs (
          id, repo_id, pr_number, head_sha, job_name, conclusion,
          queue_wait_seconds, duration_seconds, attempt, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          conclusion = excluded.conclusion,
          queue_wait_seconds = excluded.queue_wait_seconds,
          duration_seconds = excluded.duration_seconds,
          attempt = excluded.attempt,
          completed_at = excluded.completed_at
      `)
      .run(
        run.id,
        run.repoId,
        run.prNumber,
        run.headSha,
        run.jobName,
        run.conclusion,
        run.queueWaitSeconds,
        run.durationSeconds,
        run.attempt,
        run.completedAt,
      );
  }

  public listCiJobRuns(repoId: string, sinceIso?: string, limit = 2000): CiJobRunRecord[] {
    const rows = (sinceIso
      ? this.db
          .prepare('SELECT * FROM ci_job_runs WHERE repo_id = ? AND completed_at >= ? ORDER BY completed_at DESC LIMIT ?')
          .all(repoId, sinceIso, limit)
      : this.db
          .prepare('SELECT * FROM ci_job_runs WHERE repo_id = ? ORDER BY completed_at DESC LIMIT ?')
          .all(repoId, limit)) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: String(row.id),
      repoId: String(row.repo_id),
      prNumber: Number(row.pr_number),
      headSha: String(row.head_sha),
      jobName: String(row.job_name),
      conclusion: row.conclusion as CiJobRunRecord['conclusion'],
      queueWaitSeconds: Number(row.queue_wait_seconds ?? 0),
      durationSeconds: Number(row.duration_seconds ?? 0),
      attempt: Number(row.attempt ?? 1),
      completedAt: String(row.completed_at),
    }));
  }

  // ---- Migrations ----
  public upsertMigration(record: MigrationRecord): void {
    this.db
      .prepare(`
        INSERT INTO migrations (
          repo_id, version, filename, pr_number, merged_at, staging_applied_at,
          prod_applied_at, prod_receipt_url, status, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(repo_id, version) DO UPDATE SET
          filename = excluded.filename,
          pr_number = COALESCE(excluded.pr_number, migrations.pr_number),
          merged_at = COALESCE(excluded.merged_at, migrations.merged_at),
          staging_applied_at = COALESCE(excluded.staging_applied_at, migrations.staging_applied_at),
          prod_applied_at = COALESCE(excluded.prod_applied_at, migrations.prod_applied_at),
          prod_receipt_url = COALESCE(excluded.prod_receipt_url, migrations.prod_receipt_url),
          status = excluded.status,
          updated_at = excluded.updated_at
      `)
      .run(
        record.repoId,
        record.version,
        record.filename,
        record.prNumber ?? null,
        record.mergedAt ?? null,
        record.stagingAppliedAt ?? null,
        record.prodAppliedAt ?? null,
        record.prodReceiptUrl ?? null,
        record.status,
        record.updatedAt,
      );
  }

  public listMigrations(repoId: string, limit = 200): MigrationRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM migrations WHERE repo_id = ? ORDER BY version DESC LIMIT ?')
      .all(repoId, limit) as Record<string, unknown>[];
    return rows.map((row) => ({
      repoId: String(row.repo_id),
      version: String(row.version),
      filename: String(row.filename),
      prNumber: (row.pr_number as number | null) ?? undefined,
      mergedAt: (row.merged_at as string | null) ?? undefined,
      stagingAppliedAt: (row.staging_applied_at as string | null) ?? undefined,
      prodAppliedAt: (row.prod_applied_at as string | null) ?? undefined,
      prodReceiptUrl: (row.prod_receipt_url as string | null) ?? undefined,
      status: row.status as MigrationRecord['status'],
      updatedAt: String(row.updated_at),
    }));
  }

  // ---- Messages ----
  public insertMessage(msg: AgentMessage): void {
    this.db
      .prepare(`
        INSERT INTO messages (
          id, repo_id, from_agent, to_role, to_client, kind, subject, body, pr_number, read_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        msg.id,
        msg.repoId,
        msg.fromAgent,
        msg.toRole ?? null,
        msg.toClient ?? null,
        msg.kind,
        msg.subject,
        msg.body,
        msg.prNumber ?? null,
        msg.readAt ?? null,
        msg.createdAt,
      );
  }

  public listMessages(
    repoId: string,
    filter: { toRole?: RoleType; toClient?: AgentClientId; unreadOnly?: boolean; limit?: number } = {},
  ): AgentMessage[] {
    const clauses = ['repo_id = ?'];
    const params: (string | number)[] = [repoId];
    if (filter.toRole) {
      clauses.push('(to_role = ? OR to_role IS NULL)');
      params.push(filter.toRole);
    }
    if (filter.toClient) {
      clauses.push('(to_client = ? OR to_client IS NULL)');
      params.push(filter.toClient);
    }
    if (filter.unreadOnly) {
      clauses.push('read_at IS NULL');
    }
    params.push(filter.limit ?? 100);
    const rows = this.db
      .prepare(`SELECT * FROM messages WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT ?`)
      .all(...params) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: String(row.id),
      repoId: String(row.repo_id),
      fromAgent: String(row.from_agent),
      toRole: (row.to_role as RoleType | null) ?? undefined,
      toClient: (row.to_client as AgentClientId | null) ?? undefined,
      kind: row.kind as AgentMessage['kind'],
      subject: String(row.subject),
      body: String(row.body),
      prNumber: (row.pr_number as number | null) ?? undefined,
      readAt: (row.read_at as string | null) ?? undefined,
      createdAt: String(row.created_at),
    }));
  }

  public markMessagesRead(ids: string[], readAt = new Date().toISOString()): void {
    if (ids.length === 0) return;
    const stmt = this.db.prepare('UPDATE messages SET read_at = ? WHERE id = ? AND read_at IS NULL');
    for (const id of ids) stmt.run(readAt, id);
  }

  // ---- Audit Findings ----
  public upsertAuditFinding(finding: AuditFinding): void {
    this.db
      .prepare(`
        INSERT INTO audit_findings (
          id, repo_id, kind, severity, pr_number, migration_version, title, detail, status, detected_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          severity = excluded.severity,
          title = excluded.title,
          detail = excluded.detail,
          status = excluded.status,
          resolved_at = excluded.resolved_at
      `)
      .run(
        finding.id,
        finding.repoId,
        finding.kind,
        finding.severity,
        finding.prNumber ?? null,
        finding.migrationVersion ?? null,
        finding.title,
        finding.detail,
        finding.status,
        finding.detectedAt,
        finding.resolvedAt ?? null,
      );
  }

  public listAuditFindings(repoId: string, status: 'open' | 'all' = 'all', limit = 200): AuditFinding[] {
    const rows = (status === 'open'
      ? this.db
          .prepare(`SELECT * FROM audit_findings WHERE repo_id = ? AND status = 'open' ORDER BY detected_at DESC LIMIT ?`)
          .all(repoId, limit)
      : this.db
          .prepare('SELECT * FROM audit_findings WHERE repo_id = ? ORDER BY detected_at DESC LIMIT ?')
          .all(repoId, limit)) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: String(row.id),
      repoId: String(row.repo_id),
      kind: row.kind as AuditFinding['kind'],
      severity: row.severity as AuditFinding['severity'],
      prNumber: (row.pr_number as number | null) ?? undefined,
      migrationVersion: (row.migration_version as string | null) ?? undefined,
      title: String(row.title),
      detail: String(row.detail),
      status: row.status as AuditFinding['status'],
      detectedAt: String(row.detected_at),
      resolvedAt: (row.resolved_at as string | null) ?? undefined,
    }));
  }

  // ---- Audit Events ----
  public recordAuditEvent(
    repoId: string,
    kind: string,
    actor: string,
    summary: string,
    metadata: Record<string, unknown> = {},
  ): AuditEventRecord {
    const event: AuditEventRecord = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      repoId,
      kind,
      actor,
      summary,
      metadataJson: JSON.stringify(metadata),
      createdAt: new Date().toISOString(),
    };
    this.db
      .prepare(`
        INSERT INTO audit_events (id, repo_id, kind, actor, summary, metadata_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(event.id, event.repoId, event.kind, event.actor, event.summary, event.metadataJson, event.createdAt);
    return event;
  }

  public listAuditEvents(repoId: string, limit = 200): AuditEventRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM audit_events WHERE repo_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(repoId, limit) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: String(row.id),
      repoId: String(row.repo_id),
      kind: String(row.kind),
      actor: String(row.actor),
      summary: String(row.summary),
      metadataJson: String(row.metadata_json),
      createdAt: String(row.created_at),
    }));
  }

  // ---- Agent Presence ----
  public upsertAgentPresence(presence: AgentPresenceRecord): void {
    this.db
      .prepare(`
        INSERT INTO agent_presence (key, repo_id, agent_id, client, role, lease_id, active_pr_number, status, last_seen_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          client = excluded.client,
          role = excluded.role,
          lease_id = excluded.lease_id,
          active_pr_number = excluded.active_pr_number,
          status = excluded.status,
          last_seen_at = excluded.last_seen_at
      `)
      .run(
        presence.key,
        presence.repoId,
        presence.agentId,
        presence.client,
        presence.role,
        presence.leaseId ?? null,
        presence.activePrNumber ?? null,
        presence.status,
        presence.lastSeenAt,
      );
  }

  public listAgentPresence(repoId: string): AgentPresenceRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM agent_presence WHERE repo_id = ? ORDER BY last_seen_at DESC LIMIT 50')
      .all(repoId) as Record<string, unknown>[];
    return rows.map((row) => ({
      key: String(row.key),
      repoId: String(row.repo_id),
      agentId: String(row.agent_id),
      client: row.client as AgentClientId,
      role: String(row.role),
      leaseId: (row.lease_id as string | null) ?? undefined,
      activePrNumber: (row.active_pr_number as number | null) ?? undefined,
      status: String(row.status),
      lastSeenAt: String(row.last_seen_at),
    }));
  }
}
