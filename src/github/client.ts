import { execFileSync } from 'node:child_process';

export interface GitHubRateLimit {
  remaining: number;
  limit: number;
  resetAt: string;
}

export interface GitHubResponse<T> {
  status: number;
  etag?: string;
  data: T | null;
  rateLimit?: GitHubRateLimit;
}

export class GitHubClient {
  private tokenCache: { value: string; expiresAt: number } | null = null;
  private readonly etags = new Map<string, string>();
  public lastRateLimit: GitHubRateLimit | null = null;

  constructor(private readonly explicitToken?: string) {}

  public getToken(): string {
    if (this.explicitToken) return this.explicitToken;
    const envToken = process.env.PR_MC_GITHUB_TOKEN || process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
    if (envToken) return envToken;
    if (this.tokenCache && Date.now() < this.tokenCache.expiresAt) {
      return this.tokenCache.value;
    }
    const token = execFileSync('gh', ['auth', 'token', '--hostname', 'github.com'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10_000,
    }).trim();
    if (!token) throw new Error('No GitHub token available. Sign in with `gh auth login` or set GITHUB_TOKEN.');
    this.tokenCache = { value: token, expiresAt: Date.now() + 10 * 60_000 };
    return token;
  }

  public async request<T>(
    apiPath: string,
    options: {
      method?: string;
      body?: unknown;
      useEtag?: boolean;
      accept?: string;
    } = {},
  ): Promise<GitHubResponse<T>> {
    const token = this.getToken();
    const url = apiPath.startsWith('http')
      ? apiPath
      : `https://api.github.com/${apiPath.replace(/^\/+/, '')}`;
    const method = options.method ?? 'GET';
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: options.accept ?? 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'pr-mc/0.1.0',
    };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (method === 'GET' && options.useEtag) {
      const cached = this.etags.get(url);
      if (cached) headers['If-None-Match'] = cached;
    }

    const res = await fetch(url, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });

    const rem = res.headers.get('x-ratelimit-remaining');
    const lim = res.headers.get('x-ratelimit-limit');
    const rst = res.headers.get('x-ratelimit-reset');
    let rateLimit: GitHubRateLimit | undefined;
    if (rem !== null && lim !== null && rst !== null) {
      rateLimit = {
        remaining: Number(rem),
        limit: Number(lim),
        resetAt: new Date(Number(rst) * 1000).toISOString(),
      };
      this.lastRateLimit = rateLimit;
    }

    const etag = res.headers.get('etag') ?? undefined;
    if (method === 'GET' && options.useEtag && etag) {
      this.etags.set(url, etag);
    }

    if (res.status === 304 || res.status === 204) {
      return { status: res.status, etag, data: null, rateLimit };
    }

    const text = await res.text();
    let parsed: T | null = null;
    if (text) {
      try {
        parsed = JSON.parse(text) as T;
      } catch {
        parsed = text as unknown as T;
      }
    }

    if (!res.ok) {
      const msg =
        parsed && typeof parsed === 'object' && 'message' in parsed
          ? String((parsed as { message: unknown }).message)
          : text.slice(0, 200);
      const error = new Error(`GitHub ${method} ${apiPath} failed (${res.status}): ${msg}`);
      (error as Error & { status?: number }).status = res.status;
      throw error;
    }

    return { status: res.status, etag, data: parsed, rateLimit };
  }

  public async graphql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const res = await this.request<{ data?: T; errors?: Array<{ message: string }> }>('graphql', {
      method: 'POST',
      body: { query, variables },
    });
    if (res.data?.errors?.length) {
      throw new Error(`GitHub GraphQL error: ${res.data.errors.map((e) => e.message).join('; ')}`);
    }
    if (!res.data?.data) throw new Error('GitHub GraphQL returned empty data.');
    return res.data.data;
  }

  public async getAuthenticatedLogin(): Promise<string> {
    const res = await this.request<{ login: string }>('user');
    return res.data?.login ?? 'unknown';
  }

  public async listAccessibleRepos(limit = 50): Promise<
    Array<{ fullName: string; owner: string; name: string; defaultBranch: string; private: boolean }>
  > {
    const res = await this.request<
      Array<{
        full_name: string;
        owner: { login: string };
        name: string;
        default_branch: string;
        private: boolean;
      }>
    >(`user/repos?sort=pushed&per_page=${Math.min(100, limit)}`);
    return (res.data ?? []).map((r) => ({
      fullName: r.full_name,
      owner: r.owner.login,
      name: r.name,
      defaultBranch: r.default_branch,
      private: r.private,
    }));
  }
}
