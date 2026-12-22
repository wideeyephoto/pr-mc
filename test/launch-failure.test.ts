import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDefaultRepoConfig, defaultClientConfigs } from '../src/core/config.js';
import { TelemetryDatabase } from '../src/core/db.js';
import { RoleStateMachine } from '../src/core/state-machine.js';
import type { AppConfig } from '../src/core/types.js';
import { HybridLauncherSupervisor } from '../src/launchers/index.js';

describe('a launch that throws', () => {
  it('reports a failed launch and logs why, instead of throwing', async () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'prmc-launchfail-'));
    const db = new TelemetryDatabase(path.join(dataDir, 'db.sqlite'));
    const repo = createDefaultRepoConfig('acme', 'shop');
    repo.apiOnlyPrMc = true;
    repo.writeMode = 'live';
    // A broken saved script that makes hydration throw
    const app = {
      dataDir,
      port: 4317,
      bindAddress: '127.0.0.1',
      worktreeRoot: dataDir,
      clients: defaultClientConfigs(),
      repos: [repo],
    } as unknown as AppConfig;
    const sm = new RoleStateMachine(db, () => app);
    const { activeLease } = sm.switchRole({ repo, role: 'pr_mc', client: 'muse', actor: 't', reason: 't' });
    const launcher = new HybridLauncherSupervisor(() => app, db, {} as never);
    const brokenRepo = { ...repo, preset: undefined } as unknown as typeof repo;
    const out = await launcher.launchOrWake({ repo: brokenRepo, lease: activeLease });
    expect(out.failed).toBe(true);
    expect(out.launched).toBe(false);
    expect(out.detail).toMatch(/Could not start muse/);
    expect(launcher.getConsoleLines(repo.id).some((l) => l.stream === 'stderr' && /Could not start muse/.test(l.text))).toBe(true);
  });
});
