import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AlertDispatcher } from '../src/core/alerts.js';
import { ContinuousQueueAuditor } from '../src/core/auditor.js';
import { createDefaultRepoConfig, defaultClientConfigs } from '../src/core/config.js';
import { TelemetryDatabase } from '../src/core/db.js';
import { PrMcRuntime } from '../src/core/runtime.js';
import { RoleStateMachine } from '../src/core/state-machine.js';
import type { AppConfig, PullRequestSnapshot, RepoConfig } from '../src/core/types.js';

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

function externalRepo(overrides: Partial<RepoConfig> = {}): RepoConfig {
  return {
    ...createDefaultRepoConfig('acme', 'shop', { stallTimeoutMinutes: 15 }),
    externalPrMc: { enabled: true, label: 'Muse (my own session)' },
    ...overrides,
  };
}

function frontPr(repoId: string, queuedAt: string): PullRequestSnapshot {
  return {
    repoId,
    prNumber: 77,
    title: 'Queue front',
    author: 'acme',
    state: 'open',
    isDraft: false,
    headRef: 'ag/front',
    headSha: 'abcdef1234567890',
    baseRef: 'main',
    mergeable: 'mergeable',
    behindBy: 0,
    labels: ['queue'],
    isQueued: true,
    queuedAt,
    isBlocked: false,
    hasHandoffPacket: true,
    handoffAt: queuedAt,
    hasMigrationFiles: false,
    hasMigrationHandoff: false,
    migrationDependencies: [],
    missingMigrationReceipts: [],
    ciState: 'success',
    ciElapsedSeconds: 600,
    ciRetries: 0,
    pushCount: 1,
    additions: 1,
    deletions: 1,
    changedFiles: 1,
    createdAt: queuedAt,
    updatedAt: queuedAt,
  };
}

describe('external PR MC: lease stability', () => {
  it('keeps the lease id when the role is switched to the agent that already holds it', () => {
    const db = new TelemetryDatabase(':memory:');
    const app = makeAppConfig();
    const sm = new RoleStateMachine(db, () => app);
    const repo = externalRepo();

    const first = sm.switchRole({ repo, role: 'pr_mc', client: 'muse', actor: 'brett', reason: 'start' });
    const again = sm.switchRole({ repo, role: 'pr_mc', client: 'muse', actor: 'operator:rotate', reason: 'rotate' });
    expect(again.unchanged).toBe(true);
    expect(again.needsLaunch).toBe(false);
    expect(again.activeLease.leaseId).toBe(first.activeLease.leaseId);
    expect(db.getCurrentLease(repo.id, 'pr_mc')?.leaseId).toBe(first.activeLease.leaseId);

    // Without the hold, the same switch mints a fresh lease (existing behaviour).
    const plain = { ...repo, externalPrMc: undefined };
    const fresh = sm.switchRole({ repo: plain, role: 'pr_mc', client: 'muse', actor: 'operator:rotate', reason: 'rotate' });
    expect(fresh.activeLease.leaseId).not.toBe(first.activeLease.leaseId);
    db.close();
  });

  it('still lets an operator move the role to a different agent', () => {
    const db = new TelemetryDatabase(':memory:');
    const sm = new RoleStateMachine(db, () => makeAppConfig());
    const repo = externalRepo();
    const first = sm.switchRole({ repo, role: 'pr_mc', client: 'muse', actor: 'brett', reason: 'start' });
    const moved = sm.switchRole({ repo, role: 'pr_mc', client: 'github', actor: 'brett', reason: 'move', force: true });
    expect(moved.unchanged).toBeUndefined();
    expect(moved.activeLease.client).toBe('github');
    expect(moved.activeLease.leaseId).not.toBe(first.activeLease.leaseId);
    db.close();
  });

  it('never rotates on heartbeat or release (quota pressure, release target, age)', () => {
    const db = new TelemetryDatabase(':memory:');
    const sm = new RoleStateMachine(db, () => makeAppConfig());
    const repo = externalRepo({
      rotationPolicy: { ...createDefaultRepoConfig('acme', 'shop').rotationPolicy, minReleases: 1, maxReleases: 1, baseReleases: 1 },
    });
    const { activeLease } = sm.switchRole({ repo, role: 'pr_mc', client: 'muse', actor: 'brett', reason: 'start' });

    const hb = sm.recordHeartbeat({ repo, leaseId: activeLease.leaseId, quotaWarning: true });
    expect(hb.rotation.shouldRotate).toBe(false);
    expect(hb.lease.status).toBe('active');

    const rel = sm.recordRelease({ repo, leaseId: activeLease.leaseId, prNumber: 1, headSha: 'abcdef1', cycleMinutes: 5 });
    expect(rel.evaluation.shouldRotate).toBe(false);
    expect(rel.lease.status).toBe('active');
    expect(rel.lease.leaseId).toBe(activeLease.leaseId);

    // Same inputs without the hold do rotate, so the test is meaningful.
    const plain = { ...repo, externalPrMc: undefined };
    const plainHb = sm.recordHeartbeat({ repo: plain, leaseId: activeLease.leaseId, quotaWarning: true });
    expect(plainHb.rotation.shouldRotate).toBe(true);
    db.close();
  });

  it('keeps check_authority and heartbeat working and refuses a self handoff', () => {
    const db = new TelemetryDatabase(':memory:');
    const sm = new RoleStateMachine(db, () => makeAppConfig());
    const repo = externalRepo();
    const { activeLease } = sm.switchRole({ repo, role: 'pr_mc', client: 'muse', actor: 'brett', reason: 'start' });

    sm.recordHeartbeat({ repo, leaseId: activeLease.leaseId });
    const auth = sm.checkAuthority({ repo, role: 'pr_mc', leaseId: activeLease.leaseId, actionName: 'squash_merge' });
    expect(auth.authorized).toBe(true);
    expect(auth.action).toBe('proceed');

    expect(() =>
      sm.submitHandoff({ repo, role: 'pr_mc', leaseId: activeLease.leaseId, summary: 'done', actor: 'muse' }),
    ).toThrow(/held externally/);
    expect(db.getCurrentLease(repo.id, 'pr_mc')?.leaseId).toBe(activeLease.leaseId);
    db.close();
  });
});

describe('external PR MC: watchdogs only report', () => {
  it('records a stall but never fails over or rotates an external PR MC', async () => {
    const db = new TelemetryDatabase(':memory:');
    const app = makeAppConfig();
    const sm = new RoleStateMachine(db, () => app);
    const repo = externalRepo({ fallbackChain: ['muse', 'github'] });
    sm.switchRole({ repo, role: 'pr_mc', client: 'muse', actor: 'brett', reason: 'start' });

    // Sweep two hours after the lease started and the front PR was queued, with no check-in since.
    const later = Date.now() + 120 * 60_000;
    db.replaceOpenPrSnapshots(repo.id, [frontPr(repo.id, new Date().toISOString())]);

    const failovers: string[] = [];
    const rotations: string[] = [];
    const auditor = new ContinuousQueueAuditor(
      db,
      sm,
      new AlertDispatcher(() => app),
      (_r, reason) => {
        failovers.push(reason);
      },
      (_r, reason) => {
        rotations.push(reason);
      },
    );
    const res = await auditor.sweep(repo, later);
    expect(db.listAuditFindings(repo.id, 'open').some((f) => f.kind === 'queue_stalled')).toBe(true);
    expect(res.failoverTriggered).toBe(false);
    expect(res.rotationTriggered).toBe(false);
    expect(failovers).toHaveLength(0);
    expect(rotations).toHaveLength(0);
    db.close();
  });

  it('times a stall from the lease start, not from when the front PR was queued', async () => {
    const db = new TelemetryDatabase(':memory:');
    const app = makeAppConfig();
    const sm = new RoleStateMachine(db, () => app);
    const repo = createDefaultRepoConfig('acme', 'shop', { stallTimeoutMinutes: 15 });
    sm.switchRole({ repo, role: 'pr_mc', client: 'muse', actor: 'brett', reason: 'just assigned' });

    const twoHoursAgo = new Date(Date.now() - 120 * 60_000).toISOString();
    db.replaceOpenPrSnapshots(repo.id, [frontPr(repo.id, twoHoursAgo)]);

    const failovers: string[] = [];
    const auditor = new ContinuousQueueAuditor(db, sm, new AlertDispatcher(() => app), (_r, reason) => {
      failovers.push(reason);
    });
    const res = await auditor.sweep(repo);
    expect(res.failoverTriggered).toBe(false);
    expect(failovers).toHaveLength(0);
    expect(db.listAuditFindings(repo.id, 'open').some((f) => f.kind === 'queue_stalled')).toBe(false);
    db.close();
  });
});

describe('external PR MC: runtime', () => {
  it('skips launch, failover and scheduled rotation, and reports the role as external', async () => {
    const rt = new PrMcRuntime(mkdtempSync(path.join(os.tmpdir(), 'pr-mc-extprmc-')));
    const added = rt.addRepo({ owner: 'acme', name: 'shop' });
    const { activeLease } = rt.stateMachine.switchRole({ repo: added, role: 'pr_mc', client: 'muse', actor: 't', reason: 't' });
    const repo = rt.updateRepo(added.id, {
      fallbackChain: ['muse', 'github'],
      externalPrMc: { enabled: true, label: 'Muse (my own session)' },
    });

    const launch = await rt.launchers.launchOrWake({ repo, lease: activeLease });
    expect(launch.launched).toBe(false);
    expect(launch.mode).toBe('external_holder');

    await rt.handleAutoFailover(repo, 'pr_mc', 'Rate-limit or quota error detected');
    await rt.initiateScheduledRotation(repo, 'pr_mc', 'Reached adaptive release target');
    const current = rt.db.getCurrentLease(repo.id, 'pr_mc');
    expect(current?.leaseId).toBe(activeLease.leaseId);
    expect(current?.status).toBe('active');

    const liv = rt.getRoleLiveness(repo, 'pr_mc');
    expect(liv.state).toBe('external');
    expect(liv.notRunning).toBe(false);

    const switched = await rt.switchRole({ repoId: repo.id, role: 'pr_mc', client: 'muse', actor: 'operator:ui' });
    expect(switched.activeLease.leaseId).toBe(activeLease.leaseId);
    expect(switched.launch).toBeUndefined();
    rt.shutdown();
  });
});
