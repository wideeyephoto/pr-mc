import React from 'react';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  CheckCircle2,
  Clock,
  Cpu,
  Database,
  DollarSign,
  Flame,
  GitPullRequest,
  ShieldAlert,
  Trophy,
} from 'lucide-react';
import { AGENT_DISPLAY, type AgentClientId } from '../api';

/* eslint-disable @typescript-eslint/no-explicit-any */

export function formatAge(iso?: string): string {
  if (!iso) return '—';
  const diffMin = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  if (diffMin < 1) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const h = Math.floor(diffMin / 60);
  const m = diffMin % 60;
  if (h < 48) return `${h}h ${m}m ago`;
  return `${Math.floor(h / 24)}d ago`;
}

export function formatMins(val: number | null | undefined): string {
  if (val === null || val === undefined) return '—';
  if (val < 60) return `${val}m`;
  const h = Math.floor(val / 60);
  const m = Math.round(val % 60);
  return `${h}h ${m}m`;
}

export const CommandQueueTab: React.FC<{
  stats: any;
  repoId: string;
}> = ({ stats, repoId }) => {
  const rot = stats.roles.prMcRotation;
  const front = stats.queue.frontPr;
  const pct = rot ? Math.min(100, Math.round((rot.releasesCompleted / Math.max(rot.dynamicTarget, 1)) * 100)) : 0;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* KPI Strip */}
      <div className="kpi-grid">
        <div className="kpi-card">
          <div className="kpi-label">Merges (1h / 24h / 7d)</div>
          <div className="kpi-value">
            {stats.throughput.mergesLast1h} / {stats.throughput.mergesLast24h} / {stats.throughput.mergesLast7d}
          </div>
          <div className="kpi-sub">
            {stats.throughput.mergesPerHour24h} PRs/hr (24h avg) · {stats.throughput.mergesLast30d} in 30d
          </div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Queue Depth</div>
          <div className="kpi-value">
            {stats.queue.queuedCount} queued · {stats.queue.blockedCount} blocked
          </div>
          <div className="kpi-sub">
            {stats.queue.openTotal} open total · {stats.queue.conflictingCount} conflicting · {stats.queue.draftCount} drafts
          </div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Clean First-Try Rate</div>
          <div className="kpi-value">
            {stats.throughput.cleanFirstTryPct !== null ? `${stats.throughput.cleanFirstTryPct}%` : '—'}
          </div>
          <div className="kpi-sub">
            Conflict {stats.throughput.conflictRatePct ?? '—'}% · CI Retry {stats.throughput.ciRetryRatePct ?? '—'}%
          </div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">CI Compute & Spend</div>
          <div className="kpi-value">${stats.costAndResources.estimatedCiCostUsdInWindow.toFixed(2)}</div>
          <div className="kpi-sub">
            {stats.costAndResources.totalCiMinutesInWindow} CI min · {stats.costAndResources.avgCiMinutesPerPr ?? '—'} min/PR
          </div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Agent Token Spend</div>
          <div className="kpi-value">${stats.costAndResources.agentCostUsdInWindow.toFixed(2)}</div>
          <div className="kpi-sub">
            {stats.costAndResources.agentTokensInWindow.toLocaleString()} tokens logged via MCP
          </div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Audit & Migration Health</div>
          <div className="kpi-value" style={{ color: stats.auditor.criticalCount > 0 ? 'var(--danger)' : undefined }}>
            {stats.auditor.openCount} findings
          </div>
          <div className="kpi-sub">
            {stats.migrations.mergedUnappliedCount + stats.migrations.stagingOnlyCount} unapplied migrations · {stats.migrations.slaBreachCount} SLA breach
          </div>
        </div>
      </div>

      {/* Adaptive 10-40 Gauge + Front PR Spotlight */}
      <div className="two-col">
        <div className="card">
          <div className="card-header">
            <div>
              <h3 className="card-title"><Activity size={17} /> Adaptive 10–40 Rotation Gauge</h3>
              <p className="card-subtitle">Dynamic handoff threshold tuned by merge speed, friction, and session age</p>
            </div>
            {rot ? (
              <span className={`pill ${rot.shouldRotate ? 'pill-danger' : rot.shouldWarn ? 'pill-warning' : 'pill-success'}`}>
                {rot.releasesCompleted} / {rot.dynamicTarget} releases
              </span>
            ) : (
              <span className="pill">No active PR MC lease</span>
            )}
          </div>
          {rot ? (
            <>
              <div className="progress-track">
                <div className={`progress-fill ${rot.shouldRotate || rot.shouldWarn ? 'warn' : ''}`} style={{ width: `${pct}%` }} />
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
                <span className="pill">Base: {rot.baseReleases}</span>
                <span className={`pill ${rot.velocityAdjustment >= 0 ? 'pill-success' : 'pill-warning'}`}>
                  Velocity: {rot.velocityAdjustment >= 0 ? `+${rot.velocityAdjustment}` : rot.velocityAdjustment}
                </span>
                <span className={`pill ${rot.frictionPenalty < 0 ? 'pill-warning' : ''}`}>
                  Friction: {rot.frictionPenalty} ({rot.frictionPoints} pts)
                </span>
                <span className="pill">Age: {rot.ageHours}h / {rot.hardAgeHours}h</span>
                <span className="pill">Median Cycle: {formatMins(rot.medianCycleMinutes)}</span>
                <span className="pill">ETA to Handoff: {formatMins(rot.projectedEtaMinutes)}</span>
              </div>
              {rot.reasons.length > 0 && (
                <div className="banner banner-warning" style={{ marginTop: 12, fontSize: 13 }}>
                  <strong>Rotation notice:</strong> {rot.reasons.join(' · ')}
                </div>
              )}
            </>
          ) : (
            <p className="card-subtitle">Click one of the six agents above to designate a PR Merge Coordinator and start tracking adaptive rotation.</p>
          )}
        </div>

        <div className="card">
          <div className="card-header">
            <div>
              <h3 className="card-title"><GitPullRequest size={17} /> Front-of-Queue Spotlight</h3>
              <p className="card-subtitle">Oldest queued PR currently holding the merge turn</p>
            </div>
            {front && (
              <span className={`pill ${front.ciState === 'success' ? 'pill-success' : front.ciState === 'failure' ? 'pill-danger' : 'pill-info'}`}>
                CI: {front.ciState}
              </span>
            )}
          </div>
          {front ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ fontWeight: 700, fontSize: 15 }}>
                <a href={`https://github.com/${repoId}/pull/${front.prNumber}`} target="_blank" rel="noreferrer">
                  #{front.prNumber}: {front.title}
                </a>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                <span className="pill">Author: {front.author}</span>
                <span className="pill mono">Head: {front.headSha.slice(0, 10)}</span>
                <span className={`pill ${front.mergeable === 'conflicting' ? 'pill-danger' : 'pill-success'}`}>
                  {front.mergeable}
                </span>
                <span className="pill">Queued: {formatAge(front.queuedAt || front.createdAt)}</span>
                <span className="pill">Commits: {front.pushCount}</span>
                <span className="pill">+{front.additions}/-{front.deletions} ({front.changedFiles} files)</span>
              </div>
              {front.missingMigrationReceipts.length > 0 && (
                <div className="banner banner-danger" style={{ fontSize: 13 }}>
                  <strong>Missing production migration receipts:</strong> {front.missingMigrationReceipts.join(', ')}
                </div>
              )}
            </div>
          ) : (
            <p className="card-subtitle">
              No PRs currently carry the queue label. {stats.queue.readyWithHandoffCount} open PR(s) have green CI + a handoff packet ready to queue.
            </p>
          )}
        </div>
      </div>

      {/* Waiting Queue + Blocked Queue */}
      <div className="two-col">
        <div className="card">
          <div className="card-header">
            <h3 className="card-title">Ordered Merge Queue ({stats.queue.queuedPrs.length})</h3>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>#</th>
                  <th>PR</th>
                  <th>CI</th>
                  <th>Mergeable</th>
                  <th>Queued</th>
                </tr>
              </thead>
              <tbody>
                {stats.queue.queuedPrs.length === 0 ? (
                  <tr><td colSpan={5} style={{ color: 'var(--text-muted)' }}>Queue is empty.</td></tr>
                ) : (
                  stats.queue.queuedPrs.map((pr: any, idx: number) => (
                    <tr key={pr.prNumber}>
                      <td><strong>{idx + 1}</strong></td>
                      <td>
                        <a href={`https://github.com/${repoId}/pull/${pr.prNumber}`} target="_blank" rel="noreferrer">
                          <strong>#{pr.prNumber}</strong> {pr.title.slice(0, 62)}
                        </a>
                      </td>
                      <td>
                        <span className={`pill ${pr.ciState === 'success' ? 'pill-success' : pr.ciState === 'failure' ? 'pill-danger' : 'pill-info'}`}>
                          {pr.ciState}
                        </span>
                      </td>
                      <td>{pr.mergeable}</td>
                      <td>{formatAge(pr.queuedAt || pr.createdAt)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>

        <div className="card">
          <div className="card-header">
            <h3 className="card-title"><AlertTriangle size={16} /> Blocked / Parked PRs ({stats.queue.blockedPrs.length})</h3>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>PR</th>
                  <th>CI</th>
                  <th>Reason</th>
                </tr>
              </thead>
              <tbody>
                {stats.queue.blockedPrs.length === 0 ? (
                  <tr><td colSpan={3} style={{ color: 'var(--text-muted)' }}>No blocked PRs.</td></tr>
                ) : (
                  stats.queue.blockedPrs.map((pr: any) => (
                    <tr key={pr.prNumber}>
                      <td>
                        <a href={`https://github.com/${repoId}/pull/${pr.prNumber}`} target="_blank" rel="noreferrer">
                          <strong>#{pr.prNumber}</strong> {pr.title.slice(0, 48)}
                        </a>
                      </td>
                      <td><span className="pill pill-danger">{pr.ciState}</span></td>
                      <td style={{ fontSize: 12 }}>{pr.blockReason || 'queue-blocked'}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* Active Task Claims (e.g. TASKS.md) */}
      {stats.claims && stats.claims.length > 0 && (
        <div className="card">
          <div className="card-header">
            <h3 className="card-title">Active Shared Task Claims ({stats.claims.length})</h3>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>ID</th>
                  <th>Owner</th>
                  <th>Task</th>
                  <th>Scopes</th>
                  <th>PR</th>
                  <th>Updated</th>
                </tr>
              </thead>
              <tbody>
                {stats.claims.map((c: any) => (
                  <tr key={c.id}>
                    <td className="mono">{c.id}</td>
                    <td><strong>{c.owner}</strong></td>
                    <td>{c.task}</td>
                    <td className="mono">{c.scopes.join(', ')}</td>
                    <td>{c.pr}</td>
                    <td>{c.updated}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};

export const AnalyticsLeaderboardTab: React.FC<{ stats: any }> = ({ stats }) => {
  const maxMerges = Math.max(1, ...stats.throughput.buckets.map((b: any) => b.merges));
  const maxStageP90 = Math.max(
    1,
    ...stats.stageTimings.stages.map((s: any) => s.p90Minutes ?? s.p50Minutes ?? 0),
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* Throughput + Bottleneck Waterfall */}
      <div className="two-col">
        <div className="card">
          <div className="card-header">
            <div>
              <h3 className="card-title"><BarChart3 size={17} /> Merge Throughput ({stats.window})</h3>
              <p className="card-subtitle">Green = first-try clean merges · Amber = conflict/friction merges</p>
            </div>
            <span className="pill">{stats.throughput.mergesInWindow} merges</span>
          </div>
          <div className="bar-chart">
            {stats.throughput.buckets.map((b: any) => {
              const totalPct = (b.merges / maxMerges) * 100;
              const cleanPct = b.merges > 0 ? (b.cleanMerges / b.merges) * 100 : 0;
              const conflictPct = 100 - cleanPct;
              return (
                <div className="bar-col" key={b.label} title={`${b.label}: ${b.merges} merges (${b.cleanMerges} clean, ${b.conflicts} conflicts, ${b.ciMinutes} CI min)`}>
                  <span style={{ fontSize: 11, fontWeight: 700 }}>{b.merges || ''}</span>
                  <div className="bar-stack" style={{ height: `${Math.max(b.merges > 0 ? 8 : 2, totalPct)}%` }}>
                    <div className="bar-clean" style={{ height: `${cleanPct}%` }} />
                    <div className="bar-conflict" style={{ height: `${conflictPct}%` }} />
                  </div>
                  <span className="bar-label">{b.label}</span>
                </div>
              );
            })}
          </div>
        </div>

        <div className="card">
          <div className="card-header">
            <div>
              <h3 className="card-title"><Clock size={17} /> Stage Cycle-Time & Bottleneck Radar</h3>
              <p className="card-subtitle">Median (p50) and p90 duration across every pipeline stage</p>
            </div>
            {stats.stageTimings.bottleneckStage && (
              <span className="pill pill-warning">Bottleneck: {stats.stageTimings.bottleneckStage}</span>
            )}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {stats.stageTimings.stages.map((s: any) => {
              const p50w = s.p50Minutes !== null ? Math.min(100, (s.p50Minutes / maxStageP90) * 100) : 0;
              const isBottleneck = s.stage === stats.stageTimings.bottleneckStage;
              return (
                <div key={s.stage}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5 }}>
                    <strong>{s.stage} {isBottleneck ? '(Bottleneck)' : ''}</strong>
                    <span className="mono">
                      p50: {formatMins(s.p50Minutes)} · p90: {formatMins(s.p90Minutes)} ({s.samples} samples)
                    </span>
                  </div>
                  <div className="progress-track" style={{ height: 9, margin: '4px 0 0' }}>
                    <div className={`progress-fill ${isBottleneck ? 'warn' : ''}`} style={{ width: `${p50w}%` }} />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* 5-Agent Performance Leaderboard */}
      <div className="card">
        <div className="card-header">
          <div>
            <h3 className="card-title"><Trophy size={17} /> 5-Agent Performance Leaderboard</h3>
            <p className="card-subtitle">Side-by-side comparison across Antigravity, Codex, Claude, Muse, Grok, and GitHub Agents</p>
          </div>
          <span className="pill"><DollarSign size={13} /> Avg Pushes/PR: {stats.throughput.avgPushesPerPr ?? '—'} · Avg Files/PR: {stats.throughput.avgFilesPerPr ?? '—'}</span>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Agent</th>
                <th>Merges</th>
                <th>Leases</th>
                <th>Avg Rel/Lease</th>
                <th>Avg Cycle</th>
                <th>Clean %</th>
                <th>Conflicts</th>
                <th>Graceful / Force / Failover</th>
                <th>Tokens / Cost</th>
                <th>Active Hrs</th>
              </tr>
            </thead>
            <tbody>
              {stats.leaderboard.map((row: any) => (
                <tr key={row.client}>
                  <td><strong>{AGENT_DISPLAY[row.client as AgentClientId]?.label ?? row.client}</strong></td>
                  <td><strong>{row.merges}</strong></td>
                  <td>{row.leasesCount}</td>
                  <td>{row.avgReleasesPerLease}</td>
                  <td>{formatMins(row.avgCycleMinutes)}</td>
                  <td>{row.cleanMergePct !== null ? `${row.cleanMergePct}%` : '—'}</td>
                  <td>{row.conflictsResolved}</td>
                  <td className="mono">{row.gracefulHandoffs} / {row.forcedCutovers} / {row.failovers}</td>
                  <td className="mono">{row.estimatedTokens.toLocaleString()} (${row.estimatedCostUsd.toFixed(2)})</td>
                  <td>{row.activeHours}h</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Flaky-Check & Slowest-Job Radar */}
      <div className="card">
        <div className="card-header">
          <div>
            <h3 className="card-title"><Flame size={17} /> Flaky-Check & Slowest-Job Radar</h3>
            <p className="card-subtitle">GitHub Actions workflows & checks ranked by failure rate, retries, and p90 duration</p>
          </div>
          <span className="pill"><Cpu size={13} /> {stats.flakyRadar.length} tracked workflows</span>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Workflow / Check</th>
                <th>Runs</th>
                <th>Failures</th>
                <th>Failure Rate</th>
                <th>Retries</th>
                <th>p50 Duration</th>
                <th>p90 Duration</th>
                <th>Avg Runner Wait</th>
              </tr>
            </thead>
            <tbody>
              {stats.flakyRadar.length === 0 ? (
                <tr><td colSpan={8} style={{ color: 'var(--text-muted)' }}>No workflow run telemetry collected yet. Click Sync Now to ingest recent Actions runs.</td></tr>
              ) : (
                stats.flakyRadar.map((job: any) => (
                  <tr key={job.jobName}>
                    <td><strong>{job.jobName}</strong></td>
                    <td>{job.totalRuns}</td>
                    <td>{job.failures}</td>
                    <td>
                      <span className={`pill ${job.failureRatePct >= 20 ? 'pill-danger' : job.failureRatePct > 0 ? 'pill-warning' : 'pill-success'}`}>
                        {job.failureRatePct}%
                      </span>
                    </td>
                    <td>{job.retries}</td>
                    <td className="mono">{job.p50Seconds ?? '—'}s</td>
                    <td className="mono">{job.p90Seconds ?? '—'}s</td>
                    <td className="mono">{job.avgQueueWaitSeconds ?? '—'}s</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};

export const MigrationsAuditorTab: React.FC<{
  stats: any;
  repoId: string;
  auditEvents: any[];
  onDismissFinding: (id: string) => void;
}> = ({ stats, repoId, auditEvents, onDismissFinding }) => {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* Migration Health Summary */}
      <div className="card">
        <div className="card-header">
          <div>
            <h3 className="card-title"><Database size={17} /> Migration & Schema Health</h3>
            <p className="card-subtitle">Tracks merged-but-unapplied SQL files, production receipts, SLA breaches, and owner bookends</p>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            <span className={`pill ${stats.migrations.slaBreachCount > 0 ? 'pill-danger' : 'pill-success'}`}>
              SLA Breaches: {stats.migrations.slaBreachCount}
            </span>
            <span className="pill">Opening Check: {stats.migrations.openingBookendAt ? formatAge(stats.migrations.openingBookendAt) : 'not logged'}</span>
            <span className="pill">Closing Check: {stats.migrations.closingBookendAt ? formatAge(stats.migrations.closingBookendAt) : 'not logged'}</span>
            {stats.migrations.lastDriftCount !== undefined && (
              <span className="pill">Staging Drift: {stats.migrations.lastDriftCount}</span>
            )}
          </div>
        </div>
        <div className="kpi-grid" style={{ marginBottom: 14 }}>
          <div className="kpi-card">
            <div className="kpi-label">Merged Unapplied</div>
            <div className="kpi-value">{stats.migrations.mergedUnappliedCount}</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Staging Only</div>
            <div className="kpi-value">{stats.migrations.stagingOnlyCount}</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Applied in Prod</div>
            <div className="kpi-value">{stats.migrations.appliedProdCount}</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Oldest Unapplied Age</div>
            <div className="kpi-value">{formatMins(stats.migrations.oldestUnappliedMinutes)}</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">App PRs Waiting on Receipts</div>
            <div className="kpi-value">{stats.migrations.blockedAppPrsCount}</div>
          </div>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Version</th>
                <th>File</th>
                <th>PR</th>
                <th>Status</th>
                <th>Merged</th>
                <th>Prod Receipt</th>
              </tr>
            </thead>
            <tbody>
              {stats.migrations.items.length === 0 ? (
                <tr><td colSpan={6} style={{ color: 'var(--text-muted)' }}>No migration files detected in recent PR history.</td></tr>
              ) : (
                stats.migrations.items.map((m: any) => (
                  <tr key={m.version}>
                    <td className="mono">{m.version}</td>
                    <td className="mono">{m.filename}</td>
                    <td>
                      {m.prNumber ? (
                        <a href={`https://github.com/${repoId}/pull/${m.prNumber}`} target="_blank" rel="noreferrer">#{m.prNumber}</a>
                      ) : '—'}
                    </td>
                    <td>
                      <span className={`pill ${m.status === 'applied_prod' ? 'pill-success' : m.status === 'merged_unapplied' ? 'pill-danger' : 'pill-warning'}`}>
                        {m.status}
                      </span>
                    </td>
                    <td>{formatAge(m.mergedAt)}</td>
                    <td>
                      {m.prodReceiptUrl ? (
                        <a href={m.prodReceiptUrl} target="_blank" rel="noreferrer">View receipt</a>
                      ) : 'Pending'}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Continuous Queue Auditor */}
      <div className="two-col">
        <div className="card">
          <div className="card-header">
            <h3 className="card-title"><ShieldAlert size={17} /> Continuous Queue Auditor ({stats.auditor.openCount} open)</h3>
          </div>
          {stats.auditor.findings.length === 0 ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--success)' }}>
              <CheckCircle2 size={18} /> All queue, evidence, and migration SLA checks are clean.
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {stats.auditor.findings.map((f: any) => (
                <div
                  key={f.id}
                  className={`banner ${f.status === 'resolved' ? '' : f.severity === 'critical' ? 'banner-danger' : 'banner-warning'}`}
                  style={{ fontSize: 13, opacity: f.status === 'resolved' ? 0.65 : 1 }}
                >
                  <div>
                    <div><strong>{f.title}</strong> <span className="pill">{f.kind}</span></div>
                    <div style={{ marginTop: 3 }}>{f.detail}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 3 }}>
                      Detected {formatAge(f.detectedAt)} {f.resolvedAt ? `· Resolved ${formatAge(f.resolvedAt)}` : ''}
                    </div>
                  </div>
                  {f.status === 'open' && (
                    <button className="btn" onClick={() => onDismissFinding(f.id)}>Resolve</button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="card">
          <div className="card-header">
            <h3 className="card-title">Immutable Audit Event Log ({auditEvents.length})</h3>
          </div>
          <div className="table-wrap" style={{ maxHeight: 420, overflowY: 'auto' }}>
            <table>
              <thead>
                <tr>
                  <th>When</th>
                  <th>Event</th>
                  <th>Actor</th>
                  <th>Summary</th>
                </tr>
              </thead>
              <tbody>
                {auditEvents.length === 0 ? (
                  <tr><td colSpan={4} style={{ color: 'var(--text-muted)' }}>No audit events recorded yet.</td></tr>
                ) : (
                  auditEvents.map((ev: any) => (
                    <tr key={ev.id}>
                      <td style={{ whiteSpace: 'nowrap' }}>{formatAge(ev.createdAt)}</td>
                      <td><span className="pill">{ev.kind}</span></td>
                      <td className="mono">{ev.actor}</td>
                      <td>{ev.summary}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
};
