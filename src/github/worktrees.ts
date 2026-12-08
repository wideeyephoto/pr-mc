import { existsSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import type { AppConfig, RepoConfig, RoleType } from '../core/types.js';

export function resolveRoleWorktreePath(
  app: AppConfig,
  repo: RepoConfig,
  role: RoleType,
): string | undefined {
  if (role === 'pr_mc' && repo.apiOnlyPrMc) return undefined;
  const root = repo.worktreeRoot || app.worktreeRoot;
  const slug = `${repo.owner}-${repo.name}`.replace(/[^a-zA-Z0-9._-]/g, '-');
  return path.join(root, slug, role === 'pr_mc' ? 'pr-mc' : 'migration-owner');
}

/**
 * Ensures an isolated dedicated role worktree exists under the configured worktree root
 * (defaulting to W:/pr-mc-worktrees on Windows machines with W:) and fetches the target branch.
 * Never mutates the user's primary coding checkout branch.
 */
export function ensureRoleWorktree(
  app: AppConfig,
  repo: RepoConfig,
  role: RoleType,
): { path?: string; prepared: boolean; note: string } {
  if (role === 'pr_mc' && repo.apiOnlyPrMc) {
    return { path: undefined, prepared: true, note: 'API-only PR MC mode (no local checkout needed).' };
  }

  const targetDir = resolveRoleWorktreePath(app, repo, role);
  if (!targetDir) {
    return { path: undefined, prepared: true, note: 'No worktree path configured.' };
  }

  mkdirSync(path.dirname(targetDir), { recursive: true });

  if (existsSync(path.join(targetDir, '.git'))) {
    try {
      execFileSync('git', ['-C', targetDir, 'fetch', 'origin', repo.defaultBranch], {
        stdio: 'ignore',
        timeout: 30_000,
      });
      execFileSync('git', ['-C', targetDir, 'checkout', '--detach', `origin/${repo.defaultBranch}`], {
        stdio: 'ignore',
        timeout: 15_000,
      });
      return { path: targetDir, prepared: true, note: `Refreshed isolated worktree at ${targetDir}` };
    } catch (err) {
      return {
        path: targetDir,
        prepared: false,
        note: `Worktree exists at ${targetDir} but refresh failed: ${(err as Error).message}`,
      };
    }
  }

  if (repo.localRepoPath && existsSync(path.join(repo.localRepoPath, '.git'))) {
    try {
      execFileSync('git', ['-C', repo.localRepoPath, 'fetch', 'origin', repo.defaultBranch], {
        stdio: 'ignore',
        timeout: 30_000,
      });
      execFileSync(
        'git',
        ['-C', repo.localRepoPath, 'worktree', 'add', '--detach', targetDir, `origin/${repo.defaultBranch}`],
        { stdio: 'ignore', timeout: 30_000 },
      );
      return { path: targetDir, prepared: true, note: `Provisioned detached role worktree at ${targetDir}` };
    } catch (err) {
      return {
        path: repo.localRepoPath,
        prepared: false,
        note: `Could not create worktree from ${repo.localRepoPath}: ${(err as Error).message}`,
      };
    }
  }

  return {
    path: repo.localRepoPath,
    prepared: false,
    note: `Set localRepoPath on ${repo.id} (or enable apiOnlyPrMc) to auto-provision ${targetDir}.`,
  };
}
