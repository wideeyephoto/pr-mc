import crypto from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { saveConfig } from '../core/config.js';
import type { PrMcRuntime } from '../core/runtime.js';
import { generateAgentsMdSnippet, hydrateSetupScript } from '../core/templates.js';
import type { AgentClientId, AppConfig, LaunchExecutionMode, RepoConfig, RoleType } from '../core/types.js';
import { applyMcpInstall, buildMcpInstallPlans } from '../mcp/installer.js';
import { handleStreamableHttpMcp } from '../mcp/server.js';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function isPrivateLanAddress(addr: string): boolean {
  const clean = addr.replace(/^::ffff:/, '');
  if (clean === '127.0.0.1' || clean === '::1') return true;
  if (/^10\./.test(clean)) return true;
  if (/^192\.168\./.test(clean)) return true;
  const m172 = clean.match(/^172\.(\d+)\./);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  return false;
}

function isTunnelRequest(req: IncomingMessage): boolean {
  return Boolean(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']);
}

function isLocalhostRequest(req: IncomingMessage): boolean {
  const host = (req.headers.host || '').toLowerCase();
  if (isTunnelRequest(req)) return false;
  const addr = req.socket.remoteAddress || '';
  const isLoopback = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
  return isLoopback && (host.startsWith('localhost') || host.startsWith('127.0.0.1'));
}

function isPrivateLanRequest(req: IncomingMessage): boolean {
  if (isTunnelRequest(req)) return false;
  return isPrivateLanAddress(req.socket.remoteAddress || '');
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > 2 * 1024 * 1024) throw new Error('Request body exceeds 2 MB limit.');
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text);
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function parseCookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k) out[k] = decodeURIComponent(rest.join('='));
  }
  return out;
}

function csvEscape(v: unknown): string {
  const s = String(v ?? '');
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function createPrMcHttpServer(runtime: PrMcRuntime): http.Server {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const webDistDir = path.resolve(thisDir, '..', '..', 'web', 'dist');
  const activeSessions = new Set<string>();

  const isAuthorizedRemote = (req: IncomingMessage): boolean => {
    if (isLocalhostRequest(req)) return true;
    const token = runtime.config.tunnelBearerToken;
    const authHeader = req.headers.authorization || '';
    if (token && authHeader === `Bearer ${token}`) return true;
    const cookies = parseCookies(req);
    if (cookies.pr_mc_session && activeSessions.has(cookies.pr_mc_session)) return true;
    return false;
  };

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;
      const method = req.method || 'GET';
      const local = isLocalhostRequest(req);
      const fromTunnel = isTunnelRequest(req);
      const fromPrivateLan = isPrivateLanRequest(req);

      // One-click shortcut token sign-in (/?token=<bearer>) -> sets HttpOnly cookie and strips token from URL
      if (pathname === '/' && method === 'GET') {
        const queryToken = url.searchParams.get('token');
        if (queryToken && runtime.config.tunnelBearerToken && queryToken === runtime.config.tunnelBearerToken) {
          const sid = crypto.randomBytes(24).toString('hex');
          activeSessions.add(sid);
          res.writeHead(302, {
            Location: '/',
            'Set-Cookie': `pr_mc_session=${sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000`,
          });
          res.end();
          return;
        }
      }

      // Remote login endpoint (PIN or bearer token -> sets HttpOnly session cookie)
      if (pathname === '/api/auth/login' && method === 'POST') {
        const body = (await readJsonBody(req)) as { pin?: string; token?: string };
        const ok =
          (body.token && body.token === runtime.config.tunnelBearerToken) ||
          (body.pin && runtime.verifyTunnelPin(body.pin));
        if (!ok) {
          return sendJson(res, 401, { error: 'Invalid PIN or bearer token.' });
        }
        const sid = crypto.randomBytes(24).toString('hex');
        activeSessions.add(sid);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Set-Cookie': `pr_mc_session=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200`,
        });
        res.end(JSON.stringify({ authenticated: true, readOnly: runtime.config.tunnelReadOnly }));
        return;
      }

      // Health endpoint
      if (pathname === '/api/health' && method === 'GET') {
        return sendJson(res, 200, { ok: true, hostId: runtime.config.hostId, repos: runtime.config.repos.length });
      }

      // Embedded MCP Streamable HTTP endpoint
      if (pathname === '/mcp') {
        if (!local && !isAuthorizedRemote(req)) {
          return sendJson(res, 401, { error: 'Unauthorized remote MCP request. Provide Authorization: Bearer <token>.' });
        }
        const body = method === 'POST' ? await readJsonBody(req) : undefined;
        await handleStreamableHttpMcp(runtime.createMcpContext(), req, res, body);
        return;
      }

      // Guard all /api routes on non-localhost requests
      if (pathname.startsWith('/api/')) {
        if (!local && !isAuthorizedRemote(req)) {
          return sendJson(res, 401, { error: 'Remote authentication required.', requiresLogin: true });
        }
        // Public Cloudflare Tunnel enforces tunnelReadOnly; authenticated private LAN laptops get full control
        if (fromTunnel && runtime.config.tunnelReadOnly && method !== 'GET') {
          return sendJson(res, 403, { error: 'Remote tunnel is in Read-Only mode. Mutations must be performed locally or with Read-Only Tunnel disabled.' });
        }
        if (!local && !fromPrivateLan && !fromTunnel && runtime.config.tunnelReadOnly && method !== 'GET') {
          return sendJson(res, 403, { error: 'Remote access is in Read-Only mode.' });
        }
      }

      // SSE live event stream
      if (pathname === '/api/events' && method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`data: ${JSON.stringify({ type: 'connected', at: new Date().toISOString() })}\n\n`);
        const unsubscribe = runtime.subscribeSse((ev) => {
          res.write(`data: ${JSON.stringify(ev)}\n\n`);
        });
        const keepalive = setInterval(() => {
          res.write(': keepalive\n\n');
        }, 25_000);
        req.on('close', () => {
          clearInterval(keepalive);
          unsubscribe();
        });
        return;
      }

      // Overview & Settings
      if (pathname === '/api/overview' && method === 'GET') {
        return sendJson(res, 200, runtime.getOverview());
      }

      if (pathname === '/api/github/repos' && method === 'GET') {
        const [login, repos] = await Promise.all([
          runtime.github.getAuthenticatedLogin(),
          runtime.github.listAccessibleRepos(60),
        ]);
        return sendJson(res, 200, { login, repos });
      }

      if (pathname === '/api/repos' && method === 'GET') {
        return sendJson(res, 200, { repos: runtime.config.repos });
      }

      if (pathname === '/api/repos' && method === 'POST') {
        const body = (await readJsonBody(req)) as {
          owner: string;
          name: string;
          defaultBranch?: string;
          presetName?: string;
          overrides?: Partial<RepoConfig>;
        };
        if (!body.owner || !body.name) {
          return sendJson(res, 400, { error: 'owner and name are required.' });
        }
        const repo = runtime.addRepo(body);
        void runtime.syncAndAuditRepo(repo.id, true).catch(() => {});
        return sendJson(res, 201, { repo });
      }

      // Settings & Tunnel controls
      if (pathname === '/api/settings' && method === 'PATCH') {
        const body = (await readJsonBody(req)) as {
          desktopToasts?: boolean;
          tunnelReadOnly?: boolean;
          tunnelPin?: string;
          worktreeRoot?: string;
          clients?: Partial<AppConfig['clients']>;
        };
        if (typeof body.desktopToasts === 'boolean') runtime.config.desktopToasts = body.desktopToasts;
        if (typeof body.tunnelReadOnly === 'boolean') runtime.config.tunnelReadOnly = body.tunnelReadOnly;
        if (body.worktreeRoot) runtime.config.worktreeRoot = body.worktreeRoot;
        if (body.tunnelPin) runtime.setTunnelPin(body.tunnelPin);
        if (body.clients) {
          for (const [k, v] of Object.entries(body.clients)) {
            const key = k as AgentClientId;
            if (runtime.config.clients[key] && v) {
              runtime.config.clients[key] = { ...runtime.config.clients[key], ...v };
            }
          }
        }
        saveConfig(runtime.config);
        runtime.clearPreflightCache();
        return sendJson(res, 200, { ok: true, overview: runtime.getOverview() });
      }

      // Check that an agent's program exists, runs and is signed in (optionally at a candidate path)
      if (pathname === '/api/clients/test' && method === 'POST') {
        const body = (await readJsonBody(req)) as { client: AgentClientId; binaryPath?: string };
        if (!body.client || !runtime.config.clients[body.client]) {
          return sendJson(res, 400, { error: 'Unknown client.' });
        }
        const result = await runtime.preflight(body.client, true, body.binaryPath?.trim() || undefined);
        return sendJson(res, 200, { result });
      }

      if (pathname === '/api/tunnel/start' && method === 'POST') {
        const out = await runtime.startTunnel();
        return sendJson(res, 200, out);
      }

      if (pathname === '/api/tunnel/stop' && method === 'POST') {
        runtime.stopTunnel();
        return sendJson(res, 200, { stopped: true });
      }

      // MCP Install Plans
      if (pathname === '/api/mcp/install-plans' && method === 'GET') {
        const repoId = url.searchParams.get('repo') || undefined;
        const repo = repoId ? runtime.findRepo(repoId) : runtime.config.repos[0];
        return sendJson(res, 200, {
          plans: buildMcpInstallPlans(runtime.config, repo?.localRepoPath),
        });
      }

      if (pathname === '/api/mcp/install-plans/apply' && method === 'POST') {
        const body = (await readJsonBody(req)) as {
          clients: AgentClientId[];
          installClaudeHooks?: boolean;
          repoId?: string;
        };
        const repo = body.repoId ? runtime.findRepo(body.repoId) : runtime.config.repos[0];
        const results = applyMcpInstall(runtime.config, body.clients || [], {
          installClaudeHooks: body.installClaudeHooks,
          repoLocalPath: repo?.localRepoPath,
        });
        return sendJson(res, 200, { results });
      }

      // Per-repo routes: /api/repos/:owner/:name/...
      const repoMatch = pathname.match(/^\/api\/repos\/([^/]+)\/([^/]+)(?:\/(.*))?$/);
      if (repoMatch) {
        const repoId = `${decodeURIComponent(repoMatch[1])}/${decodeURIComponent(repoMatch[2])}`;
        const sub = repoMatch[3] || '';

        if (sub === '' && method === 'PATCH') {
          const patch = (await readJsonBody(req)) as Partial<RepoConfig>;
          const repo = runtime.updateRepo(repoId, patch);
          return sendJson(res, 200, { repo });
        }
        if (sub === '' && method === 'DELETE') {
          runtime.removeRepo(repoId);
          return sendJson(res, 200, { deleted: true });
        }

        const repo = runtime.requireRepo(repoId);

        if (sub === 'stats' && method === 'GET') {
          const win = (url.searchParams.get('window') || '7d') as '24h' | '7d' | '30d' | 'all';
          return sendJson(res, 200, {
            repo,
            stats: runtime.getFullRepoStats(repo.id, win),
            agentsMdSnippet: generateAgentsMdSnippet(repo),
            presence: runtime.db.listAgentPresence(repo.id),
            runningProcesses: {
              pr_mc: runtime.launchers.isRunning(repo.id, 'pr_mc'),
              migration_owner: runtime.launchers.isRunning(repo.id, 'migration_owner'),
            },
            liveness: {
              pr_mc: runtime.getRoleLiveness(repo, 'pr_mc'),
              migration_owner: runtime.getRoleLiveness(repo, 'migration_owner'),
            },
          });
        }

        if (sub === 'switch' && method === 'POST') {
          const body = (await readJsonBody(req)) as {
            role: RoleType;
            client: AgentClientId;
            force?: boolean;
            reason?: string;
            executionModeOverride?: LaunchExecutionMode;
            skipPreflight?: boolean;
          };
          const out = await runtime.switchRole({
            repoId: repo.id,
            role: body.role,
            client: body.client,
            force: body.force,
            reason: body.reason,
            executionModeOverride: body.executionModeOverride,
            skipPreflight: body.skipPreflight,
          });
          return sendJson(res, 200, out);
        }

        if (sub === 'rotate' && method === 'POST') {
          const body = (await readJsonBody(req)) as { role: RoleType; force?: boolean };
          const out = await runtime.rotateNow(repo.id, body.role || 'pr_mc', body.force);
          return sendJson(res, 200, out);
        }

        if (sub === 'autopilot' && method === 'POST') {
          const body = (await readJsonBody(req)) as { enabled: boolean };
          const out = await runtime.stateSync.setAutopilotVariable(repo, Boolean(body.enabled));
          runtime.emitSse({ type: 'state_changed', repoId: repo.id, payload: { autopilot: body.enabled } });
          return sendJson(res, 200, out);
        }

        if (sub === 'sync' && method === 'POST') {
          const body = (await readJsonBody(req)) as { backfill?: boolean };
          await runtime.syncAndAuditRepo(repo.id, Boolean(body.backfill));
          return sendJson(res, 200, { synced: true });
        }

        if (sub === 'scripts' && method === 'GET') {
          const role = (url.searchParams.get('role') || 'pr_mc') as RoleType;
          const client = (url.searchParams.get('client') || 'claude') as AgentClientId;
          const lease = runtime.db.getCurrentLease(repo.id, role) ?? {
            leaseId: `${role}-${client}-preview`,
            repoId: repo.id,
            role,
            client,
            status: 'active' as const,
            generation: runtime.db.getRepoRuntime(repo.id).generation + 1,
            startedAt: new Date().toISOString(),
            releasesCompleted: 0,
            migrationsCompleted: 0,
            dynamicTarget: repo.rotationPolicy.baseReleases,
            frictionScore: 0,
            quotaWarning: false,
            estimatedTokens: 0,
            estimatedCostUsd: 0,
          };
          const hydrated = hydrateSetupScript({
            repo,
            role,
            lease,
            mainSha: runtime.db.getRepoRuntime(repo.id).mainSha,
            autopilotEnabled: runtime.db.getRepoRuntime(repo.id).autopilotEnabled,
            mcpEndpoint: `http://${runtime.getMcpHost()}:${runtime.config.port}/mcp`,
            openPrs: runtime.db.listPrSnapshots(repo.id, 'open'),
            migrations: runtime.db.listMigrations(repo.id, 100),
            wakeReason: 'preview',
          });
          return sendJson(res, 200, {
            customScripts: repo.customScripts,
            hydratedPreview: hydrated,
            agentsMdSnippet: generateAgentsMdSnippet(repo),
          });
        }

        if (sub === 'scripts' && method === 'PUT') {
          const body = (await readJsonBody(req)) as {
            role: RoleType;
            client: AgentClientId | 'default';
            template: string;
          };
          if (typeof body.template !== 'string' || !body.template.trim()) {
            return sendJson(res, 400, {
              error:
                'template must be plain text. In Windows PowerShell read the file with [IO.File]::ReadAllText(path), not Get-Content.',
            });
          }
          const nextCustom = {
            ...repo.customScripts,
            [body.role]: {
              ...(repo.customScripts[body.role] ?? {}),
              [body.client]: body.template,
            },
          };
          const updated = runtime.updateRepo(repo.id, { customScripts: nextCustom });
          return sendJson(res, 200, { repo: updated });
        }

        if (sub === 'messages' && method === 'GET') {
          return sendJson(res, 200, {
            messages: runtime.db.listMessages(repo.id, { limit: 100 }),
          });
        }

        if (sub === 'messages' && method === 'POST') {
          const body = (await readJsonBody(req)) as {
            toRole?: RoleType;
            toClient?: AgentClientId;
            subject: string;
            body: string;
            prNumber?: number;
          };
          const msg = runtime.bus.sendMessage({
            repoId: repo.id,
            fromAgent: 'operator:ui',
            toRole: body.toRole,
            toClient: body.toClient,
            kind: 'directive',
            subject: body.subject || 'Operator directive',
            body: body.body || '',
            prNumber: body.prNumber,
          });
          return sendJson(res, 201, { message: msg });
        }

        if (sub === 'console' && method === 'GET') {
          return sendJson(res, 200, {
            lines: runtime.launchers.getConsoleLines(repo.id, 300),
            running: {
              pr_mc: runtime.launchers.isRunning(repo.id, 'pr_mc'),
              migration_owner: runtime.launchers.isRunning(repo.id, 'migration_owner'),
            },
          });
        }

        if (sub === 'console/kill' && method === 'POST') {
          const body = (await readJsonBody(req)) as { role: RoleType };
          const killed = runtime.launchers.killProcess(repo.id, body.role || 'pr_mc', 'Stopped from Web Console');
          return sendJson(res, 200, { killed });
        }

        if (sub === 'console/popout' && method === 'POST') {
          const body = (await readJsonBody(req)) as { role: RoleType };
          const lease = runtime.db.getCurrentLease(repo.id, body.role || 'pr_mc');
          if (!lease) return sendJson(res, 404, { error: 'No active lease for this role.' });
          const out = await runtime.launchers.launchOrWake({
            repo,
            lease,
            wakeReason: 'operator_popout_interactive_terminal',
            executionModeOverride: 'interactive',
          });
          return sendJson(res, 200, out);
        }

        if (sub === 'audit' && method === 'GET') {
          return sendJson(res, 200, {
            findings: runtime.db.listAuditFindings(repo.id, 'all', 150),
            events: runtime.db.listAuditEvents(repo.id, 200),
          });
        }

        if (sub === 'audit/dismiss' && method === 'POST') {
          const body = (await readJsonBody(req)) as { id: string };
          const existing = runtime.db.listAuditFindings(repo.id, 'all', 200).find((f) => f.id === body.id);
          if (!existing) return sendJson(res, 404, { error: 'Finding not found.' });
          runtime.db.upsertAuditFinding({
            ...existing,
            status: 'resolved',
            resolvedAt: new Date().toISOString(),
          });
          runtime.emitSse({ type: 'state_changed', repoId: repo.id, payload: { findingResolved: body.id } });
          return sendJson(res, 200, { resolved: true });
        }

        if (sub === 'export' && method === 'GET') {
          const format = url.searchParams.get('format') || 'json';
          const win = (url.searchParams.get('window') || '30d') as '24h' | '7d' | '30d' | 'all';
          const stats = runtime.getFullRepoStats(repo.id, win);
          const releases = runtime.db.listReleases(repo.id, undefined, 2000);
          if (format === 'csv') {
            const headers = [
              'prNumber',
              'mergedAt',
              'client',
              'leaseId',
              'cycleMinutes',
              'ciRetries',
              'hadConflict',
              'wasParked',
              'cleanFirstTry',
              'changedFiles',
              'linesChanged',
              'ciMinutesUsed',
              'estimatedCiCostUsd',
            ];
            const rows = [
              headers.join(','),
              ...releases.map((r) =>
                [
                  r.prNumber,
                  r.mergedAt,
                  r.client,
                  r.leaseId,
                  r.cycleMinutes,
                  r.ciRetries,
                  r.hadConflict,
                  r.wasParked,
                  r.cleanFirstTry,
                  r.changedFiles,
                  r.linesChanged,
                  r.ciMinutesUsed,
                  r.estimatedCiCostUsd,
                ]
                  .map(csvEscape)
                  .join(','),
              ),
            ];
            res.writeHead(200, {
              'Content-Type': 'text/csv; charset=utf-8',
              'Content-Disposition': `attachment; filename="${repo.owner}-${repo.name}-releases.csv"`,
            });
            res.end(rows.join('\n'));
            return;
          }
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Disposition': `attachment; filename="${repo.owner}-${repo.name}-telemetry.json"`,
          });
          res.end(JSON.stringify({ stats, releases, events: runtime.db.listAuditEvents(repo.id, 300) }, null, 2));
          return;
        }
      }

      // Serve compiled React + Vite Web Dashboard
      if (existsSync(webDistDir)) {
        const safeRel = path.normalize(pathname === '/' ? '/index.html' : pathname).replace(/^(\.\.[/\\])+/, '');
        let filePath = path.join(webDistDir, safeRel);
        if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
          filePath = path.join(webDistDir, 'index.html');
        }
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
        res.end(readFileSync(filePath));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('PR-MC daemon is running. Build the web UI with `npm run build:web` to load the dashboard.');
    } catch (err) {
      sendJson(res, 500, { error: (err as Error).message });
    }
  });
}
