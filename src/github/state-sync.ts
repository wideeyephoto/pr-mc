import { mirrorStatePath, writeFileSafe } from '../core/config.js';
import type { TelemetryDatabase } from '../core/db.js';
import type { CanonicalRolesFile, RepoConfig } from '../core/types.js';
import type { GitHubClient } from './client.js';

export interface SyncOutcome {
  mode: 'read_only_dry_run' | 'live';
  localMirrorPaths: string[];
  stateBranchSha?: string;
  repoVarsUpdated: string[];
  issueUpdated?: number;
  warnings: string[];
  dryRunPreview?: {
    stateBranch: string;
    repoVars: Record<string, string>;
    issueNumber?: number;
  };
}

const OWNER_BLOCK_START = '<!-- pr-mc:owners:start -->';
const OWNER_BLOCK_END = '<!-- pr-mc:owners:end -->';

function renderReleaseBoardBlock(roles: CanonicalRolesFile): string {
  const prMcText = roles.prMc
    ? `**${roles.prMc.client}** (\`${roles.prMc.leaseId}\`, status: \`${roles.prMc.status}\`, releases: ${roles.prMc.releasesCompleted}/${roles.prMc.dynamicTarget})`
    : '_unassigned_';
  const migText = roles.migrationOwner
    ? `**${roles.migrationOwner.client}** (\`${roles.migrationOwner.leaseId}\`, status: \`${roles.migrationOwner.status}\`, applied: ${roles.migrationOwner.migrationsCompleted})`
    : '_unassigned_';
  return [
    OWNER_BLOCK_START,
    `### Live Release Owners (PR-MC gen ${roles.generation})`,
    `- **PR Merge Coordinator**: ${prMcText}`,
    `- **Migration Owner**: ${migText}`,
    `- **Autopilot Assist**: ${roles.autopilotAssist.varName ? `\`${roles.autopilotAssist.varName}=${roles.autopilotAssist.enabled ? 'on' : 'off'}\`` : 'n/a'}`,
    `- **Updated**: ${roles.updatedAt} by \`${roles.updatedBy}\` (${roles.reason})`,
    OWNER_BLOCK_END,
  ].join('\n');
}

export class DualWriteStateSync {
  constructor(
    private readonly github: GitHubClient,
    private readonly db: TelemetryDatabase,
    private readonly dataDir: string,
  ) {}

  private async ensureStateBranch(repo: RepoConfig): Promise<string> {
    const branch = repo.preset.stateBranch;
    const refPath = `repos/${repo.owner}/${repo.name}/git/ref/heads/${encodeURIComponent(branch)}`;
    try {
      const existing = await this.github.request<{ object: { sha: string } }>(refPath);
      if (existing.data?.object?.sha) return existing.data.object.sha;
    } catch (err) {
      if ((err as { status?: number }).status !== 404) throw err;
    }

    // Create a clean orphan state branch with a README + initial roles.json commit
    const readmeBlob = await this.github.request<{ sha: string }>(
      `repos/${repo.owner}/${repo.name}/git/blobs`,
      {
        method: 'POST',
        body: {
          content: `# PR-MC Control Plane State\n\nManaged by PR-MC. Contains live ownership (\`roles.json\`) and handoff checkpoints (\`handoffs/\`).\n`,
          encoding: 'utf-8',
        },
      },
    );
    const tree = await this.github.request<{ sha: string }>(
      `repos/${repo.owner}/${repo.name}/git/trees`,
      {
        method: 'POST',
        body: {
          tree: [
            {
              path: 'README.md',
              mode: '100644',
              type: 'blob',
              sha: readmeBlob.data!.sha,
            },
          ],
        },
      },
    );
    const commit = await this.github.request<{ sha: string }>(
      `repos/${repo.owner}/${repo.name}/git/commits`,
      {
        method: 'POST',
        body: {
          message: 'chore(pr-mc): initialize control plane state branch',
          tree: tree.data!.sha,
          parents: [],
        },
      },
    );
    await this.github.request(`repos/${repo.owner}/${repo.name}/git/refs`, {
      method: 'POST',
      body: {
        ref: `refs/heads/${branch}`,
        sha: commit.data!.sha,
      },
    });
    return commit.data!.sha;
  }

  private async putBranchFile(
    repo: RepoConfig,
    filePath: string,
    content: string,
    message: string,
  ): Promise<string> {
    const branch = repo.preset.stateBranch;
    const encodedPath = filePath.split('/').map(encodeURIComponent).join('/');
    const apiPath = `repos/${repo.owner}/${repo.name}/contents/${encodedPath}`;

    for (let attempt = 0; attempt < 4; attempt++) {
      let existingSha: string | undefined;
      try {
        const res = await this.github.request<{ sha: string }>(
          `${apiPath}?ref=${encodeURIComponent(branch)}`,
        );
        existingSha = res.data?.sha;
      } catch (err) {
        if ((err as { status?: number }).status !== 404) throw err;
      }

      try {
        const put = await this.github.request<{ commit: { sha: string } }>(apiPath, {
          method: 'PUT',
          body: {
            message,
            content: Buffer.from(content, 'utf8').toString('base64'),
            branch,
            ...(existingSha ? { sha: existingSha } : {}),
          },
        });
        return put.data?.commit?.sha ?? '';
      } catch (err) {
        const status = (err as { status?: number }).status;
        if (status === 409 && attempt < 3) continue;
        throw err;
      }
    }
    throw new Error(`Conflict retries exhausted while updating ${filePath} on ${branch}`);
  }

  private async upsertRepoVariable(repo: RepoConfig, name: string, value: string): Promise<void> {
    const base = `repos/${repo.owner}/${repo.name}/actions/variables`;
    try {
      await this.github.request(`${base}/${encodeURIComponent(name)}`, {
        method: 'PATCH',
        body: { name, value },
      });
    } catch (err) {
      if ((err as { status?: number }).status !== 404) throw err;
      await this.github.request(base, {
        method: 'POST',
        body: { name, value },
      });
    }
  }

  public async setAutopilotVariable(repo: RepoConfig, enabled: boolean): Promise<{ live: boolean }> {
    const rt = this.db.getRepoRuntime(repo.id);
    this.db.upsertRepoRuntime({ ...rt, autopilotEnabled: enabled });
    if (repo.writeMode !== 'live' || !repo.preset.autopilotVarName) {
      return { live: false };
    }
    await this.upsertRepoVariable(repo, repo.preset.autopilotVarName, enabled ? 'on' : 'off');
    return { live: true };
  }

  public async syncRoles(
    repo: RepoConfig,
    roles: CanonicalRolesFile,
    handoffArtifact?: { leaseId: string; payload: Record<string, unknown> },
  ): Promise<SyncOutcome> {
    const json = JSON.stringify(roles, null, 2) + '\n';
    const localMirrors: string[] = [];

    // 1. Always update local fast mirrors (even in read_only mode so local dry-run & hooks work)
    const primaryMirror = mirrorStatePath(this.dataDir, repo.id);
    writeFileSafe(primaryMirror, json);
    localMirrors.push(primaryMirror);
    if (repo.preset.localMirrorPath) {
      writeFileSafe(repo.preset.localMirrorPath, json);
      localMirrors.push(repo.preset.localMirrorPath);
    }

    const plannedVars: Record<string, string> = {
      PR_MC_ACTIVE: roles.prMc?.client ?? 'none',
      PR_MC_LEASE_ID: roles.prMc?.leaseId ?? 'none',
      MIGRATION_OWNER_ACTIVE: roles.migrationOwner?.client ?? 'none',
    };

    if (repo.writeMode !== 'live') {
      return {
        mode: 'read_only_dry_run',
        localMirrorPaths: localMirrors,
        repoVarsUpdated: [],
        warnings: [
          `Repo ${repo.id} is in read_only mode: local mirror updated; GitHub state branch, repo variables, and release board issue were not modified.`,
        ],
        dryRunPreview: {
          stateBranch: repo.preset.stateBranch,
          repoVars: plannedVars,
          issueNumber: repo.preset.syncReleaseBoardIssue ? repo.preset.releaseBoardIssueNumber : undefined,
        },
      };
    }

    const warnings: string[] = [];
    const repoVarsUpdated: string[] = [];
    let stateBranchSha: string | undefined;

    // 2. Write GitHub control plane branch
    await this.ensureStateBranch(repo);
    stateBranchSha = await this.putBranchFile(
      repo,
      'roles.json',
      json,
      `chore(pr-mc): gen ${roles.generation} pr_mc=${roles.prMc?.client ?? 'none'} mig=${roles.migrationOwner?.client ?? 'none'}`,
    );

    if (handoffArtifact) {
      await this.putBranchFile(
        repo,
        `handoffs/${handoffArtifact.leaseId}.json`,
        JSON.stringify(handoffArtifact.payload, null, 2) + '\n',
        `chore(pr-mc): record handoff checkpoint ${handoffArtifact.leaseId}`,
      );
    }

    // 3. Sync GitHub Repository Variables (opt-in)
    if (repo.preset.syncRepoVars) {
      for (const [k, v] of Object.entries(plannedVars)) {
        try {
          await this.upsertRepoVariable(repo, k, v);
          repoVarsUpdated.push(k);
        } catch (err) {
          warnings.push(`Could not sync repo variable ${k}: ${(err as Error).message}`);
        }
      }
    }

    // 4. Sync Pinned Release Board Issue header + dated comment (opt-in)
    let issueUpdated: number | undefined;
    if (repo.preset.syncReleaseBoardIssue && repo.preset.releaseBoardIssueNumber) {
      const issueNum = repo.preset.releaseBoardIssueNumber;
      try {
        const issueRes = await this.github.request<{ body: string | null }>(
          `repos/${repo.owner}/${repo.name}/issues/${issueNum}`,
        );
        const existingBody = issueRes.data?.body ?? '';
        const block = renderReleaseBoardBlock(roles);
        const nextBody =
          existingBody.includes(OWNER_BLOCK_START) && existingBody.includes(OWNER_BLOCK_END)
            ? existingBody.replace(
                new RegExp(`${OWNER_BLOCK_START}[\\s\\S]*?${OWNER_BLOCK_END}`),
                block,
              )
            : `${block}\n\n${existingBody}`;
        await this.github.request(`repos/${repo.owner}/${repo.name}/issues/${issueNum}`, {
          method: 'PATCH',
          body: { body: nextBody },
        });
        await this.github.request(`repos/${repo.owner}/${repo.name}/issues/${issueNum}/comments`, {
          method: 'POST',
          body: {
            body: `**PR-MC Ownership Update (gen ${roles.generation})**\n- PR MC: \`${roles.prMc?.client ?? 'none'}\` (${roles.prMc?.leaseId ?? 'n/a'})\n- Migration Owner: \`${roles.migrationOwner?.client ?? 'none'}\` (${roles.migrationOwner?.leaseId ?? 'n/a'})\n- Reason: ${roles.reason}`,
          },
        });
        issueUpdated = issueNum;
      } catch (err) {
        warnings.push(`Could not sync release board issue #${issueNum}: ${(err as Error).message}`);
      }
    }

    const rt = this.db.getRepoRuntime(repo.id);
    this.db.upsertRepoRuntime({
      ...rt,
      stateBranchSha,
      lastSyncAt: new Date().toISOString(),
    });

    return {
      mode: 'live',
      localMirrorPaths: localMirrors,
      stateBranchSha,
      repoVarsUpdated,
      issueUpdated,
      warnings,
    };
  }
}
