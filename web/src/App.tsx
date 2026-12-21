import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  BarChart3,
  Bot,
  Database,
  Download,
  LayoutGrid,
  Moon,
  Plus,
  RefreshCw,
  RotateCw,
  Settings,
  Shield,
  Sun,
  Terminal,
  Zap,
} from 'lucide-react';
import {
  AGENT_DISPLAY,
  ALL_AGENTS,
  apiFetch,
  repoApiBase,
  type AgentClientId,
  type RoleType,
} from './api';
import {
  AnalyticsLeaderboardTab,
  CommandQueueTab,
  formatAge,
  MigrationsAuditorTab,
} from './components/AnalyticsPanels';
import { ConsoleMcpTab, ScriptsSettingsTab } from './components/ConsoleAndSettings';

/* eslint-disable @typescript-eslint/no-explicit-any */

type MainTab = 'command' | 'analytics' | 'migrations' | 'console' | 'settings';

export const App: React.FC = () => {
  const [theme, setTheme] = useState<'dark' | 'light'>('dark');
  const [overview, setOverview] = useState<any>(null);
  const [selectedRepoId, setSelectedRepoId] = useState<string | null>(null);
  const [viewWall, setViewWall] = useState(false);
  const [windowRange, setWindowRange] = useState<'24h' | '7d' | '30d' | 'all'>('7d');
  const [activeTab, setActiveTab] = useState<MainTab>('command');
  const [repoBundle, setRepoBundle] = useState<any>(null);
  const [consoleLines, setConsoleLines] = useState<any[]>([]);
  const [messages, setMessages] = useState<any[]>([]);
  const [auditEvents, setAuditEvents] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [needsAuth, setNeedsAuth] = useState(false);
  const [authInput, setAuthInput] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [showAddModal, setShowAddModal] = useState(false);
  const [ghRepos, setGhRepos] = useState<any[]>([]);
  const [customOwner, setCustomOwner] = useState('');
  const [customName, setCustomName] = useState('');
  const [customLocalPath, setCustomLocalPath] = useState('');
  const [presetName, setPresetName] = useState('');

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  const loadOverview = useCallback(async () => {
    try {
      const ov = await apiFetch<any>('/api/overview');
      setNeedsAuth(false);
      setOverview(ov);
      setSelectedRepoId((prev) => {
        if (prev && ov.repos.some((r: any) => r.repoId === prev)) return prev;
        return ov.repos[0]?.repoId ?? null;
      });
    } catch (err) {
      if (/authentication required/i.test((err as Error).message)) {
        setNeedsAuth(true);
      } else {
        setToast((err as Error).message);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  const handleRemoteLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    const val = authInput.trim();
    if (!val) return;
    try {
      await apiFetch('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify(val.length >= 24 ? { token: val } : { pin: val }),
      });
      setAuthInput('');
      setNeedsAuth(false);
      setLoading(true);
      await loadOverview();
    } catch (err) {
      setAuthError((err as Error).message);
    }
  };

  const loadRepoDetail = useCallback(async () => {
    if (!selectedRepoId) return;
    const base = repoApiBase(selectedRepoId);
    const [bundle, cons, msgs, audit] = await Promise.all([
      apiFetch<any>(`${base}/stats?window=${windowRange}`),
      apiFetch<any>(`${base}/console`),
      apiFetch<any>(`${base}/messages`),
      apiFetch<any>(`${base}/audit`),
    ]);
    setRepoBundle(bundle);
    setConsoleLines(cons.lines || []);
    setMessages(msgs.messages || []);
    setAuditEvents(audit.events || []);
  }, [selectedRepoId, windowRange]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  useEffect(() => {
    if (selectedRepoId) void loadRepoDetail();
  }, [selectedRepoId, windowRange, loadRepoDetail]);

  // Live SSE updates
  useEffect(() => {
    const es = new EventSource('/api/events');
    es.onmessage = (e) => {
      try {
        const ev = JSON.parse(e.data);
        if (ev.type === 'console_line') {
          setConsoleLines((prev) => [...prev.slice(-299), ev.payload]);
        } else if (ev.type === 'state_changed' || ev.type === 'tunnel_changed') {
          void loadOverview();
          if (!ev.repoId || ev.repoId === selectedRepoId) {
            void loadRepoDetail();
          }
        }
      } catch {
        // ignore keepalive
      }
    };
    return () => es.close();
  }, [loadOverview, loadRepoDetail, selectedRepoId]);

  const handleSwitchRole = async (role: RoleType, client: AgentClientId, force = false) => {
    if (!selectedRepoId) return;
    try {
      const res = await apiFetch<any>(`${repoApiBase(selectedRepoId)}/switch`, {
        method: 'POST',
        body: JSON.stringify({ role, client, force }),
      });
      setToast(
        res.rolledBack
          ? `Switch to ${AGENT_DISPLAY[client].label} rolled back: ${res.rolledBack.reason}${res.rolledBack.restoredClient ? ` ${AGENT_DISPLAY[res.rolledBack.restoredClient as AgentClientId].label} is still in charge.` : ''}`
          : `${role === 'pr_mc' ? 'PR MC' : 'Migration Owner'} -> ${AGENT_DISPLAY[client].label} (${res.mode}, gen ${res.generation}). ${res.launch?.detail || ''}`,
      );
      await Promise.all([loadOverview(), loadRepoDetail()]);
    } catch (err) {
      setToast(`Switch blocked: ${(err as Error).message}`);
    }
  };

  const handleRotate = async (role: RoleType, force = false) => {
    if (!selectedRepoId) return;
    try {
      const res = await apiFetch<any>(`${repoApiBase(selectedRepoId)}/rotate`, {
        method: 'POST',
        body: JSON.stringify({ role, force }),
      });
      setToast(`Rotation triggered for ${role} (${res.mode}).`);
      await Promise.all([loadOverview(), loadRepoDetail()]);
    } catch (err) {
      setToast((err as Error).message);
    }
  };

  const handleSyncNow = async (backfill = false) => {
    if (!selectedRepoId) return;
    setSyncing(true);
    try {
      await apiFetch(`${repoApiBase(selectedRepoId)}/sync`, {
        method: 'POST',
        body: JSON.stringify({ backfill }),
      });
      await Promise.all([loadOverview(), loadRepoDetail()]);
      setToast(backfill ? 'Full GitHub backfill & audit completed.' : 'Synced live GitHub queue & CI stats.');
    } catch (err) {
      setToast(`Sync error: ${(err as Error).message}`);
    } finally {
      setSyncing(false);
    }
  };

  const handleToggleAutopilot = async () => {
    if (!selectedRepoId || !repoBundle) return;
    const next = !repoBundle.stats.runtime.autopilotEnabled;
    await apiFetch(`${repoApiBase(selectedRepoId)}/autopilot`, {
      method: 'POST',
      body: JSON.stringify({ enabled: next }),
    });
    setToast(`Autopilot Assist set to ${next ? 'ON' : 'OFF'} (${repoBundle.repo.writeMode === 'live' ? 'synced to GitHub' : 'dry-run local only'}).`);
    await loadRepoDetail();
  };

  const handleDismissFinding = async (id: string) => {
    if (!selectedRepoId) return;
    await apiFetch(`${repoApiBase(selectedRepoId)}/audit/dismiss`, {
      method: 'POST',
      body: JSON.stringify({ id }),
    });
    await loadRepoDetail();
  };

  const openAddRepoModal = async () => {
    setShowAddModal(true);
    try {
      const res = await apiFetch<{ repos: any[] }>('/api/github/repos');
      setGhRepos(res.repos || []);
    } catch {
      setGhRepos([]);
    }
  };

  const connectRepo = async (owner: string, name: string, defaultBranch = 'main') => {
    const res = await apiFetch<{ repo: any }>('/api/repos', {
      method: 'POST',
      body: JSON.stringify({
        owner,
        name,
        defaultBranch,
        presetName: presetName.trim() || undefined,
        overrides: customLocalPath.trim() ? { localRepoPath: customLocalPath.trim() } : undefined,
      }),
    });
    setShowAddModal(false);
    setSelectedRepoId(res.repo.id);
    setViewWall(false);
    setToast(`Connected ${res.repo.id} in Read-Only Analytics mode. Backfilling 30-day telemetry...`);
    await loadOverview();
  };

  const stats = repoBundle?.stats;
  const repo = repoBundle?.repo;
  const prMc = stats?.roles?.prMc;
  const migOwner = stats?.roles?.migrationOwner;
  const prMcLiveness = repoBundle?.liveness?.pr_mc;
  const migLiveness = repoBundle?.liveness?.migration_owner;
  const externalMig = repo?.externalMigrationOwner?.enabled ? repo.externalMigrationOwner : null;
  const externalPrMc = repo?.externalPrMc?.enabled ? repo.externalPrMc : null;

  const handleToggleExternalPrMc = async () => {
    if (!selectedRepoId) return;
    try {
      if (externalPrMc) {
        if (!window.confirm('Release the external hold? After this, PR-MC can launch, rotate and fail over the PR MC again.')) return;
        await apiFetch(repoApiBase(selectedRepoId), {
          method: 'PATCH',
          body: JSON.stringify({ externalPrMc: { enabled: false, label: externalPrMc.label } }),
        });
        setToast('PR MC is no longer marked as held externally.');
      } else {
        const label = window.prompt('Who holds the PR MC role outside PR-MC?', 'Muse (my own session)');
        if (!label) return;
        await apiFetch(repoApiBase(selectedRepoId), {
          method: 'PATCH',
          body: JSON.stringify({
            externalPrMc: { enabled: true, label: label.trim(), setAt: new Date().toISOString() },
          }),
        });
        setToast(`PR MC marked as held by ${label.trim()}. PR-MC will not launch, rotate or fail it over.`);
      }
      await Promise.all([loadOverview(), loadRepoDetail()]);
    } catch (err) {
      setToast((err as Error).message);
    }
  };

  const handleToggleExternalMigrationOwner = async () => {
    if (!selectedRepoId) return;
    try {
      if (externalMig) {
        if (!window.confirm('Release the external hold? After this, clicking an agent below can start a local Migration Owner.')) return;
        await apiFetch(repoApiBase(selectedRepoId), {
          method: 'PATCH',
          body: JSON.stringify({ externalMigrationOwner: { enabled: false, label: externalMig.label } }),
        });
        setToast('Migration Owner is no longer marked as held externally.');
      } else {
        const label = window.prompt('Who holds the Migration Owner role outside PR-MC?', 'Claude cloud thread');
        if (!label) return;
        await apiFetch(repoApiBase(selectedRepoId), {
          method: 'PATCH',
          body: JSON.stringify({
            externalMigrationOwner: { enabled: true, label: label.trim(), setAt: new Date().toISOString() },
          }),
        });
        setToast(`Migration Owner marked as held by ${label.trim()}. PR-MC will not start a local one.`);
      }
      await Promise.all([loadOverview(), loadRepoDetail()]);
    } catch (err) {
      setToast((err as Error).message);
    }
  };

  return (
    <div className="app-shell">
      {/* Top Bar */}
      <header className="topbar">
        <div className="brand-group">
          <div className="brand-logo">
            <span className="brand-dot" />
            <span>PR-MC</span>
          </div>
          {overview && overview.repos.length > 0 && (
            <select
              className="select"
              value={selectedRepoId || ''}
              onChange={(e) => {
                setSelectedRepoId(e.target.value);
                setViewWall(false);
              }}
            >
              {overview.repos.map((r: any) => (
                <option key={r.repoId} value={r.repoId}>
                  {r.repoId} ({r.writeMode === 'live' ? 'LIVE' : 'READ-ONLY'})
                </option>
              ))}
            </select>
          )}
          <button className={`btn ${viewWall ? 'btn-primary' : ''}`} onClick={() => setViewWall((v) => !v)}>
            <LayoutGrid size={14} /> All Repos ({overview?.repos?.length ?? 0})
          </button>
          <button className="btn btn-primary" onClick={openAddRepoModal}>
            <Plus size={14} /> Connect Repo
          </button>
        </div>

        <div className="topbar-controls">
          {selectedRepoId && !viewWall && (
            <>
              <select
                className="select"
                value={windowRange}
                onChange={(e) => setWindowRange(e.target.value as any)}
              >
                <option value="24h">Last 24h</option>
                <option value="7d">Last 7d</option>
                <option value="30d">Last 30d</option>
                <option value="all">All Time</option>
              </select>
              <button className="btn" disabled={syncing} onClick={() => handleSyncNow(false)}>
                <RefreshCw size={14} /> {syncing ? 'Syncing...' : 'Sync Now'}
              </button>
              <a className="btn" href={`${repoApiBase(selectedRepoId)}/export?format=csv&window=${windowRange}`}>
                <Download size={14} /> CSV
              </a>
              <a className="btn" href={`${repoApiBase(selectedRepoId)}/export?format=json&window=${windowRange}`}>
                <Download size={14} /> JSON
              </a>
            </>
          )}
          <button
            className="btn"
            onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
            aria-label="Toggle color theme"
          >
            {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
            {theme === 'dark' ? 'Light' : 'Dark'}
          </button>
        </div>
      </header>

      <main className="main-content">
        {toast && (
          <div className="banner banner-info">
            <span>{toast}</span>
            <button className="btn" onClick={() => setToast(null)}>Dismiss</button>
          </div>
        )}

        {needsAuth ? (
          <div className="card" style={{ maxWidth: 460, margin: '48px auto' }}>
            <div className="card-header">
              <div>
                <h2 className="card-title"><Shield size={18} /> Sign In to PR-MC</h2>
                <p className="card-subtitle">Enter your remote PIN or access token to connect from this device.</p>
              </div>
            </div>
            {authError && <div className="banner banner-danger" style={{ marginBottom: 12, fontSize: 13 }}>{authError}</div>}
            <form onSubmit={handleRemoteLogin}>
              <div className="form-row">
                <label>PIN or Access Token</label>
                <input
                  className="input"
                  type="password"
                  value={authInput}
                  onChange={(e) => setAuthInput(e.target.value)}
                  placeholder="Enter PIN or bearer token"
                />
              </div>
              <button className="btn btn-primary" type="submit" disabled={!authInput.trim()}>
                Sign In
              </button>
            </form>
          </div>
        ) : loading ? (
          <div className="card">Loading PR-MC control plane...</div>
        ) : viewWall || !selectedRepoId ? (
          /* All-Repos Overview Wall */
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div className="card">
              <div className="card-header">
                <div>
                  <h2 className="card-title"><LayoutGrid size={18} /> All Connected GitHub Queues</h2>
                  <p className="card-subtitle">
                    Host: <span className="mono">{overview.hostName}</span> · Embedded MCP: <span className="mono">{overview.mcpUrl}</span>
                  </p>
                </div>
                <button className="btn btn-primary" onClick={openAddRepoModal}><Plus size={14} /> Connect GitHub Repo</button>
              </div>
              {overview.repos.length === 0 ? (
                <p className="card-subtitle">No repositories connected yet. Click Connect GitHub Repo to add your first queue.</p>
              ) : (
                <div className="overview-grid">
                  {overview.repos.map((card: any) => (
                    <div
                      key={card.repoId}
                      className="kpi-card"
                      style={{ cursor: 'pointer', display: 'flex', flexDirection: 'column', gap: 8 }}
                      onClick={() => {
                        setSelectedRepoId(card.repoId);
                        setViewWall(false);
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <strong style={{ fontSize: 15 }}>{card.repoId}</strong>
                        <span className={`pill ${card.writeMode === 'live' ? 'pill-success' : 'pill-warning'}`}>
                          {card.writeMode === 'live' ? 'LIVE' : 'READ-ONLY'}
                        </span>
                      </div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                        <span className="pill">PR MC: {card.prMcClient ? AGENT_DISPLAY[card.prMcClient as AgentClientId].label : 'Unassigned'} ({card.prMcProgress})</span>
                        <span className="pill">Migrations: {card.migrationOwnerClient ? AGENT_DISPLAY[card.migrationOwnerClient as AgentClientId].label : 'Unassigned'}</span>
                      </div>
                      <div style={{ display: 'flex', gap: 12, fontSize: 12.5, color: 'var(--text-muted)' }}>
                        <span>{card.queuedCount} queued</span>
                        <span>{card.blockedCount} blocked</span>
                        <span>{card.mergesLast24h} merges/24h</span>
                        <span>{card.openAuditFindings} findings</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        ) : stats && repo ? (
          <>
            {/* Mode + Sync Health Strip */}
            {repo.writeMode === 'read_only' && (
              <div className="banner banner-warning">
                <div>
                  <strong>Read-Only Analytics &amp; Dry-Run Mode</strong> — Live GitHub stats and local mirrors are active, while GitHub branch/variable/issue writes and automatic subprocess launches are safely paused.
                </div>
                <button className="btn btn-primary" onClick={() => setActiveTab('settings')}>
                  Configure Live Write Sync
                </button>
              </div>
            )}

            {/* One-Click PR MC + Migration Owner Command Deck */}
            <section className="card">
              <div className="card-header">
                <div>
                  <h2 className="card-title"><Bot size={18} /> One-Click Role Switchboard — {repo.id}</h2>
                  <p className="card-subtitle">
                    Click an agent to designate PR Merge Coordinator or Migration Owner · Gen {stats.runtime.generation} · Main <span className="mono">{stats.runtime.mainSha?.slice(0, 10) || '—'}</span> · Synced {formatAge(stats.runtime.lastSyncAt)}
                  </p>
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                  {repo.preset.autopilotVarName && (
                    <button
                      className={`btn ${stats.runtime.autopilotEnabled ? 'btn-success' : ''}`}
                      onClick={handleToggleAutopilot}
                    >
                      <Zap size={14} /> Autopilot ({repo.preset.autopilotVarName}): {stats.runtime.autopilotEnabled ? 'ON' : 'OFF'}
                    </button>
                  )}
                  {stats.runtime.rateLimitRemaining !== undefined && (
                    <span className="pill">
                      GitHub API: {stats.runtime.rateLimitRemaining}/{stats.runtime.rateLimitLimit}
                    </span>
                  )}
                  <span className={`pill ${repo.separationOfDuties ? 'pill-info' : ''}`}>
                    <Shield size={12} /> SoD: {repo.separationOfDuties ? 'ON' : 'OFF'}
                  </span>
                </div>
              </div>

              {/* Row 1: PR Merge Coordinator */}
              <div style={{ marginBottom: 16 }}>
                <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, gap: 8 }}>
                  <strong>PR Merge Coordinator (PR MC)</strong>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                    {prMc && (
                      <>
                        <span className="pill mono">{prMc.leaseId}</span>
                        <LivenessPill liveness={prMcLiveness} />
                        {!externalPrMc && (
                          <button className="btn" onClick={() => handleRotate('pr_mc', false)}>
                            <RotateCw size={13} /> Rotate Now
                          </button>
                        )}
                        {prMc.status === 'draining' && prMc.pendingSuccessor && (
                          <button
                            className="btn btn-danger"
                            onClick={() => handleSwitchRole('pr_mc', prMc.pendingSuccessor, true)}
                          >
                            Force Immediate Cutover → {AGENT_DISPLAY[prMc.pendingSuccessor as AgentClientId].label}
                          </button>
                        )}
                      </>
                    )}
                    <button className={`btn ${externalPrMc ? 'btn-success' : ''}`} onClick={handleToggleExternalPrMc}>
                      {externalPrMc ? `Held externally: ${externalPrMc.label}` : 'Held by an external agent?'}
                    </button>
                  </div>
                </div>
                <div className="agent-grid">
                  {ALL_AGENTS.map((agent) => {
                    const isActive = prMc?.client === agent && prMc.status === 'active';
                    const isDraining = prMc?.client === agent && prMc.status === 'draining';
                    const isPending = prMc?.pendingSuccessor === agent;
                    const cls = isActive ? 'active' : isDraining ? 'draining' : isPending ? 'pending' : '';
                    return (
                      <button
                        key={agent}
                        className={`agent-tile ${cls}`}
                        title={externalPrMc ? `Held externally by ${externalPrMc.label}. Switching to another agent gives it a new lease.` : undefined}
                        onClick={() => {
                          if (
                            externalPrMc &&
                            prMc?.client !== agent &&
                            !window.confirm(`The PR MC is held externally by ${externalPrMc.label}. Move it to ${AGENT_DISPLAY[agent].label} anyway?`)
                          ) {
                            return;
                          }
                          void handleSwitchRole('pr_mc', agent, false);
                        }}
                      >
                        <div className="agent-name">
                          <span>{AGENT_DISPLAY[agent].label}</span>
                          {isActive && <span className="pill pill-success">ACTIVE</span>}
                          {isDraining && <span className="pill pill-warning">DRAINING</span>}
                          {isPending && !isActive && <span className="pill pill-info">NEXT</span>}
                        </div>
                        <div className="agent-meta">{AGENT_DISPLAY[agent].tagline}</div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Row 2: Migration Owner */}
              <div>
                <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, gap: 8 }}>
                  <strong>Dedicated Migration Owner</strong>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                    {migOwner && (
                      <>
                        <span className="pill mono">{migOwner.leaseId}</span>
                        <span className="pill">Applied: {migOwner.migrationsCompleted}/{repo.migrationRotationPolicy.maxMigrationsPerLease}</span>
                        <LivenessPill liveness={migLiveness} />
                        {!externalMig && (
                          <button className="btn" onClick={() => handleRotate('migration_owner', false)}>
                            <RotateCw size={13} /> Rotate Migration Owner
                          </button>
                        )}
                      </>
                    )}
                    <button className={`btn ${externalMig ? 'btn-success' : ''}`} onClick={handleToggleExternalMigrationOwner}>
                      {externalMig ? `Held externally: ${externalMig.label}` : 'Held by an external agent?'}
                    </button>
                  </div>
                </div>
                <div className="agent-grid">
                  {ALL_AGENTS.map((agent) => {
                    const isActive = migOwner?.client === agent && migOwner.status === 'active';
                    const isDraining = migOwner?.client === agent && migOwner.status === 'draining';
                    const cls = isActive ? 'active' : isDraining ? 'draining' : '';
                    return (
                      <button
                        key={agent}
                        className={`agent-tile ${cls}`}
                        disabled={Boolean(externalMig)}
                        title={externalMig ? `Held externally by ${externalMig.label}. Release the hold to assign a local agent.` : undefined}
                        style={externalMig ? { opacity: 0.55, cursor: 'not-allowed' } : undefined}
                        onClick={() => handleSwitchRole('migration_owner', agent, false)}
                      >
                        <div className="agent-name">
                          <span>{AGENT_DISPLAY[agent].label}</span>
                          {isActive && <span className="pill pill-success">OWNER</span>}
                          {isDraining && <span className="pill pill-warning">DRAINING</span>}
                        </div>
                        <div className="agent-meta">
                          {agent === 'github' ? 'GitHub-triggered SQL workflow' : 'Guarded staging -> prod runner'}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            </section>

            {/* Section Tabs */}
            <nav className="tabs">
              <button className={`tab-btn ${activeTab === 'command' ? 'active' : ''}`} onClick={() => setActiveTab('command')}>
                <Activity size={15} /> Command &amp; Queue
              </button>
              <button className={`tab-btn ${activeTab === 'analytics' ? 'active' : ''}`} onClick={() => setActiveTab('analytics')}>
                <BarChart3 size={15} /> Analytics &amp; Leaderboard
              </button>
              <button className={`tab-btn ${activeTab === 'migrations' ? 'active' : ''}`} onClick={() => setActiveTab('migrations')}>
                <Database size={15} /> Migrations &amp; Auditor
                {stats.auditor.openCount > 0 && <span className="pill pill-danger">{stats.auditor.openCount}</span>}
              </button>
              <button className={`tab-btn ${activeTab === 'console' ? 'active' : ''}`} onClick={() => setActiveTab('console')}>
                <Terminal size={15} /> Live Console &amp; MCP Bus
              </button>
              <button className={`tab-btn ${activeTab === 'settings' ? 'active' : ''}`} onClick={() => setActiveTab('settings')}>
                <Settings size={15} /> Scripts, MCP &amp; Settings
              </button>
            </nav>

            {activeTab === 'command' && <CommandQueueTab stats={stats} repoId={repo.id} />}
            {activeTab === 'analytics' && <AnalyticsLeaderboardTab stats={stats} />}
            {activeTab === 'migrations' && (
              <MigrationsAuditorTab
                stats={stats}
                repoId={repo.id}
                auditEvents={auditEvents}
                onDismissFinding={handleDismissFinding}
              />
            )}
            {activeTab === 'console' && (
              <ConsoleMcpTab
                repoId={repo.id}
                consoleLines={consoleLines}
                runningProcesses={repoBundle.runningProcesses}
                presence={repoBundle.presence || []}
                messages={messages}
                onRefresh={() => void loadRepoDetail()}
              />
            )}
            {activeTab === 'settings' && (
              <ScriptsSettingsTab
                repo={repo}
                overview={overview}
                onRefresh={() => {
                  void loadOverview();
                  void loadRepoDetail();
                }}
              />
            )}
          </>
        ) : (
          <div className="card">Loading repository telemetry...</div>
        )}
      </main>

      {/* Connect Repo Wizard Modal */}
      {showAddModal && (
        <div className="modal-backdrop" onClick={() => setShowAddModal(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="card-header">
              <h3 className="card-title"><Plus size={17} /> Connect a GitHub Repository</h3>
              <button className="btn" onClick={() => setShowAddModal(false)}>Close</button>
            </div>
            <div className="form-row">
              <label>Optional Local Preset Name (loaded from ~/.pr-mc/presets/&lt;name&gt;.json)</label>
              <input className="input" value={presetName} onChange={(e) => setPresetName(e.target.value)} placeholder="e.g. strict-queue (leave blank for universal preset)" />
            </div>
            <div className="form-row">
              <label>Optional Local Git Clone Path (for isolated role worktrees)</label>
              <input className="input" value={customLocalPath} onChange={(e) => setCustomLocalPath(e.target.value)} placeholder="e.g. C:/dev/my-repo" />
            </div>
            <div style={{ display: 'flex', gap: 8, marginBottom: 14 }}>
              <input className="input" style={{ flex: 1 }} value={customOwner} onChange={(e) => setCustomOwner(e.target.value)} placeholder="owner" />
              <input className="input" style={{ flex: 1 }} value={customName} onChange={(e) => setCustomName(e.target.value)} placeholder="repo" />
              <button
                className="btn btn-primary"
                disabled={!customOwner.trim() || !customName.trim()}
                onClick={() => connectRepo(customOwner.trim(), customName.trim())}
              >
                Connect
              </button>
            </div>
            {ghRepos.length > 0 && (
              <>
                <div style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 8 }}>
                  Or pick from your GitHub repositories:
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 260, overflowY: 'auto' }}>
                  {ghRepos.map((r) => (
                    <button
                      key={r.fullName}
                      className="btn"
                      style={{ justifyContent: 'space-between' }}
                      onClick={() => connectRepo(r.owner, r.name, r.defaultBranch)}
                    >
                      <span>{r.fullName}</span>
                      <span className="pill">{r.defaultBranch}</span>
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

const LIVENESS_STYLE: Record<string, { cls: string; label: (l: any) => string }> = {
  alive: { cls: 'pill-success', label: (l) => `Heartbeat: ${formatAge(l.lastHeartbeatAt || l.lastOutputAt)}` },
  starting: { cls: 'pill-info', label: () => 'Starting: no check-in yet' },
  stale: { cls: 'pill-warning', label: (l) => `Last check-in ${formatAge(l.lastHeartbeatAt || l.lastOutputAt)}` },
  never_checked_in: { cls: 'pill-danger', label: () => 'Never checked in' },
  never_launched: { cls: 'pill-danger', label: () => 'Not running: never launched' },
  process_exited: { cls: 'pill-danger', label: () => 'Not running: process exited' },
  remote: { cls: '', label: () => 'Runs remotely (no local heartbeat)' },
  external: { cls: 'pill-info', label: () => 'Held externally' },
  none: { cls: 'pill-danger', label: () => 'Unassigned' },
};

const LivenessPill: React.FC<{ liveness?: any }> = ({ liveness }) => {
  if (!liveness) return null;
  const style = LIVENESS_STYLE[liveness.state] ?? { cls: '', label: () => liveness.state };
  return (
    <span className={`pill ${style.cls}`} title={liveness.detail}>
      {style.label(liveness)}
      {liveness.processPid ? ` · PID ${liveness.processPid}${liveness.processAlive ? '' : ' (gone)'}` : ''}
    </span>
  );
};
