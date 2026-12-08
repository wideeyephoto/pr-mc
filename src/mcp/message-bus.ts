import crypto from 'node:crypto';
import type { TelemetryDatabase } from '../core/db.js';
import type { AgentClientId, AgentMessage, RepoConfig, RoleType } from '../core/types.js';
import type { GitHubClient } from '../github/client.js';

export class CrossAgentMessageBus {
  constructor(
    private readonly db: TelemetryDatabase,
    private readonly github: GitHubClient,
    private readonly onWake?: (repoId: string, role: RoleType, reason: string, prNumber?: number) => void,
  ) {}

  public sendMessage(params: {
    repoId: string;
    fromAgent: string;
    toRole?: RoleType;
    toClient?: AgentClientId;
    kind: AgentMessage['kind'];
    subject: string;
    body: string;
    prNumber?: number;
  }): AgentMessage {
    const msg: AgentMessage = {
      id: crypto.randomUUID(),
      repoId: params.repoId,
      fromAgent: params.fromAgent,
      toRole: params.toRole,
      toClient: params.toClient,
      kind: params.kind,
      subject: params.subject.slice(0, 200),
      body: params.body.slice(0, 8000),
      prNumber: params.prNumber,
      createdAt: new Date().toISOString(),
    };
    this.db.insertMessage(msg);
    if (params.toRole && (params.kind === 'handoff_packet' || params.kind === 'wake' || params.kind === 'directive')) {
      this.onWake?.(params.repoId, params.toRole, `${params.kind}: ${params.subject}`, params.prNumber);
    }
    return msg;
  }

  public readInbox(params: {
    repoId: string;
    role?: RoleType;
    client?: AgentClientId;
    unreadOnly?: boolean;
    markRead?: boolean;
    limit?: number;
  }): AgentMessage[] {
    const items = this.db.listMessages(params.repoId, {
      toRole: params.role,
      toClient: params.client,
      unreadOnly: params.unreadOnly ?? true,
      limit: params.limit ?? 50,
    });
    if (params.markRead && items.length > 0) {
      this.db.markMessagesRead(items.map((m) => m.id));
    }
    return items;
  }

  public async postHandoffPacket(params: {
    repo: RepoConfig;
    fromAgent: string;
    targetRole: RoleType;
    prNumber: number;
    headSha: string;
    summary: string;
    checksPassed: string;
    dependencies?: string;
    productionVerificationSteps?: string;
    postToGitHub?: boolean;
  }): Promise<{ message: AgentMessage; githubCommentUrl?: string }> {
    const prefix =
      params.targetRole === 'pr_mc'
        ? params.repo.preset.handoffPrefix
        : params.repo.preset.migrationHandoffPrefix;

    const lines = [
      prefix,
      '',
      `- **PR**: #${params.prNumber}`,
      `- **Head SHA**: \`${params.headSha}\``,
      `- **Author Agent**: ${params.fromAgent}`,
      `- **Summary**: ${params.summary}`,
      `- **CI / Verification**: ${params.checksPassed}`,
      `- **Dependencies**: ${params.dependencies || 'none'}`,
    ];
    if (params.productionVerificationSteps) {
      lines.push('', 'Production verification after merge:', params.productionVerificationSteps);
    }
    const commentBody = lines.join('\n');

    let githubCommentUrl: string | undefined;
    if (params.postToGitHub !== false && params.repo.writeMode === 'live') {
      const res = await this.github.request<{ html_url: string }>(
        `repos/${params.repo.owner}/${params.repo.name}/issues/${params.prNumber}/comments`,
        {
          method: 'POST',
          body: { body: commentBody },
        },
      );
      githubCommentUrl = res.data?.html_url;
    }

    const message = this.sendMessage({
      repoId: params.repo.id,
      fromAgent: params.fromAgent,
      toRole: params.targetRole,
      kind: 'handoff_packet',
      subject: `Handoff packet for PR #${params.prNumber} (${params.headSha.slice(0, 10)})`,
      body: commentBody + (githubCommentUrl ? `\n\nGitHub Comment: ${githubCommentUrl}` : ''),
      prNumber: params.prNumber,
    });

    return { message, githubCommentUrl };
  }
}
