export type AgentClientId = 'antigravity' | 'codex' | 'claude' | 'muse' | 'grok' | 'github';
export type RoleType = 'pr_mc' | 'migration_owner';

export const ALL_AGENTS: AgentClientId[] = ['antigravity', 'codex', 'claude', 'muse', 'grok', 'github'];

export const AGENT_DISPLAY: Record<AgentClientId, { label: string; tagline: string }> = {
  antigravity: { label: 'Antigravity', tagline: 'Local Conversations API + MCP' },
  codex: { label: 'Codex', tagline: 'Codex CLI Resume + MCP' },
  claude: { label: 'Claude', tagline: 'Claude Code CLI + Guard Hooks' },
  muse: { label: 'Muse', tagline: 'Muse Code CLI + Streamable HTTP MCP' },
  grok: { label: 'Grok', tagline: 'xAI Grok Build CLI + MCP' },
  github: { label: 'GitHub Agents', tagline: 'Copilot Coding Agent + State Branch' },
};

export async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data as T;
}

export function repoApiBase(repoId: string): string {
  const [owner, name] = repoId.split('/');
  return `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}
