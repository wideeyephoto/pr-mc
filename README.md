# PR-MC — Multi-Agent PR Merge Coordinator & Migration Control Plane

**PR-MC** is a standalone, local-first, MIT-licensed control plane and embedded **MCP (Model Context Protocol)** hub for coordinating AI agents across any GitHub repository's merge queue and database migrations.

## Features

- **One-Click Role Switchboard**: Designate **Antigravity**, **Codex**, **Claude Code**, **Muse**, **Grok Build**, or **GitHub Copilot Agents** as your active **PR Merge Coordinator (PR MC)** or **Migration Owner** with graceful drain or one-click force cutover.
- **Dual-Write Live `AGENTS.md` Signal**: Broadcasts active ownership to a zero-CI GitHub state branch (`pr-mc/state/roles.json`), optional GitHub Repository Variables, optional pinned Release Board Issue headers, and a local mirror (`~/.pr-mc/state/<owner>/<repo>/roles.json`).
- **Embedded MCP Server + Cross-Agent Message Bus**: Runs on both `stdio` (`pr-mc mcp`) and Streamable HTTP (`http://127.0.0.1:4317/mcp`) with 11 tools for authority gating, heartbeats, release recording, handoffs, and cross-vendor messaging.
- **Adaptive 10–40 Release Rotation & Preloaded Setup Scripts**: Automatically stretches toward 40 releases during fast clean runs, tightens toward 10 during high-friction/conflict stretches, enforces wall-clock session caps, hydrates prompt-injection-safe templates, and walks an ordered fallback chain on stalls or quota errors.
- **Comprehensive SQLite Telemetry & Continuous Queue Auditor**: Uses Node 24's built-in `node:sqlite` plus 30-day GitHub backfill to track merge velocity, stage p50/p90 cycle times, bottlenecks, flaky checks, CI minutes/cost, agent token spend, a 6-agent performance leaderboard, migration SLA health, and alert webhooks (Windows Toast, Slack, Discord, generic JSON).

## Quickstart

Requires **Node.js 24+** and an authenticated GitHub CLI (`gh auth login`) or `GITHUB_TOKEN`.

```bash
npm install
npm run build
npm start
```

Open `http://localhost:4317`, connect any GitHub repository (it starts safely in **Read-Only Analytics & Dry-Run Mode**), inspect live stats, copy the drop-in `AGENTS.md` block, and click **Install MCP** to wire up your local agents.

## CLI Reference

```bash
pr-mc                                              # Start Web Command Deck + Streamable HTTP MCP + poller
pr-mc mcp                                          # Start stdio MCP server
pr-mc status --repo owner/name                     # Print live roles.json signal
pr-mc switch --repo owner/name --role pr_mc --agent claude [--force]
pr-mc init --repo owner/name [--preset <name>]     # Connect a repo and backfill telemetry
pr-mc install-mcp --clients claude,codex,antigravity,muse,grok,github --hooks --apply
```

## Private Repository Presets

Keep private repository settings outside the open-source tree by placing JSON presets in `~/.pr-mc/presets/<name>.json` and passing `--preset <name>` (or typing `<name>` in the **Connect Repo** dialog).

## Repository runbooks

PR-MC writes the runbook each agent starts with from a template. A repository can replace the template for one role (and one client, or `default` for all) with `PUT /api/repos/<owner>/<repo>/scripts` and a body of `{"role":"pr_mc","client":"default","template":"..."}`. Keep the `{{...}}` placeholders. `presets/lets-get-quoted/pr_mc.md` is the PR MC template for `wideeyephoto/lets-get-quoted`: PR-MC's own protocol plus that repository's merge rules.

Muse runs headless with `--yolo --disable-request-user-input`, so it never stops to ask and its runbook is its only guardrail. `muse exec` cannot resume a session, so every Muse start, wakes included, gets the full runbook.

## Watching a headless agent

Every runner's output also goes to a readable log, `~/.pr-mc/logs/<owner>-<repo>/<role>.log` (rolled over at 5 MB). On Windows, PR-MC opens one window per role that follows that log the first time it starts a headless runner. Closing the window never stops the agent. Set `"liveWindow": false` on a client in `config.json` to turn the window off. To open it by hand:

```powershell
Get-Content "$env:USERPROFILE\.pr-mc\logs\wideeyephoto-lets-get-quoted\pr_mc.log" -Tail 80 -Wait
```

## Keeping a headless agent running

A headless run such as `muse exec` ends when the agent decides its pass is done. While that agent still holds the lease, PR-MC starts it again 60 seconds later with the full runbook. A run that ends in under a minute waits 10 minutes before the next start, so an agent that exits at once never loops. Set `keepAliveSeconds` on the repo (`PATCH /api/repos/<owner>/<repo>`) to change the wait, or `0` to turn this off. It only runs in live write mode, so a read-only follower never starts anything. A crash (non-zero exit) still goes to failover as before.
