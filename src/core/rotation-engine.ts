import type {
  FrictionWeights,
  MigrationRotationEvaluation,
  MigrationRotationPolicy,
  ReleaseRecord,
  RoleLease,
  RotationEvaluation,
  RotationPolicy,
} from './types.js';

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function computeFrictionPoints(
  releases: ReleaseRecord[],
  weights: FrictionWeights,
): number {
  let total = 0;
  for (const r of releases) {
    if (r.hadConflict) total += weights.conflict;
    if (r.ciRetries > 0) total += r.ciRetries * weights.ciRetry;
    if (r.wasParked) total += weights.parkedBlock;
    if (r.failedVerification) total += weights.failedVerify;
  }
  return Number(total.toFixed(2));
}

/**
 * Computes the adaptive 10-40 release rotation target for a PR Merge Coordinator lease.
 * Every adjustment is explicit and deterministic so both the dashboard and MCP tools
 * can show exact factor attribution.
 */
export function evaluatePrMcRotation(
  lease: RoleLease,
  leaseReleases: ReleaseRecord[],
  policy: RotationPolicy,
  weights: FrictionWeights,
  nowMs = Date.now(),
): RotationEvaluation {
  const startedMs = Date.parse(lease.startedAt);
  const ageHours = Math.max(0, (nowMs - startedMs) / 3_600_000);
  const releasesCompleted = Math.max(lease.releasesCompleted, leaseReleases.length);

  const cycleValues = leaseReleases
    .map((r) => r.cycleMinutes)
    .filter((v) => Number.isFinite(v) && v >= 0);
  const medianCycleMinutes = median(cycleValues);

  let mergesPerHour: number | null = null;
  if (leaseReleases.length >= 2) {
    const timestamps = leaseReleases.map((r) => Date.parse(r.mergedAt)).sort((a, b) => a - b);
    const spanHours = Math.max((timestamps[timestamps.length - 1] - timestamps[0]) / 3_600_000, 0.25);
    mergesPerHour = Number((leaseReleases.length / spanHours).toFixed(2));
  } else if (leaseReleases.length === 1 && ageHours > 0.05) {
    mergesPerHour = Number((1 / Math.max(ageHours, 0.25)).toFixed(2));
  }

  // 1. Velocity adjustment (-maxVelocityPenalty .. +maxVelocityBonus)
  let velocityAdjustment = 0;
  if (medianCycleMinutes !== null && leaseReleases.length >= policy.minSamplesForBonus) {
    if (medianCycleMinutes <= policy.fastCycleMinutes) {
      const rateFactor = mergesPerHour !== null
        ? clamp(mergesPerHour / Math.max(policy.fastMergesPerHour, 0.5), 0.5, 1)
        : 0.75;
      velocityAdjustment = Math.round(policy.maxVelocityBonus * rateFactor);
    } else if (medianCycleMinutes >= policy.slowCycleMinutes) {
      const overRatio = clamp(
        (medianCycleMinutes - policy.slowCycleMinutes) / Math.max(policy.slowCycleMinutes, 10),
        0.4,
        1,
      );
      velocityAdjustment = -Math.round(policy.maxVelocityPenalty * overRatio);
    } else {
      // Smooth linear interpolation between fastCycleMinutes (+bonus) and slowCycleMinutes (-penalty)
      const midpoint = (policy.fastCycleMinutes + policy.slowCycleMinutes) / 2;
      if (medianCycleMinutes < midpoint) {
        const ratio = (midpoint - medianCycleMinutes) / Math.max(midpoint - policy.fastCycleMinutes, 1);
        velocityAdjustment = Math.round(policy.maxVelocityBonus * 0.65 * ratio);
      } else if (medianCycleMinutes > midpoint) {
        const ratio = (medianCycleMinutes - midpoint) / Math.max(policy.slowCycleMinutes - midpoint, 1);
        velocityAdjustment = -Math.round(policy.maxVelocityPenalty * 0.65 * ratio);
      }
    }
  } else if (medianCycleMinutes !== null && medianCycleMinutes >= policy.slowCycleMinutes) {
    // Even before minSamplesForBonus, very slow drags start tightening the budget conservatively
    velocityAdjustment = -Math.round(policy.maxVelocityPenalty * 0.5);
  }

  // 2. Friction penalty (0 .. -maxFrictionPenalty)
  const frictionPoints = computeFrictionPoints(leaseReleases, weights);
  const rawFrictionPenalty = Math.floor(frictionPoints / Math.max(weights.pointsPerRelease, 0.5));
  const frictionPenalty =
    rawFrictionPenalty === 0 ? 0 : -clamp(rawFrictionPenalty, 0, policy.maxFrictionPenalty);

  // 3. Final clamped target strictly within [minReleases, maxReleases] (default [10, 40])
  const dynamicTarget = clamp(
    policy.baseReleases + velocityAdjustment + frictionPenalty,
    policy.minReleases,
    policy.maxReleases,
  );

  const remainingReleases = Math.max(0, dynamicTarget - releasesCompleted);
  const reasons: string[] = [];

  if (releasesCompleted >= dynamicTarget) {
    reasons.push(`Reached adaptive release target (${releasesCompleted}/${dynamicTarget})`);
  }
  if (ageHours >= policy.hardAgeHours) {
    reasons.push(`Reached hard session age ceiling (${ageHours.toFixed(1)}h / ${policy.hardAgeHours}h)`);
  }
  if (lease.quotaWarning) {
    reasons.push('Agent reported quota or rate-limit pressure');
  }

  const shouldRotate = reasons.length > 0;
  const shouldWarn =
    !shouldRotate &&
    (remainingReleases <= 2 || ageHours >= policy.softAgeHours);

  if (shouldWarn && remainingReleases <= 2) {
    reasons.push(`Approaching adaptive target (${remainingReleases} release${remainingReleases === 1 ? '' : 's'} remaining)`);
  }
  if (shouldWarn && ageHours >= policy.softAgeHours) {
    reasons.push(`Approaching session age cap (${ageHours.toFixed(1)}h / ${policy.hardAgeHours}h)`);
  }

  let projectedEtaMinutes: number | null = null;
  if (!shouldRotate && mergesPerHour && mergesPerHour > 0) {
    const byReleases = (remainingReleases / mergesPerHour) * 60;
    const byAge = Math.max(0, (policy.hardAgeHours - ageHours) * 60);
    projectedEtaMinutes = Math.round(Math.min(byReleases, byAge));
  } else if (!shouldRotate) {
    projectedEtaMinutes = Math.round(Math.max(0, (policy.hardAgeHours - ageHours) * 60));
  }

  return {
    leaseId: lease.leaseId,
    releasesCompleted,
    baseReleases: policy.baseReleases,
    velocityAdjustment,
    frictionPenalty,
    frictionPoints,
    dynamicTarget,
    remainingReleases,
    medianCycleMinutes: medianCycleMinutes === null ? null : Number(medianCycleMinutes.toFixed(1)),
    mergesPerHour,
    ageHours: Number(ageHours.toFixed(2)),
    softAgeHours: policy.softAgeHours,
    hardAgeHours: policy.hardAgeHours,
    shouldWarn,
    shouldRotate,
    reasons,
    projectedEtaMinutes,
  };
}

/**
 * Evaluates independent rotation rules for a Migration Owner lease.
 * Migration Owners rotate per N applied migrations or daily ceiling and track
 * opening/closing full schema check bookends.
 */
export function evaluateMigrationRotation(
  lease: RoleLease,
  policy: MigrationRotationPolicy,
  nowMs = Date.now(),
): MigrationRotationEvaluation {
  const ageHours = Math.max(0, (nowMs - Date.parse(lease.startedAt)) / 3_600_000);
  const reasons: string[] = [];

  if (lease.migrationsCompleted >= policy.maxMigrationsPerLease) {
    reasons.push(
      `Reached migration lease budget (${lease.migrationsCompleted}/${policy.maxMigrationsPerLease})`,
    );
  }
  if (ageHours >= policy.maxAgeHours) {
    reasons.push(`Reached migration session age ceiling (${ageHours.toFixed(1)}h / ${policy.maxAgeHours}h)`);
  }
  if (lease.quotaWarning) {
    reasons.push('Migration owner reported quota or rate-limit pressure');
  }

  return {
    leaseId: lease.leaseId,
    migrationsCompleted: lease.migrationsCompleted,
    maxMigrations: policy.maxMigrationsPerLease,
    ageHours: Number(ageHours.toFixed(2)),
    maxAgeHours: policy.maxAgeHours,
    openingBookendRecorded: Boolean(lease.openingBookendAt),
    closingBookendRecorded: Boolean(lease.closingBookendAt),
    shouldRotate: reasons.length > 0,
    reasons,
  };
}
