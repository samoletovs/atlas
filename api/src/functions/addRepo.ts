/**
 * POST /api/repos
 * Body: { githubUrl: string, includeCommits?: boolean }
 *
 * Authenticated only. Any signed-in GitHub user can add a repo they have
 * access to (public always, private only if SWA is configured to expose
 * GitHub OAuth tokens to backend).
 *
 * Side effects:
 *   1. Validates the URL and resolves the repo via GitHub API.
 *   2. Computes `repoId = ${owner}__${repo}` (lowercased).
 *   3. Upserts a `repos` doc with `ownerId = caller`, `visibility = 'private'`.
 *      The caller is now the owner of this atlas namespace, regardless of
 *      who owns the upstream GitHub repo.
 *   4. Generates a starter from the README and optional recent commit summaries,
 *      subject to the normal generation limits; otherwise queues an empty overview.
 *
 * Returns: { repo, starterLesson }.
 */
import { app, HttpRequest, HttpResponseInit, InvocationContext } from '@azure/functions';
import {
  reposContainer,
  lessonsV2Container,
  usersContainer,
  Repo,
  LessonV2,
  AtlasUser,
  AUTO_GEN_DEFAULTS,
} from '../shared/cosmos.js';
import { getPrincipal, isAuthenticated } from '../shared/auth.js';
import {
  parseGithubUrl,
  getGithubTokenFromRequest,
  fetchRepoMetadata,
  fetchReadme,
  fetchCommitSources,
  type CommitSource,
} from '../shared/github.js';
import { decryptSecret } from '../shared/crypto.js';
import { AmbiguousRepoError, findRepoById } from '../shared/repos.js';
import { generateLessonForRepo, MAX_DOCUMENT_BYTES } from './generateLesson.js';

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50);
}

/** The stored starter when it is published; null when absent, queued or unreadable. */
async function readPublishedStarter(
  id: string,
  repoId: string,
  ctx: InvocationContext,
): Promise<LessonV2 | null> {
  try {
    const { resource } = await lessonsV2Container().item(id, repoId).read<LessonV2>();
    return resource?.status === 'published' ? resource : null;
  } catch (e) {
    ctx.log(`addRepo: starter lesson recovery failed: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

export async function addRepo(
  req: HttpRequest,
  ctx: InvocationContext,
): Promise<HttpResponseInit> {
  const principal = getPrincipal(req);
  if (!isAuthenticated(principal) || !principal) {
    return { status: 401, jsonBody: { error: 'Unauthorized' } };
  }
  const userId = principal.userDetails.toLowerCase();

  let body: { githubUrl?: string; includeCommits?: boolean };
  try {
    body = (await req.json()) as { githubUrl?: string; includeCommits?: boolean };
  } catch {
    return { status: 400, jsonBody: { error: 'Invalid JSON body' } };
  }
  if (body.includeCommits !== undefined && typeof body.includeCommits !== 'boolean') {
    return { status: 400, jsonBody: { error: 'includeCommits must be a boolean' } };
  }
  const githubUrl = (body.githubUrl ?? '').trim();
  if (!githubUrl) {
    return { status: 400, jsonBody: { error: 'githubUrl is required' } };
  }

  const parsed = parseGithubUrl(githubUrl);
  if (!parsed) {
    return {
      status: 400,
      jsonBody: { error: 'Not a valid GitHub URL (expected https://github.com/<owner>/<repo>)' },
    };
  }
  const { owner: ghOwner, repo: ghRepo } = parsed;
  const repoId = `${ghOwner}__${ghRepo}`;

  // The GitHub owner is not necessarily the Atlas owner/partition.
  const reposRef = reposContainer();
  let existing: Repo | undefined;
  try {
    existing = await findRepoById(repoId);
  } catch (error) {
    if (error instanceof AmbiguousRepoError) {
      return { status: 409, jsonBody: { error: error.message } };
    }
    throw error;
  }

  // If the repo already exists in atlas:
  //   - belongs to the caller: return it (idempotent re-add).
  //   - belongs to someone else: 409 — they need to ask for an invite instead.
  if (existing) {
    if (existing.ownerId === userId) {
      return { status: 200, jsonBody: { repo: existing, alreadyExisted: true } };
    }
    return {
      status: 409,
      jsonBody: {
        error: `${ghOwner}/${ghRepo} is already in atlas. Ask its owner for an invite.`,
      },
    };
  }

  // Validate via GitHub API.
  // Token resolution order:
  //   1. SWA-injected header (only when SWA Standard + custom OAuth app is in use)
  //   2. User's stored PAT on the user doc
  //   3. Unauthenticated (60 req/h shared pool — public repos only)
  let ghToken = getGithubTokenFromRequest(req);
  if (!ghToken) {
    try {
      const { resource: u } = await usersContainer()
        .item(userId, userId)
        .read<AtlasUser>();
      if (u?.githubToken) {
        try {
          ghToken = decryptSecret(u.githubToken.cipher);
        } catch (e) {
          ctx.log(
            `addRepo: token decrypt failed for ${userId}: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }
    } catch (e: unknown) {
      if (e instanceof Error && (e as { code?: number }).code !== 404) throw e;
    }
  }

  const metaRes = await fetchRepoMetadata(ghOwner, ghRepo, ghToken);
  if (!metaRes.ok) {
    if (metaRes.status === 404) {
      return {
        status: 404,
        jsonBody: {
          error: ghToken
            ? `${ghOwner}/${ghRepo} doesn't exist or your GitHub token can't see it.`
            : `${ghOwner}/${ghRepo} not found. If it's private, add a GitHub token in Settings first.`,
        },
      };
    }
    if (metaRes.status === 403) {
      return {
        status: 502,
        jsonBody: { error: 'GitHub rate-limited the request. Try again in a few minutes.' },
      };
    }
    return {
      status: 502,
      jsonBody: { error: `GitHub API error (${metaRes.status})` },
    };
  }
  const meta = metaRes.meta;

  if (meta.isPrivate && !ghToken) {
    // Defense in depth — public-list filter should already block this, but
    // be explicit if GitHub returned a private repo with anon auth somehow.
    return {
      status: 403,
      jsonBody: {
        error: 'Private repos require a GitHub token. Add one in Settings first.',
      },
    };
  }

  const now = new Date().toISOString();
  const newRepo: Repo = {
    id: repoId,
    repoId,
    ownerId: userId,
    name: meta.name,
    githubUrl: meta.htmlUrl,
    visibility: 'private',
    createdAt: now,
    // P4: autonomous generation is off by default — owner opts in from the
    // Admin page. Defaults still live in AUTO_GEN_DEFAULTS so older docs
    // that lack these fields behave identically.
    autoGenerate: AUTO_GEN_DEFAULTS.autoGenerate,
    intervalHours: AUTO_GEN_DEFAULTS.intervalHours,
    unreadTarget: AUTO_GEN_DEFAULTS.unreadTarget,
    lastRunAt: null,
    lastSeenCommitSha: null,
  };
  const { resource: createdRepo } = await reposRef.items.create(newRepo);
  ctx.log(`addRepo: created ${repoId} owned by ${userId}`);

  let starterLesson: LessonV2 | null = null;
  let commitSources: CommitSource[] = [];
  let generationStarted = false;
  const slug = slugify(meta.name) || 'overview';
  const starterId = `lesson-en-${slug}-overview-${Date.now().toString(36)}`;
  try {
    const readme = await fetchReadme(ghOwner, ghRepo, ghToken, MAX_DOCUMENT_BYTES);
    if (body.includeCommits !== false) {
      commitSources = await fetchCommitSources(ghOwner, ghRepo, meta.defaultBranch, ghToken);
    }
    if (readme?.trim() || commitSources.length) {
      let sourceContext = '';
      let bytes = 0;
      for (const char of readme ?? '') {
        const charBytes = Buffer.byteLength(char, 'utf8');
        if (bytes + charBytes > MAX_DOCUMENT_BYTES) break;
        sourceContext += char;
        bytes += charBytes;
      }
      if (sourceContext.trim() || commitSources.length) {
        generationStarted = true;
        const result = await generateLessonForRepo(
          { principal, userId, repoId, ownerLogin: userId, role: 'owner', repo: newRepo },
          { json: async () => ({
            title: `Welcome to ${meta.name}`,
            topic: 'overview',
            depth: 'intro',
            language: 'en',
            ...(sourceContext.trim() ? {
              source_type: 'document',
              source_name: 'README.md',
              source_context: sourceContext,
            } : {}),
          }) },
          ctx,
          `https://github.com/${ghOwner}/${ghRepo}${sourceContext.trim() ? '#readme' : ''}`,
          starterId,
          commitSources,
        );
        if (result.status === 201 && result.jsonBody) {
          starterLesson = result.jsonBody as LessonV2;
        }
      }
    }
  } catch (e) {
    ctx.log(`addRepo: README lesson generation failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Generation can store the lesson and still not return it: a non-201
  // response, a missing body or a later exception. Reuse the stored lesson
  // instead of queueing a second starter.
  if (!starterLesson && generationStarted) {
    starterLesson = await readPublishedStarter(starterId, repoId, ctx);
  }

  if (starterLesson) {
    return { status: 201, jsonBody: { repo: createdRepo, starterLesson, commitSources } };
  }

  // Keep the queued overview if the README or generation is unavailable.
  // `create` never replaces a stored lesson: if the read above could not see a
  // published starter, this write conflicts and the published lesson stays.
  try {
    const lessons = lessonsV2Container();
    starterLesson = {
      id: starterId,
      repoId,
      ownerId: userId,
      title: `Welcome to ${meta.name}`,
      topic: 'overview',
      depth: 'intro',
      read_minutes: 4,
      body: '',
      citations: [],
      suggested_next: [],
      source_event: meta.description
        ? { type: 'repo-meta', ref: meta.htmlUrl, summary: meta.description }
        : null,
      status: 'queued',
      language: 'en',
      created_at: now,
    };
    const { resource: createdLesson } = await lessons.items.create(starterLesson);
    starterLesson = (createdLesson as LessonV2 | undefined) ?? starterLesson;
  } catch (e) {
    ctx.log(`addRepo: starter lesson seed failed: ${e instanceof Error ? e.message : String(e)}`);
    starterLesson = await readPublishedStarter(starterId, repoId, ctx);
  }

  return {
    status: 201,
    jsonBody: { repo: createdRepo, starterLesson, commitSources },
  };
}

app.http('addRepo', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'repos',
  handler: addRepo,
});
