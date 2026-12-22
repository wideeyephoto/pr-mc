export type AgentClientId = 'antigravity' | 'codex' | 'claude' | 'muse' | 'grok' | 'github';

export const ALL_AGENTS: readonly AgentClientId[] = [
  'antigravity',
  'codex',
  'claude',
  'muse',
  'grok',
  'github',
] as const;

export const AGENT_LABELS: Record<AgentClientId, string> = {
  antigravity: 'Antigravity',
  codex: 'Codex',
  claude: 'Claude',
  muse: 'Muse',
  grok: 'Grok',
  github: 'GitHub Agents',
};

export type RoleType = 'pr_mc' | 'migration_owner';

export type LeaseStatus = 'active' | 'draining' | 'retired' | 'revoked' | 'failed_over';

export type WriteMode = 'read_only' | 'live';

export type LaunchExecutionMode = 'headless' | 'interactive' | 'api_only';

export interface RotationPolicy {
  minReleases: number;       // default 10
  maxReleases: number;       // default 40
  baseReleases: number;      // default 25
  fastCycleMinutes: number;  // <= this gets max velocity bonus (default 10)
  slowCycleMinutes: number;  // >= this gets max velocity penalty (default 35)
  fastMergesPerHour: number; // >= this boosts velocity bonus (default 3)
  maxVelocityBonus: number;  // default 15
  maxVelocityPenalty: number;// default 8
  maxFrictionPenalty: number;// default 15
  softAgeHours: number;      // default 6
  hardAgeHours: number;      // default 8
  minSamplesForBonus: number;// default 3
}

export interface MigrationRotationPolicy {
  maxMigrationsPerLease: number; // default 8
  maxAgeHours: number;           // default 24
  requireBookendChecks: boolean; // default true
  unappliedSlaMinutes: number;   // default 120 (2h)
}

export interface FrictionWeights {
  conflict: number;       // default 2.0
  ciRetry: number;        // default 1.5
  parkedBlock: number;    // default 1.5
  failedVerify: number;   // default 3.0
  pointsPerRelease: number;// default 2.0
}

export interface ClientLauncherConfig {
  enabled: boolean;
  binaryPath?: string;
  extraArgs?: string[];
  env?: Record<string, string>;
  executionMode: LaunchExecutionMode;
  model?: string;
  /**
   * Windows only: when a headless runner starts, open a window that shows its live output
   * (a read-only view of the role log; closing it does not stop the agent). Default on.
   */
  liveWindow?: boolean;
  /** Optional Antigravity projectId / GitHub workflow filename */
  targetId?: string;
}

export interface WebhookTarget {
  id: string;
  name: string;
  kind: 'slack' | 'discord' | 'generic';
  url: string;
  enabled: boolean;
  events: ('stall' | 'failover' | 'migration_sla' | 'audit_finding' | 'rotation' | 'switch')[];
}

export interface RepoPresetOptions {
  queueLabel: string;                 // default 'queue'
  blockedLabel: string;               // default 'queue-blocked'
  handoffPrefix: string;              // default 'Handoff packet for the release coordinator'
  migrationHandoffPrefix: string;     // default 'Handoff packet for the migrations owner'
  migrationReceiptPrefix: string;     // default 'Receipt for the migrations owner: production,'
  migrationPathPrefix: string;        // default 'supabase/migrations/'
  productionVerifyPrefix: string;     // default 'Production verification'
  stateBranch: string;                // default 'pr-mc/state'
  releaseBoardIssueNumber?: number;   // e.g. 42
  wakeIssueLabel?: string;            // e.g. 'agent-wake-coordinator'
  claimsBranch?: string;              // e.g. 'agent/task-claims'
  claimsFile?: string;                // e.g. 'TASKS.md'
  autopilotVarName?: string;          // e.g. 'MERGE_QUEUE_ROBOT'
  syncRepoVars: boolean;              // write PR_MC_ACTIVE / PR_MC_LEASE_ID / MIGRATION_OWNER_ACTIVE
  syncReleaseBoardIssue: boolean;
  localMirrorPath?: string;           // optional extra mirror path
  driftCheckCommand?: string;         // optional read-only command returning drift JSON
  estimatedRunnerUsdPerMin: number;   // default 0.008
}

export interface RepoConfig {
  id: string;                         // `${owner}/${name}`
  owner: string;
  name: string;
  defaultBranch: string;              // default 'main'
  writeMode: WriteMode;               // default 'read_only'
  /**
   * Restart a headless agent this many seconds after its run ends cleanly while it still holds the
   * lease (default 60; 0 turns it off). Only in live write mode.
   */
  keepAliveSeconds?: number;
  localRepoPath?: string;             // optional path to local git clone
  worktreeRoot?: string;              // e.g. 'W:/pr-mc-worktrees'
  apiOnlyPrMc: boolean;               // true = skip PR MC local worktree
  separationOfDuties: boolean;        // block same session/vendor holding both roles
  strictVendorSeparation: boolean;    // require distinct vendor (not just distinct session)
  allowedActors: string[];            // allowlisted GitHub logins (collaborators/bots)
  fallbackChain: AgentClientId[];     // ordered failover list
  stallTimeoutMinutes: number;        // default 15
  pollIntervalSeconds: number;        // default 20
  rotationPolicy: RotationPolicy;
  migrationRotationPolicy: MigrationRotationPolicy;
  frictionWeights: FrictionWeights;
  preset: RepoPresetOptions;
  customScripts: Partial<Record<RoleType, Partial<Record<AgentClientId | 'default', string>>>>;
  webhooks: WebhookTarget[];
  /** When enabled, the Migration Owner role is held by an agent PR-MC does not launch (for example a cloud thread). */
  externalMigrationOwner?: ExternalRoleHolder;
  /**
   * When enabled, the PR MC role is held by an agent PR-MC does not launch (for example the
   * operator's own Muse session). PR-MC then never launches, fails over, rotates or hands off
   * the PR MC; the lease id only changes when an operator switches it to a different agent.
   */
  externalPrMc?: ExternalRoleHolder;
  /** Minutes a freshly launched local agent has to check in before it is treated as not running. Default 3. */
  launchGraceMinutes?: number;
  createdAt: string;
  updatedAt: string;
}

export interface ExternalRoleHolder {
  enabled: boolean;
  /** Who holds the role, shown on the dashboard (for example "Claude cloud thread"). */
  label: string;
  setAt?: string;
}

export type LivenessState =
  | 'none'
  | 'starting'
  | 'alive'
  | 'stale'
  | 'never_checked_in'
  | 'never_launched'
  | 'process_exited'
  | 'remote'
  | 'external';

export interface RoleLiveness {
  role: RoleType;
  leaseId?: string;
  client?: AgentClientId;
  state: LivenessState;
  /** True when this state means nobody is actually doing the role's work. */
  notRunning: boolean;
  lastHeartbeatAt?: string;
  lastOutputAt?: string;
  processPid?: number;
  processAlive?: boolean;
  ageMinutes?: number;
  detail: string;
}

export interface ClientPreflightResult {
  client: AgentClientId;
  ok: boolean;
  binaryPath?: string;
  version?: string;
  detail: string;
  checkedAt: string;
}

export interface AppConfig {
  version: number;
  hostId: string;
  hostName: string;
  port: number;
  bindAddress: string;
  worktreeRoot: string;
  dataDir: string;
  tunnelEnabled: boolean;
  tunnelReadOnly: boolean;
  tunnelPinHash?: string;
  tunnelBearerToken?: string;
  desktopToasts: boolean;
  clients: Record<AgentClientId, ClientLauncherConfig>;
  repos: RepoConfig[];
}

export interface RoleLease {
  leaseId: string;
  repoId: string;
  role: RoleType;
  client: AgentClientId;
  status: LeaseStatus;
  generation: number;
  sessionId?: string;          // CLI session id / Antigravity conversationId / GitHub issue #
  processPid?: number;
  worktreePath?: string;
  startedAt: string;
  endedAt?: string;
  lastHeartbeatAt?: string;
  lastActionAt?: string;
  activePrNumber?: number;
  pendingSuccessor?: AgentClientId;
  pendingReason?: string;
  releasesCompleted: number;
  migrationsCompleted: number;
  dynamicTarget: number;
  frictionScore: number;
  quotaWarning: boolean;
  openingBookendAt?: string;
  closingBookendAt?: string;
  lastDriftCount?: number;
  estimatedTokens: number;
  estimatedCostUsd: number;
  handoffSummary?: string;
}

export interface RotationEvaluation {
  leaseId: string;
  releasesCompleted: number;
  baseReleases: number;
  velocityAdjustment: number;
  frictionPenalty: number;
  frictionPoints: number;
  dynamicTarget: number;
  remainingReleases: number;
  medianCycleMinutes: number | null;
  mergesPerHour: number | null;
  ageHours: number;
  softAgeHours: number;
  hardAgeHours: number;
  shouldWarn: boolean;
  shouldRotate: boolean;
  reasons: string[];
  projectedEtaMinutes: number | null;
}

export interface MigrationRotationEvaluation {
  leaseId: string;
  migrationsCompleted: number;
  maxMigrations: number;
  ageHours: number;
  maxAgeHours: number;
  openingBookendRecorded: boolean;
  closingBookendRecorded: boolean;
  shouldRotate: boolean;
  reasons: string[];
}

export interface CanonicalRolesFile {
  schemaVersion: number;
  repo: string;
  generation: number;
  activeHostId: string;
  activeHostName: string;
  hostHeartbeatAt: string;
  updatedAt: string;
  updatedBy: string;
  reason: string;
  separationOfDuties: boolean;
  autopilotAssist: {
    varName?: string;
    enabled: boolean;
  };
  prMc: {
    client: AgentClientId;
    leaseId: string;
    status: LeaseStatus;
    sessionId?: string;
    startedAt: string;
    lastHeartbeatAt?: string;
    releasesCompleted: number;
    dynamicTarget: number;
    pendingSuccessor?: AgentClientId;
    fallbackChain: AgentClientId[];
  } | null;
  migrationOwner: {
    client: AgentClientId;
    leaseId: string;
    status: LeaseStatus;
    sessionId?: string;
    startedAt: string;
    lastHeartbeatAt?: string;
    migrationsCompleted: number;
    openingBookendAt?: string;
    closingBookendAt?: string;
    pendingSuccessor?: AgentClientId;
  } | null;
}

export interface PullRequestSnapshot {
  repoId: string;
  prNumber: number;
  title: string;
  author: string;
  state: 'open' | 'closed' | 'merged';
  isDraft: boolean;
  headRef: string;
  headSha: string;
  baseRef: string;
  mergeable: 'mergeable' | 'conflicting' | 'unknown';
  behindBy: number;
  labels: string[];
  isQueued: boolean;
  queuedAt?: string;
  isBlocked: boolean;
  blockReason?: string;
  hasHandoffPacket: boolean;
  handoffAt?: string;
  hasMigrationFiles: boolean;
  hasMigrationHandoff: boolean;
  migrationDependencies: string[];
  missingMigrationReceipts: string[];
  ciState: 'pending' | 'success' | 'failure' | 'neutral';
  ciElapsedSeconds: number;
  ciRetries: number;
  pushCount: number;
  additions: number;
  deletions: number;
  changedFiles: number;
  createdAt: string;
  updatedAt: string;
  mergedAt?: string;
  mergedBy?: string;
  prodDeployStatus?: 'pending' | 'ready' | 'error' | 'unknown';
  prodVerifiedAt?: string;
}

export interface ReleaseRecord {
  id: string;
  repoId: string;
  leaseId: string;
  client: AgentClientId;
  prNumber: number;
  headSha: string;
  mergedAt: string;
  cycleMinutes: number;
  handoffToQueueMinutes?: number;
  queueWaitMinutes?: number;
  ciRunnerWaitMinutes?: number;
  ciDurationMinutes?: number;
  deployMinutes?: number;
  ciRetries: number;
  hadConflict: boolean;
  wasParked: boolean;
  failedVerification: boolean;
  changedFiles: number;
  linesChanged: number;
  pushCount: number;
  ciMinutesUsed: number;
  estimatedCiCostUsd: number;
  cleanFirstTry: boolean;
}

export interface AuditFinding {
  id: string;
  repoId: string;
  kind:
    | 'missed_ready_pr'
    | 'queue_stalled'
    | 'missing_required_checks'
    | 'missing_migration_receipt'
    | 'unapplied_migration_sla'
    | 'missing_migration_bookend'
    | 'split_brain_attempt'
    | 'coordinator_failover'
    | 'agent_not_running';
  severity: 'info' | 'warning' | 'critical';
  prNumber?: number;
  migrationVersion?: string;
  title: string;
  detail: string;
  status: 'open' | 'resolved';
  detectedAt: string;
  resolvedAt?: string;
}

export interface AgentMessage {
  id: string;
  repoId: string;
  fromAgent: string;
  toRole?: RoleType;
  toClient?: AgentClientId;
  kind: 'handoff_packet' | 'directive' | 'stand_down' | 'wake' | 'note' | 'quota_alert';
  subject: string;
  body: string;
  prNumber?: number;
  readAt?: string;
  createdAt: string;
}

export interface MigrationRecord {
  repoId: string;
  version: string;
  filename: string;
  prNumber?: number;
  mergedAt?: string;
  stagingAppliedAt?: string;
  prodAppliedAt?: string;
  prodReceiptUrl?: string;
  status: 'pending_merge' | 'merged_unapplied' | 'staging_only' | 'applied_prod' | 'excluded';
  updatedAt: string;
}

export interface TaskClaimItem {
  id: string;
  owner: string;
  task: string;
  scopes: string[];
  pr: string;
  updated: string;
}
