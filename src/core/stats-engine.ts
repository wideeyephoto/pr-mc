import type { TelemetryDatabase } from './db.js';
import { evaluateMigrationRotation, evaluatePrMcRotation } from './rotation-engine.js';
import type {
  AgentClientId,
  AuditFinding,
  MigrationRecord,
  MigrationRotationEvaluation,
  PullRequestSnapshot,
  ReleaseRecord,
  RepoConfig,
  RoleLease,
  RotationEvaluation,
  TaskClaimItem,
} from './types.js';
import { ALL_AGENTS } from './types.js';

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(1));
}

function avg(values: number[]): number | null {
  if (values.length === 0) return null;
  return Number((values.reduce((a, b) => a + b, 0) / values.length).toFixed(1));
}

export interface AgentLeaderboardRow {
  client: AgentClientId;
  merges: number;
  leasesCount: number;
  avgReleasesPerLease: number;
  avgCycleMinutes: number | null;
  cleanMergePct: number | null;
  conflictsResolved: number;
  gracefulHandoffs: number;
  forcedCutovers: number;
  failovers: number;
  estimatedTokens: number;
  estimatedCostUsd: number;
  activeHours: number;
}

export interface FlakyCheckRow {
  jobName: string;
  totalRuns: number;
  failures: number;
  failureRatePct: number;
  retries: number;
  p50Seconds: number | null;
  p90Seconds: number | null;
  avgQueueWaitSeconds: number | null;
}

export interface StageTimingRow {
  stage: string;
  p50Minutes: number | null;
  p90Minutes: number | null;
  samples: number;
}

export interface ThroughputBucket {
  label: string;
  merges: number;
  cleanMerges: number;
  conflicts: number;
  ciMinutes: number;
}

export interface RepoFullStats {
  repoId: string;
  generatedAt: string;
  window: '24h' | '7d' | '30d' | 'all';
  runtime: {
    mainSha?: string;
    stateBranchSha?: string;
    autopilotEnabled: boolean;
    lastSyncAt?: string;
    lastSyncError?: string;
    lastBackfillAt?: string;
    rateLimitRemaining?: number;
    rateLimitLimit?: number;
    rateLimitResetAt?: string;
    generation: number;
    writeMode: RepoConfig['writeMode'];
  };
  roles: {
    prMc: RoleLease | null;
    prMcRotation: RotationEvaluation | null;
    migrationOwner: RoleLease | null;
    migrationRotation: MigrationRotationEvaluation | null;
  };
  queue: {
    openTotal: number;
    queuedCount: number;
    blockedCount: number;
    draftCount: number;
    conflictingCount: number;
    readyWithHandoffCount: number;
    frontPr: PullRequestSnapshot | null;
    queuedPrs: PullRequestSnapshot[];
    blockedPrs: PullRequestSnapshot[];
    otherOpenPrs: PullRequestSnapshot[];
  };
  throughput: {
    mergesLast1h: number;
    mergesLast24h: number;
    mergesLast7d: number;
    mergesLast30d: number;
    mergesInWindow: number;
    mergesPerHour24h: number;
    cleanFirstTryPct: number | null;
    conflictRatePct: number | null;
    ciRetryRatePct: number | null;
    avgPushesPerPr: number | null;
    avgFilesPerPr: number | null;
    buckets: ThroughputBucket[];
  };
  stageTimings: {
    stages: StageTimingRow[];
    bottleneckStage: string | null;
  };
  costAndResources: {
    totalCiMinutesInWindow: number;
    avgCiMinutesPerPr: number | null;
    estimatedCiCostUsdInWindow: number;
    agentTokensInWindow: number;
    agentCostUsdInWindow: number;
  };
  leaderboard: AgentLeaderboardRow[];
  flakyRadar: FlakyCheckRow[];
  migrations: {
    totalTracked: number;
    mergedUnappliedCount: number;
    stagingOnlyCount: number;
    appliedProdCount: number;
    oldestUnappliedMinutes: number | null;
    slaBreachCount: number;
    blockedAppPrsCount: number;
    openingBookendAt?: string;
    closingBookendAt?: string;
    lastDriftCount?: number;
    items: MigrationRecord[];
  };
  auditor: {
    openCount: number;
    criticalCount: number;
    warningCount: number;
    findings: AuditFinding[];
  };
  claims: TaskClaimItem[];
}

export interface RepoOverviewCard {
  repoId: string;
  writeMode: RepoConfig['writeMode'];
  prMcClient: AgentClientId | null;
  prMcStatus: string;
  prMcProgress: string;
  migrationOwnerClient: AgentClientId | null;
  queuedCount: number;
  blockedCount: number;
  mergesLast24h: number;
  openAuditFindings: number;
  unappliedMigrations: number;
  autopilotEnabled: boolean;
  lastSyncAt?: string;
}

function windowStartIso(window: '24h' | '7d' | '30d' | 'all', nowMs: number): string | undefined {
  if (window === '24h') return new Date(nowMs - 86_400_000).toISOString();
  if (window === '7d') return new Date(nowMs - 7 * 86_400_000).toISOString();
  if (window === '30d') return new Date(nowMs - 30 * 86_400_000).toISOString();
  return undefined;
}

function buildBuckets(
  releases: ReleaseRecord[],
  window: '24h' | '7d' | '30d' | 'all',
  nowMs: number,
): ThroughputBucket[] {
  const buckets: ThroughputBucket[] = [];
  if (window === '24h') {
    for (let i = 11; i >= 0; i--) {
      const start = nowMs - (i + 1) * 2 * 3_600_000;
      const end = nowMs - i * 2 * 3_600_000;
      const d = new Date(end);
      const label = `${String(d.getHours()).padStart(2, '0')}:00`;
      const slice = releases.filter((r) => {
        const t = Date.parse(r.mergedAt);
        return t >= start && t < end;
      });
      buckets.push({
        label,
        merges: slice.length,
        cleanMerges: slice.filter((r) => r.cleanFirstTry).length,
        conflicts: slice.filter((r) => r.hadConflict).length,
        ciMinutes: Number(slice.reduce((a, b) => a + b.ciMinutesUsed, 0).toFixed(1)),
      });
    }
    return buckets;
  }

  const days = window === '7d' ? 7 : 14;
  for (let i = days - 1; i >= 0; i--) {
    const start = nowMs - (i + 1) * 86_400_000;
    const end = nowMs - i * 86_400_000;
    const d = new Date(end);
    const label = `${d.getMonth() + 1}/${d.getDate()}`;
    const slice = releases.filter((r) => {
      const t = Date.parse(r.mergedAt);
      return t >= start && t < end;
    });
    buckets.push({
      label,
      merges: slice.length,
      cleanMerges: slice.filter((r) => r.cleanFirstTry).length,
      conflicts: slice.filter((r) => r.hadConflict).length,
      ciMinutes: Number(slice.reduce((a, b) => a + b.ciMinutesUsed, 0).toFixed(1)),
    });
  }
  return buckets;
}

export function computeRepoFullStats(
  db: TelemetryDatabase,
  repo: RepoConfig,
  window: '24h' | '7d' | '30d' | 'all' = '7d',
  nowMs = Date.now(),
): RepoFullStats {
  const runtime = db.getRepoRuntime(repo.id);
  const prMc = db.getCurrentLease(repo.id, 'pr_mc');
  const migrationOwner = db.getCurrentLease(repo.id, 'migration_owner');
  const prMcRotation = prMc
    ? evaluatePrMcRotation(
        prMc,
        db.listReleasesByLease(prMc.leaseId),
        repo.rotationPolicy,
        repo.frictionWeights,
        nowMs,
      )
    : null;
  const migrationRotation = migrationOwner
    ? evaluateMigrationRotation(migrationOwner, repo.migrationRotationPolicy, nowMs)
    : null;

  const openPrs = db.listPrSnapshots(repo.id, 'open');
  const queuedPrs = openPrs
    .filter((p) => p.isQueued && !p.isBlocked)
    .sort((a, b) => (a.queuedAt ?? a.createdAt).localeCompare(b.queuedAt ?? b.createdAt));
  const blockedPrs = openPrs
    .filter((p) => p.isBlocked)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const otherOpenPrs = openPrs.filter((p) => !p.isQueued && !p.isBlocked);

  const allReleases = db.listReleases(repo.id, undefined, 2000);
  const sinceIso = windowStartIso(window, nowMs);
  const windowReleases = sinceIso
    ? allReleases.filter((r) => r.mergedAt >= sinceIso)
    : allReleases;

  const mergesLast1h = allReleases.filter((r) => nowMs - Date.parse(r.mergedAt) <= 3_600_000).length;
  const mergesLast24h = allReleases.filter((r) => nowMs - Date.parse(r.mergedAt) <= 86_400_000).length;
  const mergesLast7d = allReleases.filter((r) => nowMs - Date.parse(r.mergedAt) <= 7 * 86_400_000).length;
  const mergesLast30d = allReleases.filter((r) => nowMs - Date.parse(r.mergedAt) <= 30 * 86_400_000).length;

  const winCount = windowReleases.length;
  const cleanFirstTryPct =
    winCount > 0
      ? Number(((windowReleases.filter((r) => r.cleanFirstTry).length / winCount) * 100).toFixed(1))
      : null;
  const conflictRatePct =
    winCount > 0
      ? Number(((windowReleases.filter((r) => r.hadConflict).length / winCount) * 100).toFixed(1))
      : null;
  const ciRetryRatePct =
    winCount > 0
      ? Number(((windowReleases.filter((r) => r.ciRetries > 0).length / winCount) * 100).toFixed(1))
      : null;

  const stages: StageTimingRow[] = [
    {
      stage: 'Handoff -> Queue',
      p50Minutes: percentile(windowReleases.flatMap((r) => (r.handoffToQueueMinutes != null ? [r.handoffToQueueMinutes] : [])), 50),
      p90Minutes: percentile(windowReleases.flatMap((r) => (r.handoffToQueueMinutes != null ? [r.handoffToQueueMinutes] : [])), 90),
      samples: windowReleases.filter((r) => r.handoffToQueueMinutes != null).length,
    },
    {
      stage: 'Queue Wait',
      p50Minutes: percentile(windowReleases.flatMap((r) => (r.queueWaitMinutes != null ? [r.queueWaitMinutes] : [])), 50),
      p90Minutes: percentile(windowReleases.flatMap((r) => (r.queueWaitMinutes != null ? [r.queueWaitMinutes] : [])), 90),
      samples: windowReleases.filter((r) => r.queueWaitMinutes != null).length,
    },
    {
      stage: 'CI Runner Wait',
      p50Minutes: percentile(windowReleases.flatMap((r) => (r.ciRunnerWaitMinutes != null ? [r.ciRunnerWaitMinutes] : [])), 50),
      p90Minutes: percentile(windowReleases.flatMap((r) => (r.ciRunnerWaitMinutes != null ? [r.ciRunnerWaitMinutes] : [])), 90),
      samples: windowReleases.filter((r) => r.ciRunnerWaitMinutes != null).length,
    },
    {
      stage: 'CI Execution',
      p50Minutes: percentile(windowReleases.flatMap((r) => (r.ciDurationMinutes != null ? [r.ciDurationMinutes] : [])), 50),
      p90Minutes: percentile(windowReleases.flatMap((r) => (r.ciDurationMinutes != null ? [r.ciDurationMinutes] : [])), 90),
      samples: windowReleases.filter((r) => r.ciDurationMinutes != null).length,
    },
    {
      stage: 'Merge -> Prod Deploy',
      p50Minutes: percentile(windowReleases.flatMap((r) => (r.deployMinutes != null ? [r.deployMinutes] : [])), 50),
      p90Minutes: percentile(windowReleases.flatMap((r) => (r.deployMinutes != null ? [r.deployMinutes] : [])), 90),
      samples: windowReleases.filter((r) => r.deployMinutes != null).length,
    },
    {
      stage: 'Total Cycle',
      p50Minutes: percentile(windowReleases.map((r) => r.cycleMinutes), 50),
      p90Minutes: percentile(windowReleases.map((r) => r.cycleMinutes), 90),
      samples: winCount,
    },
  ];

  const nonTotalStages = stages.slice(0, 5).filter((s) => s.p50Minutes !== null);
  const bottleneckStage =
    nonTotalStages.length > 0
      ? [...nonTotalStages].sort((a, b) => (b.p50Minutes ?? 0) - (a.p50Minutes ?? 0))[0].stage
      : null;

  // 5-Agent Leaderboard
  const allLeases = db.listLeases(repo.id, 'pr_mc', 500);
  const leaderboard: AgentLeaderboardRow[] = ALL_AGENTS.map((client) => {
    const cReleases = windowReleases.filter((r) => r.client === client);
    const cLeases = allLeases.filter(
      (l) => l.client === client && (!sinceIso || l.startedAt >= sinceIso || !l.endedAt),
    );
    const activeMs = cLeases.reduce((acc, l) => {
      const end = l.endedAt ? Date.parse(l.endedAt) : nowMs;
      return acc + Math.max(0, end - Date.parse(l.startedAt));
    }, 0);
    return {
      client,
      merges: cReleases.length,
      leasesCount: cLeases.length,
      avgReleasesPerLease:
        cLeases.length > 0 ? Number((cReleases.length / cLeases.length).toFixed(1)) : 0,
      avgCycleMinutes: avg(cReleases.map((r) => r.cycleMinutes)),
      cleanMergePct:
        cReleases.length > 0
          ? Number(((cReleases.filter((r) => r.cleanFirstTry).length / cReleases.length) * 100).toFixed(1))
          : null,
      conflictsResolved: cReleases.filter((r) => r.hadConflict).length,
      gracefulHandoffs: cLeases.filter((l) => l.status === 'retired').length,
      forcedCutovers: cLeases.filter((l) => l.status === 'revoked').length,
      failovers: cLeases.filter((l) => l.status === 'failed_over').length,
      estimatedTokens: cLeases.reduce((acc, l) => acc + l.estimatedTokens, 0),
      estimatedCostUsd: Number(cLeases.reduce((acc, l) => acc + l.estimatedCostUsd, 0).toFixed(4)),
      activeHours: Number((activeMs / 3_600_000).toFixed(1)),
    };
  });

  // Flaky-check radar
  const ciRuns = db.listCiJobRuns(repo.id, sinceIso, 3000);
  const byJob = new Map<string, typeof ciRuns>();
  for (const run of ciRuns) {
    const arr = byJob.get(run.jobName) ?? [];
    arr.push(run);
    byJob.set(run.jobName, arr);
  }
  const flakyRadar: FlakyCheckRow[] = [...byJob.entries()]
    .map(([jobName, runs]) => {
      const failures = runs.filter((r) => r.conclusion === 'failure' || r.conclusion === 'timed_out').length;
      const retries = runs.filter((r) => r.attempt > 1).length;
      return {
        jobName,
        totalRuns: runs.length,
        failures,
        failureRatePct: runs.length > 0 ? Number(((failures / runs.length) * 100).toFixed(1)) : 0,
        retries,
        p50Seconds: percentile(runs.map((r) => r.durationSeconds), 50),
        p90Seconds: percentile(runs.map((r) => r.durationSeconds), 90),
        avgQueueWaitSeconds: avg(runs.map((r) => r.queueWaitSeconds)),
      };
    })
    .sort((a, b) => b.failureRatePct - a.failureRatePct || (b.p90Seconds ?? 0) - (a.p90Seconds ?? 0))
    .slice(0, 15);

  // Migrations health
  const migrations = db.listMigrations(repo.id, 200);
  const unapplied = migrations.filter(
    (m) => m.status === 'merged_unapplied' || m.status === 'staging_only',
  );
  const unappliedAgesMin = unapplied
    .filter((m) => m.mergedAt)
    .map((m) => Math.max(0, (nowMs - Date.parse(m.mergedAt!)) / 60_000));
  const oldestUnappliedMinutes =
    unappliedAgesMin.length > 0 ? Math.round(Math.max(...unappliedAgesMin)) : null;
  const slaBreachCount = unappliedAgesMin.filter(
    (age) => age >= repo.migrationRotationPolicy.unappliedSlaMinutes,
  ).length;

  // Auditor findings
  const findings = db.listAuditFindings(repo.id, 'all', 100);
  const openFindings = findings.filter((f) => f.status === 'open');

  // Cost
  const totalCiMinutesInWindow = Number(
    windowReleases.reduce((a, r) => a + r.ciMinutesUsed, 0).toFixed(1),
  );
  const estimatedCiCostUsdInWindow = Number(
    windowReleases.reduce((a, r) => a + r.estimatedCiCostUsd, 0).toFixed(2),
  );
  const agentTokensInWindow = leaderboard.reduce((a, r) => a + r.estimatedTokens, 0);
  const agentCostUsdInWindow = Number(
    leaderboard.reduce((a, r) => a + r.estimatedCostUsd, 0).toFixed(4),
  );

  return {
    repoId: repo.id,
    generatedAt: new Date(nowMs).toISOString(),
    window,
    runtime: {
      mainSha: runtime.mainSha,
      stateBranchSha: runtime.stateBranchSha,
      autopilotEnabled: runtime.autopilotEnabled,
      lastSyncAt: runtime.lastSyncAt,
      lastSyncError: runtime.lastSyncError,
      lastBackfillAt: runtime.lastBackfillAt,
      rateLimitRemaining: runtime.rateLimitRemaining,
      rateLimitLimit: runtime.rateLimitLimit,
      rateLimitResetAt: runtime.rateLimitResetAt,
      generation: runtime.generation,
      writeMode: repo.writeMode,
    },
    roles: {
      prMc,
      prMcRotation,
      migrationOwner,
      migrationRotation,
    },
    queue: {
      openTotal: openPrs.length,
      queuedCount: queuedPrs.length,
      blockedCount: blockedPrs.length,
      draftCount: openPrs.filter((p) => p.isDraft).length,
      conflictingCount: openPrs.filter((p) => p.mergeable === 'conflicting').length,
      readyWithHandoffCount: openPrs.filter((p) => p.hasHandoffPacket && p.ciState === 'success').length,
      frontPr: queuedPrs[0] ?? null,
      queuedPrs,
      blockedPrs,
      otherOpenPrs,
    },
    throughput: {
      mergesLast1h,
      mergesLast24h,
      mergesLast7d,
      mergesLast30d,
      mergesInWindow: winCount,
      mergesPerHour24h: Number((mergesLast24h / 24).toFixed(2)),
      cleanFirstTryPct,
      conflictRatePct,
      ciRetryRatePct,
      avgPushesPerPr: avg(windowReleases.map((r) => r.pushCount)),
      avgFilesPerPr: avg(windowReleases.map((r) => r.changedFiles)),
      buckets: buildBuckets(windowReleases, window, nowMs),
    },
    stageTimings: {
      stages,
      bottleneckStage,
    },
    costAndResources: {
      totalCiMinutesInWindow,
      avgCiMinutesPerPr: winCount > 0 ? Number((totalCiMinutesInWindow / winCount).toFixed(1)) : null,
      estimatedCiCostUsdInWindow,
      agentTokensInWindow,
      agentCostUsdInWindow,
    },
    leaderboard,
    flakyRadar,
    migrations: {
      totalTracked: migrations.length,
      mergedUnappliedCount: migrations.filter((m) => m.status === 'merged_unapplied').length,
      stagingOnlyCount: migrations.filter((m) => m.status === 'staging_only').length,
      appliedProdCount: migrations.filter((m) => m.status === 'applied_prod').length,
      oldestUnappliedMinutes,
      slaBreachCount,
      blockedAppPrsCount: openPrs.filter((p) => p.missingMigrationReceipts.length > 0).length,
      openingBookendAt: migrationOwner?.openingBookendAt,
      closingBookendAt: migrationOwner?.closingBookendAt,
      lastDriftCount: migrationOwner?.lastDriftCount,
      items: migrations.slice(0, 50),
    },
    auditor: {
      openCount: openFindings.length,
      criticalCount: openFindings.filter((f) => f.severity === 'critical').length,
      warningCount: openFindings.filter((f) => f.severity === 'warning').length,
      findings,
    },
    claims: runtime.claims,
  };
}

export function computeOverviewCard(
  db: TelemetryDatabase,
  repo: RepoConfig,
  nowMs = Date.now(),
): RepoOverviewCard {
  const stats = computeRepoFullStats(db, repo, '24h', nowMs);
  const prMc = stats.roles.prMc;
  const rot = stats.roles.prMcRotation;
  return {
    repoId: repo.id,
    writeMode: repo.writeMode,
    prMcClient: prMc?.client ?? null,
    prMcStatus: prMc?.status ?? 'unassigned',
    prMcProgress: prMc && rot ? `${rot.releasesCompleted}/${rot.dynamicTarget}` : '—',
    migrationOwnerClient: stats.roles.migrationOwner?.client ?? null,
    queuedCount: stats.queue.queuedCount,
    blockedCount: stats.queue.blockedCount,
    mergesLast24h: stats.throughput.mergesLast24h,
    openAuditFindings: stats.auditor.openCount,
    unappliedMigrations:
      stats.migrations.mergedUnappliedCount + stats.migrations.stagingOnlyCount,
    autopilotEnabled: stats.runtime.autopilotEnabled,
    lastSyncAt: stats.runtime.lastSyncAt,
  };
}
