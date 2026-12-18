import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { discoverClientBinary } from '../core/config.js';
import type { AgentClientId, AppConfig, ClientPreflightResult } from '../core/types.js';

/** Clients PR-MC runs as a local headless subprocess (and can therefore check for liveness). */
export const LOCAL_CLI_CLIENTS: ReadonlySet<AgentClientId> = new Set<AgentClientId>([
  'claude',
  'codex',
  'muse',
  'grok',
]);

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

function runQuick(bin: string, args: string[], timeoutMs: number, env?: NodeJS.ProcessEnv): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        timeout: timeoutMs,
        windowsHide: true,
        env: { ...process.env, ...(env ?? {}) },
        shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin),
        maxBuffer: 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const code =
          err && typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
            ? ((err as unknown as { code: number }).code)
            : err
              ? null
              : 0;
        resolve({
          code,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          error: err ? err.message : undefined,
        });
      },
    );
  });
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).map((l) => l.trim()).find(Boolean)?.slice(0, 160) ?? '';
}

/**
 * Resolve the binary for a client: the configured path when it exists, otherwise a fresh
 * discovery (programs installed after the server started are found here).
 */
export function resolveClientBinary(app: AppConfig, client: AgentClientId, override?: string): string | undefined {
  const candidates = [override, app.clients[client]?.binaryPath].filter(Boolean) as string[];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  if (override) return undefined;
  return discoverClientBinary(client);
}

/**
 * Check that a client can actually run before PR-MC hands it a role:
 * the program exists, starts, and (where we can tell cheaply) is signed in.
 */
export async function preflightClient(
  app: AppConfig,
  client: AgentClientId,
  options: { binaryPathOverride?: string; timeoutMs?: number } = {},
): Promise<ClientPreflightResult> {
  const checkedAt = new Date().toISOString();
  const timeoutMs = options.timeoutMs ?? 20_000;
  const cfg = app.clients[client];

  if (cfg && cfg.enabled === false) {
    return { client, ok: false, detail: `${client} is disabled in Settings.`, checkedAt };
  }

  if (client === 'github') {
    return {
      client,
      ok: true,
      detail: 'GitHub Agents are dispatched through the GitHub API; no local program needed.',
      checkedAt,
    };
  }

  if (client === 'antigravity') {
    const ok = Boolean(process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN);
    return {
      client,
      ok,
      detail: ok
        ? 'Antigravity language server is reachable.'
        : 'Antigravity can only be started when PR-MC runs inside the Antigravity IDE (ANTIGRAVITY_LS_ADDRESS is not set), so nothing would run.',
      checkedAt,
    };
  }

  const bin = resolveClientBinary(app, client, options.binaryPathOverride);
  if (!bin) {
    return {
      client,
      ok: false,
      detail: options.binaryPathOverride
        ? `No program at ${options.binaryPathOverride}.`
        : `${client} is not installed on this machine (no program found on PATH or in the usual install folders). Set its path in Settings.`,
      checkedAt,
    };
  }

  const version = await runQuick(bin, ['--version'], timeoutMs, cfg?.env);
  if (version.code !== 0) {
    return {
      client,
      ok: false,
      binaryPath: bin,
      detail: `${bin} did not start (${version.error || firstLine(version.stderr) || `exit ${version.code}`}).`,
      checkedAt,
    };
  }
  const versionText = firstLine(version.stdout) || firstLine(version.stderr);

  if (client === 'grok') {
    const models = await runQuick(bin, ['models'], timeoutMs, cfg?.env);
    const out = `${models.stdout}\n${models.stderr}`;
    const signedOut =
      /not logged in|log ?in required|grok login|unauthori[sz]ed/i.test(out) && !/you are logged in/i.test(out);
    if (models.code !== 0 || signedOut) {
      return {
        client,
        ok: false,
        binaryPath: bin,
        version: versionText,
        detail: `Grok is installed but not signed in. Run \`grok login\` on this machine. (${firstLine(out) || models.error || 'no output'})`,
        checkedAt,
      };
    }
  }

  return {
    client,
    ok: true,
    binaryPath: bin,
    version: versionText,
    detail: `${client} ready: ${versionText || bin}`,
    checkedAt,
  };
}

export function isPidAlive(pid?: number): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but we cannot signal it.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
