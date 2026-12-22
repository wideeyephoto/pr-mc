import type { AlertDispatcher } from './alerts.js';
import type { TelemetryDatabase } from './db.js';
import { externalHolder } from './external.js';
import { evaluatePrMcRotation } from './rotation-engine.js';
import type { RoleStateMachine } from './state-machine.js';
import type { AuditFinding, RepoConfig } from './types.js';

export interface AuditSweepResult {
  newFindings: AuditFinding[];
  resolvedIds: string[];
  failoverTriggered: boolean;
  rotationTriggered: boolean;
}

/**
 * Continuous Queue Auditor + Smart Stall Detector.
 * Runs after every GitHub poll cycle (zero extra tokens).
 * Ignores legitimate CI waits and isolated documented holds; alerts and optionally
 * auto-fails-over only when actionable work stalls past the configured SLA.
 */
export class ContinuousQueueAuditor {
  constructor(
    private readonly db: TelemetryDatabase,
    private readonly stateMachine: RoleStateMachine,
    private readonly alerts: AlertDispatcher,
    private readonly onAutoFailover?: (repo: RepoConfig, reason: string) => Promise<void> | void,
    private readonly onRotationDue?: (repo: RepoConfig, reason: string) => Promise<void> | void,
  ) {}

  public async sweep(repo: RepoConfig, nowMs = Date.now()): Promise<AuditSweepResult> {
    const nowIso = new Date(nowMs).toISOString();
    const openPrs = this.db.listPrSnapshots(repo.id, 'open');
    const rt = this.db.getRepoRuntime(repo.id);
    const prMc = this.db.getCurrentLease(repo.id, 'pr_mc');
    const migOwner = this.db.getCurrentLease(repo.id, 'migration_owner');
    const existingOpen = new Map(
      this.db.listAuditFindings(repo.id, 'open', 200).map((f) => [f.id, f]),
    );

    const activeFindingIds = new Set<string>();
    const newFindings: AuditFinding[] = [];
    let failoverTriggered = false;
    let rotationTriggered = false;

    const record = (finding: AuditFinding) => {
      activeFindingIds.add(finding.id);
      if (!existingOpen.has(finding.id)) {
        newFindings.push(finding);
      }
      this.db.upsertAuditFinding(finding);
    };

    const stallMs = repo.stallTimeoutMinutes * 60_000;

    // 1. Check missed ready PRs (authorized handoff + green CI + mergeable + not queued/blocked past SLA)
    const readyMissedPrs = openPrs.filter((pr) => {
      if (pr.isDraft || pr.isBlocked || pr.isQueued) return false;
      if (!pr.hasHandoffPacket || pr.ciState !== 'success' || pr.mergeable !== 'mergeable') return false;
      if (pr.missingMigrationReceipts.length > 0) return false;
      if (pr.hasMigrationFiles && !pr.hasMigrationHandoff) return false;
      const sinceMs = pr.handoffAt ? Date.parse(pr.handoffAt) : Date.parse(pr.updatedAt);
      return nowMs - sinceMs >= stallMs;
    });

    for (const pr of readyMissedPrs) {
      const waitMin = Math.round(
        (nowMs - Date.parse(pr.handoffAt ?? pr.updatedAt)) / 60_000,
      );
      record({
        id: `missed-ready-${repo.id}-${pr.prNumber}-${pr.headSha.slice(0, 8)}`,
        repoId: repo.id,
        kind: 'missed_ready_pr',
        severity: 'warning',
        prNumber: pr.prNumber,
        title: `Ready PR #${pr.prNumber} waiting ${waitMin}m without queue label`,
        detail: `PR #${pr.prNumber} (${pr.headSha.slice(0, 10)}) has green CI, mergeable state, and an authorized handoff packet, but has not been queued for ${waitMin} minutes.`,
        status: 'open',
        detectedAt: existingOpen.get(`missed-ready-${repo.id}-${pr.prNumber}-${pr.headSha.slice(0, 8)}`)?.detectedAt ?? nowIso,
      });
    }

    // 2. Smart Stall Detector on the front actionable queued PR
    const queuedPrs = openPrs
      .filter((p) => p.isQueued && !p.isBlocked)
      .sort((a, b) => (a.queuedAt ?? a.createdAt).localeCompare(b.queuedAt ?? b.createdAt));
    const front = queuedPrs[0];
    // Ignore front PR if CI is actively pending — waiting on CI is NOT a stall!
    const frontActionable =
      front &&
      front.ciState !== 'pending' &&
      front.missingMigrationReceipts.length === 0 &&
      (!front.hasMigrationFiles || front.hasMigrationHandoff);

    const prMcExternal = externalHolder(repo, 'pr_mc');
    if (frontActionable) {
      // Silence is measured from the latest sign of life. The lease start counts, so a PR MC that was
      // assigned a minute ago is not judged by how long the front PR had already been waiting.
      const lastActivityMs = Math.max(
        front.queuedAt ? Date.parse(front.queuedAt) : 0,
        prMc?.startedAt ? Date.parse(prMc.startedAt) : 0,
        prMc?.lastHeartbeatAt ? Date.parse(prMc.lastHeartbeatAt) : 0,
        prMc?.lastActionAt ? Date.parse(prMc.lastActionAt) : 0,
      );
      const silenceMs = lastActivityMs > 0 ? nowMs - lastActivityMs : 0;

      // If Autopilot Assist is ON and front PR is clean green, give it an extra buffer before calling stall
      const effectiveStallMs =
        rt.autopilotEnabled && front.ciState === 'success' && front.mergeable === 'mergeable'
          ? Math.max(stallMs, 20 * 60_000)
          : stallMs;

      if (silenceMs >= effectiveStallMs) {
        const silentMin = Math.round(silenceMs / 60_000);
        const stallId = `queue-stall-${repo.id}-${front.prNumber}`;
        record({
          id: stallId,
          repoId: repo.id,
          kind: 'queue_stalled',
          severity: 'critical',
          prNumber: front.prNumber,
          title: `Queue stalled ${silentMin}m on actionable front PR #${front.prNumber}`,
          detail: `Front PR #${front.prNumber} (CI=${front.ciState}, mergeable=${front.mergeable}) has had no PR MC heartbeat or queue movement for ${silentMin} minutes.`,
          status: 'open',
          detectedAt: existingOpen.get(stallId)?.detectedAt ?? nowIso,
        });

        // Auto-failover if an active PR MC lease exists and repo isn't purely read-only.
        // An externally held PR MC is only reported: PR-MC never replaces it.
        if (prMc && prMc.status === 'active' && !prMcExternal && repo.fallbackChain.length > 1) {
          const reason = `Smart stall detector: front PR #${front.prNumber} actionable for ${silentMin}m with no heartbeat from ${prMc.client}`;
          failoverTriggered = true;
          await this.onAutoFailover?.(repo, reason);
        }
      }
    }

    // 3. Unapplied merged migrations exceeding SLA (default 2 hours)
    const migrations = this.db.listMigrations(repo.id, 200);
    const migSlaMs = repo.migrationRotationPolicy.unappliedSlaMinutes * 60_000;
    for (const mig of migrations) {
      if (mig.status !== 'merged_unapplied' && mig.status !== 'staging_only') continue;
      if (!mig.mergedAt) continue;
      const elapsedMs = nowMs - Date.parse(mig.mergedAt);
      if (elapsedMs >= migSlaMs) {
        const elapsedMin = Math.round(elapsedMs / 60_000);
        const fid = `unapplied-mig-${repo.id}-${mig.version}`;
        record({
          id: fid,
          repoId: repo.id,
          kind: 'unapplied_migration_sla',
          severity: 'critical',
          prNumber: mig.prNumber,
          migrationVersion: mig.version,
          title: `Merged migration ${mig.version} unapplied in production for ${elapsedMin}m`,
          detail: `${mig.filename} (PR #${mig.prNumber ?? '?'}) merged at ${mig.mergedAt} and still has status=${mig.status}. SLA is ${repo.migrationRotationPolicy.unappliedSlaMinutes}m.`,
          status: 'open',
          detectedAt: existingOpen.get(fid)?.detectedAt ?? nowIso,
        });
      }
    }

    // 4. Open queued app PRs missing production migration receipts
    for (const pr of openPrs) {
      if (pr.isQueued && pr.missingMigrationReceipts.length > 0) {
        const fid = `missing-mig-receipt-${repo.id}-${pr.prNumber}`;
        record({
          id: fid,
          repoId: repo.id,
          kind: 'missing_migration_receipt',
          severity: 'warning',
          prNumber: pr.prNumber,
          title: `Queued PR #${pr.prNumber} missing production migration receipt(s)`,
          detail: `Declared Migration dependencies missing verified receipts: ${pr.missingMigrationReceipts.join(', ')}.`,
          status: 'open',
          detectedAt: existingOpen.get(fid)?.detectedAt ?? nowIso,
        });
      }
    }

    // 5. Check adaptive 10-40 rotation due (wall-clock age or release count)
    if (prMc && prMc.status === 'active' && !prMcExternal) {
      const rot = evaluatePrMcRotation(
        prMc,
        this.db.listReleasesByLease(prMc.leaseId),
        repo.rotationPolicy,
        repo.frictionWeights,
        nowMs,
      );
      if (rot.shouldRotate) {
        rotationTriggered = true;
        await this.onRotationDue?.(repo, rot.reasons.join('; '));
      }
    }

    // 6. Check Migration Owner missing opening bookend after 10 minutes
    if (
      migOwner &&
      migOwner.status === 'active' &&
      repo.migrationRotationPolicy.requireBookendChecks &&
      !migOwner.openingBookendAt &&
      nowMs - Date.parse(migOwner.startedAt) > 10 * 60_000
    ) {
      const fid = `missing-opening-bookend-${migOwner.leaseId}`;
      record({
        id: fid,
        repoId: repo.id,
        kind: 'missing_migration_bookend',
        severity: 'info',
        title: `Migration Owner ${migOwner.client} has not logged opening full schema check`,
        detail: `Lease ${migOwner.leaseId} started at ${migOwner.startedAt}. Call record_migration_bookend(phase="opening") once the read-only check completes.`,
        status: 'open',
        detectedAt: existingOpen.get(fid)?.detectedAt ?? nowIso,
      });
    }

    // Resolve cleared findings (keep immutable event findings like split_brain / failover open until operator dismisses)
    const autoClearable = new Set<AuditFinding['kind']>([
      'missed_ready_pr',
      'queue_stalled',
      'unapplied_migration_sla',
      'missing_migration_receipt',
      'missing_migration_bookend',
    ]);
    const resolvedIds: string[] = [];
    for (const [id, prev] of existingOpen) {
      if (autoClearable.has(prev.kind) && !activeFindingIds.has(id)) {
        this.db.upsertAuditFinding({
          ...prev,
          status: 'resolved',
          resolvedAt: nowIso,
        });
        resolvedIds.push(id);
      }
    }

    // Dispatch alerts for newly opened critical/warning findings
    for (const finding of newFindings) {
      if (finding.severity === 'info') continue;
      const alertEvent =
        finding.kind === 'queue_stalled'
          ? 'stall'
          : finding.kind === 'unapplied_migration_sla'
            ? 'migration_sla'
            : 'audit_finding';
      await this.alerts.dispatch(
        repo,
        {
          repoId: repo.id,
          event: alertEvent,
          severity: finding.severity,
          title: finding.title,
          body: finding.detail,
        },
        finding.id,
      );
    }

    return { newFindings, resolvedIds, failoverTriggered, rotationTriggered };
  }
}
