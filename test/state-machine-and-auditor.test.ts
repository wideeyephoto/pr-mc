import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AlertDispatcher } from '../src/core/alerts.js';
import { ContinuousQueueAuditor } from '../src/core/auditor.js';
import { createDefaultRepoConfig, defaultClientConfigs } from '../src/core/config.js';
import { TelemetryDatabase } from '../src/core/db.js';
import { RoleStateMachine } from '../src/core/state-machine.js';
import type { AppConfig, CanonicalRolesFile, PullRequestSnapshot } from '../src/core/types.js';
import { GitHubClient } from '../src/github/client.js';
import { GitHubPoller } from '../src/github/poller.js';

function makeAppConfig(): AppConfig {
  return {
    version: 1,
    hostId: 'host-test-1',
    hostName: 'TEST-PC',
    port: 4317,
    bindAddress: '127.0.0.1',
    worktreeRoot: path.join(os.tmpdir(), 'pr-mc-test-worktrees'),
    dataDir: path.join(os.tmpdir(), 'pr-mc-test'),
    tunnelEnabled: false,
    tunnelReadOnly: true,
    desktopToasts: false,
    clients: defaultClientConfigs(),
    repos: [],
  };
}

describe('RoleStateMachine & ContinuousQueueAuditor', () => {
  it('supports graceful drain when busy, blocks split-brain stale leases, and enforces strict SoD', () => {
    const db = new TelemetryDatabase(':memory:');
    const app = makeAppConfig();
    const repo = createDefaultRepoConfig('acme', 'shop', { strictVendorSeparation: true });
    const sm = new RoleStateMachine(db, () => app);

    // Initial assignment to Claude is immediate
    const first = sm.switchRole({ repo, role: 'pr_mc', client: 'claude', actor: 'brett', reason: 'initial' });
    expect(first.mode).toBe('immediate');
    expect(first.activeLease.client).toBe('claude');

    // Strict vendor separation blocks assigning Claude as Migration Owner simultaneously
    expect(() =>
      sm.switchRole({ repo, role: 'migration_owner', client: 'claude', actor: 'brett', reason: 'conflict test' }),
    ).toThrow(/Separation of Duties/);

    // Assigning Codex as Migration Owner succeeds
    const mig = sm.switchRole({ repo, role: 'migration_owner', client: 'codex', actor: 'brett', reason: 'mig owner' });
    expect(mig.activeLease.client).toBe('codex');

    // Mark Claude busy on PR #42 -> switching to Antigravity enters graceful drain
    sm.recordHeartbeat({ repo, leaseId: first.activeLease.leaseId, activePrNumber: 42 });
    const drain = sm.switchRole({ repo, role: 'pr_mc', client: 'antigravity', actor: 'brett', reason: 'switch' });
    expect(drain.mode).toBe('draining');
    expect(drain.activeLease.pendingSuccessor).toBe('antigravity');

    // In-flight PR #42 gets drain_only authorized=true; new PR #43 gets authorized=false
    const auth42 = sm.checkAuthority({ repo, role: 'pr_mc', leaseId: first.activeLease.leaseId, prNumber: 42 });
    expect(auth42.action).toBe('drain_only');
    expect(auth42.authorized).toBe(true);
    const auth43 = sm.checkAuthority({ repo, role: 'pr_mc', leaseId: first.activeLease.leaseId, prNumber: 43 });
    expect(auth43.authorized).toBe(false);

    // Completing handoff promotes Antigravity and revokes old Claude lease
    const handed = sm.submitHandoff({
      repo,
      role: 'pr_mc',
      leaseId: first.activeLease.leaseId,
      summary: 'PR #42 merged cleanly; queue clear.',
      actor: 'claude',
    });
    expect(handed.newLease.client).toBe('antigravity');

    // Stale Claude lease attempting merge is blocked and creates a critical split_brain_attempt finding
    const stale = sm.checkAuthority({
      repo,
      role: 'pr_mc',
      leaseId: first.activeLease.leaseId,
      client: 'claude',
      prNumber: 44,
      actionName: 'squash_merge',
    });
    expect(stale.authorized).toBe(false);
    expect(stale.action).toBe('stand_down');
    expect(db.listAuditFindings(repo.id, 'open').some((f) => f.kind === 'split_brain_attempt')).toBe(true);
    db.close();
  });

  it('ignores active CI waits but triggers auto-failover when actionable front PR stalls', async () => {
    const db = new TelemetryDatabase(':memory:');
    const app = makeAppConfig();
    const repo = createDefaultRepoConfig('acme', 'shop', { stallTimeoutMinutes: 15 });
    const sm = new RoleStateMachine(db, () => app);
    const alerts = new AlertDispatcher(() => app);

    const initial = sm.switchRole({ repo, role: 'pr_mc', client: 'claude', actor: 'brett', reason: 'start' });
    const failoverReasons: string[] = [];
    const auditor = new ContinuousQueueAuditor(db, sm, alerts, (_r, reason) => {
      failoverReasons.push(reason);
    });

    const thirtyMinAgo = new Date(Date.now() - 30 * 60_000).toISOString();
    const basePr: PullRequestSnapshot = {
      repoId: repo.id,
      prNumber: 55,
      title: 'Fix checkout calculation',
      author: 'acme',
      state: 'open',
      isDraft: false,
      headRef: 'claude/checkout',
      headSha: '1234567890abcdef',
      baseRef: 'main',
      mergeable: 'mergeable',
      behindBy: 0,
      labels: ['queue'],
      isQueued: true,
      queuedAt: thirtyMinAgo,
      isBlocked: false,
      hasHandoffPacket: true,
      handoffAt: thirtyMinAgo,
      hasMigrationFiles: false,
      hasMigrationHandoff: false,
      migrationDependencies: [],
      missingMigrationReceipts: [],
      ciState: 'pending',
      ciElapsedSeconds: 1800,
      ciRetries: 0,
      pushCount: 1,
      additions: 20,
      deletions: 5,
      changedFiles: 2,
      createdAt: thirtyMinAgo,
      updatedAt: thirtyMinAgo,
    };

    // Pending CI should NOT trigger a stall or failover
    db.replaceOpenPrSnapshots(repo.id, [basePr]);
    const pendingRes = await auditor.sweep(repo);
    expect(pendingRes.failoverTriggered).toBe(false);
    expect(failoverReasons).toHaveLength(0);

    // Once CI is green and front PR sits untouched for 30m with no heartbeat -> stall + auto-failover!
    db.upsertLease({ ...initial.activeLease, lastHeartbeatAt: thirtyMinAgo });
    db.replaceOpenPrSnapshots(repo.id, [{ ...basePr, ciState: 'success' }]);
    // Sweep 30 minutes on: the lease itself is then 30 minutes old, so the stall timer has run out too.
    const stalledRes = await auditor.sweep(repo, Date.now() + 30 * 60_000);
    expect(stalledRes.failoverTriggered).toBe(true);
    expect(failoverReasons).toHaveLength(1);
    expect(db.listAuditFindings(repo.id, 'open').some((f) => f.kind === 'queue_stalled')).toBe(true);

    // Failover walks fallback chain from claude -> codex
    const fo = sm.triggerFailover({ repo, role: 'pr_mc', reason: failoverReasons[0] });
    expect(fo.newLease.client).toBe('codex');
    db.close();
  });

  it('reconciles newer remote pr-mc/state roles.json across desktop and laptop machines', () => {
    const db = new TelemetryDatabase(':memory:');
    const app = makeAppConfig();
    const repo = createDefaultRepoConfig('acme', 'shop');
    const sm = new RoleStateMachine(db, () => app);
    const poller = new GitHubPoller(new GitHubClient('fake-token'), db);

    const localFirst = sm.switchRole({ repo, role: 'pr_mc', client: 'claude', actor: 'desktop', reason: 'gen 1' });
    expect(localFirst.generation).toBe(1);

    const remoteFromLaptop: CanonicalRolesFile = {
      schemaVersion: 1,
      repo: repo.id,
      generation: 2,
      activeHostId: 'laptop-host-id',
      activeHostName: 'LUX_Laptop',
      hostHeartbeatAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      updatedBy: 'operator:ui',
      reason: 'Switched from laptop',
      separationOfDuties: true,
      autopilotAssist: { enabled: true },
      prMc: {
        client: 'grok',
        leaseId: 'pr_mc-grok-remote2',
        status: 'active',
        startedAt: new Date().toISOString(),
        releasesCompleted: 3,
        dynamicTarget: 28,
        fallbackChain: ['claude', 'codex', 'antigravity', 'grok', 'github'],
      },
      migrationOwner: {
        client: 'codex',
        leaseId: 'migration_owner-codex-remote2',
        status: 'active',
        startedAt: new Date().toISOString(),
        migrationsCompleted: 1,
      },
    };

    const changed = poller.reconcileRemoteRoles(repo, remoteFromLaptop, 'sha-gen-2');
    expect(changed).toBe(true);
    expect(db.getCurrentLease(repo.id, 'pr_mc')?.client).toBe('grok');
    expect(db.getCurrentLease(repo.id, 'pr_mc')?.releasesCompleted).toBe(3);
    expect(db.getCurrentLease(repo.id, 'migration_owner')?.client).toBe('codex');
    expect(db.getLease(localFirst.activeLease.leaseId)?.status).toBe('retired');
    expect(db.getRepoRuntime(repo.id).activeHostName).toBe('LUX_Laptop');
    db.close();
  });
});
