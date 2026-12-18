import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import type { TelemetryDatabase } from '../core/db.js';
import { evaluateMigrationRotation, evaluatePrMcRotation } from '../core/rotation-engine.js';
import type { RoleStateMachine } from '../core/state-machine.js';
import { computeRepoFullStats } from '../core/stats-engine.js';
import type { AgentClientId, AppConfig, RepoConfig, RoleType } from '../core/types.js';
import type { DualWriteStateSync } from '../github/state-sync.js';
import type { CrossAgentMessageBus } from './message-bus.js';

const AgentEnum = z.enum(['antigravity', 'codex', 'claude', 'muse', 'grok', 'github']);
const RoleEnum = z.enum(['pr_mc', 'migration_owner']);

export interface McpRuntimeContext {
  getAppConfig: () => AppConfig;
  getRepo: (repoId?: string) => RepoConfig;
  db: TelemetryDatabase;
  stateMachine: RoleStateMachine;
  stateSync: DualWriteStateSync;
  bus: CrossAgentMessageBus;
  onHandoffCompleted?: (repo: RepoConfig, role: RoleType, newLeaseId: string, summary: string) => Promise<void> | void;
  onRotationNeeded?: (repo: RepoConfig, role: RoleType, reason: string) => void;
}

function jsonToolResult(data: unknown, isError = false) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
    isError,
  };
}

export function createPrMcMcpServer(ctx: McpRuntimeContext): McpServer {
  const server = new McpServer({
    name: 'pr-mc',
    version: '0.1.0',
  });

  // 1. get_control_state
  server.tool(
    'get_control_state',
    'Get the live PR Merge Coordinator, Migration Owner, active lease IDs, generation, Autopilot Assist state, and compact queue summary for a GitHub repo.',
    {
      repo: z.string().optional().describe('Repository in owner/name format (defaults to first configured repo).'),
      caller_agent: z.string().optional().describe('Optional identifier of the calling agent for presence tracking.'),
      caller_client: AgentEnum.optional().describe('Optional vendor client of the calling agent.'),
    },
    async ({ repo: repoId, caller_agent, caller_client }) => {
      try {
        const repo = ctx.getRepo(repoId);
        if (caller_agent && caller_client) {
          ctx.db.upsertAgentPresence({
            key: `${repo.id}:worker:${caller_agent}`,
            repoId: repo.id,
            agentId: caller_agent,
            client: caller_client,
            role: 'worker',
            status: 'connected',
            lastSeenAt: new Date().toISOString(),
          });
        }
        const roles = ctx.stateMachine.buildCanonicalRolesFile(repo, 'mcp:read', 'control state query');
        const openPrs = ctx.db.listPrSnapshots(repo.id, 'open');
        const queued = openPrs.filter((p) => p.isQueued && !p.isBlocked);
        const blocked = openPrs.filter((p) => p.isBlocked);
        const pendingMigs = ctx.db
          .listMigrations(repo.id, 100)
          .filter((m) => m.status === 'merged_unapplied' || m.status === 'staging_only');
        return jsonToolResult({
          ...roles,
          writeMode: repo.writeMode,
          queueSummary: {
            openTotal: openPrs.length,
            queuedCount: queued.length,
            blockedCount: blocked.length,
            frontPr: queued[0]
              ? {
                  prNumber: queued[0].prNumber,
                  headSha: queued[0].headSha,
                  ciState: queued[0].ciState,
                  mergeable: queued[0].mergeable,
                }
              : null,
          },
          pendingMigrationsCount: pendingMigs.length,
          unreadMessages: {
            prMc: ctx.db.listMessages(repo.id, { toRole: 'pr_mc', unreadOnly: true }).length,
            migrationOwner: ctx.db.listMessages(repo.id, { toRole: 'migration_owner', unreadOnly: true }).length,
          },
        });
      } catch (err) {
        return jsonToolResult({ error: (err as Error).message }, true);
      }
    },
  );

  // 2. check_authority
  server.tool(
    'check_authority',
    'Mandatory pre-action gate before merging a PR or applying SQL migrations. Returns proceed, drain_only, or stand_down.',
    {
      repo: z.string().optional(),
      role: RoleEnum,
      lease_id: z.string().optional().describe('Your assigned PR-MC lease ID.'),
      client: AgentEnum.optional().describe('Your agent vendor if lease_id is unknown.'),
      pr_number: z.number().int().positive().optional(),
      action_name: z.string().optional().describe('e.g. squash_merge, update_branch, apply_migration'),
    },
    async ({ repo: repoId, role, lease_id, client, pr_number, action_name }) => {
      try {
        const repo = ctx.getRepo(repoId);
        const decision = ctx.stateMachine.checkAuthority({
          repo,
          role,
          leaseId: lease_id,
          client,
          prNumber: pr_number,
          actionName: action_name,
        });
        return jsonToolResult(decision);
      } catch (err) {
        return jsonToolResult({ error: (err as Error).message }, true);
      }
    },
  );

  // 3. heartbeat
  server.tool(
    'heartbeat',
    'Report active coordinator or migration owner liveness, current in-flight PR, token/cost usage, or quota warnings. Returns updated rotation status.',
    {
      repo: z.string().optional(),
      lease_id: z.string(),
      active_pr_number: z.number().int().positive().nullable().optional(),
      session_id: z.string().optional(),
      quota_warning: z.boolean().optional(),
      tokens_delta: z.number().nonnegative().optional(),
      cost_usd_delta: z.number().nonnegative().optional(),
    },
    async ({ repo: repoId, lease_id, active_pr_number, session_id, quota_warning, tokens_delta, cost_usd_delta }) => {
      try {
        const repo = ctx.getRepo(repoId);
        const result = ctx.stateMachine.recordHeartbeat({
          repo,
          leaseId: lease_id,
          activePrNumber: active_pr_number,
          sessionId: session_id,
          quotaWarning: quota_warning,
          tokensDelta: tokens_delta,
          costUsdDelta: cost_usd_delta,
        });
        if (result.rotation.shouldRotate) {
          ctx.onRotationNeeded?.(repo, result.lease.role, result.rotation.reasons.join('; '));
        }
        return jsonToolResult({
          leaseStatus: result.lease.status,
          pendingSuccessor: result.lease.pendingSuccessor ?? null,
          rotation: result.rotation,
        });
      } catch (err) {
        return jsonToolResult({ error: (err as Error).message }, true);
      }
    },
  );

  // 4. record_release
  server.tool(
    'record_release',
    'Record a completed squash merge for adaptive 10-40 rotation tracking, cycle-time telemetry, and agent leaderboard stats.',
    {
      repo: z.string().optional(),
      lease_id: z.string(),
      pr_number: z.number().int().positive(),
      head_sha: z.string().min(7),
      cycle_minutes: z.number().nonnegative(),
      handoff_to_queue_minutes: z.number().nonnegative().optional(),
      queue_wait_minutes: z.number().nonnegative().optional(),
      ci_runner_wait_minutes: z.number().nonnegative().optional(),
      ci_duration_minutes: z.number().nonnegative().optional(),
      deploy_minutes: z.number().nonnegative().optional(),
      ci_retries: z.number().int().nonnegative().optional(),
      had_conflict: z.boolean().optional(),
      was_parked: z.boolean().optional(),
      failed_verification: z.boolean().optional(),
      changed_files: z.number().int().nonnegative().optional(),
      lines_changed: z.number().int().nonnegative().optional(),
      push_count: z.number().int().positive().optional(),
      ci_minutes_used: z.number().nonnegative().optional(),
    },
    async (args) => {
      try {
        const repo = ctx.getRepo(args.repo);
        const res = ctx.stateMachine.recordRelease({
          repo,
          leaseId: args.lease_id,
          prNumber: args.pr_number,
          headSha: args.head_sha,
          cycleMinutes: args.cycle_minutes,
          handoffToQueueMinutes: args.handoff_to_queue_minutes,
          queueWaitMinutes: args.queue_wait_minutes,
          ciRunnerWaitMinutes: args.ci_runner_wait_minutes,
          ciDurationMinutes: args.ci_duration_minutes,
          deployMinutes: args.deploy_minutes,
          ciRetries: args.ci_retries,
          hadConflict: args.had_conflict,
          wasParked: args.was_parked,
          failedVerification: args.failed_verification,
          changedFiles: args.changed_files,
          linesChanged: args.lines_changed,
          pushCount: args.push_count,
          ciMinutesUsed: args.ci_minutes_used,
        });
        const roles = ctx.stateMachine.buildCanonicalRolesFile(
          repo,
          `${res.lease.client}:${res.lease.leaseId}`,
          `merged PR #${args.pr_number}`,
        );
        await ctx.stateSync.syncRoles(repo, roles);
        if (res.evaluation.shouldRotate) {
          ctx.onRotationNeeded?.(repo, 'pr_mc', res.evaluation.reasons.join('; '));
        }
        return jsonToolResult({
          recorded: true,
          leaseStatus: res.lease.status,
          evaluation: res.evaluation,
        });
      } catch (err) {
        return jsonToolResult({ error: (err as Error).message }, true);
      }
    },
  );

  // 5. check_rotation_status
  server.tool(
    'check_rotation_status',
    'Inspect the exact adaptive 10-40 rotation budget breakdown (velocity bonus, friction penalty, wall-clock age) for the current PR MC or Migration Owner lease.',
    {
      repo: z.string().optional(),
      role: RoleEnum.default('pr_mc'),
      lease_id: z.string().optional(),
    },
    async ({ repo: repoId, role, lease_id }) => {
      try {
        const repo = ctx.getRepo(repoId);
        const lease = lease_id
          ? ctx.db.getLease(lease_id)
          : ctx.db.getCurrentLease(repo.id, role);
        if (!lease) {
          return jsonToolResult({ error: `No active ${role} lease for ${repo.id}.` }, true);
        }
        const evaluation =
          lease.role === 'pr_mc'
            ? evaluatePrMcRotation(
                lease,
                ctx.db.listReleasesByLease(lease.leaseId),
                repo.rotationPolicy,
                repo.frictionWeights,
              )
            : evaluateMigrationRotation(lease, repo.migrationRotationPolicy);
        return jsonToolResult({ leaseStatus: lease.status, client: lease.client, evaluation });
      } catch (err) {
        return jsonToolResult({ error: (err as Error).message }, true);
      }
    },
  );

  // 6. submit_handoff
  server.tool(
    'submit_handoff',
    'Complete a graceful rotation or switch by submitting your handoff checkpoint. Retires the outgoing lease, syncs the live signal, and triggers successor launch.',
    {
      repo: z.string().optional(),
      role: RoleEnum,
      lease_id: z.string(),
      summary: z.string().min(10).describe('Current main SHA, pending queue order, active holds, pending migrations, and open anomalies.'),
      next_client_override: AgentEnum.optional(),
    },
    async ({ repo: repoId, role, lease_id, summary, next_client_override }) => {
      try {
        const repo = ctx.getRepo(repoId);
        const { retiredLease, newLease } = ctx.stateMachine.submitHandoff({
          repo,
          role,
          leaseId: lease_id,
          summary,
          nextClientOverride: next_client_override,
          actor: `mcp:${lease_id}`,
        });
        const roles = ctx.stateMachine.buildCanonicalRolesFile(
          repo,
          `${retiredLease.client}:${retiredLease.leaseId}`,
          `graceful handoff -> ${newLease.client}`,
        );
        const sync = await ctx.stateSync.syncRoles(repo, roles, {
          leaseId: retiredLease.leaseId,
          payload: {
            retiredLease,
            newLeaseId: newLease.leaseId,
            newClient: newLease.client,
            summary,
            completedAt: new Date().toISOString(),
          },
        });
        await ctx.onHandoffCompleted?.(repo, role, newLease.leaseId, summary);
        return jsonToolResult({
          retiredLeaseId: retiredLease.leaseId,
          newLeaseId: newLease.leaseId,
          newClient: newLease.client,
          sync,
        });
      } catch (err) {
        return jsonToolResult({ error: (err as Error).message }, true);
      }
    },
  );

  // 7. post_handoff_packet
  server.tool(
    'post_handoff_packet',
    'Submit a worker PR or migration handoff packet to the PR-MC bus (and optionally post the standardized PR comment on GitHub) to wake the active owner.',
    {
      repo: z.string().optional(),
      from_agent: z.string(),
      target_role: RoleEnum.default('pr_mc'),
      pr_number: z.number().int().positive(),
      head_sha: z.string().min(7),
      summary: z.string(),
      checks_passed: z.string(),
      dependencies: z.string().optional(),
      production_verification_steps: z.string().optional(),
      post_to_github: z.boolean().default(true),
    },
    async (args) => {
      try {
        const repo = ctx.getRepo(args.repo);
        const res = await ctx.bus.postHandoffPacket({
          repo,
          fromAgent: args.from_agent,
          targetRole: args.target_role,
          prNumber: args.pr_number,
          headSha: args.head_sha,
          summary: args.summary,
          checksPassed: args.checks_passed,
          dependencies: args.dependencies,
          productionVerificationSteps: args.production_verification_steps,
          postToGitHub: args.post_to_github,
        });
        return jsonToolResult(res);
      } catch (err) {
        return jsonToolResult({ error: (err as Error).message }, true);
      }
    },
  );

  // 8. send_agent_message
  server.tool(
    'send_agent_message',
    'Send a cross-vendor message between Antigravity, Codex, Claude, Muse, Grok, and GitHub Agents through the PR-MC bus.',
    {
      repo: z.string().optional(),
      from_agent: z.string(),
      to_role: RoleEnum.optional(),
      to_client: AgentEnum.optional(),
      kind: z.enum(['handoff_packet', 'directive', 'stand_down', 'wake', 'note', 'quota_alert']).default('note'),
      subject: z.string(),
      body: z.string(),
      pr_number: z.number().int().positive().optional(),
    },
    async (args) => {
      try {
        const repo = ctx.getRepo(args.repo);
        const msg = ctx.bus.sendMessage({
          repoId: repo.id,
          fromAgent: args.from_agent,
          toRole: args.to_role,
          toClient: args.to_client,
          kind: args.kind,
          subject: args.subject,
          body: args.body,
          prNumber: args.pr_number,
        });
        return jsonToolResult({ sent: true, message: msg });
      } catch (err) {
        return jsonToolResult({ error: (err as Error).message }, true);
      }
    },
  );

  // 9. read_agent_inbox
  server.tool(
    'read_agent_inbox',
    'Read pending cross-agent messages, handoff packets, or stand-down directives for a role or client.',
    {
      repo: z.string().optional(),
      role: RoleEnum.optional(),
      client: AgentEnum.optional(),
      unread_only: z.boolean().default(true),
      mark_read: z.boolean().default(true),
      limit: z.number().int().min(1).max(100).default(25),
    },
    async (args) => {
      try {
        const repo = ctx.getRepo(args.repo);
        const messages = ctx.bus.readInbox({
          repoId: repo.id,
          role: args.role,
          client: args.client,
          unreadOnly: args.unread_only,
          markRead: args.mark_read,
          limit: args.limit,
        });
        return jsonToolResult({ count: messages.length, messages });
      } catch (err) {
        return jsonToolResult({ error: (err as Error).message }, true);
      }
    },
  );

  // 10. record_migration_bookend
  server.tool(
    'record_migration_bookend',
    'Record the mandatory opening or closing read-only full schema check for a Migration Owner session.',
    {
      repo: z.string().optional(),
      lease_id: z.string(),
      phase: z.enum(['opening', 'closing']),
      applied_versions: z.array(z.string()).optional(),
      staging_drift_count: z.number().int().nonnegative().optional(),
    },
    async (args) => {
      try {
        const repo = ctx.getRepo(args.repo);
        const lease = ctx.stateMachine.recordMigrationBookend({
          repo,
          leaseId: args.lease_id,
          phase: args.phase,
          appliedVersions: args.applied_versions,
          stagingDriftCount: args.staging_drift_count,
        });
        const roles = ctx.stateMachine.buildCanonicalRolesFile(
          repo,
          `${lease.client}:${lease.leaseId}`,
          `migration ${args.phase} bookend recorded`,
        );
        await ctx.stateSync.syncRoles(repo, roles);
        return jsonToolResult({ recorded: true, lease });
      } catch (err) {
        return jsonToolResult({ error: (err as Error).message }, true);
      }
    },
  );

  // 11. get_queue_stats
  server.tool(
    'get_queue_stats',
    'Return pre-computed queue, throughput, bottleneck, flaky-check, cost, migration, and continuous audit telemetry.',
    {
      repo: z.string().optional(),
      window: z.enum(['24h', '7d', '30d', 'all']).default('7d'),
    },
    async ({ repo: repoId, window }) => {
      try {
        const repo = ctx.getRepo(repoId);
        const stats = computeRepoFullStats(ctx.db, repo, window);
        return jsonToolResult(stats);
      } catch (err) {
        return jsonToolResult({ error: (err as Error).message }, true);
      }
    },
  );

  return server;
}

export async function runStdioMcpServer(ctx: McpRuntimeContext): Promise<void> {
  const server = createPrMcMcpServer(ctx);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

/**
 * Handles stateless Streamable HTTP MCP requests on `/mcp`.
 * Each request creates a fresh McpServer + StreamableHTTPServerTransport pair
 * sharing the live singleton runtime context, avoiding leaked session state.
 */
export async function handleStreamableHttpMcp(
  ctx: McpRuntimeContext,
  req: IncomingMessage,
  res: ServerResponse,
  parsedBody?: unknown,
): Promise<void> {
  const server = createPrMcMcpServer(ctx);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, parsedBody);
}
