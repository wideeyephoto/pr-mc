import { mirrorStatePath, writeFileSafe } from '../core/config.js';
import type { CiJobRunRecord, TelemetryDatabase } from '../core/db.js';
import type {
  AgentClientId,
  CanonicalRolesFile,
  MigrationRecord,
  PullRequestSnapshot,
  ReleaseRecord,
  RepoConfig,
  RoleLease,
  TaskClaimItem,
} from '../core/types.js';
import type { GitHubClient } from './client.js';

export interface WakeSignal {
  repoId: string;
  role: 'pr_mc' | 'migration_owner';
  reason: string;
  prNumber?: number;
  migrationVersion?: string;
}

interface GraphQlPrNode {
  number: number;
  title: string;
  body: string;
  isDraft: boolean;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
  additions: number;
  deletions: number;
  changedFiles: number;
  createdAt: string;
  updatedAt: string;
  mergedAt?: string | null;
  author?: { login: string } | null;
  mergedBy?: { login: string } | null;
  commits?: { totalCount: number; nodes: Array<{ commit: { statusCheckRollup?: { state?: string } | null } }> };
  labels?: { nodes: Array<{ name: string }> };
  files?: { nodes: Array<{ path: string }> };
  comments?: { nodes: Array<{ author?: { login: string } | null; body: string; createdAt: string; url: string }> };
  timelineItems?: { nodes: Array<{ createdAt?: string; label?: { name: string } }> };
}

const OPEN_PRS_QUERY = `
query OpenPrs($owner: String!, $name: String!, $branch: String!) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { target { oid } }
    pullRequests(states: OPEN, first: 60, orderBy: { field: CREATED_AT, direction: ASC }, baseRefName: $branch) {
      nodes {
        number
        title
        body
        isDraft
        headRefName
        headRefOid
        baseRefName
        mergeable
        additions
        deletions
        changedFiles
        createdAt
        updatedAt
        author { login }
        commits(last: 1) {
          totalCount
          nodes { commit { statusCheckRollup { state } } }
        }
        labels(first: 20) { nodes { name } }
        files(first: 40) { nodes { path } }
        comments(last: 15) {
          nodes { author { login } body createdAt url }
        }
        timelineItems(itemTypes: LABELED_EVENT, last: 20) {
          nodes {
            ... on LabeledEvent { createdAt label { name } }
          }
        }
      }
    }
  }
}
`;

const MERGED_PRS_QUERY = `
query MergedPrs($owner: String!, $name: String!, $branch: String!, $count: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: MERGED, first: $count, orderBy: { field: UPDATED_AT, direction: DESC }, baseRefName: $branch) {
      nodes {
        number
        title
        body
        headRefName
        headRefOid
        baseRefName
        additions
        deletions
        changedFiles
        createdAt
        updatedAt
        mergedAt
        author { login }
        mergedBy { login }
        commits(last: 1) { totalCount }
        labels(first: 20) { nodes { name } }
        files(first: 40) { nodes { path } }
        comments(last: 20) {
          nodes { author { login } body createdAt url }
        }
      }
    }
  }
}
`;

function parseMigrationDeps(body: string): { deps: string[]; receiptMap: Record<string, string> } {
  const deps: string[] = [];
  const receiptMap: Record<string, string> = {};
  const depMatch = body.match(/^Migration dependencies:\s*(.+)$/im);
  if (depMatch) {
    const raw = depMatch[1].trim();
    if (raw.toLowerCase() !== 'none') {
      for (const token of raw.split(/[\s,]+/)) {
        if (/^\d{14}$/.test(token)) deps.push(token);
      }
    }
  }
  const receiptRegex = /^Production migration receipt\s+(\d{14}):\s*(https?:\/\/\S+)/gim;
  let m: RegExpExecArray | null;
  while ((m = receiptRegex.exec(body)) !== null) {
    receiptMap[m[1]] = m[2];
  }
  return { deps, receiptMap };
}

function inferClientFromBranchOrComments(node: GraphQlPrNode): AgentClientId {
  const ref = node.headRefName.toLowerCase();
  const commentText = (node.comments?.nodes ?? []).map((c) => c.body.toLowerCase()).join('\n');
  if (commentText.includes('claude')) return 'claude';
  if (commentText.includes('antigravity')) return 'antigravity';
  if (commentText.includes('codex')) return 'codex';
  if (commentText.includes('grok')) return 'grok';
  if (commentText.includes('merge queue robot') || ref.startsWith('robot/') || ref.startsWith('copilot/')) {
    return 'github';
  }
  if (ref.startsWith('claude/')) return 'claude';
  if (ref.startsWith('codex/')) return 'codex';
  if (ref.startsWith('grok/')) return 'grok';
  return 'antigravity';
}

function parseClaimsMarkdown(text: string): TaskClaimItem[] {
  const divider = '| --- | --- | --- | --- | --- | --- |';
  const idx = text.indexOf(divider);
  if (idx === -1) return [];
  const body = text.slice(idx + divider.length);
  const claims: TaskClaimItem[] = [];
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|')) continue;
    const cells = trimmed.split('|').map((s) => s.trim());
    if (cells.length !== 8) continue;
    const [, id, owner, task, scopes, pr, updated] = cells;
    if (!id || id === 'ID') continue;
    claims.push({
      id,
      owner,
      task,
      scopes: scopes.split(',').map((s) => s.trim()).filter(Boolean),
      pr,
      updated,
    });
  }
  return claims;
}

export class GitHubPoller {
  private readonly lastSeenWakeKeys = new Set<string>();

  constructor(
    private readonly github: GitHubClient,
    private readonly db: TelemetryDatabase,
    private readonly dataDir?: string,
  ) {}

  /**
   * Reconciles a newer remote `roles.json` from the `pr-mc/state` GitHub branch into
   * local SQLite and the local mirror file so multiple workstations (e.g. desktop + laptop)
   * stay in sync automatically without double-spawning.
   */
  public reconcileRemoteRoles(repo: RepoConfig, remote: CanonicalRolesFile, remoteSha?: string): boolean {
    const rt = this.db.getRepoRuntime(repo.id);
    if (remote.generation < rt.generation) return false;
    if (remote.generation === rt.generation && remoteSha && remoteSha === rt.stateBranchSha) {
      return false;
    }

    const now = new Date().toISOString();
    const syncLease = (
      role: 'pr_mc' | 'migration_owner',
      remoteRole: CanonicalRolesFile['prMc'] | CanonicalRolesFile['migrationOwner'],
    ) => {
      const local = this.db.getCurrentLease(repo.id, role);
      if (!remoteRole) {
        if (local && remote.generation > local.generation) {
          this.db.upsertLease({
            ...local,
            status: 'retired',
            endedAt: now,
            handoffSummary: local.handoffSummary || `Superseded by remote gen ${remote.generation}`,
          });
        }
        return;
      }

      if (local && local.leaseId !== remoteRole.leaseId) {
        this.db.upsertLease({
          ...local,
          status: 'retired',
          endedAt: now,
          handoffSummary:
            local.handoffSummary ||
            `Superseded by ${remoteRole.client} (${remoteRole.leaseId}) from ${remote.activeHostName}`,
        });
      }

      const existing = this.db.getLease(remoteRole.leaseId);
      const merged: RoleLease = {
        leaseId: remoteRole.leaseId,
        repoId: repo.id,
        role,
        client: remoteRole.client,
        status: remoteRole.status,
        generation: remote.generation,
        sessionId: remoteRole.sessionId ?? existing?.sessionId,
        processPid: existing?.processPid,
        worktreePath: existing?.worktreePath,
        startedAt: remoteRole.startedAt,
        endedAt: existing?.endedAt,
        lastHeartbeatAt: remoteRole.lastHeartbeatAt ?? existing?.lastHeartbeatAt,
        lastActionAt: existing?.lastActionAt,
        activePrNumber: existing?.activePrNumber,
        pendingSuccessor: remoteRole.pendingSuccessor,
        pendingReason: existing?.pendingReason,
        releasesCompleted:
          role === 'pr_mc' && 'releasesCompleted' in remoteRole
            ? Math.max(existing?.releasesCompleted ?? 0, remoteRole.releasesCompleted)
            : existing?.releasesCompleted ?? 0,
        migrationsCompleted:
          role === 'migration_owner' && 'migrationsCompleted' in remoteRole
            ? Math.max(existing?.migrationsCompleted ?? 0, remoteRole.migrationsCompleted)
            : existing?.migrationsCompleted ?? 0,
        dynamicTarget:
          role === 'pr_mc' && 'dynamicTarget' in remoteRole
            ? remoteRole.dynamicTarget
            : existing?.dynamicTarget ?? repo.migrationRotationPolicy.maxMigrationsPerLease,
        frictionScore: existing?.frictionScore ?? 0,
        quotaWarning: existing?.quotaWarning ?? false,
        openingBookendAt:
          role === 'migration_owner' && 'openingBookendAt' in remoteRole
            ? remoteRole.openingBookendAt ?? existing?.openingBookendAt
            : existing?.openingBookendAt,
        closingBookendAt:
          role === 'migration_owner' && 'closingBookendAt' in remoteRole
            ? remoteRole.closingBookendAt ?? existing?.closingBookendAt
            : existing?.closingBookendAt,
        lastDriftCount: existing?.lastDriftCount,
        estimatedTokens: existing?.estimatedTokens ?? 0,
        estimatedCostUsd: existing?.estimatedCostUsd ?? 0,
        handoffSummary: existing?.handoffSummary,
      };
      this.db.upsertLease(merged);
    };

    syncLease('pr_mc', remote.prMc);
    syncLease('migration_owner', remote.migrationOwner);

    this.db.upsertRepoRuntime({
      ...rt,
      generation: remote.generation,
      stateBranchSha: remoteSha ?? rt.stateBranchSha,
      activeHostId: remote.activeHostId,
      activeHostName: remote.activeHostName,
      hostHeartbeatAt: remote.hostHeartbeatAt,
    });

    if (this.dataDir) {
      const json = JSON.stringify(remote, null, 2) + '\n';
      writeFileSafe(mirrorStatePath(this.dataDir, repo.id), json);
      if (repo.preset.localMirrorPath) {
        writeFileSafe(repo.preset.localMirrorPath, json);
      }
    }
    return true;
  }

  public async syncRepo(repo: RepoConfig, opts: { forceBackfill?: boolean } = {}): Promise<WakeSignal[]> {
    const wakes: WakeSignal[] = [];
    const now = new Date().toISOString();
    const prevOpen = new Map(this.db.listPrSnapshots(repo.id, 'open').map((p) => [p.prNumber, p]));
    const allowedSet = new Set(repo.allowedActors.map((a) => a.toLowerCase()));
    const isAllowed = (login?: string | null): boolean => {
      if (!login) return false;
      if (allowedSet.size === 0) return true;
      const lower = login.toLowerCase();
      return allowedSet.has(lower) || lower.endsWith('[bot]');
    };

    try {
      // 1. Open PRs + default branch HEAD via one compact GraphQL query
      const gql = await this.github.graphql<{
        repository: {
          defaultBranchRef?: { target?: { oid?: string } };
          pullRequests: { nodes: GraphQlPrNode[] };
        };
      }>(OPEN_PRS_QUERY, { owner: repo.owner, name: repo.name, branch: repo.defaultBranch });

      const mainSha = gql.repository.defaultBranchRef?.target?.oid;
      const openSnapshots: PullRequestSnapshot[] = [];

      for (const node of gql.repository.pullRequests.nodes) {
        const labels = (node.labels?.nodes ?? []).map((l) => l.name);
        const isQueued = labels.includes(repo.preset.queueLabel);
        const isBlocked = labels.includes(repo.preset.blockedLabel);
        const queueEvents = (node.timelineItems?.nodes ?? []).filter(
          (e) => e.label?.name === repo.preset.queueLabel && e.createdAt,
        );
        const queuedAt = queueEvents.at(-1)?.createdAt;

        const comments = node.comments?.nodes ?? [];
        const handoffComment = [...comments]
          .reverse()
          .find(
            (c) =>
              isAllowed(c.author?.login) &&
              c.body.trimStart().toLowerCase().startsWith(repo.preset.handoffPrefix.toLowerCase()),
          );
        const migHandoffComment = [...comments]
          .reverse()
          .find(
            (c) =>
              isAllowed(c.author?.login) &&
              c.body.trimStart().toLowerCase().startsWith(repo.preset.migrationHandoffPrefix.toLowerCase()),
          );
        const blockComment = isBlocked
          ? [...comments].reverse().find((c) => /block|park|conflict|hold|missing/i.test(c.body))
          : undefined;

        const filePaths = (node.files?.nodes ?? []).map((f) => f.path);
        const hasMigrationFiles = filePaths.some((p) => p.startsWith(repo.preset.migrationPathPrefix));
        const { deps, receiptMap } = parseMigrationDeps(node.body || '');
        const missingMigrationReceipts = deps.filter((v) => !receiptMap[v]);

        const rollup = node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state;
        const ciState: PullRequestSnapshot['ciState'] =
          rollup === 'SUCCESS'
            ? 'success'
            : rollup === 'FAILURE' || rollup === 'ERROR'
              ? 'failure'
              : rollup === 'PENDING' || rollup === 'EXPECTED'
                ? 'pending'
                : 'neutral';

        const snap: PullRequestSnapshot = {
          repoId: repo.id,
          prNumber: node.number,
          title: node.title,
          author: node.author?.login ?? 'unknown',
          state: 'open',
          isDraft: node.isDraft,
          headRef: node.headRefName,
          headSha: node.headRefOid,
          baseRef: node.baseRefName,
          mergeable:
            node.mergeable === 'MERGEABLE'
              ? 'mergeable'
              : node.mergeable === 'CONFLICTING'
                ? 'conflicting'
                : 'unknown',
          behindBy: 0,
          labels,
          isQueued,
          queuedAt,
          isBlocked,
          blockReason: blockComment
            ? blockComment.body.split(/\r?\n/)[0].slice(0, 140)
            : isBlocked
              ? 'Labeled queue-blocked'
              : undefined,
          hasHandoffPacket: Boolean(handoffComment),
          handoffAt: handoffComment?.createdAt,
          hasMigrationFiles,
          hasMigrationHandoff: Boolean(migHandoffComment),
          migrationDependencies: deps,
          missingMigrationReceipts,
          ciState,
          ciElapsedSeconds: 0,
          ciRetries: 0,
          pushCount: node.commits?.totalCount ?? 1,
          additions: node.additions,
          deletions: node.deletions,
          changedFiles: node.changedFiles,
          createdAt: node.createdAt,
          updatedAt: node.updatedAt,
        };
        openSnapshots.push(snap);

        // Emit actionable wakes (only when newly transitioning into an actionable state)
        const prev = prevOpen.get(node.number);
        if (snap.hasHandoffPacket && (!prev || !prev.hasHandoffPacket || prev.headSha !== snap.headSha)) {
          const key = `handoff:${repo.id}:${snap.prNumber}:${snap.headSha}`;
          if (!this.lastSeenWakeKeys.has(key)) {
            this.lastSeenWakeKeys.add(key);
            wakes.push({
              repoId: repo.id,
              role: 'pr_mc',
              reason: `New authorized handoff packet on PR #${snap.prNumber}`,
              prNumber: snap.prNumber,
            });
          }
        }
        if (
          snap.isQueued &&
          snap.ciState === 'success' &&
          snap.mergeable === 'mergeable' &&
          (!prev || prev.ciState !== 'success')
        ) {
          const key = `ready:${repo.id}:${snap.prNumber}:${snap.headSha}`;
          if (!this.lastSeenWakeKeys.has(key)) {
            this.lastSeenWakeKeys.add(key);
            wakes.push({
              repoId: repo.id,
              role: 'pr_mc',
              reason: `Queued PR #${snap.prNumber} CI turned green and mergeable`,
              prNumber: snap.prNumber,
            });
          }
        }
        if (snap.isBlocked && (!prev || !prev.isBlocked)) {
          const key = `blocked:${repo.id}:${snap.prNumber}:${snap.headSha}`;
          if (!this.lastSeenWakeKeys.has(key)) {
            this.lastSeenWakeKeys.add(key);
            wakes.push({
              repoId: repo.id,
              role: 'pr_mc',
              reason: `PR #${snap.prNumber} became blocked (${snap.blockReason ?? 'triage needed'})`,
              prNumber: snap.prNumber,
            });
          }
        }
      }

      this.db.replaceOpenPrSnapshots(repo.id, openSnapshots);

      // 2. Read Autopilot variable (e.g. MERGE_QUEUE_ROBOT) if configured
      const rt = this.db.getRepoRuntime(repo.id);
      let autopilotEnabled = rt.autopilotEnabled;
      if (repo.preset.autopilotVarName) {
        try {
          const v = await this.github.request<{ value: string }>(
            `repos/${repo.owner}/${repo.name}/actions/variables/${encodeURIComponent(repo.preset.autopilotVarName)}`,
            { useEtag: true },
          );
          if (v.status === 200 && v.data) {
            autopilotEnabled = v.data.value.toLowerCase() === 'on' || v.data.value === 'true';
          }
        } catch {
          // Ignore missing repo variable
        }
      }

      // 3. Ingest live task claims if configured (e.g. TASKS.md on a claims branch)
      let claims = rt.claims;
      if (repo.preset.claimsBranch && repo.preset.claimsFile) {
        try {
          const res = await this.github.request<{ content: string }>(
            `repos/${repo.owner}/${repo.name}/contents/${encodeURIComponent(repo.preset.claimsFile)}?ref=${encodeURIComponent(repo.preset.claimsBranch)}`,
            { useEtag: true },
          );
          if (res.status === 200 && res.data?.content) {
            const decoded = Buffer.from(res.data.content, 'base64').toString('utf8');
            claims = parseClaimsMarkdown(decoded);
          }
        } catch {
          // Claims branch optional
        }
      }

      // 3b. Pull canonical roles.json from pr-mc/state branch so multi-machine installs stay synced
      try {
        const rolesRes = await this.github.request<{ content: string; sha: string }>(
          `repos/${repo.owner}/${repo.name}/contents/roles.json?ref=${encodeURIComponent(repo.preset.stateBranch)}`,
          { useEtag: true },
        );
        if (rolesRes.status === 200 && rolesRes.data?.content) {
          const decoded = Buffer.from(rolesRes.data.content, 'base64').toString('utf8');
          const remoteRoles = JSON.parse(decoded) as CanonicalRolesFile;
          if (remoteRoles && typeof remoteRoles.generation === 'number') {
            this.reconcileRemoteRoles(repo, remoteRoles, rolesRes.data.sha);
          }
        }
      } catch {
        // State branch may not exist yet on newly connected repos
      }

      // 4. Historical 30d merged PR backfill (on first sync or every 15 minutes)
      const latestRt = this.db.getRepoRuntime(repo.id);
      const needsBackfill =
        opts.forceBackfill ||
        !latestRt.lastBackfillAt ||
        Date.now() - Date.parse(latestRt.lastBackfillAt) > 15 * 60_000;

      let lastBackfillAt = latestRt.lastBackfillAt;
      if (needsBackfill) {
        const migWakes = await this.backfillMergedAndCi(repo, !latestRt.lastBackfillAt ? 100 : 30);
        wakes.push(...migWakes);
        lastBackfillAt = now;
      }

      const finalRt = this.db.getRepoRuntime(repo.id);
      this.db.upsertRepoRuntime({
        ...finalRt,
        mainSha: mainSha ?? finalRt.mainSha,
        autopilotEnabled,
        lastSyncAt: now,
        lastSyncError: undefined,
        lastBackfillAt,
        rateLimitRemaining: this.github.lastRateLimit?.remaining ?? finalRt.rateLimitRemaining,
        rateLimitLimit: this.github.lastRateLimit?.limit ?? finalRt.rateLimitLimit,
        rateLimitResetAt: this.github.lastRateLimit?.resetAt ?? finalRt.rateLimitResetAt,
        claims,
      });

      return wakes;
    } catch (err) {
      const rt = this.db.getRepoRuntime(repo.id);
      this.db.upsertRepoRuntime({
        ...rt,
        lastSyncAt: now,
        lastSyncError: (err as Error).message,
      });
      throw err;
    }
  }

  public async backfillMergedAndCi(repo: RepoConfig, count = 60): Promise<WakeSignal[]> {
    const wakes: WakeSignal[] = [];
    const now = new Date().toISOString();
    const gql = await this.github.graphql<{
      repository: { pullRequests: { nodes: GraphQlPrNode[] } };
    }>(MERGED_PRS_QUERY, {
      owner: repo.owner,
      name: repo.name,
      branch: repo.defaultBranch,
      count: Math.min(100, count),
    });

    const activePrMc = this.db.getCurrentLease(repo.id, 'pr_mc');

    for (const node of gql.repository.pullRequests.nodes) {
      if (!node.mergedAt) continue;
      const mergedMs = Date.parse(node.mergedAt);
      const createdMs = Date.parse(node.createdAt);
      const comments = node.comments?.nodes ?? [];
      const handoff = comments.find((c) =>
        c.body.trimStart().toLowerCase().startsWith(repo.preset.handoffPrefix.toLowerCase()),
      );
      const cycleMinutes = handoff
        ? Math.max(0.5, (mergedMs - Date.parse(handoff.createdAt)) / 60_000)
        : Math.max(1, Math.min(240, (mergedMs - createdMs) / 60_000));

      const labels = (node.labels?.nodes ?? []).map((l) => l.name);
      const hadConflict = comments.some((c) => /merge conflict|resolved conflict/i.test(c.body));
      const wasParked =
        labels.includes(repo.preset.blockedLabel) ||
        comments.some((c) => /queue-blocked|parked/i.test(c.body));
      const ciRetries = comments.filter((c) => /rerun|flak/i.test(c.body)).length;

      const record: ReleaseRecord = {
        id: `${repo.id}#${node.number}`,
        repoId: repo.id,
        leaseId: activePrMc && Date.parse(activePrMc.startedAt) <= mergedMs
          ? activePrMc.leaseId
          : 'historical-backfill',
        client:
          activePrMc && Date.parse(activePrMc.startedAt) <= mergedMs
            ? activePrMc.client
            : inferClientFromBranchOrComments(node),
        prNumber: node.number,
        headSha: node.headRefOid,
        mergedAt: node.mergedAt,
        cycleMinutes: Number(cycleMinutes.toFixed(1)),
        ciRetries,
        hadConflict,
        wasParked,
        failedVerification: false,
        changedFiles: node.changedFiles,
        linesChanged: node.additions + node.deletions,
        pushCount: Math.max(1, node.commits?.totalCount ?? 1),
        ciMinutesUsed: 0,
        estimatedCiCostUsd: 0,
        cleanFirstTry: !hadConflict && !wasParked && ciRetries === 0,
      };
      this.db.upsertRelease(record);

      // Track migration files merged to default branch
      const migrationFiles = (node.files?.nodes ?? [])
        .map((f) => f.path)
        .filter((p) => p.startsWith(repo.preset.migrationPathPrefix) && p.endsWith('.sql'));
      for (const filePath of migrationFiles) {
        const base = filePath.split('/').pop() ?? filePath;
        const verMatch = base.match(/^(\d{14})/);
        if (!verMatch) continue;
        const version = verMatch[1];
        const receiptComment = comments.find((c) =>
          c.body.toLowerCase().includes(repo.preset.migrationReceiptPrefix.toLowerCase()) &&
          c.body.includes(version),
        );
        const mig: MigrationRecord = {
          repoId: repo.id,
          version,
          filename: base,
          prNumber: node.number,
          mergedAt: node.mergedAt,
          prodAppliedAt: receiptComment?.createdAt,
          prodReceiptUrl: receiptComment?.url,
          status: receiptComment ? 'applied_prod' : 'merged_unapplied',
          updatedAt: now,
        };
        this.db.upsertMigration(mig);
        if (!receiptComment) {
          const key = `mig:${repo.id}:${version}`;
          if (!this.lastSeenWakeKeys.has(key)) {
            this.lastSeenWakeKeys.add(key);
            wakes.push({
              repoId: repo.id,
              role: 'migration_owner',
              reason: `Merged migration ${version} (PR #${node.number}) has no production receipt yet`,
              prNumber: node.number,
              migrationVersion: version,
            });
          }
        }
      }
    }

    // Fetch recent workflow runs & job timings for Flaky-Check Radar + Runner Wait + CI Cost
    try {
      const runsRes = await this.github.request<{
        workflow_runs: Array<{
          id: number;
          name: string;
          head_sha: string;
          conclusion: string | null;
          run_attempt: number;
          created_at: string;
          run_started_at: string;
          updated_at: string;
          pull_requests: Array<{ number: number }>;
        }>;
      }>(`repos/${repo.owner}/${repo.name}/actions/runs?per_page=30`, { useEtag: true });

      if (runsRes.status === 200 && runsRes.data?.workflow_runs) {
        for (const run of runsRes.data.workflow_runs) {
          if (!run.conclusion) continue;
          const createdMs = Date.parse(run.created_at);
          const startedMs = Date.parse(run.run_started_at || run.created_at);
          const finishedMs = Date.parse(run.updated_at);
          const queueWaitSec = Math.max(0, (startedMs - createdMs) / 1000);
          const durationSec = Math.max(0, (finishedMs - startedMs) / 1000);
          const prNum = run.pull_requests?.[0]?.number ?? 0;

          const jobRecord: CiJobRunRecord = {
            id: String(run.id),
            repoId: repo.id,
            prNumber: prNum,
            headSha: run.head_sha,
            jobName: run.name,
            conclusion:
              run.conclusion === 'success' ||
              run.conclusion === 'failure' ||
              run.conclusion === 'cancelled' ||
              run.conclusion === 'timed_out' ||
              run.conclusion === 'skipped'
                ? run.conclusion
                : 'neutral',
            queueWaitSeconds: Number(queueWaitSec.toFixed(1)),
            durationSeconds: Number(durationSec.toFixed(1)),
            attempt: run.run_attempt || 1,
            completedAt: run.updated_at,
          };
          this.db.upsertCiJobRun(jobRecord);

          // Enrich matching release CI minutes & runner wait if PR is recorded
          if (prNum > 0) {
            const existing = this.db.listReleases(repo.id, undefined, 200).find((r) => r.prNumber === prNum);
            if (existing) {
              const ciMin = Number((durationSec / 60).toFixed(1));
              this.db.upsertRelease({
                ...existing,
                ciRunnerWaitMinutes: Number((queueWaitSec / 60).toFixed(1)),
                ciDurationMinutes: ciMin,
                ciMinutesUsed: Math.max(existing.ciMinutesUsed, ciMin),
                estimatedCiCostUsd: Number(
                  (Math.max(existing.ciMinutesUsed, ciMin) * repo.preset.estimatedRunnerUsdPerMin).toFixed(4),
                ),
              });
            }
          }
        }
      }
    } catch {
      // Actions API optional (repo may not use GitHub Actions)
    }

    return wakes;
  }
}
