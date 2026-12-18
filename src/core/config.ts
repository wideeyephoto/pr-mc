import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentClientId,
  AppConfig,
  ClientLauncherConfig,
  FrictionWeights,
  MigrationRotationPolicy,
  RepoConfig,
  RepoPresetOptions,
  RotationPolicy,
} from './types.js';

export const DEFAULT_ROTATION_POLICY: RotationPolicy = {
  minReleases: 10,
  maxReleases: 40,
  baseReleases: 25,
  fastCycleMinutes: 10,
  slowCycleMinutes: 35,
  fastMergesPerHour: 3,
  maxVelocityBonus: 15,
  maxVelocityPenalty: 8,
  maxFrictionPenalty: 15,
  softAgeHours: 6,
  hardAgeHours: 8,
  minSamplesForBonus: 3,
};

export const DEFAULT_MIGRATION_POLICY: MigrationRotationPolicy = {
  maxMigrationsPerLease: 8,
  maxAgeHours: 24,
  requireBookendChecks: true,
  unappliedSlaMinutes: 120,
};

export const DEFAULT_FRICTION_WEIGHTS: FrictionWeights = {
  conflict: 2.0,
  ciRetry: 1.5,
  parkedBlock: 1.5,
  failedVerify: 3.0,
  pointsPerRelease: 2.0,
};

export const DEFAULT_PRESET_OPTIONS: RepoPresetOptions = {
  queueLabel: 'queue',
  blockedLabel: 'queue-blocked',
  handoffPrefix: 'Handoff packet for the release coordinator',
  migrationHandoffPrefix: 'Handoff packet for the migrations owner',
  migrationReceiptPrefix: 'Receipt for the migrations owner: production,',
  migrationPathPrefix: 'supabase/migrations/',
  productionVerifyPrefix: 'Production verification',
  stateBranch: 'pr-mc/state',
  syncRepoVars: true,
  syncReleaseBoardIssue: false,
  estimatedRunnerUsdPerMin: 0.008,
};

export function defaultDataDir(): string {
  return process.env.PR_MC_DATA_DIR || path.join(os.homedir(), '.pr-mc');
}

export function defaultWorktreeRoot(): string {
  if (process.env.PR_MC_WORKTREE_ROOT) return process.env.PR_MC_WORKTREE_ROOT;
  // Prefer W: drive on workstations that have it (keeps C:/D: clear of worktrees)
  if (process.platform === 'win32' && existsSync('W:\\')) {
    return 'W:/pr-mc-worktrees';
  }
  return path.join(defaultDataDir(), 'worktrees');
}

function whichBinary(name: string): string | undefined {
  try {
    const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
    const out = execFileSync(cmd, [name], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2500,
    });
    const first = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    return first && existsSync(first) ? first : undefined;
  } catch {
    return undefined;
  }
}

export function discoverClientBinary(client: AgentClientId): string | undefined {
  const home = os.homedir();
  const candidates: string[] = [];

  if (client === 'claude') {
    const onPath = whichBinary('claude');
    if (onPath) return onPath;
    if (process.platform === 'win32') {
      candidates.push(
        path.join(home, '.local', 'bin', 'claude.exe'),
        path.join(home, 'AppData', 'Roaming', 'npm', 'claude.cmd'),
        path.join(home, 'AppData', 'Local', 'Programs', 'claude', 'claude.exe'),
      );
    } else {
      candidates.push(
        path.join(home, '.local', 'bin', 'claude'),
        '/usr/local/bin/claude',
        '/opt/homebrew/bin/claude',
      );
    }
  } else if (client === 'codex') {
    const onPath = whichBinary('codex');
    if (onPath) return onPath;
    if (process.platform === 'win32') {
      candidates.push(
        path.join(home, 'AppData', 'Roaming', 'npm', 'codex.cmd'),
        path.join(home, '.local', 'bin', 'codex.exe'),
      );
    } else {
      candidates.push(
        path.join(home, '.local', 'bin', 'codex'),
        '/usr/local/bin/codex',
        '/opt/homebrew/bin/codex',
      );
    }
  } else if (client === 'muse') {
    if (process.platform === 'win32') {
      const museDir = path.join(home, 'AppData', 'Local', 'Programs', 'muse');
      const versionFile = path.join(museDir, '.muse-version');
      if (existsSync(versionFile)) {
        try {
          const ver = readFileSync(versionFile, 'utf8').trim();
          const versionedExe = path.join(museDir, `muse-bin-${ver}.exe`);
          if (ver && existsSync(versionedExe)) return versionedExe;
        } catch {
          // Fall through to standard candidate lookup
        }
      }
      const onPath = whichBinary('muse');
      if (onPath) return onPath;
      candidates.push(
        path.join(museDir, 'muse.exe'),
        path.join(museDir, 'muse.cmd'),
        path.join(home, '.local', 'bin', 'muse.exe'),
      );
    } else {
      const onPath = whichBinary('muse');
      if (onPath) return onPath;
      candidates.push(path.join(home, '.local', 'bin', 'muse'), '/usr/local/bin/muse');
    }
  } else if (client === 'grok') {
    const onPath = whichBinary('grok');
    if (onPath) return onPath;
    if (process.platform === 'win32') {
      candidates.push(
        path.join(
          home,
          'AppData',
          'Local',
          'Microsoft',
          'WinGet',
          'Packages',
          'xAI.GrokBuild_Microsoft.Winget.Source_8wekyb3d8bbwe',
          'grok.exe',
        ),
        path.join(home, 'AppData', 'Local', 'Microsoft', 'WinGet', 'Links', 'grok.exe'),
        path.join(home, '.local', 'bin', 'grok.exe'),
      );
    } else {
      candidates.push(path.join(home, '.local', 'bin', 'grok'), '/usr/local/bin/grok');
    }
  } else if (client === 'antigravity') {
    const onPath = whichBinary('agy');
    if (onPath) return onPath;
    if (process.platform === 'win32') {
      candidates.push(
        path.join(home, 'AppData', 'Local', 'Programs', 'Antigravity', 'bin', 'agy.cmd'),
        path.join(home, '.gemini', 'antigravity', 'bin', 'agy.exe'),
      );
    } else {
      candidates.push(path.join(home, '.local', 'bin', 'agy'), '/usr/local/bin/agy');
    }
  } else if (client === 'github') {
    const copilot = whichBinary('copilot');
    if (copilot) return copilot;
    const gh = whichBinary('gh');
    if (gh) return gh;
  }

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export function defaultClientConfigs(): Record<AgentClientId, ClientLauncherConfig> {
  return {
    antigravity: {
      enabled: true,
      binaryPath: discoverClientBinary('antigravity'),
      executionMode: 'headless',
      model: 'pro',
    },
    codex: {
      enabled: true,
      binaryPath: discoverClientBinary('codex'),
      executionMode: 'headless',
    },
    claude: {
      enabled: true,
      binaryPath: discoverClientBinary('claude'),
      executionMode: 'headless',
    },
    muse: {
      enabled: true,
      binaryPath: discoverClientBinary('muse'),
      executionMode: 'headless',
    },
    grok: {
      enabled: true,
      binaryPath: discoverClientBinary('grok'),
      executionMode: 'headless',
      env: process.platform === 'win32' && existsSync('W:/Grok/profile')
        ? { GROK_HOME: 'W:/Grok/profile' }
        : undefined,
    },
    github: {
      enabled: true,
      binaryPath: discoverClientBinary('github'),
      executionMode: 'api_only',
    },
  };
}

export function createDefaultRepoConfig(
  owner: string,
  name: string,
  overrides: Partial<RepoConfig> = {},
): RepoConfig {
  const now = new Date().toISOString();
  return {
    id: `${owner}/${name}`,
    owner,
    name,
    defaultBranch: 'main',
    writeMode: 'read_only',
    apiOnlyPrMc: false,
    separationOfDuties: true,
    strictVendorSeparation: false,
    allowedActors: [owner],
    fallbackChain: ['claude', 'codex', 'antigravity', 'muse', 'grok', 'github'],
    stallTimeoutMinutes: 15,
    pollIntervalSeconds: 20,
    rotationPolicy: { ...DEFAULT_ROTATION_POLICY },
    migrationRotationPolicy: { ...DEFAULT_MIGRATION_POLICY },
    frictionWeights: { ...DEFAULT_FRICTION_WEIGHTS },
    preset: { ...DEFAULT_PRESET_OPTIONS },
    customScripts: {},
    webhooks: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

export function writeFileSafe(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${crypto.randomUUID()}.tmp`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, filePath);
}

export function loadOrCreateConfig(dataDir = defaultDataDir()): AppConfig {
  mkdirSync(dataDir, { recursive: true });
  const configPath = path.join(dataDir, 'config.json');
  if (existsSync(configPath)) {
    const raw = JSON.parse(readFileSync(configPath, 'utf8')) as Partial<AppConfig>;
    const defaults = defaultClientConfigs();
    const mergedClients = { ...defaults };
    if (raw.clients) {
      for (const key of Object.keys(defaults) as AgentClientId[]) {
        mergedClients[key] = {
          ...defaults[key],
          ...raw.clients[key],
          binaryPath: raw.clients[key]?.binaryPath || defaults[key].binaryPath,
        };
      }
    }
    const cfg: AppConfig = {
      version: raw.version ?? 1,
      hostId: raw.hostId || crypto.randomUUID(),
      hostName: raw.hostName || os.hostname(),
      port: raw.port ?? 4317,
      bindAddress: raw.bindAddress || '127.0.0.1',
      worktreeRoot: raw.worktreeRoot || defaultWorktreeRoot(),
      dataDir,
      tunnelEnabled: raw.tunnelEnabled ?? false,
      tunnelReadOnly: raw.tunnelReadOnly ?? true,
      tunnelPinHash: raw.tunnelPinHash,
      tunnelBearerToken: raw.tunnelBearerToken || crypto.randomBytes(24).toString('hex'),
      desktopToasts: raw.desktopToasts ?? true,
      clients: mergedClients,
      repos: (raw.repos ?? []).map((repo) => ({
        ...createDefaultRepoConfig(repo.owner, repo.name),
        ...repo,
        rotationPolicy: { ...DEFAULT_ROTATION_POLICY, ...repo.rotationPolicy },
        migrationRotationPolicy: { ...DEFAULT_MIGRATION_POLICY, ...repo.migrationRotationPolicy },
        frictionWeights: { ...DEFAULT_FRICTION_WEIGHTS, ...repo.frictionWeights },
        preset: { ...DEFAULT_PRESET_OPTIONS, ...repo.preset },
      })),
    };
    return cfg;
  }

  const fresh: AppConfig = {
    version: 1,
    hostId: crypto.randomUUID(),
    hostName: os.hostname(),
    port: 4317,
    bindAddress: '127.0.0.1',
    worktreeRoot: defaultWorktreeRoot(),
    dataDir,
    tunnelEnabled: false,
    tunnelReadOnly: true,
    tunnelBearerToken: crypto.randomBytes(24).toString('hex'),
    desktopToasts: true,
    clients: defaultClientConfigs(),
    repos: [],
  };
  saveConfig(fresh);
  return fresh;
}

export function saveConfig(config: AppConfig): void {
  const configPath = path.join(config.dataDir, 'config.json');
  writeFileSafe(configPath, JSON.stringify(config, null, 2) + '\n');
}

export function loadLocalPresetFile(dataDir: string, presetName: string): Partial<RepoConfig> | null {
  const safeName = presetName.replace(/[^a-zA-Z0-9._-]/g, '');
  if (!safeName) return null;
  const file = path.join(dataDir, 'presets', `${safeName}.json`);
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8')) as Partial<RepoConfig>;
}

export function mirrorStatePath(dataDir: string, repoId: string): string {
  const [owner, name] = repoId.split('/');
  return path.join(dataDir, 'state', owner, name, 'roles.json');
}
