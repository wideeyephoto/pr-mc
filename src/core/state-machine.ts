import crypto from 'node:crypto';
import type { TelemetryDatabase } from './db.js';
import { externalHolder, withoutRotation } from './external.js';
import { evaluateMigrationRotation, evaluatePrMcRotation } from './rotation-engine.js';
import type {
  AgentClientId,
  AppConfig,
  CanonicalRolesFile,
  MigrationRotationEvaluation,
  ReleaseRecord,
  RepoConfig,
  RoleLease,
  RoleType,
  RotationEvaluation,
} from './types.js';

export interface AuthorityDecision {
  authorized: boolean;
  action: 'proceed' | 'drain_only' | 'stand_down';
  reason: string;
  activeLeaseId?: string;
  activeClient?: AgentClientId;
  generation: number;
}

export interface SwitchResult {
  mode: 'immediate' | 'draining';
  generation: number;
  previousLease: RoleLease | null;
  activeLease: RoleLease;
  needsLaunch: boolean;
  /** True when the switch kept the existing lease (same agent, role held externally). */
  unchanged?: boolean;
}

export class RoleStateMachine {
  constructor(
    private readonly db: TelemetryDatabase,
    private readonly getAppConfig: () => AppConfig,
  ) {}

  private nextGeneration(repoId: string): number {
    const rt = this.db.getRepoRuntime(repoId);
    const next = rt.generation + 1;
    const app = this.getAppConfig();
    this.db.upsertRepoRuntime({
      ...rt,
      generation: next,
      activeHostId: app.hostId,
      activeHostName: app.hostName,
      hostHeartbeatAt: new Date().toISOString(),
    });
    return next;
  }

  private enforceSeparationOfDuties(
    repo: RepoConfig,
    targetRole: RoleType,
    targetClient: AgentClientId,
    incomingSessionId?: string,
  ): void {
    if (!repo.separationOfDuties) return;
    const oppositeRole: RoleType = targetRole === 'pr_mc' ? 'migration_owner' : 'pr_mc';
    const oppositeLease = this.db.getCurrentLease(repo.id, oppositeRole);
    if (!oppositeLease || oppositeLease.status !== 'active') return;

    if (repo.strictVendorSeparation && oppositeLease.client === targetClient) {
      throw new Error(
        `Separation of Duties is active (strict vendor mode): ${targetClient} already holds ${oppositeRole}. Pick a different agent or relax strict vendor separation in Settings.`,
      );
    }
    if (
      incomingSessionId &&
      oppositeLease.sessionId &&
      oppositeLease.sessionId === incomingSessionId
    ) {
      throw new Error(
        `Separation of Duties violation: session ${incomingSessionId} already holds ${oppositeRole}.`,
      );
    }
  }

  public switchRole(params: {
    repo: RepoConfig;
    role: RoleType;
    client: AgentClientId;
    actor: string;
    reason: string;
    force?: boolean;
  }): SwitchResult {
    const { repo, role, client, actor, reason, force = false } = params;
    this.enforceSeparationOfDuties(repo, role, client);

    const now = new Date().toISOString();
    const current = this.db.getCurrentLease(repo.id, role);

    // A role held externally keeps its lease id when it is "switched" to the agent that already holds
    // it: the external agent only knows the id it was given, so a fresh id would strand it.
    if (current && current.client === client && externalHolder(repo, role)) {
      const kept: RoleLease =
        current.status === 'active'
          ? current
          : { ...current, status: 'active', pendingSuccessor: undefined, pendingReason: undefined };
      if (kept !== current) this.db.upsertLease(kept);
      this.db.recordAuditEvent(
        repo.id,
        'role_switch_unchanged',
        actor,
        `Kept ${role} lease ${kept.leaseId}: ${client} already holds it and the role is held externally (${reason})`,
        { leaseId: kept.leaseId, generation: kept.generation },
      );
      return {
        mode: 'immediate',
        generation: this.db.getRepoRuntime(repo.id).generation,
        previousLease: current,
        activeLease: kept,
        needsLaunch: false,
        unchanged: true,
      };
    }

    // If incumbent is actively working an in-flight PR/migration and not forced, enter graceful drain
    const incumbentBusy =
      current &&
      current.status === 'active' &&
      !force &&
      (current.activePrNumber !== undefined ||
        (current.lastHeartbeatAt &&
          Date.now() - Date.parse(current.lastHeartbeatAt) < 120_000));

    if (current && incumbentBusy) {
      const generation = this.nextGeneration(repo.id);
      const draining: RoleLease = {
        ...current,
        status: 'draining',
        generation,
        pendingSuccessor: client,
        pendingReason: reason,
      };
      this.db.upsertLease(draining);
      this.db.insertMessage({
        id: crypto.randomUUID(),
        repoId: repo.id,
        fromAgent: actor,
        toRole: role,
        toClient: current.client,
        kind: 'stand_down',
        subject: `Graceful drain requested -> ${client}`,
        body: `Finish only your current in-flight item, call submit_handoff, then stop. Successor: ${client}. Reason: ${reason}`,
        createdAt: now,
      });
      this.db.recordAuditEvent(
        repo.id,
        'role_drain_requested',
        actor,
        `Requested graceful drain of ${role} (${current.client} -> ${client}): ${reason}`,
        { leaseId: current.leaseId, pendingSuccessor: client, generation },
      );
      return {
        mode: 'draining',
        generation,
        previousLease: current,
        activeLease: draining,
        needsLaunch: false,
      };
    }

    // Immediate promotion (either idle incumbent, no incumbent, or forced cutover)
    const generation = this.nextGeneration(repo.id);
    if (current) {
      const closed: RoleLease = {
        ...current,
        status: force ? 'revoked' : 'retired',
        endedAt: now,
        pendingSuccessor: undefined,
        handoffSummary:
          current.handoffSummary ||
          (force ? `Force cutover to ${client}: ${reason}` : `Retired on switch to ${client}: ${reason}`),
      };
      this.db.upsertLease(closed);
      this.db.insertMessage({
        id: crypto.randomUUID(),
        repoId: repo.id,
        fromAgent: actor,
        toRole: role,
        toClient: current.client,
        kind: 'stand_down',
        subject: force ? `Lease revoked (force cutover -> ${client})` : `Lease retired -> ${client}`,
        body: `Lease ${current.leaseId} is no longer active. Do not merge or apply migrations. Active owner is now ${client}.`,
        createdAt: now,
      });
    }

    const freshLease: RoleLease = {
      leaseId: `${role}-${client}-${crypto.randomBytes(4).toString('hex')}`,
      repoId: repo.id,
      role,
      client,
      status: 'active',
      generation,
      startedAt: now,
      releasesCompleted: 0,
      migrationsCompleted: 0,
      dynamicTarget:
        role === 'pr_mc'
          ? repo.rotationPolicy.baseReleases
          : repo.migrationRotationPolicy.maxMigrationsPerLease,
      frictionScore: 0,
      quotaWarning: false,
      estimatedTokens: 0,
      estimatedCostUsd: 0,
    };
    this.db.upsertLease(freshLease);

    this.db.recordAuditEvent(
      repo.id,
      force ? 'role_force_cutover' : 'role_switched',
      actor,
      `${force ? 'Force cutover' : 'Assigned'} ${role} to ${client} (lease ${freshLease.leaseId}): ${reason}`,
      { previousLeaseId: current?.leaseId, newLeaseId: freshLease.leaseId, generation },
    );

    return {
      mode: 'immediate',
      generation,
      previousLease: current,
      activeLease: freshLease,
      needsLaunch: true,
    };
  }

  /**
   * Undo an immediate switch whose launch failed, so the dashboard never shows an
   * "active" lease that nobody is running. The previous holder (if any) is restored.
   */
  public rollbackFailedLaunch(params: {
    repo: RepoConfig;
    role: RoleType;
    failedLease: RoleLease;
    previousLease: RoleLease | null;
    reason: string;
    actor: string;
  }): { restoredLease: RoleLease | null; generation: number } {
    const { repo, role, failedLease, previousLease, reason, actor } = params;
    const now = new Date().toISOString();
    const current = this.db.getLease(failedLease.leaseId) ?? failedLease;
    this.db.upsertLease({
      ...current,
      status: 'revoked',
      endedAt: now,
      handoffSummary: `Launch failed, switch rolled back: ${reason}`.slice(0, 500),
    });

    const generation = this.nextGeneration(repo.id);
    let restoredLease: RoleLease | null = null;
    if (previousLease && (previousLease.status === 'active' || previousLease.status === 'draining')) {
      restoredLease = {
        ...previousLease,
        status: 'active',
        generation,
        endedAt: undefined,
        pendingSuccessor: undefined,
        pendingReason: undefined,
        handoffSummary: undefined,
      };
      this.db.upsertLease(restoredLease);
      this.db.insertMessage({
        id: crypto.randomUUID(),
        repoId: repo.id,
        fromAgent: actor,
        toRole: role,
        toClient: previousLease.client,
        kind: 'directive',
        subject: `Switch to ${failedLease.client} failed; you remain active`,
        body: `The switch of ${role} to ${failedLease.client} was rolled back because the launch failed (${reason.slice(0, 200)}). Lease ${previousLease.leaseId} is active again.`,
        createdAt: now,
      });
    }

    this.db.recordAuditEvent(
      repo.id,
      'role_switch_rolled_back',
      actor,
      `Rolled back ${role} switch to ${failedLease.client}: ${reason}${restoredLease ? ` (restored ${restoredLease.client}, lease ${restoredLease.leaseId})` : ' (no previous holder to restore)'}`.slice(0, 600),
      { failedLeaseId: failedLease.leaseId, restoredLeaseId: restoredLease?.leaseId, generation },
    );
    return { restoredLease, generation };
  }

  public submitHandoff(params: {
    repo: RepoConfig;
    role: RoleType;
    leaseId: string;
    summary: string;
    nextClientOverride?: AgentClientId;
    actor: string;
  }): { retiredLease: RoleLease; newLease: RoleLease } {
    const { repo, role, leaseId, summary, nextClientOverride, actor } = params;
    const current = this.db.getLease(leaseId);
    if (!current || current.repoId !== repo.id || current.role !== role) {
      throw new Error(`Unknown lease ${leaseId} for ${repo.id} (${role}).`);
    }
    if (current.status !== 'active' && current.status !== 'draining') {
      throw new Error(`Lease ${leaseId} is already ${current.status}.`);
    }
    // An externally held PR MC keeps one lease until an operator switches it; it never hands itself off.
    const external = role === 'pr_mc' ? externalHolder(repo, 'pr_mc') : undefined;
    if (external) {
      throw new Error(
        `The PR MC is held externally by ${external.label || 'an external agent'}, so PR-MC does not hand it off. Keep using lease ${leaseId}; an operator can switch the role in PR-MC if it should move.`,
      );
    }

    const now = new Date().toISOString();
    const targetClient = nextClientOverride || current.pendingSuccessor || current.client;
    const generation = this.nextGeneration(repo.id);

    // Check migration owner closing bookend requirement
    if (
      role === 'migration_owner' &&
      repo.migrationRotationPolicy.requireBookendChecks &&
      !current.closingBookendAt
    ) {
      this.db.upsertAuditFinding({
        id: `missing-bookend-${current.leaseId}`,
        repoId: repo.id,
        kind: 'missing_migration_bookend',
        severity: 'warning',
        title: `Migration Owner ${current.client} closed lease without closing full schema check`,
        detail: `Lease ${current.leaseId} submitted handoff before record_migration_bookend(phase="closing") was called.`,
        status: 'open',
        detectedAt: now,
      });
    }

    const retiredLease: RoleLease = {
      ...current,
      status: 'retired',
      endedAt: now,
      activePrNumber: undefined,
      handoffSummary: summary,
    };
    this.db.upsertLease(retiredLease);

    const newLease: RoleLease = {
      leaseId: `${role}-${targetClient}-${crypto.randomBytes(4).toString('hex')}`,
      repoId: repo.id,
      role,
      client: targetClient,
      status: 'active',
      generation,
      startedAt: now,
      releasesCompleted: 0,
      migrationsCompleted: 0,
      dynamicTarget:
        role === 'pr_mc'
          ? repo.rotationPolicy.baseReleases
          : repo.migrationRotationPolicy.maxMigrationsPerLease,
      frictionScore: 0,
      quotaWarning: false,
      estimatedTokens: 0,
      estimatedCostUsd: 0,
    };
    this.db.upsertLease(newLease);

    this.db.recordAuditEvent(
      repo.id,
      'lease_handoff_completed',
      actor,
      `Graceful handoff for ${role}: ${retiredLease.client} (${retiredLease.releasesCompleted} releases) -> fresh ${newLease.client} (${newLease.leaseId})`,
      { retiredLeaseId: retiredLease.leaseId, newLeaseId: newLease.leaseId, generation },
    );

    return { retiredLease, newLease };
  }

  public triggerFailover(params: {
    repo: RepoConfig;
    role: RoleType;
    reason: string;
    excludeClients?: AgentClientId[];
  }): { failedLease: RoleLease | null; newLease: RoleLease } {
    const { repo, role, reason, excludeClients = [] } = params;
    const now = new Date().toISOString();
    const current = this.db.getCurrentLease(repo.id, role);
    const excluded = new Set<AgentClientId>(excludeClients);
    if (current) excluded.add(current.client);

    // Respect strict vendor separation if active
    const oppositeRole: RoleType = role === 'pr_mc' ? 'migration_owner' : 'pr_mc';
    const opposite = this.db.getCurrentLease(repo.id, oppositeRole);
    if (repo.separationOfDuties && repo.strictVendorSeparation && opposite) {
      excluded.add(opposite.client);
    }

    const app = this.getAppConfig();
    const candidate =
      repo.fallbackChain.find((c) => !excluded.has(c) && app.clients[c]?.enabled) ||
      repo.fallbackChain.find((c) => !excluded.has(c)) ||
      current?.client ||
      'claude';

    const generation = this.nextGeneration(repo.id);
    let failedLease: RoleLease | null = null;
    if (current) {
      failedLease = {
        ...current,
        status: 'failed_over',
        endedAt: now,
        handoffSummary: `Automatic failover to ${candidate}: ${reason}`,
      };
      this.db.upsertLease(failedLease);
    }

    const newLease: RoleLease = {
      leaseId: `${role}-${candidate}-${crypto.randomBytes(4).toString('hex')}`,
      repoId: repo.id,
      role,
      client: candidate,
      status: 'active',
      generation,
      startedAt: now,
      releasesCompleted: 0,
      migrationsCompleted: 0,
      dynamicTarget:
        role === 'pr_mc'
          ? repo.rotationPolicy.baseReleases
          : repo.migrationRotationPolicy.maxMigrationsPerLease,
      frictionScore: 0,
      quotaWarning: false,
      estimatedTokens: 0,
      estimatedCostUsd: 0,
    };
    this.db.upsertLease(newLease);

    this.db.upsertAuditFinding({
      id: `failover-${newLease.leaseId}`,
      repoId: repo.id,
      kind: 'coordinator_failover',
      severity: 'warning',
      title: `Auto-failover for ${role}: ${current?.client ?? 'none'} -> ${candidate}`,
      detail: reason,
      status: 'open',
      detectedAt: now,
    });

    this.db.recordAuditEvent(
      repo.id,
      'role_failover',
      'pr-mc:watchdog',
      `Auto-failover ${role} from ${current?.client ?? 'none'} to ${candidate}: ${reason}`,
      { failedLeaseId: current?.leaseId, newLeaseId: newLease.leaseId, generation },
    );

    return { failedLease, newLease };
  }

  public checkAuthority(params: {
    repo: RepoConfig;
    role: RoleType;
    leaseId?: string;
    client?: AgentClientId;
    prNumber?: number;
    actionName?: string;
  }): AuthorityDecision {
    const { repo, role, leaseId, client, prNumber, actionName = 'privileged_action' } = params;
    const rt = this.db.getRepoRuntime(repo.id);
    const current = this.db.getCurrentLease(repo.id, role);

    if (!current) {
      return {
        authorized: false,
        action: 'stand_down',
        reason: `No active ${role} lease is assigned for ${repo.id}.`,
        generation: rt.generation,
      };
    }

    const leaseMatches = leaseId ? current.leaseId === leaseId : client === current.client;
    if (!leaseMatches) {
      const now = new Date().toISOString();
      this.db.upsertAuditFinding({
        id: `split-brain-${repo.id}-${Date.now()}`,
        repoId: repo.id,
        kind: 'split_brain_attempt',
        severity: 'critical',
        prNumber,
        title: `Blocked unauthorized ${role} action from ${client ?? leaseId ?? 'unknown'}`,
        detail: `Caller attempted ${actionName} with lease=${leaseId ?? 'none'} client=${client ?? 'unknown'}, but active ${role} is ${current.client} (${current.leaseId}, gen ${current.generation}).`,
        status: 'open',
        detectedAt: now,
      });
      this.db.recordAuditEvent(
        repo.id,
        'split_brain_blocked',
        client ?? leaseId ?? 'unknown',
        `Blocked ${actionName} for ${role}; active lease belongs to ${current.client} (${current.leaseId})`,
        { prNumber, callerLeaseId: leaseId, activeLeaseId: current.leaseId },
      );
      return {
        authorized: false,
        action: 'stand_down',
        reason: `Superseded. Active ${role} is ${current.client} (lease ${current.leaseId}, generation ${current.generation}). Stop immediately.`,
        activeLeaseId: current.leaseId,
        activeClient: current.client,
        generation: current.generation,
      };
    }

    if (current.status === 'draining') {
      const isInFlightPr = prNumber !== undefined && current.activePrNumber === prNumber;
      return {
        authorized: isInFlightPr,
        action: 'drain_only',
        reason: isInFlightPr
          ? `Lease ${current.leaseId} is draining. Complete PR #${prNumber}, then call submit_handoff and stop.`
          : `Lease ${current.leaseId} is draining toward ${current.pendingSuccessor ?? current.client}. Do not pick up new work; call submit_handoff now.`,
        activeLeaseId: current.leaseId,
        activeClient: current.client,
        generation: current.generation,
      };
    }

    return {
      authorized: true,
      action: 'proceed',
      reason: `Authorized as active ${role} (${current.client}, lease ${current.leaseId}).`,
      activeLeaseId: current.leaseId,
      activeClient: current.client,
      generation: current.generation,
    };
  }

  public recordHeartbeat(params: {
    repo: RepoConfig;
    leaseId: string;
    activePrNumber?: number | null;
    sessionId?: string;
    quotaWarning?: boolean;
    tokensDelta?: number;
    costUsdDelta?: number;
  }): { lease: RoleLease; rotation: RotationEvaluation | MigrationRotationEvaluation } {
    const lease = this.db.getLease(params.leaseId);
    if (!lease || lease.repoId !== params.repo.id) {
      throw new Error(`Lease ${params.leaseId} not found for ${params.repo.id}.`);
    }
    const now = new Date().toISOString();
    const updated: RoleLease = {
      ...lease,
      lastHeartbeatAt: now,
      activePrNumber:
        params.activePrNumber === undefined
          ? lease.activePrNumber
          : params.activePrNumber === null
            ? undefined
            : params.activePrNumber,
      sessionId: params.sessionId ?? lease.sessionId,
      quotaWarning: params.quotaWarning ?? lease.quotaWarning,
      estimatedTokens: lease.estimatedTokens + Math.max(0, params.tokensDelta ?? 0),
      estimatedCostUsd: Number(
        (lease.estimatedCostUsd + Math.max(0, params.costUsdDelta ?? 0)).toFixed(4),
      ),
    };
    this.db.upsertLease(updated);
    this.db.upsertAgentPresence({
      key: `${params.repo.id}:${updated.role}:${updated.client}`,
      repoId: params.repo.id,
      agentId: updated.sessionId || updated.leaseId,
      client: updated.client,
      role: updated.role,
      leaseId: updated.leaseId,
      activePrNumber: updated.activePrNumber,
      status: updated.status,
      lastSeenAt: now,
    });

    const evaluated =
      updated.role === 'pr_mc'
        ? evaluatePrMcRotation(
            updated,
            this.db.listReleasesByLease(updated.leaseId),
            params.repo.rotationPolicy,
            params.repo.frictionWeights,
          )
        : evaluateMigrationRotation(updated, params.repo.migrationRotationPolicy);
    // An externally held role is never rotated (release target, session age or quota pressure).
    const rotation = externalHolder(params.repo, updated.role) ? withoutRotation(evaluated) : evaluated;

    if (rotation.shouldRotate && updated.status === 'active') {
      const draining: RoleLease = {
        ...updated,
        status: 'draining',
        pendingSuccessor: updated.client,
        pendingReason: rotation.reasons.join('; '),
      };
      this.db.upsertLease(draining);
      return { lease: draining, rotation };
    }

    return { lease: updated, rotation };
  }

  public recordRelease(params: {
    repo: RepoConfig;
    leaseId: string;
    prNumber: number;
    headSha: string;
    cycleMinutes: number;
    handoffToQueueMinutes?: number;
    queueWaitMinutes?: number;
    ciRunnerWaitMinutes?: number;
    ciDurationMinutes?: number;
    deployMinutes?: number;
    ciRetries?: number;
    hadConflict?: boolean;
    wasParked?: boolean;
    failedVerification?: boolean;
    changedFiles?: number;
    linesChanged?: number;
    pushCount?: number;
    ciMinutesUsed?: number;
  }): { lease: RoleLease; release: ReleaseRecord; evaluation: RotationEvaluation } {
    const lease = this.db.getLease(params.leaseId);
    if (!lease || lease.repoId !== params.repo.id || lease.role !== 'pr_mc') {
      throw new Error(`PR MC lease ${params.leaseId} not found for ${params.repo.id}.`);
    }

    const now = new Date().toISOString();
    const ciRetries = params.ciRetries ?? 0;
    const hadConflict = params.hadConflict ?? false;
    const wasParked = params.wasParked ?? false;
    const failedVerification = params.failedVerification ?? false;
    const ciMinutesUsed = params.ciMinutesUsed ?? params.ciDurationMinutes ?? 0;

    const release: ReleaseRecord = {
      id: `${params.repo.id}#${params.prNumber}`,
      repoId: params.repo.id,
      leaseId: lease.leaseId,
      client: lease.client,
      prNumber: params.prNumber,
      headSha: params.headSha,
      mergedAt: now,
      cycleMinutes: Math.max(0, params.cycleMinutes),
      handoffToQueueMinutes: params.handoffToQueueMinutes,
      queueWaitMinutes: params.queueWaitMinutes,
      ciRunnerWaitMinutes: params.ciRunnerWaitMinutes,
      ciDurationMinutes: params.ciDurationMinutes,
      deployMinutes: params.deployMinutes,
      ciRetries,
      hadConflict,
      wasParked,
      failedVerification,
      changedFiles: params.changedFiles ?? 0,
      linesChanged: params.linesChanged ?? 0,
      pushCount: params.pushCount ?? 1,
      ciMinutesUsed,
      estimatedCiCostUsd: Number(
        (ciMinutesUsed * params.repo.preset.estimatedRunnerUsdPerMin).toFixed(4),
      ),
      cleanFirstTry: !hadConflict && ciRetries === 0 && !wasParked && !failedVerification,
    };

    this.db.upsertRelease(release);
    const leaseReleases = this.db.listReleasesByLease(lease.leaseId);
    const tempLease: RoleLease = {
      ...lease,
      releasesCompleted: leaseReleases.length,
      lastActionAt: now,
      lastHeartbeatAt: now,
      activePrNumber: undefined,
    };
    const evaluated = evaluatePrMcRotation(
      tempLease,
      leaseReleases,
      params.repo.rotationPolicy,
      params.repo.frictionWeights,
    );
    const evaluation = externalHolder(params.repo, 'pr_mc') ? withoutRotation(evaluated) : evaluated;

    const updatedLease: RoleLease = {
      ...tempLease,
      dynamicTarget: evaluation.dynamicTarget,
      frictionScore: evaluation.frictionPoints,
      status:
        evaluation.shouldRotate && tempLease.status === 'active'
          ? 'draining'
          : tempLease.status,
      pendingSuccessor:
        evaluation.shouldRotate && !tempLease.pendingSuccessor
          ? tempLease.client
          : tempLease.pendingSuccessor,
      pendingReason:
        evaluation.shouldRotate && !tempLease.pendingReason
          ? evaluation.reasons.join('; ')
          : tempLease.pendingReason,
    };
    this.db.upsertLease(updatedLease);

    this.db.recordAuditEvent(
      params.repo.id,
      'release_recorded',
      `${lease.client}:${lease.leaseId}`,
      `Recorded merge of PR #${params.prNumber} (${updatedLease.releasesCompleted}/${evaluation.dynamicTarget} releases, friction ${evaluation.frictionPoints})`,
      { prNumber: params.prNumber, headSha: params.headSha, dynamicTarget: evaluation.dynamicTarget },
    );

    return { lease: updatedLease, release, evaluation };
  }

  public recordMigrationBookend(params: {
    repo: RepoConfig;
    leaseId: string;
    phase: 'opening' | 'closing';
    appliedVersions?: string[];
    stagingDriftCount?: number;
  }): RoleLease {
    const lease = this.db.getLease(params.leaseId);
    if (!lease || lease.repoId !== params.repo.id || lease.role !== 'migration_owner') {
      throw new Error(`Migration Owner lease ${params.leaseId} not found for ${params.repo.id}.`);
    }
    const now = new Date().toISOString();
    const applied = params.appliedVersions ?? [];
    const updated: RoleLease = {
      ...lease,
      openingBookendAt: params.phase === 'opening' ? now : lease.openingBookendAt,
      closingBookendAt: params.phase === 'closing' ? now : lease.closingBookendAt,
      migrationsCompleted: lease.migrationsCompleted + applied.length,
      lastDriftCount: params.stagingDriftCount ?? lease.lastDriftCount,
      lastHeartbeatAt: now,
      lastActionAt: now,
    };
    this.db.upsertLease(updated);
    this.db.recordAuditEvent(
      params.repo.id,
      'migration_bookend_recorded',
      `${lease.client}:${lease.leaseId}`,
      `Recorded ${params.phase} migration bookend (${applied.length} applied, drift=${params.stagingDriftCount ?? 'n/a'})`,
      { phase: params.phase, appliedVersions: applied, stagingDriftCount: params.stagingDriftCount },
    );
    return updated;
  }

  public buildCanonicalRolesFile(
    repo: RepoConfig,
    updatedBy: string,
    reason: string,
  ): CanonicalRolesFile {
    const app = this.getAppConfig();
    const rt = this.db.getRepoRuntime(repo.id);
    const prMc = this.db.getCurrentLease(repo.id, 'pr_mc');
    const mig = this.db.getCurrentLease(repo.id, 'migration_owner');
    const now = new Date().toISOString();

    return {
      schemaVersion: 1,
      repo: repo.id,
      generation: rt.generation,
      activeHostId: app.hostId,
      activeHostName: app.hostName,
      hostHeartbeatAt: now,
      updatedAt: now,
      updatedBy,
      reason,
      separationOfDuties: repo.separationOfDuties,
      autopilotAssist: {
        varName: repo.preset.autopilotVarName,
        enabled: rt.autopilotEnabled,
      },
      prMc: prMc
        ? {
            client: prMc.client,
            leaseId: prMc.leaseId,
            status: prMc.status,
            sessionId: prMc.sessionId,
            startedAt: prMc.startedAt,
            lastHeartbeatAt: prMc.lastHeartbeatAt,
            releasesCompleted: prMc.releasesCompleted,
            dynamicTarget: prMc.dynamicTarget,
            pendingSuccessor: prMc.pendingSuccessor,
            fallbackChain: repo.fallbackChain,
          }
        : null,
      migrationOwner: mig
        ? {
            client: mig.client,
            leaseId: mig.leaseId,
            status: mig.status,
            sessionId: mig.sessionId,
            startedAt: mig.startedAt,
            lastHeartbeatAt: mig.lastHeartbeatAt,
            migrationsCompleted: mig.migrationsCompleted,
            openingBookendAt: mig.openingBookendAt,
            closingBookendAt: mig.closingBookendAt,
            pendingSuccessor: mig.pendingSuccessor,
          }
        : null,
    };
  }
}
