#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { defaultDataDir, mirrorStatePath } from './core/config.js';
import { PrMcRuntime } from './core/runtime.js';
import type { AgentClientId, RoleType } from './core/types.js';
import { applyMcpInstall, buildMcpInstallPlans } from './mcp/installer.js';
import { runStdioMcpServer } from './mcp/server.js';
import { createPrMcHttpServer } from './server/http.js';

function getFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(name);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0] && !args[0].startsWith('-') ? args[0] : 'serve';
  const dataDir = getFlag(args, '--data-dir') || defaultDataDir();

  if (cmd === 'help' || hasFlag(args, '--help') || hasFlag(args, '-h')) {
    console.log(`PR-MC — Multi-Agent PR Merge Coordinator & Migration Control Plane

Usage:
  pr-mc [serve] [--port 4317] [--data-dir <path>]    Start Web Command Deck + Streamable HTTP MCP + poller
  pr-mc mcp [--data-dir <path>]                      Run stdio MCP server (for local CLI agents)
  pr-mc status [--repo owner/name]                   Print live PR MC & Migration Owner signal
  pr-mc switch --repo owner/name --role pr_mc|migration_owner --agent antigravity|codex|claude|muse|grok|github [--force]
  pr-mc init --repo owner/name [--preset <name>]     Connect a GitHub repository
  pr-mc install-mcp [--clients claude,codex,...] [--hooks] [--apply]
`);
    return;
  }

  // Fast local-first status command for AGENTS.md scripts
  if (cmd === 'status') {
    const repoArg = getFlag(args, '--repo');
    if (repoArg && repoArg.includes('/')) {
      const mirror = mirrorStatePath(dataDir, repoArg);
      if (existsSync(mirror)) {
        process.stdout.write(readFileSync(mirror, 'utf8'));
        return;
      }
    }
    const runtime = new PrMcRuntime(dataDir);
    try {
      const repo = runtime.requireRepo(repoArg);
      const roles = runtime.stateMachine.buildCanonicalRolesFile(repo, 'cli:status', 'status check');
      console.log(JSON.stringify(roles, null, 2));
    } finally {
      runtime.shutdown();
    }
    return;
  }

  if (cmd === 'mcp') {
    const runtime = new PrMcRuntime(dataDir);
    await runStdioMcpServer(runtime.createMcpContext());
    return;
  }

  if (cmd === 'init') {
    const repoArg = getFlag(args, '--repo');
    if (!repoArg || !repoArg.includes('/')) {
      console.error('Provide --repo owner/name');
      process.exit(1);
    }
    const [owner, name] = repoArg.split('/');
    const presetName = getFlag(args, '--preset');
    const runtime = new PrMcRuntime(dataDir);
    try {
      const repo = runtime.addRepo({ owner, name, presetName });
      console.log(`Connected ${repo.id} (writeMode=${repo.writeMode}). Running initial GitHub sync & backfill...`);
      await runtime.syncAndAuditRepo(repo.id, true);
      console.log(`Done. Open the dashboard with \`pr-mc\`.`);
    } finally {
      runtime.shutdown();
    }
    return;
  }

  if (cmd === 'switch') {
    const repoArg = getFlag(args, '--repo');
    const role = (getFlag(args, '--role') || 'pr_mc') as RoleType;
    const agent = getFlag(args, '--agent') as AgentClientId | undefined;
    if (!agent) {
      console.error('Provide --agent antigravity|codex|claude|muse|grok|github');
      process.exit(1);
    }
    const runtime = new PrMcRuntime(dataDir);
    try {
      const repo = runtime.requireRepo(repoArg);
      const out = await runtime.switchRole({
        repoId: repo.id,
        role,
        client: agent,
        actor: 'cli:switch',
        force: hasFlag(args, '--force'),
      });
      console.log(JSON.stringify(out, null, 2));
    } finally {
      runtime.shutdown();
    }
    return;
  }

  if (cmd === 'install-mcp') {
    const runtime = new PrMcRuntime(dataDir);
    try {
      const clientsRaw = getFlag(args, '--clients');
      const clients = (
        clientsRaw ? clientsRaw.split(',') : ['antigravity', 'codex', 'claude', 'muse', 'grok', 'github']
      ) as AgentClientId[];
      if (hasFlag(args, '--apply')) {
        const res = applyMcpInstall(runtime.config, clients, {
          installClaudeHooks: hasFlag(args, '--hooks'),
          repoLocalPath: runtime.config.repos[0]?.localRepoPath,
        });
        console.log(JSON.stringify(res, null, 2));
      } else {
        const plans = buildMcpInstallPlans(runtime.config, runtime.config.repos[0]?.localRepoPath);
        console.log(JSON.stringify(plans.filter((p) => clients.includes(p.client)), null, 2));
        console.log('\nPreview only. Re-run with --apply (and optionally --hooks) to write configs.');
      }
    } finally {
      runtime.shutdown();
    }
    return;
  }

  // Default: serve daemon + Web UI + Streamable HTTP MCP
  const runtime = new PrMcRuntime(dataDir);
  const portFlag = getFlag(args, '--port');
  if (portFlag) runtime.config.port = Number(portFlag);

  const server = createPrMcHttpServer(runtime);
  server.listen(runtime.config.port, runtime.config.bindAddress, () => {
    const overview = runtime.getOverview();
    console.log(`PR-MC Control Plane listening on ${overview.localUrl}`);
    console.log(`  MCP Streamable HTTP: ${overview.mcpUrl}`);
    console.log(`  Connected repos:     ${runtime.config.repos.map((r) => r.id).join(', ') || '(none yet)'}`);
    runtime.startAllPollers();
  });

  const stop = () => {
    runtime.shutdown();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
