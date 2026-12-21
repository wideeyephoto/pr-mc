import type { ExternalRoleHolder, RepoConfig, RoleType } from './types.js';

/**
 * The external holder for a role, when the repo marks that role as held by an agent PR-MC
 * does not launch (for example the operator's own Muse session or a cloud thread).
 * PR-MC never launches, fails over, rotates or hands off a role held this way.
 */
export function externalHolder(repo: RepoConfig | undefined, role: RoleType): ExternalRoleHolder | undefined {
  if (!repo) return undefined;
  const holder = role === 'pr_mc' ? repo.externalPrMc : repo.externalMigrationOwner;
  return holder?.enabled ? holder : undefined;
}

export function roleLabel(role: RoleType): string {
  return role === 'pr_mc' ? 'PR MC' : 'Migration Owner';
}

/** A rotation verdict with every rotate/warn signal cleared, for roles PR-MC must not rotate. */
export function withoutRotation<T extends { shouldRotate: boolean; reasons: string[] }>(evaluation: T): T {
  const held = { ...evaluation, shouldRotate: false, reasons: [] as string[] };
  if ('shouldWarn' in held) (held as { shouldWarn: boolean }).shouldWarn = false;
  return held;
}
