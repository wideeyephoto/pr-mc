import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeFileSafe } from '../core/config.js';
import type { AgentClientId, AppConfig } from '../core/types.js';

export interface McpInstallPlanItem {
  client: AgentClientId;
  configPath: string;
  exists: boolean;
  format: 'json' | 'toml' | 'snippet';
  preview: string;
  hookScriptPath?: string;
  /** TOML table name for format 'toml' (Codex uses mcp_servers.pr_mc, Grok uses mcp_servers.pr-mc). */
  tomlSection?: string;
  /** Extra TOML lines written under the table. */
  tomlExtraLines?: string[];
}

const GUARD_HOOK_SCRIPT = `#!/usr/bin/env node
// PR-MC Local Anti-Split-Brain Guard Hook (Claude / Codex / Antigravity / Grok)
// Reads ~/.pr-mc/state/<owner>/<repo>/roles.json and blocks unauthorized merges
// or migration runs when a session's lease is missing, draining, or superseded.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

function findRolesFiles(rootDir) {
  const results = [];
  if (!fs.existsSync(rootDir)) return results;
  for (const owner of fs.readdirSync(rootDir)) {
    const ownerDir = path.join(rootDir, owner);
    if (!fs.statSync(ownerDir).isDirectory()) continue;
    for (const repo of fs.readdirSync(ownerDir)) {
      const f = path.join(ownerDir, repo, 'roles.json');
      if (fs.existsSync(f)) results.push(f);
    }
  }
  return results;
}

const mode = process.argv[2] || 'session';
const dataDir = process.env.PR_MC_DATA_DIR || path.join(os.homedir(), '.pr-mc');
const stateRoot = path.join(dataDir, 'state');

if (mode === 'session') {
  const files = findRolesFiles(stateRoot);
  const lines = files.map((f) => {
    try {
      const r = JSON.parse(fs.readFileSync(f, 'utf8'));
      return \`[\${r.repo}] PR MC=\${r.prMc?.client ?? 'none'} (\${r.prMc?.leaseId ?? 'none'}, \${r.prMc?.status ?? 'none'}) | Migration Owner=\${r.migrationOwner?.client ?? 'none'} (\${r.migrationOwner?.leaseId ?? 'none'}) | gen=\${r.generation}\`;
    } catch { return ''; }
  }).filter(Boolean);
  if (lines.length > 0) {
    const msg = 'PR-MC Live Roles: ' + lines.join(' ; ') + '. Always verify check_authority on pr-mc MCP before merging or applying migrations.';
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: msg },
    }));
  }
  process.exit(0);
}

if (mode === 'pretool') {
  const raw = readStdin();
  let cmd = '';
  try {
    const payload = JSON.parse(raw);
    cmd = String(payload?.tool_input?.command || payload?.command || '');
  } catch {
    cmd = raw;
  }

  const isMergeCmd = /\\bgh\\s+pr\\s+merge\\b/i.test(cmd);
  const isMigApplyCmd = /run-migration\\.mjs.*--apply|supabase\\s+db\\s+push/i.test(cmd);
  if (!isMergeCmd && !isMigApplyCmd) process.exit(0);

  const callerLease = process.env.PR_MC_LEASE_ID || '';
  const callerClient = process.env.PR_MC_CLIENT || '';
  const repoHint = process.env.PR_MC_REPO || '';
  const files = findRolesFiles(stateRoot);

  for (const f of files) {
    const r = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (repoHint && r.repo !== repoHint) continue;
    const targetRole = isMergeCmd ? r.prMc : r.migrationOwner;
    if (!targetRole) continue;
    const authorized =
      (callerLease && targetRole.leaseId === callerLease && targetRole.status === 'active') ||
      (!callerLease && callerClient && targetRole.client === callerClient && targetRole.status === 'active');
    if (!authorized) {
      const roleName = isMergeCmd ? 'PR Merge Coordinator' : 'Migration Owner';
      process.stderr.write(
        \`BLOCKED by PR-MC guard: Active \${roleName} for \${r.repo} is \${targetRole.client} (lease \${targetRole.leaseId}, status=\${targetRole.status}, gen=\${r.generation}). Caller lease="\${callerLease || 'none'}". Stand down and call pr-mc MCP check_authority.\\n\`,
      );
      process.exit(2);
    }
  }
  process.exit(0);
}
`;

export function ensureGuardHookScript(dataDir: string): string {
  const hookPath = path.join(dataDir, 'hooks', 'pr-mc-guard.mjs');
  writeFileSafe(hookPath, GUARD_HOOK_SCRIPT);
  return hookPath;
}

function mcpConnectHost(bindAddress: string): string {
  return bindAddress === '0.0.0.0' || bindAddress === '::' ? '127.0.0.1' : bindAddress;
}

export function buildMcpInstallPlans(config: AppConfig, repoLocalPath?: string): McpInstallPlanItem[] {
  const home = os.homedir();
  const httpUrl = `http://${mcpConnectHost(config.bindAddress)}:${config.port}/mcp`;
  const hookPath = path.join(config.dataDir, 'hooks', 'pr-mc-guard.mjs').replace(/\\/g, '/');

  const antigravityPath = path.join(home, '.gemini', 'antigravity', 'mcp_config.json');
  const claudePath = path.join(home, '.claude.json');
  const codexPath = path.join(home, '.codex', 'config.toml');
  const musePath = path.join(home, '.config', 'muse', 'settings.json');
  const grokHome = config.clients.grok.env?.GROK_HOME || path.join(home, '.grok');
  // Grok Build reads MCP servers from config.toml (the same file `grok mcp add --scope user` writes).
  const grokPath = path.join(grokHome, 'config.toml');
  const githubPath = repoLocalPath
    ? path.join(repoLocalPath, '.github', 'copilot', 'mcp.json')
    : path.join(config.dataDir, 'snippets', 'github-copilot-mcp.json');

  return [
    {
      client: 'antigravity',
      configPath: antigravityPath,
      exists: existsSync(antigravityPath),
      format: 'json',
      preview: JSON.stringify(
        {
          mcpServers: {
            'pr-mc': {
              serverUrl: httpUrl,
            },
          },
        },
        null,
        2,
      ),
    },
    {
      client: 'claude',
      configPath: claudePath,
      exists: existsSync(claudePath),
      format: 'json',
      hookScriptPath: hookPath,
      preview: JSON.stringify(
        {
          mcpServers: {
            'pr-mc': {
              type: 'http',
              url: httpUrl,
            },
          },
          hooks: {
            SessionStart: [{ hooks: [{ type: 'command', command: `node "${hookPath}" session` }] }],
            PreToolUse: [
              {
                matcher: 'Bash',
                hooks: [{ type: 'command', command: `node "${hookPath}" pretool` }],
              },
            ],
          },
        },
        null,
        2,
      ),
    },
    {
      client: 'codex',
      configPath: codexPath,
      exists: existsSync(codexPath),
      format: 'toml',
      tomlSection: 'mcp_servers.pr_mc',
      preview: `[mcp_servers.pr_mc]\nurl = "${httpUrl}"\n`,
    },
    {
      client: 'muse',
      configPath: musePath,
      exists: existsSync(musePath),
      format: 'json',
      preview: JSON.stringify(
        {
          mcpServers: {
            'pr-mc': {
              type: 'streamable-http',
              url: httpUrl,
            },
          },
        },
        null,
        2,
      ),
    },
    {
      client: 'grok',
      configPath: grokPath,
      exists: existsSync(grokPath),
      format: 'toml',
      tomlSection: 'mcp_servers.pr-mc',
      tomlExtraLines: ['enabled = true'],
      preview: `[mcp_servers.pr-mc]\nurl = "${httpUrl}"\nenabled = true\n`,
    },
    {
      client: 'github',
      configPath: githubPath,
      exists: existsSync(githubPath),
      format: 'json',
      preview: JSON.stringify(
        {
          mcpServers: {
            'pr-mc': {
              type: 'http',
              url: httpUrl,
              note: 'For cloud GitHub Copilot Agents, either rely on the pr-mc/state GitHub branch (default) or swap url to your authenticated Cloudflare Tunnel HTTPS URL + Authorization Bearer header.',
            },
          },
        },
        null,
        2,
      ),
    },
  ];
}

export function applyMcpInstall(
  config: AppConfig,
  clients: AgentClientId[],
  options: { installClaudeHooks?: boolean; repoLocalPath?: string } = {},
): Array<{ client: AgentClientId; path: string; status: 'updated' | 'skipped'; detail: string }> {
  const httpUrl = `http://${mcpConnectHost(config.bindAddress)}:${config.port}/mcp`;
  const plans = buildMcpInstallPlans(config, options.repoLocalPath);
  const results: Array<{ client: AgentClientId; path: string; status: 'updated' | 'skipped'; detail: string }> = [];

  const hookPath = ensureGuardHookScript(config.dataDir).replace(/\\/g, '/');

  for (const client of clients) {
    const plan = plans.find((p) => p.client === client);
    if (!plan) continue;
    mkdirSync(path.dirname(plan.configPath), { recursive: true });

    if (plan.format === 'json') {
      let doc: Record<string, unknown> = {};
      if (existsSync(plan.configPath)) {
        try {
          doc = JSON.parse(readFileSync(plan.configPath, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
        } catch {
          results.push({
            client,
            path: plan.configPath,
            status: 'skipped',
            detail: 'Existing JSON could not be parsed cleanly; left untouched for safety.',
          });
          continue;
        }
      }
      const servers =
        doc.mcpServers && typeof doc.mcpServers === 'object'
          ? { ...(doc.mcpServers as Record<string, unknown>) }
          : {};
      servers['pr-mc'] =
        client === 'antigravity'
          ? { serverUrl: httpUrl }
          : client === 'muse'
            ? { type: 'streamable-http', url: httpUrl }
            : { type: 'http', url: httpUrl };
      doc.mcpServers = servers;

      if (client === 'claude' && options.installClaudeHooks) {
        const settingsPath = path.join(os.homedir(), '.claude', 'settings.json');
        mkdirSync(path.dirname(settingsPath), { recursive: true });
        let settings: Record<string, unknown> = {};
        if (existsSync(settingsPath)) {
          try {
            settings = JSON.parse(readFileSync(settingsPath, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
          } catch {
            settings = {};
          }
        }
        const hooks =
          settings.hooks && typeof settings.hooks === 'object'
            ? { ...(settings.hooks as Record<string, unknown>) }
            : {};
        const sessionList = Array.isArray(hooks.SessionStart) ? [...hooks.SessionStart] : [];
        if (!JSON.stringify(sessionList).includes('pr-mc-guard.mjs')) {
          sessionList.push({ hooks: [{ type: 'command', command: `node "${hookPath}" session` }] });
        }
        const preList = Array.isArray(hooks.PreToolUse) ? [...hooks.PreToolUse] : [];
        if (!JSON.stringify(preList).includes('pr-mc-guard.mjs')) {
          preList.push({
            matcher: 'Bash',
            hooks: [{ type: 'command', command: `node "${hookPath}" pretool` }],
          });
        }
        hooks.SessionStart = sessionList;
        hooks.PreToolUse = preList;
        settings.hooks = hooks;
        writeFileSafe(settingsPath, JSON.stringify(settings, null, 2) + '\n');
      }

      writeFileSafe(plan.configPath, JSON.stringify(doc, null, 2) + '\n');
      results.push({
        client,
        path: plan.configPath,
        status: 'updated',
        detail: `Registered pr-mc MCP (${httpUrl})${client === 'claude' && options.installClaudeHooks ? ' + anti-split-brain hooks' : ''}.`,
      });
    } else if (plan.format === 'toml') {
      const existing = existsSync(plan.configPath) ? readFileSync(plan.configPath, 'utf8') : '';
      const next = upsertTomlTable(existing, plan.tomlSection ?? 'mcp_servers.pr_mc', [
        `url = "${httpUrl}"`,
        ...(plan.tomlExtraLines ?? []),
      ]);
      writeFileSafe(plan.configPath, next);
      results.push({
        client,
        path: plan.configPath,
        status: 'updated',
        detail: `Registered [${plan.tomlSection ?? 'mcp_servers.pr_mc'}] (${httpUrl}).`,
      });
    }
  }

  return results;
}

/** Insert or replace one `[table]` block in a TOML document, leaving every other table untouched. */
export function upsertTomlTable(existing: string, section: string, lines: string[]): string {
  const header = `[${section}]`;
  const body = `${header}\n${lines.join('\n')}\n`;
  const docLines = existing.replace(/\r\n/g, '\n').split('\n');
  const start = docLines.findIndex((l) => l.trim() === header);
  if (start === -1) {
    const trimmed = existing.replace(/\s+$/, '');
    return (trimmed ? `${trimmed}\n\n` : '') + body;
  }
  let end = start + 1;
  while (end < docLines.length && !/^\s*\[/.test(docLines[end])) end += 1;
  const before = docLines.slice(0, start).join('\n');
  const after = docLines.slice(end).join('\n');
  return `${before ? `${before}\n` : ''}${body}${after ? `\n${after.replace(/^\n+/, '')}` : ''}`.replace(/\n{3,}/g, '\n\n');
}
