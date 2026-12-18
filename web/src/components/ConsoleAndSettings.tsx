import React, { useEffect, useState } from 'react';
import {
  Copy,
  ExternalLink,
  Globe,
  MessageSquare,
  Plug,
  Send,
  Settings,
  Square,
  Terminal,
  Wrench,
} from 'lucide-react';
import { AGENT_DISPLAY, ALL_AGENTS, apiFetch, repoApiBase, type AgentClientId, type RoleType } from '../api';
import { formatAge } from './AnalyticsPanels';

/* eslint-disable @typescript-eslint/no-explicit-any */

export const ConsoleMcpTab: React.FC<{
  repoId: string;
  consoleLines: any[];
  runningProcesses: any;
  presence: any[];
  messages: any[];
  onRefresh: () => void;
}> = ({ repoId, consoleLines, runningProcesses, presence, messages, onRefresh }) => {
  const [toRole, setToRole] = useState<string>('pr_mc');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const sendDirective = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!body.trim()) return;
    setBusy(true);
    try {
      await apiFetch(`${repoApiBase(repoId)}/messages`, {
        method: 'POST',
        body: JSON.stringify({
          toRole: toRole === 'all' ? undefined : toRole,
          subject: subject || 'Operator directive',
          body,
        }),
      });
      setSubject('');
      setBody('');
      setNotice('Directive queued on MCP bus.');
      onRefresh();
    } catch (err) {
      setNotice((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const stopProc = async (role: RoleType) => {
    await apiFetch(`${repoApiBase(repoId)}/console/kill`, {
      method: 'POST',
      body: JSON.stringify({ role }),
    });
    onRefresh();
  };

  const popOut = async (role: RoleType) => {
    const res = await apiFetch<{ detail: string }>(`${repoApiBase(repoId)}/console/popout`, {
      method: 'POST',
      body: JSON.stringify({ role }),
    });
    setNotice(res.detail);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {notice && <div className="banner banner-info">{notice}</div>}

      {/* Live Headless Agent Console */}
      <div className="card">
        <div className="card-header">
          <div>
            <h3 className="card-title"><Terminal size={17} /> Live Agent Console</h3>
            <p className="card-subtitle">Real-time stdout/stderr stream from managed CLI sessions with one-click pop-out terminal</p>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            <span className={`pill ${runningProcesses?.pr_mc?.running ? 'pill-success' : ''}`}>
              PR MC: {runningProcesses?.pr_mc?.running ? `PID ${runningProcesses.pr_mc.pid}` : 'idle'}
            </span>
            <button className="btn" onClick={() => popOut('pr_mc')}>
              <ExternalLink size={14} /> Pop Out PR MC Terminal
            </button>
            {runningProcesses?.pr_mc?.running && (
              <button className="btn btn-danger" onClick={() => stopProc('pr_mc')}>
                <Square size={14} /> Stop PR MC
              </button>
            )}
            <button className="btn" onClick={() => popOut('migration_owner')}>
              <ExternalLink size={14} /> Pop Out Migration Terminal
            </button>
            {runningProcesses?.migration_owner?.running && (
              <button className="btn btn-danger" onClick={() => stopProc('migration_owner')}>
                <Square size={14} /> Stop Migration Owner
              </button>
            )}
          </div>
        </div>
        <div className="console-box">
          {consoleLines.length === 0 ? (
            <span style={{ color: '#94a3b8' }}>No subprocess output yet. Headless CLI output and wake events stream here live.</span>
          ) : (
            consoleLines.map((line) => (
              <div key={line.id} className={line.stream === 'stderr' ? 'console-line-stderr' : line.stream === 'system' ? 'console-line-system' : ''}>
                [{line.at.slice(11, 19)}] [{line.client}:{line.role}] {line.text}
              </div>
            ))
          )}
        </div>
      </div>

      {/* Connected MCP Agents + Cross-Agent Inbox */}
      <div className="two-col">
        <div className="card">
          <div className="card-header">
            <h3 className="card-title"><Plug size={17} /> Connected MCP Agents ({presence.length})</h3>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Agent / Session</th>
                  <th>Client</th>
                  <th>Role</th>
                  <th>Status</th>
                  <th>Last Seen</th>
                </tr>
              </thead>
              <tbody>
                {presence.length === 0 ? (
                  <tr><td colSpan={5} style={{ color: 'var(--text-muted)' }}>No agents have called PR-MC MCP tools for this repo yet.</td></tr>
                ) : (
                  presence.map((p) => (
                    <tr key={p.key}>
                      <td className="mono">{p.agentId}</td>
                      <td><strong>{p.client}</strong></td>
                      <td>{p.role}</td>
                      <td><span className="pill pill-success">{p.status}</span></td>
                      <td>{formatAge(p.lastSeenAt)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          <form onSubmit={sendDirective} style={{ marginTop: 16, borderTop: '1px solid var(--border)', paddingTop: 14 }}>
            <h4 style={{ margin: '0 0 10px' }}><Send size={14} /> Send Operator Directive to MCP Inbox</h4>
            <div className="form-row">
              <label>Recipient Role</label>
              <select className="select" value={toRole} onChange={(e) => setToRole(e.target.value)}>
                <option value="pr_mc">Active PR Merge Coordinator</option>
                <option value="migration_owner">Active Migration Owner</option>
                <option value="all">Broadcast (All Agents)</option>
              </select>
            </div>
            <div className="form-row">
              <label>Subject</label>
              <input className="input" value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="e.g. Prioritize PR #128 hotfix first" />
            </div>
            <div className="form-row">
              <label>Message</label>
              <textarea className="textarea" style={{ minHeight: 80 }} value={body} onChange={(e) => setBody(e.target.value)} placeholder="Directive body..." />
            </div>
            <button className="btn btn-primary" disabled={busy || !body.trim()}>
              <Send size={14} /> Send via MCP Bus
            </button>
          </form>
        </div>

        <div className="card">
          <div className="card-header">
            <h3 className="card-title"><MessageSquare size={17} /> Cross-Agent Message Bus ({messages.length})</h3>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, maxHeight: 500, overflowY: 'auto' }}>
            {messages.length === 0 ? (
              <p className="card-subtitle">No cross-agent messages or handoff packets recorded yet.</p>
            ) : (
              messages.map((m) => (
                <div key={m.id} className="kpi-card">
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                    <strong>{m.subject}</strong>
                    <span className={`pill ${m.readAt ? '' : 'pill-info'}`}>{m.kind}</span>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
                    From <span className="mono">{m.fromAgent}</span> → {m.toRole || 'all'} {m.toClient ? `(${m.toClient})` : ''} · {formatAge(m.createdAt)}
                  </div>
                  <pre style={{ margin: '8px 0 0', whiteSpace: 'pre-wrap', fontFamily: 'inherit', fontSize: 12.5 }}>
                    {m.body}
                  </pre>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

export const ScriptsSettingsTab: React.FC<{
  repo: any;
  overview: any;
  onRefresh: () => void;
}> = ({ repo, overview, onRefresh }) => {
  const [scriptRole, setScriptRole] = useState<RoleType>('pr_mc');
  const [scriptClient, setScriptClient] = useState<AgentClientId>('claude');
  const [scriptData, setScriptData] = useState<any>(null);
  const [editorText, setEditorText] = useState('');
  const [mcpPlans, setMcpPlans] = useState<any[]>([]);
  const [installHooks, setInstallHooks] = useState(true);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  // Repo settings draft
  const [minRel, setMinRel] = useState(repo.rotationPolicy.minReleases);
  const [maxRel, setMaxRel] = useState(repo.rotationPolicy.maxReleases);
  const [baseRel, setBaseRel] = useState(repo.rotationPolicy.baseReleases);
  const [stallMin, setStallMin] = useState(repo.stallTimeoutMinutes);
  const [graceMin, setGraceMin] = useState(repo.launchGraceMinutes ?? 3);
  const [sod, setSod] = useState(repo.separationOfDuties);
  const [strictVendor, setStrictVendor] = useState(repo.strictVendorSeparation);
  const [writeMode, setWriteMode] = useState<'read_only' | 'live'>(repo.writeMode);
  const [fallbackText, setFallbackText] = useState(repo.fallbackChain.join(','));
  const [tunnelPin, setTunnelPin] = useState('');
  const [webhookUrl, setWebhookUrl] = useState('');
  const [webhookKind, setWebhookKind] = useState<'slack' | 'discord' | 'generic'>('discord');

  const loadScripts = async () => {
    const [scriptsRes, plansRes] = await Promise.all([
      apiFetch<any>(`${repoApiBase(repo.id)}/scripts?role=${scriptRole}&client=${scriptClient}`),
      apiFetch<{ plans: any[] }>(`/api/mcp/install-plans?repo=${encodeURIComponent(repo.id)}`),
    ]);
    setScriptData(scriptsRes);
    const custom = scriptsRes.customScripts?.[scriptRole]?.[scriptClient] || scriptsRes.customScripts?.[scriptRole]?.default || '';
    setEditorText(custom);
    setMcpPlans(plansRes.plans);
  };

  useEffect(() => {
    void loadScripts();
  }, [repo.id, scriptRole, scriptClient]);

  const saveScript = async () => {
    await apiFetch(`${repoApiBase(repo.id)}/scripts`, {
      method: 'PUT',
      body: JSON.stringify({ role: scriptRole, client: scriptClient, template: editorText }),
    });
    setStatusMsg(`Saved ${scriptRole} setup script for ${scriptClient}.`);
    await loadScripts();
  };

  const saveRepoSettings = async () => {
    const chain = fallbackText
      .split(',')
      .map((s: string) => s.trim())
      .filter((s: string) => ALL_AGENTS.includes(s as AgentClientId));
    await apiFetch(repoApiBase(repo.id), {
      method: 'PATCH',
      body: JSON.stringify({
        writeMode,
        stallTimeoutMinutes: Number(stallMin),
        launchGraceMinutes: Math.max(1, Number(graceMin) || 3),
        separationOfDuties: sod,
        strictVendorSeparation: strictVendor,
        fallbackChain: chain.length > 0 ? chain : repo.fallbackChain,
        rotationPolicy: {
          ...repo.rotationPolicy,
          minReleases: Number(minRel),
          maxReleases: Number(maxRel),
          baseReleases: Number(baseRel),
        },
      }),
    });
    setStatusMsg('Saved repository settings and adaptive rotation parameters.');
    onRefresh();
  };

  const addWebhook = async () => {
    if (!webhookUrl.trim()) return;
    const nextHooks = [
      ...(repo.webhooks || []),
      {
        id: `wh-${Date.now()}`,
        name: `${webhookKind} alerts`,
        kind: webhookKind,
        url: webhookUrl.trim(),
        enabled: true,
        events: ['stall', 'failover', 'migration_sla', 'audit_finding', 'rotation'],
      },
    ];
    await apiFetch(repoApiBase(repo.id), {
      method: 'PATCH',
      body: JSON.stringify({ webhooks: nextHooks }),
    });
    setWebhookUrl('');
    setStatusMsg('Added alert webhook.');
    onRefresh();
  };

  const applyMcp = async (clients: AgentClientId[]) => {
    const res = await apiFetch<{ results: any[] }>('/api/mcp/install-plans/apply', {
      method: 'POST',
      body: JSON.stringify({ clients, installClaudeHooks: installHooks, repoId: repo.id }),
    });
    setStatusMsg(res.results.map((r) => `${r.client}: ${r.detail}`).join(' | '));
    await loadScripts();
  };

  const toggleTunnel = async () => {
    if (overview.tunnelUrl) {
      await apiFetch('/api/tunnel/stop', { method: 'POST' });
      setStatusMsg('Stopped Cloudflare Tunnel.');
    } else {
      if (tunnelPin.trim()) {
        await apiFetch('/api/settings', { method: 'PATCH', body: JSON.stringify({ tunnelPin: tunnelPin.trim() }) });
      }
      const res = await apiFetch<{ url: string | null }>('/api/tunnel/start', { method: 'POST' });
      setStatusMsg(res.url ? `Cloudflare Tunnel active: ${res.url}` : 'Could not start cloudflared tunnel.');
    }
    onRefresh();
  };

  const copyText = (text: string, label: string) => {
    void navigator.clipboard.writeText(text);
    setStatusMsg(`Copied ${label} to clipboard.`);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {statusMsg && <div className="banner banner-info">{statusMsg}</div>}

      <AgentProgramsCard overview={overview} onRefresh={onRefresh} />

      {/* AGENTS.md Live Signal Snippet */}
      <div className="card">
        <div className="card-header">
          <div>
            <h3 className="card-title"><Wrench size={17} /> Drop-in AGENTS.md Live Signal Block</h3>
            <p className="card-subtitle">Paste this once into any repository&apos;s AGENTS.md so all 6 agents read the live PR MC &amp; Migration Owner automatically</p>
          </div>
          {scriptData?.agentsMdSnippet && (
            <button className="btn btn-primary" onClick={() => copyText(scriptData.agentsMdSnippet, 'AGENTS.md snippet')}>
              <Copy size={14} /> Copy AGENTS.md Block
            </button>
          )}
        </div>
        <pre className="console-box" style={{ height: 'auto', maxHeight: 190 }}>{scriptData?.agentsMdSnippet || 'Loading...'}</pre>
      </div>

      {/* Preloaded Setup Scripts Editor + Hydrated Preview */}
      <div className="two-col">
        <div className="card">
          <div className="card-header">
            <h3 className="card-title">Preloaded Setup Script Override</h3>
            <div style={{ display: 'flex', gap: 8 }}>
              <select className="select" value={scriptRole} onChange={(e) => setScriptRole(e.target.value as RoleType)}>
                <option value="pr_mc">PR Merge Coordinator</option>
                <option value="migration_owner">Migration Owner</option>
              </select>
              <select className="select" value={scriptClient} onChange={(e) => setScriptClient(e.target.value as AgentClientId)}>
                {ALL_AGENTS.map((c) => (
                  <option key={c} value={c}>{AGENT_DISPLAY[c].label}</option>
                ))}
              </select>
            </div>
          </div>
          <textarea
            className="textarea"
            value={editorText}
            onChange={(e) => setEditorText(e.target.value)}
            placeholder="Leave empty to use built-in universal template, or customize with {{repo}}, {{lease_id}}, {{rotation_target}}, {{untrusted_snapshot_json}}..."
          />
          <div style={{ marginTop: 10, display: 'flex', gap: 8 }}>
            <button className="btn btn-primary" onClick={saveScript}>Save Script Override</button>
          </div>
        </div>

        <div className="card">
          <div className="card-header">
            <h3 className="card-title">Live Hydrated Prompt Preview (Safe Untrusted Data Envelope)</h3>
            {scriptData?.hydratedPreview && (
              <button className="btn" onClick={() => copyText(scriptData.hydratedPreview, 'hydrated prompt')}>
                <Copy size={14} /> Copy Prompt
              </button>
            )}
          </div>
          <pre className="console-box" style={{ height: 270 }}>{scriptData?.hydratedPreview || 'Loading...'}</pre>
        </div>
      </div>

      {/* Repo Rotation, Safety, Webhooks & Remote Tunnel */}
      <div className="two-col">
        <div className="card">
          <div className="card-header">
            <h3 className="card-title"><Settings size={17} /> Adaptive 10–40 Policy &amp; Safety Controls</h3>
          </div>
          <div className="form-row">
            <label>GitHub Sync Mode</label>
            <select className="select" value={writeMode} onChange={(e) => setWriteMode(e.target.value as 'read_only' | 'live')}>
              <option value="read_only">Read-Only Analytics &amp; Dry-Run (Safe default — never writes to GitHub)</option>
              <option value="live">Live Write Sync (Writes pr-mc/state branch, Repo Vars, Issue &amp; launches agents)</option>
            </select>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 10 }}>
            <div className="form-row">
              <label>Min Releases</label>
              <input className="input" type="number" min={5} max={40} value={minRel} onChange={(e) => setMinRel(Number(e.target.value))} />
            </div>
            <div className="form-row">
              <label>Base Releases</label>
              <input className="input" type="number" min={10} max={40} value={baseRel} onChange={(e) => setBaseRel(Number(e.target.value))} />
            </div>
            <div className="form-row">
              <label>Max Releases</label>
              <input className="input" type="number" min={10} max={60} value={maxRel} onChange={(e) => setMaxRel(Number(e.target.value))} />
            </div>
          </div>
          <div className="form-row">
            <label>Smart Stall Auto-Failover SLA (minutes)</label>
            <input className="input" type="number" min={5} max={120} value={stallMin} onChange={(e) => setStallMin(Number(e.target.value))} />
          </div>
          <div className="form-row">
            <label>Launch Check-in Grace (minutes before a silent new agent counts as not running)</label>
            <input className="input" type="number" min={1} max={30} value={graceMin} onChange={(e) => setGraceMin(Number(e.target.value))} />
          </div>
          <div className="form-row">
            <label>Ordered Fallback Chain (comma-separated: claude, codex, antigravity, muse, grok, github)</label>
            <input className="input" value={fallbackText} onChange={(e) => setFallbackText(e.target.value)} />
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 12 }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <input type="checkbox" checked={sod} onChange={(e) => setSod(e.target.checked)} />
              Enforce Separation of Duties (PR MC session cannot hold Migration Owner simultaneously)
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <input type="checkbox" checked={strictVendor} onChange={(e) => setStrictVendor(e.target.checked)} />
              Strict Vendor Separation (require two different agent vendors for PR MC vs Migration Owner)
            </label>
          </div>
          <button className="btn btn-primary" onClick={saveRepoSettings}>Save Repo Policy</button>

          <div style={{ marginTop: 18, borderTop: '1px solid var(--border)', paddingTop: 14 }}>
            <h4 style={{ margin: '0 0 8px' }}>External Alert Webhooks ({repo.webhooks?.length ?? 0})</h4>
            <div style={{ display: 'flex', gap: 8 }}>
              <select className="select" value={webhookKind} onChange={(e) => setWebhookKind(e.target.value as any)}>
                <option value="discord">Discord</option>
                <option value="slack">Slack</option>
                <option value="generic">Generic JSON</option>
              </select>
              <input className="input" style={{ flex: 1 }} value={webhookUrl} onChange={(e) => setWebhookUrl(e.target.value)} placeholder="https://hooks.slack.com/... or Discord webhook URL" />
              <button className="btn" onClick={addWebhook}>Add</button>
            </div>
          </div>
        </div>

        <div className="card">
          <div className="card-header">
            <h3 className="card-title"><Plug size={17} /> One-Click MCP &amp; Anti-Split-Brain Hook Installer</h3>
          </div>
          <p className="card-subtitle" style={{ marginBottom: 10 }}>
            Embedded MCP Endpoint: <span className="mono">{overview.mcpUrl}</span>
          </p>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
            <input type="checkbox" checked={installHooks} onChange={(e) => setInstallHooks(e.target.checked)} />
            Also install Claude Code SessionStart &amp; PreToolUse anti-split-brain guard hooks
          </label>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 12 }}>
            {mcpPlans.map((plan) => (
              <div key={plan.client} className="kpi-card" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <div>
                  <strong>{AGENT_DISPLAY[plan.client as AgentClientId]?.label ?? plan.client}</strong>
                  <div className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>{plan.configPath}</div>
                </div>
                <button className="btn" onClick={() => applyMcp([plan.client])}>Install</button>
              </div>
            ))}
          </div>
          <button className="btn btn-primary" onClick={() => applyMcp(ALL_AGENTS)}>Install MCP for All 6 Agents</button>

          {/* Cloudflare Remote Tunnel */}
          <div style={{ marginTop: 18, borderTop: '1px solid var(--border)', paddingTop: 14 }}>
            <h4 style={{ margin: '0 0 8px' }}><Globe size={15} /> Remote Preview &amp; Cloud Copilot MCP Tunnel</h4>
            <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
              <input className="input" type="password" value={tunnelPin} onChange={(e) => setTunnelPin(e.target.value)} placeholder="Optional Remote Login PIN" />
              <button className={`btn ${overview.tunnelUrl ? 'btn-danger' : 'btn-primary'}`} onClick={toggleTunnel}>
                {overview.tunnelUrl ? 'Stop Cloudflare Tunnel' : 'Start Cloudflare Tunnel'}
              </button>
            </div>
            <div style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div><strong>Remote / Tunnel URL:</strong> {overview.tunnelUrl ? <a href={overview.tunnelUrl} target="_blank" rel="noreferrer">{overview.tunnelUrl}</a> : 'Not running'}</div>
              <div><strong>Local LAN URL:</strong> {overview.lanUrls?.[0] || 'n/a'}</div>
              <div><strong>Local Machine URL:</strong> <a href={overview.localUrl} target="_blank" rel="noreferrer">{overview.localUrl}</a></div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

const CLI_AGENTS: AgentClientId[] = ['claude', 'codex', 'muse', 'grok'];

/** Program paths for local agents, with a Test button that runs the same preflight check a role switch uses. */
const AgentProgramsCard: React.FC<{ overview: any; onRefresh: () => void }> = ({ overview, onRefresh }) => {
  const [paths, setPaths] = useState<Record<string, string>>({});
  const [results, setResults] = useState<Record<string, any>>({});
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    const next: Record<string, string> = {};
    for (const c of CLI_AGENTS) next[c] = overview?.clients?.[c]?.binaryPath ?? '';
    setPaths(next);
  }, [overview?.clients]);

  const test = async (client: AgentClientId) => {
    setBusy(client);
    try {
      const res = await apiFetch<{ result: any }>('/api/clients/test', {
        method: 'POST',
        body: JSON.stringify({ client, binaryPath: paths[client] || undefined }),
      });
      setResults((prev) => ({ ...prev, [client]: res.result }));
    } catch (err) {
      setResults((prev) => ({ ...prev, [client]: { ok: false, detail: (err as Error).message } }));
    } finally {
      setBusy(null);
    }
  };

  const save = async (client: AgentClientId) => {
    setBusy(client);
    try {
      await apiFetch('/api/settings', {
        method: 'PATCH',
        body: JSON.stringify({ clients: { [client]: { binaryPath: paths[client]?.trim() ?? '' } } }),
      });
      onRefresh();
      await test(client);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="card">
      <div className="card-header">
        <div>
          <h3 className="card-title"><Wrench size={17} /> Agent Programs</h3>
          <p className="card-subtitle">
            Where PR-MC finds each local agent. Test runs the same check a role switch does: the program starts and, for Grok, is signed in.
            Leave a path blank to let PR-MC look for it at launch.
          </p>
        </div>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {CLI_AGENTS.map((client) => {
          const r = results[client];
          return (
            <div key={client} className="form-row">
              <label>{AGENT_DISPLAY[client].label}</label>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  className="input mono"
                  style={{ flex: 1 }}
                  placeholder="Not found yet: paste the full path to the program"
                  value={paths[client] ?? ''}
                  onChange={(e) => setPaths((prev) => ({ ...prev, [client]: e.target.value }))}
                />
                <button className="btn" disabled={busy === client} onClick={() => void test(client)}>Test</button>
                <button className="btn btn-primary" disabled={busy === client} onClick={() => void save(client)}>Save</button>
              </div>
              {r && (
                <span className={`pill ${r.ok ? 'pill-success' : 'pill-danger'}`} style={{ marginTop: 6, whiteSpace: 'normal' }}>
                  {r.ok ? 'Ready' : 'Not ready'}: {r.detail}
                </span>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};
