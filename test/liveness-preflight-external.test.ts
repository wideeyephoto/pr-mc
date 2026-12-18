import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDefaultRepoConfig, defaultClientConfigs } from '../src/core/config.js';
import { TelemetryDatabase } from '../src/core/db.js';
import { PrMcRuntime } from '../src/core/runtime.js';
import { RoleStateMachine } from '../src/core/state-machine.js';
import type { AppConfig } from '../src/core/types.js';
import { preflightClient } from '../src/launchers/preflight.js';
import { upsertTomlTable } from '../src/mcp/installer.js';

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

function makeRuntime(): PrMcRuntime {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pr-mc-live-'));
  return new PrMcRuntime(dir);
}

describe('preflight checks', () => {
  it('fails for a program path that does not exist and passes for GitHub Agents', async () => {
    const app = makeAppConfig();
    const missing = await preflightClient(app, 'codex', {
      binaryPathOverride: path.join(os.tmpdir(), 'definitely-not-here', 'codex.exe'),
    });
    expect(missing.ok).toBe(false);
    expect(missing.detail).toMatch(/No program at/);

    const gh = await preflightClient(app, 'github');
    expect(gh.ok).toBe(true);
  });

  it('passes when the program starts and reports a version', async () => {
    const app = makeAppConfig();
    const ok = await preflightClient(app, 'codex', { binaryPathOverride: process.execPath });
    expect(ok.ok).toBe(true);
    expect(ok.version).toMatch(/^v\d+/);
  });

  it('fails Antigravity when PR-MC is not running inside the Antigravity IDE', async () => {
    const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
    delete process.env.ANTIGRAVITY_LS_ADDRESS;
    const res = await preflightClient(makeAppConfig(), 'antigravity');
    expect(res.ok).toBe(false);
    if (prevAddr) process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
  });
});

describe('launch rollback', () => {
  it('restores the previous holder when a switch launch fails', () => {
    const db = new TelemetryDatabase(':memory:');
    const app = makeAppConfig();
    const repo = createDefaultRepoConfig('acme', 'shop');
    const sm = new RoleStateMachine(db, () => app);

    const first = sm.switchRole({ repo, role: 'pr_mc', client: 'github', actor: 'brett', reason: 'initial' });
    const second = sm.switchRole({ repo, role: 'pr_mc', client: 'grok', actor: 'brett', reason: 'try grok' });
    expect(second.mode).toBe('immediate');

    const { restoredLease } = sm.rollbackFailedLaunch({
      repo,
      role: 'pr_mc',
      failedLease: second.activeLease,
      previousLease: second.previousLease,
      reason: 'grok binary not found',
      actor: 'brett',
    });
    expect(restoredLease?.leaseId).toBe(first.activeLease.leaseId);
    const current = db.getCurrentLease(repo.id, 'pr_mc');
    expect(current?.client).toBe('github');
    expect(current?.status).toBe('active');
    expect(db.getLease(second.activeLease.leaseId)?.status).toBe('revoked');
  });
});

describe('role liveness', () => {
  it('reports never_launched, starting and alive for local agents and remote for GitHub', () => {
    const rt = makeRuntime();
    const repo = rt.addRepo({ owner: 'acme', name: 'shop' });
    const lease = rt.stateMachine.switchRole({ repo, role: 'pr_mc', client: 'grok', actor: 't', reason: 't' }).activeLease;
    const started = Date.parse(lease.startedAt);

    expect(rt.getRoleLiveness(repo, 'pr_mc', started + 30_000).state).toBe('starting');
    const never = rt.getRoleLiveness(repo, 'pr_mc', started + 10 * 60_000);
    expect(never.state).toBe('never_launched');
    expect(never.notRunning).toBe(true);

    rt.stateMachine.recordHeartbeat({ repo, leaseId: lease.leaseId });
    const alive = rt.getRoleLiveness(repo, 'pr_mc');
    expect(alive.state).toBe('alive');
    expect(alive.notRunning).toBe(false);

    rt.stateMachine.switchRole({ repo, role: 'migration_owner', client: 'github', actor: 't', reason: 't' });
    expect(rt.getRoleLiveness(repo, 'migration_owner').state).toBe('remote');
    rt.shutdown();
  });

  it('flags a live process that never checks in after the grace period', () => {
    const rt = makeRuntime();
    const repo = rt.addRepo({ owner: 'acme', name: 'shop' });
    const lease = rt.stateMachine.switchRole({ repo, role: 'pr_mc', client: 'claude', actor: 't', reason: 't' }).activeLease;
    rt.db.upsertLease({ ...lease, processPid: process.pid });
    const liv = rt.getRoleLiveness(repo, 'pr_mc', Date.parse(lease.startedAt) + 10 * 60_000);
    expect(liv.state).toBe('never_checked_in');
    expect(liv.processAlive).toBe(true);
    rt.shutdown();
  });
});

describe('external Migration Owner', () => {
  it('refuses to assign a local Migration Owner and reports the role as external', async () => {
    const rt = makeRuntime();
    const repo = rt.addRepo({ owner: 'acme', name: 'shop' });
    rt.stateMachine.switchRole({ repo, role: 'migration_owner', client: 'claude', actor: 't', reason: 't' });
    const updated = rt.updateRepo(repo.id, {
      externalMigrationOwner: { enabled: true, label: 'Claude cloud thread' },
    });

    await expect(
      rt.switchRole({ repoId: updated.id, role: 'migration_owner', client: 'codex' }),
    ).rejects.toThrow(/held externally/);

    const liv = rt.getRoleLiveness(updated, 'migration_owner');
    expect(liv.state).toBe('external');
    expect(liv.notRunning).toBe(false);

    const launch = await rt.launchers.launchOrWake({
      repo: updated,
      lease: rt.db.getCurrentLease(updated.id, 'migration_owner')!,
    });
    expect(launch.launched).toBe(false);
    expect(launch.mode).toBe('external_holder');
    rt.shutdown();
  });
});

describe('TOML MCP registration', () => {
  it('adds and replaces one table without touching others', () => {
    const doc = '[marketplace]\nx = true\n';
    const added = upsertTomlTable(doc, 'mcp_servers.pr-mc', ['url = "http://a"', 'enabled = true']);
    expect(added).toContain('[marketplace]\nx = true');
    expect(added).toContain('[mcp_servers.pr-mc]\nurl = "http://a"\nenabled = true');

    const replaced = upsertTomlTable(added, 'mcp_servers.pr-mc', ['url = "http://b"', 'enabled = true']);
    expect(replaced).toContain('url = "http://b"');
    expect(replaced).not.toContain('http://a');
    expect(replaced).toContain('[marketplace]');
  });
});
