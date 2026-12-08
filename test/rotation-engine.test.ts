import { describe, expect, it } from 'vitest';
import { DEFAULT_FRICTION_WEIGHTS, DEFAULT_MIGRATION_POLICY, DEFAULT_ROTATION_POLICY } from '../src/core/config.js';
import { evaluateMigrationRotation, evaluatePrMcRotation } from '../src/core/rotation-engine.js';
import type { ReleaseRecord, RoleLease } from '../src/core/types.js';

function makeLease(overrides: Partial<RoleLease> = {}): RoleLease {
  return {
    leaseId: 'pr_mc-claude-test1',
    repoId: 'acme/app',
    role: 'pr_mc',
    client: 'claude',
    status: 'active',
    generation: 1,
    startedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
    releasesCompleted: 0,
    migrationsCompleted: 0,
    dynamicTarget: 25,
    frictionScore: 0,
    quotaWarning: false,
    estimatedTokens: 0,
    estimatedCostUsd: 0,
    ...overrides,
  };
}

function makeRelease(idx: number, overrides: Partial<ReleaseRecord> = {}): ReleaseRecord {
  const baseMs = Date.now() - 55 * 60_000;
  return {
    id: `acme/app#${100 + idx}`,
    repoId: 'acme/app',
    leaseId: 'pr_mc-claude-test1',
    client: 'claude',
    prNumber: 100 + idx,
    headSha: `abcdef${idx}12345`,
    mergedAt: new Date(baseMs + idx * 8 * 60_000).toISOString(),
    cycleMinutes: 7,
    ciRetries: 0,
    hadConflict: false,
    wasParked: false,
    failedVerification: false,
    changedFiles: 4,
    linesChanged: 120,
    pushCount: 1,
    ciMinutesUsed: 6,
    estimatedCiCostUsd: 0.05,
    cleanFirstTry: true,
    ...overrides,
  };
}

describe('Adaptive 10-40 Rotation Engine', () => {
  it('stretches dynamic target toward 40 during fast, clean merge runs', () => {
    const releases = Array.from({ length: 6 }, (_, i) => makeRelease(i, { cycleMinutes: 6 }));
    const lease = makeLease({ releasesCompleted: releases.length });
    const evalRes = evaluatePrMcRotation(lease, releases, DEFAULT_ROTATION_POLICY, DEFAULT_FRICTION_WEIGHTS);

    expect(evalRes.velocityAdjustment).toBeGreaterThanOrEqual(12);
    expect(evalRes.frictionPenalty).toBe(0);
    expect(evalRes.dynamicTarget).toBeGreaterThanOrEqual(37);
    expect(evalRes.dynamicTarget).toBeLessThanOrEqual(40);
    expect(evalRes.shouldRotate).toBe(false);
  });

  it('tightens dynamic target toward 10 under slow drags and high friction', () => {
    const releases = Array.from({ length: 10 }, (_, i) =>
      makeRelease(i, {
        cycleMinutes: 50,
        hadConflict: true,
        ciRetries: 2,
        wasParked: true,
        cleanFirstTry: false,
        mergedAt: new Date(Date.now() - (10 - i) * 45 * 60_000).toISOString(),
      }),
    );
    const lease = makeLease({
      startedAt: new Date(Date.now() - 8 * 60 * 60_000 + 600_000).toISOString(),
      releasesCompleted: releases.length,
    });
    const evalRes = evaluatePrMcRotation(lease, releases, DEFAULT_ROTATION_POLICY, DEFAULT_FRICTION_WEIGHTS);

    expect(evalRes.velocityAdjustment).toBeLessThan(0);
    expect(evalRes.frictionPenalty).toBeLessThanOrEqual(-10);
    expect(evalRes.dynamicTarget).toBe(10);
    expect(evalRes.shouldRotate).toBe(true);
  });

  it('triggers hard rotation when wall-clock session age ceiling is exceeded even with 0 merges', () => {
    const lease = makeLease({
      startedAt: new Date(Date.now() - 9 * 3_600_000).toISOString(),
      releasesCompleted: 2,
    });
    const evalRes = evaluatePrMcRotation(lease, [], DEFAULT_ROTATION_POLICY, DEFAULT_FRICTION_WEIGHTS);
    expect(evalRes.shouldRotate).toBe(true);
    expect(evalRes.reasons.some((r) => r.includes('age ceiling'))).toBe(true);
  });

  it('evaluates Migration Owner independent rotation and bookends', () => {
    const lease = makeLease({
      role: 'migration_owner',
      migrationsCompleted: 8,
      openingBookendAt: new Date().toISOString(),
    });
    const evalRes = evaluateMigrationRotation(lease, DEFAULT_MIGRATION_POLICY);
    expect(evalRes.shouldRotate).toBe(true);
    expect(evalRes.openingBookendRecorded).toBe(true);
    expect(evalRes.closingBookendRecorded).toBe(false);
  });
});
