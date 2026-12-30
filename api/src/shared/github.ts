/**
 * GitHub API helpers — read repo metadata, README, file tree, recent commits.
 *
 * Auth strategy:
 *   - Prefer the SWA-injected `x-ms-token-github-access-token` header when
 *     present. SWA Free + the shared OAuth app does not expose this; SWA
 *     Standard with our own GitHub OAuth app does. So today these helpers
 *     run unauthenticated (60 req/h shared) — fine for low add-repo volume.
 *   - If a future P4-style PAT is stored on the user doc, callers can pass
 *     `authToken` directly.
 *
 * We never throw network errors out of these helpers; instead we return null
 * for not-found / rate-limited and surface a 5xx via `error` for transport
 * failures the caller can decide how to handle.
 */

import type { HttpRequest } from '@azure/functions';

const GH = 'https://api.github.com';
const UA = 'atlas-naurolabs';

export interface GithubRepoMeta {
  owner: string;
  repo: string;
  name: string;
  description: string | null;
  htmlUrl: string;
  defaultBranch: string;
  isPrivate: boolean;
  language: string | null;
  stargazersCount: number;
  topics: string[];
}

export interface GithubCommit {
  sha: string;
  message: string;
  authorLogin: string | null;
  authorName: string | null;
  date: string;
}

export interface CommitSource {
  sha: string;
  additions: number;
  deletions: number;
  areas: string[];
}

const COMMIT_AREAS: [string, RegExp][] = [
  ['tests', /\b(?:test|tests|spec)\b/i],
  ['documentation', /\b(?:readme|docs|documentation)\b/i],
  ['configuration', /\b(?:config|configuration|settings)\b/i],
  ['authentication', /\b(?:auth|authentication|oauth)\b/i],
  ['API', /\b(?:api|endpoint|http)\b/i],
  ['storage', /\b(?:storage|database|cosmos)\b/i],
  ['caching', /\b(?:cache|caching)\b/i],
  ['queues', /\b(?:queue|queues)\b/i],
];

/** Return only allowlisted change categories and counts, never commit text or patches. */
export async function fetchCommitSources(
  owner: string,
  repo: string,
  branch: string,
  token?: string | null,
): Promise<CommitSource[]> {
  try {
    const commits = (await fetchRecentCommits(owner, repo, branch, token, 3))
      .filter(c => /^[a-f0-9]{40}$/i.test(c.sha)).slice(0, 3);
    const sources: CommitSource[] = [];
    for (const commit of commits) {
      try {
        const res = await fetch(`${GH}/repos/${owner}/${repo}/commits/${commit.sha}`, {
          headers: buildHeaders(token),
        });
        if (!res.ok || !res.body) continue;
        const reader = res.body.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > 256_000) {
            await reader.cancel().catch(() => {});
            break;
          }
          chunks.push(value);
        }
        if (size > 256_000) continue;
        const data = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          files?: { filename?: unknown; patch?: unknown; additions?: unknown; deletions?: unknown }[];
        };
        if (!Array.isArray(data.files)) continue;
        let additions = 0;
        let deletions = 0;
        const areas = new Set<string>();
        for (const file of data.files.slice(0, 30)) {
          if (!file || typeof file !== 'object') continue;
          const text = `${typeof file.filename === 'string' ? file.filename : ''}\n${typeof file.patch === 'string' ? file.patch : ''}`.slice(0, 16_000);
          for (const [label, pattern] of COMMIT_AREAS) if (pattern.test(text)) areas.add(label);
          if (typeof file.additions === 'number' && Number.isSafeInteger(file.additions) && file.additions >= 0) additions += Math.min(file.additions, 100_000);
          if (typeof file.deletions === 'number' && Number.isSafeInteger(file.deletions) && file.deletions >= 0) deletions += Math.min(file.deletions, 100_000);
        }
        sources.push({ sha: commit.sha.toLowerCase(), additions, deletions, areas: [...areas] });
      } catch {
        // A missing or unreadable diff does not block repository onboarding.
      }
    }
    return sources;
  } catch {
    return [];
  }
}

export interface GithubTreeEntry {
  path: string;
  type: 'blob' | 'tree' | 'commit';
  size?: number;
}

const GITHUB_URL_RE =
  /^(?:https?:\/\/(?:www\.)?github\.com\/|git@github\.com:)([A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/;

/**
 * Parse common GitHub URL formats (https, ssh, with/without .git suffix).
 * Returns lowercased owner+repo, or null if the input doesn't look like a
 * GitHub repo URL.
 */
export function parseGithubUrl(input: string): { owner: string; repo: string } | null {
  if (!input || typeof input !== 'string') return null;
  const m = input.trim().match(GITHUB_URL_RE);
  if (!m) return null;
  const owner = m[1].toLowerCase();
  const repo = m[2].replace(/\.git$/, '').toLowerCase();
  if (!owner || !repo || owner.length > 39 || repo.length > 100) return null;
  return { owner, repo };
}

/** Read the SWA-injected GitHub OAuth token, if SWA was configured to expose it. */
export function getGithubTokenFromRequest(req: HttpRequest): string | null {
  const t = req.headers.get('x-ms-token-github-access-token');
  return t && t.length > 0 ? t : null;
}

function buildHeaders(token?: string | null): Record<string, string> {
  const h: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': UA,
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

/**
 * GET https://api.github.com/repos/{owner}/{repo}
 *
 * Returns:
 *   - { ok: true, meta }       when the repo exists and is readable
 *   - { ok: false, status: 404 } when the repo doesn't exist OR is private and we lack the scope
 *   - { ok: false, status: 403 } when rate-limited (60/h unauth)
 *   - { ok: false, status: 5xx } for transport errors
 */
export async function fetchRepoMetadata(
  owner: string,
  repo: string,
  token?: string | null,
): Promise<
  | { ok: true; meta: GithubRepoMeta }
  | { ok: false; status: number; message?: string }
> {
  let res: Response;
  try {
    res = await fetch(`${GH}/repos/${owner}/${repo}`, { headers: buildHeaders(token) });
  } catch (e) {
    return { ok: false, status: 502, message: e instanceof Error ? e.message : String(e) };
  }
  if (!res.ok) return { ok: false, status: res.status };
  const data = (await res.json()) as Record<string, unknown>;
  return {
    ok: true,
    meta: {
      owner,
      repo,
      name: typeof data.name === 'string' ? data.name : repo,
      description: typeof data.description === 'string' ? data.description : null,
      htmlUrl:
        typeof data.html_url === 'string' ? data.html_url : `https://github.com/${owner}/${repo}`,
      defaultBranch:
        typeof data.default_branch === 'string' ? data.default_branch : 'main',
      isPrivate: data.private === true,
      language: typeof data.language === 'string' ? data.language : null,
      stargazersCount:
        typeof data.stargazers_count === 'number' ? data.stargazers_count : 0,
      topics: Array.isArray(data.topics) ? (data.topics as string[]) : [],
    },
  };
}

/** Fetch the rendered README markdown (returns null on 404). */
export async function fetchReadme(
  owner: string,
  repo: string,
  token?: string | null,
  maxBytes = 32_000,
): Promise<string | null> {
  try {
    const res = await fetch(`${GH}/repos/${owner}/${repo}/readme`, {
      headers: { ...buildHeaders(token), Accept: 'application/vnd.github.raw' },
    });
    if (!res.ok) return null;
    if (!res.body) return '';
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    let bytes = 0;
    while (bytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      const chunk = value.subarray(0, maxBytes - bytes);
      bytes += chunk.byteLength;
      text += decoder.decode(chunk, { stream: true });
    }
    await reader.cancel().catch(() => {});
    // Flush the decoder. A character cut by the byte limit decodes to one
    // U+FFFD; drop it so the text ends on the last whole character.
    const tail = decoder.decode();
    return text + (tail.endsWith('\uFFFD') ? tail.slice(0, -1) : tail);
  } catch {
    return null;
  }
}

/**
 * Fetch the recursive tree at HEAD of `branch`. Returns null on 404 or if
 * the tree was truncated and we couldn't paginate.
 */
export async function fetchTree(
  owner: string,
  repo: string,
  branch: string,
  token?: string | null,
): Promise<GithubTreeEntry[] | null> {
  let res: Response;
  try {
    res = await fetch(`${GH}/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`, {
      headers: buildHeaders(token),
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  const data = (await res.json()) as { tree?: unknown[]; truncated?: boolean };
  if (!Array.isArray(data.tree)) return null;
  return data.tree
    .map((e) => e as Record<string, unknown>)
    .filter((e) => typeof e.path === 'string' && typeof e.type === 'string')
    .map((e) => ({
      path: e.path as string,
      type: e.type as GithubTreeEntry['type'],
      size: typeof e.size === 'number' ? (e.size as number) : undefined,
    }));
}

/** Fetch the last `n` commits on `branch`. */
export async function fetchRecentCommits(
  owner: string,
  repo: string,
  branch: string,
  token?: string | null,
  n = 5,
): Promise<GithubCommit[]> {
  let res: Response;
  try {
    res = await fetch(
      `${GH}/repos/${owner}/${repo}/commits?sha=${encodeURIComponent(branch)}&per_page=${n}`,
      { headers: buildHeaders(token) },
    );
  } catch {
    return [];
  }
  if (!res.ok) return [];
  const arr = (await res.json()) as unknown[];
  return arr
    .map((c) => c as Record<string, unknown>)
    .map((c) => {
      const commit = (c.commit ?? {}) as Record<string, unknown>;
      const author = (commit.author ?? {}) as Record<string, unknown>;
      const ghAuthor = (c.author ?? null) as Record<string, unknown> | null;
      return {
        sha: typeof c.sha === 'string' ? (c.sha as string) : '',
        message: typeof commit.message === 'string' ? (commit.message as string) : '',
        authorLogin: ghAuthor && typeof ghAuthor.login === 'string' ? (ghAuthor.login as string) : null,
        authorName: typeof author.name === 'string' ? (author.name as string) : null,
        date: typeof author.date === 'string' ? (author.date as string) : '',
      };
    })
    .filter((c) => c.sha);
}

// ---------------------------------------------------------------------------
// User-scoped helpers (require an authenticated token — PAT or OAuth).
// ---------------------------------------------------------------------------

export interface GithubViewer {
  login: string;
  id: number;
  /** Scopes from the `x-oauth-scopes` response header (classic PAT/OAuth). */
  scopes: string[];
  /** True when the token is fine-grained (returns a `x-github-token-type` of `pat`). */
  fineGrained: boolean;
}

/**
 * Validate a token by calling `GET /user`. Returns the authenticated user
 * and the scopes the token holds. Returns `null` on 401/403 — caller decides
 * whether to surface a 400 ("invalid token") or 502 ("transport error") via
 * the wrapping endpoint.
 */
export async function verifyUserToken(token: string): Promise<GithubViewer | null> {
  let res: Response;
  try {
    res = await fetch(`${GH}/user`, { headers: buildHeaders(token) });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  const data = (await res.json()) as { login?: string; id?: number };
  if (typeof data.login !== 'string' || typeof data.id !== 'number') return null;
  const scopesHeader = res.headers.get('x-oauth-scopes') ?? '';
  const tokenType = res.headers.get('x-github-token-type') ?? '';
  return {
    login: data.login,
    id: data.id,
    scopes: scopesHeader
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    fineGrained: tokenType.toLowerCase() === 'pat',
  };
}

export interface GithubRepoListEntry {
  fullName: string;     // `${owner}/${repo}`
  owner: string;
  repo: string;
  description: string | null;
  htmlUrl: string;
  isPrivate: boolean;
  isFork: boolean;
  isArchived: boolean;
  defaultBranch: string;
  language: string | null;
  stargazersCount: number;
  pushedAt: string | null;
}

/**
 * List repos visible to the authenticated user, including private + org repos.
 * Pages through up to `maxPages` to stay under 5 GitHub calls per request.
 * Default per_page is 100, so this returns up to 500 repos — enough for any
 * realistic user.
 */
export async function fetchAccessibleRepos(
  token: string,
  maxPages = 5,
): Promise<GithubRepoListEntry[] | null> {
  const out: GithubRepoListEntry[] = [];
  for (let page = 1; page <= maxPages; page++) {
    let res: Response;
    try {
      res = await fetch(
        `${GH}/user/repos?per_page=100&sort=pushed&page=${page}&affiliation=owner,collaborator,organization_member`,
        { headers: buildHeaders(token) },
      );
    } catch {
      return null;
    }
    if (!res.ok) return null;
    const arr = (await res.json()) as unknown[];
    if (!Array.isArray(arr) || arr.length === 0) break;
    for (const r of arr) {
      const x = r as Record<string, unknown>;
      const ownerObj = (x.owner ?? {}) as Record<string, unknown>;
      const owner = typeof ownerObj.login === 'string' ? ownerObj.login : '';
      const repo = typeof x.name === 'string' ? x.name : '';
      if (!owner || !repo) continue;
      out.push({
        fullName: `${owner}/${repo}`,
        owner: owner.toLowerCase(),
        repo: repo.toLowerCase(),
        description: typeof x.description === 'string' ? x.description : null,
        htmlUrl:
          typeof x.html_url === 'string' ? x.html_url : `https://github.com/${owner}/${repo}`,
        isPrivate: x.private === true,
        isFork: x.fork === true,
        isArchived: x.archived === true,
        defaultBranch: typeof x.default_branch === 'string' ? x.default_branch : 'main',
        language: typeof x.language === 'string' ? x.language : null,
        stargazersCount:
          typeof x.stargazers_count === 'number' ? x.stargazers_count : 0,
        pushedAt: typeof x.pushed_at === 'string' ? x.pushed_at : null,
      });
    }
    if (arr.length < 100) break;
  }
  return out;
}
