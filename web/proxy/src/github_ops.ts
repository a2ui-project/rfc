/**
 * Copyright 2026 Google LLC
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import {
  classifyThreadTier,
  extractSuggestionBlock,
  formatAnchorFooter,
  normalizeThreadPath,
  parseAnchorFooter,
  type AnchorSelectorV1,
  type ApiErrorCode,
  type ArchivedDiscussionV1,
  type CompanionDocSummary,
  type DiffSide,
  type OpenRfcSummary,
  type RepoConfig,
  type ReviewCandidate,
  type ReviewCommentView,
  type ReviewRequestRecord,
  type ReviewThreadView,
  type RfcDocumentFile,
  type RfcIndexEntry,
  type RfcPrDetail,
} from '../../shared/types.js';

/** Extracts the `shepherd:` GitHub handle from YAML frontmatter, if present. */
export function extractFrontmatterShepherd(markdown: string): string | null {
  const fm = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fm) return null;
  const line = fm[1]!.match(/^\s*shepherd\s*:\s*['"]?@?([a-zA-Z0-9][a-zA-Z0-9-]*)['"]?\s*$/m);
  return line?.[1] ?? null;
}

export type FetchLike = typeof fetch;

function encodeGitHubContentPath(filePath: string): string {
  return filePath
    .replace(/^\/+/, '')
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function buildRfcPathRegex(rfcDir: string): RegExp {
  const cleanDir = rfcDir.replace(/^\/+|\/+$/g, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const prefix = cleanDir ? `${cleanDir}/` : '';
  return new RegExp(`^${prefix}(\\d{3}\\.\\d{4})-[a-z0-9-]+\\.md$`);
}

function isRfcDirMarkdown(filePath: string, rfcDir: string): boolean {
  if (!filePath.endsWith('.md')) return false;
  const cleanDir = rfcDir.replace(/^\/+|\/+$/g, '');
  if (cleanDir && !filePath.startsWith(`${cleanDir}/`)) return false;
  const rel = cleanDir ? filePath.slice(cleanDir.length + 1) : filePath;
  if (rel === 'TEMPLATE.md' || rel === 'INTRO.md') return false;
  return true;
}

function formatSlugTitle(filePath: string): string {
  const base = (filePath.split('/').pop() ?? filePath).replace(/\.md$/i, '');
  const stripped = base.replace(/^\d{3}\.\d{4}-/, '');
  return stripped
    .split(/[-_]+/)
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join(' ');
}

function extractDocumentTitle(markdown: string, filePath: string): string {
  const fmMatch = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (fmMatch) {
    const titleMatch = fmMatch[1]!.match(/^title:\s*(.+)$/m);
    if (titleMatch) {
      const cleaned = titleMatch[1]!.trim().replace(/^["']|["']$/g, '').trim();
      if (cleaned) return cleaned;
    }
  }
  const h1Match = markdown.match(/^#\s+(.+)$/m);
  if (h1Match) {
    const cleaned = h1Match[1]!.trim();
    if (cleaned) return cleaned;
  }
  return formatSlugTitle(filePath);
}

const LIST_RFC_TREE_QUERY = `
query($owner: String!, $name: String!, $expr: String!) {
  repository(owner: $owner, name: $name) {
    object(expression: $expr) {
      ... on Tree {
        entries {
          name
          type
        }
      }
    }
  }
}
`;

const LIST_OPEN_RFCS_QUERY = `
query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: 50, states: OPEN, orderBy: {field: UPDATED_AT, direction: DESC}) {
      nodes {
        number
        title
        url
        isDraft
        updatedAt
        author { login avatarUrl }
        files(first: 20) { nodes { path } }
        latestOpinionatedReviews(first: 100) { nodes { state } }
        reviewThreads(first: 100) {
          nodes {
            isResolved
            comments(first: 10) {
              nodes { authorAssociation author { login } }
            }
          }
        }
      }
    }
  }
}
`;

const GET_RFC_PR_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    viewerPermission
    pullRequest(number: $number) {
      id
      number
      title
      url
      state
      isDraft
      reviewDecision
      headRefName
      headRefOid
      baseRefOid
      isCrossRepository
      author { login avatarUrl }
      files(first: 50) { nodes { path changeType } }
      latestOpinionatedReviews(first: 100) {
        nodes {
          state
          submittedAt
          body
          commit { oid }
          author { login avatarUrl }
        }
      }
      reviewRequests(first: 50) {
        nodes {
          requestedReviewer {
            __typename
            ... on User { id login name avatarUrl }
            ... on Team { id slug name avatarUrl }
          }
        }
      }
      reviewThreads(first: 100) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          path
          line
          startLine
          diffSide
          isResolved
          isOutdated
          comments(first: 100) {
            nodes {
              id
              url
              body
              createdAt
              authorAssociation
              author { login avatarUrl }
              reactionGroups { content reactors { totalCount } }
            }
          }
        }
      }
      comments(first: 100) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          url
          body
          createdAt
          authorAssociation
          author { login avatarUrl }
          reactionGroups { content reactors { totalCount } }
        }
      }
    }
  }
}
`;

const GET_RFC_PR_THREADS_PAGE_QUERY = `
query($owner: String!, $name: String!, $number: Int!, $after: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          path
          line
          startLine
          diffSide
          isResolved
          isOutdated
          comments(first: 100) {
            nodes {
              id
              url
              body
              createdAt
              authorAssociation
              author { login avatarUrl }
              reactionGroups { content reactors { totalCount } }
            }
          }
        }
      }
    }
  }
}
`;

const GET_RFC_PR_COMMENTS_PAGE_QUERY = `
query($owner: String!, $name: String!, $number: Int!, $after: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      comments(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          url
          body
          createdAt
          authorAssociation
          author { login avatarUrl }
          reactionGroups { content reactors { totalCount } }
        }
      }
    }
  }
}
`;

const CREATE_INLINE_THREAD_MUTATION = `
mutation($pullRequestId: ID!, $commitOID: GitObjectID!, $threads: [DraftPullRequestReviewThread!]!) {
  addPullRequestReview(input: {
    pullRequestId: $pullRequestId,
    commitOID: $commitOID,
    event: COMMENT,
    threads: $threads
  }) {
    pullRequestReview {
      id
      comments(first: 1) {
        nodes { id url body createdAt authorAssociation author { login avatarUrl } }
      }
    }
  }
}
`;

const ADD_ANCHORED_COMMENT_MUTATION = `
mutation($subjectId: ID!, $body: String!) {
  addComment(input: { subjectId: $subjectId, body: $body }) {
    commentEdge {
      node { id url body createdAt authorAssociation author { login avatarUrl } }
    }
  }
}
`;

const REPLY_THREAD_MUTATION = `
mutation($pullRequestReviewThreadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: {
    pullRequestReviewThreadId: $pullRequestReviewThreadId,
    body: $body
  }) {
    comment { id url body createdAt authorAssociation author { login avatarUrl } }
  }
}
`;

const UPDATE_REVIEW_COMMENT_MUTATION = `
mutation($pullRequestReviewCommentId: ID!, $body: String!) {
  updatePullRequestReviewComment(input: {
    pullRequestReviewCommentId: $pullRequestReviewCommentId,
    body: $body
  }) {
    pullRequestReviewComment { id body }
  }
}
`;

const UPDATE_ISSUE_COMMENT_MUTATION = `
mutation($id: ID!, $body: String!) {
  updateIssueComment(input: { id: $id, body: $body }) {
    issueComment { id body }
  }
}
`;

const DELETE_REVIEW_COMMENT_MUTATION = `
mutation($id: ID!) {
  deletePullRequestReviewComment(input: { id: $id }) {
    pullRequestReviewComment { id }
  }
}
`;

const DELETE_ISSUE_COMMENT_MUTATION = `
mutation($id: ID!) {
  deleteIssueComment(input: { id: $id }) {
    clientMutationId
  }
}
`;

const RESOLVE_THREAD_MUTATION = `
mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread { id isResolved }
  }
}
`;

const UNRESOLVE_THREAD_MUTATION = `
mutation($threadId: ID!) {
  unresolveReviewThread(input: { threadId: $threadId }) {
    thread { id isResolved }
  }
}
`;

const SUBMIT_REVIEW_MUTATION = `
mutation($pullRequestId: ID!, $event: PullRequestReviewEvent!, $body: String) {
  addPullRequestReview(input: { pullRequestId: $pullRequestId, event: $event, body: $body }) {
    pullRequestReview { id state submittedAt author { login } }
  }
}
`;

const REQUEST_REVIEWS_MUTATION = `
mutation($pullRequestId: ID!, $userIds: [ID!], $teamIds: [ID!]) {
  requestReviews(input: {
    pullRequestId: $pullRequestId,
    userIds: $userIds,
    teamIds: $teamIds,
    union: true
  }) {
    pullRequest {
      id
      reviewRequests(first: 50) {
        nodes {
          requestedReviewer {
            ... on User { id login }
            ... on Team { id slug }
          }
        }
      }
    }
  }
}
`;

const MARK_READY_FOR_REVIEW_MUTATION = `
mutation($pullRequestId: ID!) {
  markPullRequestReadyForReview(input: { pullRequestId: $pullRequestId }) {
    pullRequest { id isDraft }
  }
}
`;

const LOOKUP_USER_ID_QUERY = `
query($login: String!) {
  user(login: $login) { id login }
}
`;

const CREATE_COMMIT_ON_BRANCH_MUTATION = `
mutation($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) {
    commit { oid url }
  }
}
`;

export interface GitHubGraphQLErrorItem {
  readonly type?: string;
  readonly path?: ReadonlyArray<string | number>;
  readonly message: string;
  readonly extensions?: {
    readonly saml_failure?: boolean;
    readonly [key: string]: unknown;
  };
}

export type ClassifiedGitHubError = Error & {
  status?: number;
  code?: ApiErrorCode;
  rateLimitReset?: string | null;
};

/**
 * Classifies structured GitHub GraphQL `payload.errors` entries into actionable HTTP status codes
 * and error codes (e.g. private repo access denied vs missing PR vs SAML SSO enforcement).
 */
export function classifyGitHubGraphQLErrors(
  errors: readonly GitHubGraphQLErrorItem[],
  rateLimitReset: string | null = null,
): ClassifiedGitHubError {
  const joined = errors.map((e) => e.message).join('; ');
  const makeError = (
    message: string,
    status: number,
    code?: ApiErrorCode,
  ): ClassifiedGitHubError => {
    const err = new Error(message) as ClassifiedGitHubError;
    err.status = status;
    if (code) err.code = code;
    if (rateLimitReset) err.rateLimitReset = rateLimitReset;
    return err;
  };

  for (const e of errors) {
    if (e.extensions?.saml_failure === true || /saml\s+enforcement|saml\s+sso/i.test(e.message)) {
      return makeError(
        `Organization SAML SSO authorization is required: ${e.message}`,
        403,
        'SAML_SSO_REQUIRED',
      );
    }
  }

  for (const e of errors) {
    if (e.type === 'RATE_LIMITED' || /api rate limit exceeded/i.test(e.message)) {
      return makeError(e.message, 429, 'RATE_LIMITED');
    }
  }

  for (const e of errors) {
    const isRepoRootNotFound =
      e.type === 'NOT_FOUND' &&
      ((Array.isArray(e.path) && e.path.length === 1 && e.path[0] === 'repository') ||
        /Could not resolve to a Repository/i.test(e.message));
    if (isRepoRootNotFound) {
      return makeError(e.message, 403, 'REPO_ACCESS_DENIED');
    }
  }

  for (const e of errors) {
    const isPrNotFound =
      e.type === 'NOT_FOUND' &&
      ((Array.isArray(e.path) && e.path[0] === 'repository' && e.path[1] === 'pullRequest') ||
        /Could not resolve to a PullRequest/i.test(e.message));
    if (isPrNotFound) {
      return makeError(e.message, 404, 'PR_NOT_FOUND');
    }
  }

  for (const e of errors) {
    if (e.type === 'FORBIDDEN' || e.type === 'INSUFFICIENT_SCOPES') {
      return makeError(e.message, 403, 'FORBIDDEN');
    }
  }

  return makeError(`GitHub GraphQL error: ${joined}`, 502);
}

/** Executes a persisted GitHub GraphQL operation with a bearer token. */
export async function runGitHubGraphQL<T>(
  fetchFn: FetchLike,
  token: string,
  query: string,
  variables: Record<string, unknown>,
): Promise<T> {
  const resp = await fetchFn('https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'a2ui-rfc-reviewer',
    },
    body: JSON.stringify({ query, variables }),
  });
  const rateLimitReset = resp.headers.get('x-ratelimit-reset');
  if (!resp.ok) {
    const isRateLimited =
      resp.status === 429 ||
      (resp.status === 403 && resp.headers.get('x-ratelimit-remaining') === '0');
    const err = new Error(
      isRateLimited ? 'GitHub API rate limit exceeded' : `GitHub GraphQL HTTP ${resp.status}`,
    ) as ClassifiedGitHubError;
    err.status = isRateLimited ? 429 : resp.status;
    if (isRateLimited) {
      err.code = 'RATE_LIMITED';
    } else if (resp.status === 401) {
      err.code = 'AUTH_REQUIRED';
    } else if (resp.status === 403) {
      err.code = 'FORBIDDEN';
    }
    err.rateLimitReset = rateLimitReset;
    throw err;
  }
  const payload = (await resp.json()) as {
    data?: T;
    errors?: GitHubGraphQLErrorItem[];
  };
  if (payload.errors?.length) {
    throw classifyGitHubGraphQLErrors(payload.errors, rateLimitReset);
  }
  if (!payload.data) {
    throw new Error('GitHub GraphQL returned empty data');
  }
  return payload.data;
}

/** Lists open RFC pull requests for an allowlisted repository. */
export async function listOpenRfcs(
  fetchFn: FetchLike,
  token: string,
  repo: RepoConfig,
  extraReviewers: ReadonlySet<string> = new Set(),
): Promise<OpenRfcSummary[]> {
  const rfcPathRe = buildRfcPathRegex(repo.rfcDir);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data = await runGitHubGraphQL<any>(fetchFn, token, LIST_OPEN_RFCS_QUERY, {
    owner: repo.owner,
    name: repo.name,
  });
  const nodes = data.repository?.pullRequests?.nodes ?? [];
  const summaries: OpenRfcSummary[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const pr of nodes as any[]) {
    const rfcFile = (pr.files?.nodes ?? [])
      .map((f: { path: string }) => f.path)
      .find((p: string) => rfcPathRe.test(p));
    if (!rfcFile) continue;
    const idMatch = rfcFile.match(rfcPathRe);
    let openMemberThreadCount = 0;
    let openCommunityThreadCount = 0;
    for (const t of pr.reviewThreads?.nodes ?? []) {
      if (t.isResolved) continue;
      const root = t.comments?.nodes?.[0];
      if (!root) continue;
      const { tier } = classifyThreadTier(
        root.authorAssociation ?? 'NONE',
        root.author?.login ?? 'ghost',
        extraReviewers,
        false,
      );
      if (tier === 'member') openMemberThreadCount++;
      else openCommunityThreadCount++;
    }
    summaries.push({
      number: pr.number,
      title: pr.title,
      url: pr.url,
      isDraft: Boolean(pr.isDraft),
      authorLogin: pr.author?.login ?? 'ghost',
      authorAvatarUrl: pr.author?.avatarUrl ?? '',
      updatedAt: pr.updatedAt,
      rfcPath: rfcFile,
      rfcId: idMatch?.[1] ?? null,
      approvalCount: Array.isArray(pr.latestOpinionatedReviews?.nodes)
        ? (pr.latestOpinionatedReviews.nodes as Array<{ state: string }>).filter(
            (r) => r.state === 'APPROVED',
          ).length
        : (pr.reviews?.totalCount ?? 0),
      openMemberThreadCount,
      openCommunityThreadCount,
    });
  }
  return summaries;
}

/**
 * Lists merged RFCs from `repo.indexPath` if configured and present, falling back to a single
 * GraphQL `HEAD:<rfcDir>` tree query for repos (like `flutter/rfc`) without an index Action.
 */
export async function listMergedRfcs(
  fetchFn: FetchLike,
  token: string,
  repo: RepoConfig,
): Promise<RfcIndexEntry[]> {
  if (repo.indexPath) {
    const resp = await fetchFn(
      `https://api.github.com/repos/${repo.owner}/${repo.name}/contents/${encodeGitHubContentPath(repo.indexPath)}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github.raw+json',
          'User-Agent': 'a2ui-rfc-reviewer',
        },
      },
    );
    if (resp.ok) {
      const parsed = (await resp.json()) as { rfcs?: RfcIndexEntry[] };
      if (Array.isArray(parsed.rfcs)) {
        return parsed.rfcs;
      }
    }
  }

  const cleanDir = repo.rfcDir.replace(/^\/+|\/+$/g, '');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data = await runGitHubGraphQL<any>(fetchFn, token, LIST_RFC_TREE_QUERY, {
    owner: repo.owner,
    name: repo.name,
    expr: `HEAD:${cleanDir}`,
  });
  const entries = (data.repository?.object?.entries ?? []) as Array<{ name: string; type: string }>;
  const fileRe = /^(\d{3})\.(\d{4})-([a-z0-9-]+)\.md$/;
  return entries
    .filter((e) => e.type === 'blob' && fileRe.test(e.name) && !e.name.includes('.0000-'))
    .map((e): RfcIndexEntry => {
      const m = e.name.match(fileRe)!;
      const subsystem = m[1]!;
      const seq = m[2]!;
      const slug = m[3]!;
      const id = `${subsystem}.${seq}`;
      const title = slug
        .split('-')
        .map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : ''))
        .join(' ');
      return {
        id,
        subsystem,
        slug,
        path: cleanDir ? `${cleanDir}/${e.name}` : e.name,
        title,
        status: 'accepted',
        authors: [],
        shepherd: '',
        created: '',
        tags: [],
        trackingIssue: '',
        archivePath: null,
        archivedThreadCount: 0,
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** Fetches the optional repository intro Markdown (`repo.introPath` or `<rfcDir>/INTRO.md`), returning null on 404. */
export async function getRepoIntro(
  fetchFn: FetchLike,
  token: string,
  repo: RepoConfig,
): Promise<{ markdown: string | null }> {
  if (repo.introPath === null) {
    return { markdown: null };
  }
  const cleanDir = repo.rfcDir.replace(/^\/+|\/+$/g, '');
  const targetPath =
    repo.introPath && repo.introPath.trim()
      ? repo.introPath.trim().replace(/^\/+/, '')
      : cleanDir
        ? `${cleanDir}/INTRO.md`
        : 'INTRO.md';
  const resp = await fetchFn(
    `https://api.github.com/repos/${repo.owner}/${repo.name}/contents/${encodeGitHubContentPath(targetPath)}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github.raw+json',
        'User-Agent': 'a2ui-rfc-reviewer',
      },
    },
  );
  if (!resp.ok) {
    return { markdown: null };
  }
  const text = (await resp.text()).trim();
  return { markdown: text || null };
}

/** Fetches a merged RFC's Markdown, optional `.comments.json` archive, and companion docs. */
export async function getMergedRfc(
  fetchFn: FetchLike,
  token: string,
  repo: RepoConfig,
  rfcPath: string,
): Promise<{
  path: string;
  markdown: string;
  archive: ArchivedDiscussionV1 | null;
  companions: CompanionDocSummary[];
}> {
  const archivePath = rfcPath.replace(/\.md$/, '.comments.json');
  const [mdResp, archResp] = await Promise.all([
    fetchFn(
      `https://api.github.com/repos/${repo.owner}/${repo.name}/contents/${encodeGitHubContentPath(rfcPath)}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github.raw+json',
          'User-Agent': 'a2ui-rfc-reviewer',
        },
      },
    ),
    fetchFn(
      `https://api.github.com/repos/${repo.owner}/${repo.name}/contents/${encodeGitHubContentPath(archivePath)}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github.raw+json',
          'User-Agent': 'a2ui-rfc-reviewer',
        },
      },
    ),
  ]);
  if (!mdResp.ok) {
    const err = new Error(`Merged RFC not found: ${rfcPath}`) as Error & { status?: number };
    err.status = mdResp.status;
    throw err;
  }
  const markdown = await mdResp.text();
  let archive: ArchivedDiscussionV1 | null = null;
  if (archResp.ok) {
    try {
      archive = (await archResp.json()) as ArchivedDiscussionV1;
    } catch {
      archive = null;
    }
  }

  // Best-effort discovery of companion Markdown files under `<rfcDir>/<AAA.NNNN>/`.
  const companions: CompanionDocSummary[] = [];
  const cleanDir = repo.rfcDir.replace(/^\/+|\/+$/g, '');
  const rel = cleanDir && rfcPath.startsWith(`${cleanDir}/`) ? rfcPath.slice(cleanDir.length + 1) : rfcPath;
  const primaryMatch = rel.match(/^(\d{3}\.\d{4})-[a-z0-9-]+\.md$/);
  const subMatch = rel.match(/^(\d{3}\.\d{4})\/.+\.md$/);
  const rfcId = primaryMatch?.[1] ?? subMatch?.[1] ?? null;

  if (rfcId) {
    try {
      const subDirExpr = cleanDir ? `HEAD:${cleanDir}/${rfcId}` : `HEAD:${rfcId}`;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const subTree = await runGitHubGraphQL<any>(fetchFn, token, LIST_RFC_TREE_QUERY, {
        owner: repo.owner,
        name: repo.name,
        expr: subDirExpr,
      });
      const subEntries = ((subTree.repository?.object?.entries ?? []) as Array<{ name: string; type: string }>)
        .filter((e) => e.type === 'blob' && e.name.endsWith('.md'))
        .sort((a, b) => a.name.localeCompare(b.name));

      if (subEntries.length > 0) {
        let primaryPath: string | null = primaryMatch ? rfcPath : null;
        if (!primaryPath) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const rootTree = await runGitHubGraphQL<any>(fetchFn, token, LIST_RFC_TREE_QUERY, {
            owner: repo.owner,
            name: repo.name,
            expr: `HEAD:${cleanDir}`,
          });
          const rootEntries = (rootTree.repository?.object?.entries ?? []) as Array<{ name: string; type: string }>;
          const foundPrimary = rootEntries.find(
            (e) => e.type === 'blob' && e.name.startsWith(`${rfcId}-`) && e.name.endsWith('.md'),
          );
          if (foundPrimary) {
            primaryPath = cleanDir ? `${cleanDir}/${foundPrimary.name}` : foundPrimary.name;
          }
        }
        if (primaryPath) {
          companions.push({
            path: primaryPath,
            title: primaryPath === rfcPath ? extractDocumentTitle(markdown, primaryPath) : formatSlugTitle(primaryPath),
            isPrimary: true,
          });
        }
        for (const entry of subEntries) {
          const fullPath = cleanDir ? `${cleanDir}/${rfcId}/${entry.name}` : `${rfcId}/${entry.name}`;
          companions.push({
            path: fullPath,
            title: fullPath === rfcPath ? extractDocumentTitle(markdown, fullPath) : formatSlugTitle(fullPath),
            isPrimary: false,
          });
        }
      }
    } catch {
      // Non-fatal if companion folder does not exist.
    }
  }

  return { path: rfcPath, markdown, archive, companions };
}

/** Fetches a single RFC PR, its head Markdown content, diff patch, and normalized threads. */
export async function getRfcPr(
  fetchFn: FetchLike,
  token: string,
  repo: RepoConfig,
  prNumber: number,
  extraReviewers: ReadonlySet<string> = new Set(),
  viewerLogin: string | null = null,
): Promise<RfcPrDetail> {
  const rfcPathRe = buildRfcPathRegex(repo.rfcDir);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data = await runGitHubGraphQL<any>(fetchFn, token, GET_RFC_PR_QUERY, {
    owner: repo.owner,
    name: repo.name,
    number: prNumber,
  });
  const pr = data.repository?.pullRequest;
  if (!pr) {
    const err = new Error(`PR #${prNumber} not found`) as Error & { status?: number };
    err.status = 404;
    throw err;
  }

  const fileNodes: Array<{ path: string; changeType?: string }> = pr.files?.nodes ?? [];
  const changeTypeByPath = new Map<string, string>(
    fileNodes.map((f) => [f.path, String(f.changeType ?? '')]),
  );
  const rawPaths: string[] = fileNodes.map((f) => f.path);
  const docPaths = rawPaths
    .filter((p) => isRfcDirMarkdown(p, repo.rfcDir))
    .sort((a, b) => {
      const aPrimary = rfcPathRe.test(a) ? 0 : 1;
      const bPrimary = rfcPathRe.test(b) ? 0 : 1;
      if (aPrimary !== bPrimary) return aPrimary - bPrimary;
      return a.localeCompare(b);
    });
  const rfcPath = docPaths[0] ?? '';
  if (!rfcPath) {
    const err = new Error(`PR #${prNumber} does not modify an RFC file under ${repo.rfcDir || 'repository root'}`) as Error & {
      status?: number;
    };
    err.status = 404;
    throw err;
  }

  const [fileResps, filesListResp] = await Promise.all([
    Promise.all(
      docPaths.map((p) => {
        if (changeTypeByPath.get(p) === 'DELETED') {
          return Promise.resolve(null);
        }
        return fetchFn(
          `https://api.github.com/repos/${repo.owner}/${repo.name}/contents/${encodeGitHubContentPath(p)}?ref=${encodeURIComponent(pr.headRefOid)}`,
          {
            headers: {
              Authorization: `Bearer ${token}`,
              Accept: 'application/vnd.github.raw+json',
              'User-Agent': 'a2ui-rfc-reviewer',
            },
          },
        );
      }),
    ),
    fetchFn(
      `https://api.github.com/repos/${repo.owner}/${repo.name}/pulls/${prNumber}/files?per_page=100`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'a2ui-rfc-reviewer',
        },
      },
    ),
  ]);

  const filesJson = filesListResp.ok
    ? ((await filesListResp.json()) as Array<{
        filename: string;
        status?: string;
        previous_filename?: string;
        patch?: string;
      }>)
    : [];
  const fileMetaByPath = new Map(filesJson.map((f) => [f.filename, f]));
  const primaryMeta = fileMetaByPath.get(rfcPath);
  const primaryIsRemoved =
    changeTypeByPath.get(rfcPath) === 'DELETED' || primaryMeta?.status === 'removed';
  const primaryResp = fileResps[0] ?? null;
  if (!primaryIsRemoved && (!primaryResp || !primaryResp.ok)) {
    const status = primaryResp?.status ?? 404;
    const err = new Error(`Failed to fetch RFC content: HTTP ${status}`) as Error & {
      status?: number;
      rateLimitReset?: string | null;
    };
    err.status = status;
    err.rateLimitReset = primaryResp?.headers.get('x-ratelimit-reset') ?? null;
    throw err;
  }

  const baseRefOid = typeof pr.baseRefOid === 'string' && pr.baseRefOid ? pr.baseRefOid : null;

  const baseResps = await Promise.all(
    docPaths.map((p) => {
      const meta = fileMetaByPath.get(p);
      const isRemoved = meta?.status === 'removed' || changeTypeByPath.get(p) === 'DELETED';
      const needsBase =
        isRemoved || meta?.status === 'modified' || meta?.status === 'renamed';
      if (!baseRefOid || !needsBase) return Promise.resolve(null);
      const basePath = meta?.previous_filename || p;
      return fetchFn(
        `https://api.github.com/repos/${repo.owner}/${repo.name}/contents/${encodeGitHubContentPath(basePath)}?ref=${encodeURIComponent(baseRefOid)}`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github.raw+json',
            'User-Agent': 'a2ui-rfc-reviewer',
          },
        },
      ).catch(() => null);
    }),
  );

  const normalizeStatus = (
    restStatus: string | undefined,
    gqlChangeType: string | undefined,
  ): RfcDocumentFile['status'] => {
    if (restStatus === 'removed' || gqlChangeType === 'DELETED') return 'removed';
    if (restStatus === 'renamed' || gqlChangeType === 'RENAMED') return 'renamed';
    if (restStatus === 'added' || gqlChangeType === 'ADDED') return 'added';
    return 'modified';
  };

  const files: RfcDocumentFile[] = [];
  for (let i = 0; i < docPaths.length; i++) {
    const p = docPaths[i]!;
    const meta = fileMetaByPath.get(p);
    const status = normalizeStatus(meta?.status, changeTypeByPath.get(p));
    const baseResp = baseResps[i];
    const docBaseMarkdown = baseResp && baseResp.ok ? await baseResp.text() : null;
    if (status === 'removed') {
      if (docBaseMarkdown === null) continue;
      files.push({
        path: p,
        previousPath: meta?.previous_filename ?? null,
        status: 'removed',
        title: extractDocumentTitle(docBaseMarkdown, p),
        isPrimary: rfcPathRe.test(p),
        markdown: '',
        baseMarkdown: docBaseMarkdown,
        patch: meta?.patch ?? '',
      });
      continue;
    }
    const resp = fileResps[i];
    if (!resp || !resp.ok) continue;
    const docMarkdown = await resp.text();
    files.push({
      path: p,
      previousPath: meta?.previous_filename ?? null,
      status,
      title: extractDocumentTitle(docMarkdown, p),
      isPrimary: rfcPathRe.test(p),
      markdown: docMarkdown,
      baseMarkdown: docBaseMarkdown,
      patch: meta?.patch ?? '',
    });
  }
  if (files.length === 0) {
    const err = new Error(`Failed to fetch RFC content for PR #${prNumber}`) as Error & {
      status?: number;
    };
    err.status = 404;
    throw err;
  }
  const effectiveRfcPath = files[0]!.path;
  const markdown = files[0]!.markdown;
  const baseMarkdown = files[0]!.baseMarkdown ?? null;
  const patch = files[0]!.patch;
  const docPathSet = new Set<string>(files.map((f) => f.path));
  const renamedPathMap = new Map<string, string>();
  for (const f of files) {
    if (f.previousPath) {
      renamedPathMap.set(f.previousPath, f.path);
    }
  }

  // Paginate remaining reviewThreads and issue comments if PR exceeds 100 items.
  let threadsPage = pr.reviewThreads?.pageInfo;
  while (threadsPage?.hasNextPage && threadsPage.endCursor) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const next = await runGitHubGraphQL<any>(fetchFn, token, GET_RFC_PR_THREADS_PAGE_QUERY, {
      owner: repo.owner,
      name: repo.name,
      number: prNumber,
      after: threadsPage.endCursor,
    });
    const conn = next.repository?.pullRequest?.reviewThreads;
    if (!conn?.nodes?.length) break;
    pr.reviewThreads.nodes.push(...conn.nodes);
    threadsPage = conn.pageInfo;
  }
  let commentsPage = pr.comments?.pageInfo;
  while (commentsPage?.hasNextPage && commentsPage.endCursor) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const next = await runGitHubGraphQL<any>(fetchFn, token, GET_RFC_PR_COMMENTS_PAGE_QUERY, {
      owner: repo.owner,
      name: repo.name,
      number: prNumber,
      after: commentsPage.endCursor,
    });
    const conn = next.repository?.pullRequest?.comments;
    if (!conn?.nodes?.length) break;
    pr.comments.nodes.push(...conn.nodes);
    commentsPage = conn.pageInfo;
  }

  const threads: ReviewThreadView[] = [];

  for (const rawThread of pr.reviewThreads?.nodes ?? []) {
    const normalizedPath = docPathSet.has(rawThread.path)
      ? rawThread.path
      : normalizeThreadPath(rawThread.path, effectiveRfcPath, repo.rfcDir, renamedPathMap);
    if (!docPathSet.has(normalizedPath)) continue;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const parsedComments = (rawThread.comments?.nodes ?? []).map((c: any) => {
      const { bodyMarkdown, anchor } = parseAnchorFooter(c.body ?? '');
      const view: ReviewCommentView = {
        id: c.id,
        url: c.url,
        authorLogin: c.author?.login ?? 'ghost',
        authorAvatarUrl: c.author?.avatarUrl ?? '',
        authorAssociation: c.authorAssociation ?? 'NONE',
        bodyMarkdown,
        createdAt: c.createdAt,
        reactions: (c.reactionGroups ?? [])
          .filter((g: { reactors?: { totalCount?: number } }) => (g.reactors?.totalCount ?? 0) > 0)
          .map((g: { content: string; reactors: { totalCount: number } }) => ({
            content: g.content,
            count: g.reactors.totalCount,
          })),
      };
      return { view, anchor };
    });

    if (parsedComments.length === 0) continue;
    const root = parsedComments[0]!;
    const hasMemberReply = parsedComments
      .slice(1)
      .some(
        (item: { view: ReviewCommentView }) =>
          classifyThreadTier(
            item.view.authorAssociation,
            item.view.authorLogin,
            extraReviewers,
            false,
          ).tier === 'member',
      );
    const { tier, promotedByMemberReply } = classifyThreadTier(
      root.view.authorAssociation,
      root.view.authorLogin,
      extraReviewers,
      hasMemberReply,
    );

    threads.push({
      id: rawThread.id,
      source: 'review_thread',
      path: normalizedPath,
      ...(rawThread.path !== normalizedPath ? { originalPath: rawThread.path } : {}),
      startLine: rawThread.startLine ?? rawThread.line ?? null,
      endLine: rawThread.line ?? null,
      side: rawThread.diffSide === 'LEFT' ? 'LEFT' : 'RIGHT',
      isResolved: Boolean(rawThread.isResolved),
      isOutdated: Boolean(rawThread.isOutdated),
      tier,
      promotedByMemberReply,
      anchor: root.anchor,
      comments: parsedComments.map((p: { view: ReviewCommentView }) => p.view),
    });
  }

  for (const rawIssueComment of pr.comments?.nodes ?? []) {
    const { bodyMarkdown, anchor } = parseAnchorFooter(rawIssueComment.body ?? '');
    if (!anchor) continue;
    const rawAnchorPath = anchor.path ?? effectiveRfcPath;
    const normalizedPath = docPathSet.has(rawAnchorPath)
      ? rawAnchorPath
      : normalizeThreadPath(rawAnchorPath, effectiveRfcPath, repo.rfcDir, renamedPathMap);
    if (!docPathSet.has(normalizedPath)) continue;
    const login = rawIssueComment.author?.login ?? 'ghost';
    const assoc = rawIssueComment.authorAssociation ?? 'NONE';
    const { tier } = classifyThreadTier(assoc, login, extraReviewers, false);

    threads.push({
      id: rawIssueComment.id,
      source: 'issue_comment',
      path: normalizedPath,
      ...(anchor.path && anchor.path !== normalizedPath ? { originalPath: anchor.path } : {}),
      startLine: anchor.line ?? null,
      endLine: anchor.line ?? null,
      isResolved: false,
      isOutdated: false,
      tier,
      promotedByMemberReply: false,
      anchor,
      comments: [
        {
          id: rawIssueComment.id,
          url: rawIssueComment.url,
          authorLogin: login,
          authorAvatarUrl: rawIssueComment.author?.avatarUrl ?? '',
          authorAssociation: assoc,
          bodyMarkdown,
          createdAt: rawIssueComment.createdAt,
          reactions: (rawIssueComment.reactionGroups ?? [])
            .filter((g: { reactors?: { totalCount?: number } }) => (g.reactors?.totalCount ?? 0) > 0)
            .map((g: { content: string; reactors: { totalCount: number } }) => ({
              content: g.content,
              count: g.reactors.totalCount,
            })),
        },
      ],
    });
  }

  const viewerPermission: string = data.repository?.viewerPermission ?? 'NONE';
  const canWriteRepo =
    viewerPermission === 'ADMIN' ||
    viewerPermission === 'MAINTAIN' ||
    viewerPermission === 'WRITE';
  const canTriageRepo = canWriteRepo || viewerPermission === 'TRIAGE';
  const authorLogin: string = pr.author?.login ?? 'ghost';
  const isViewerAuthor = Boolean(viewerLogin && viewerLogin.toLowerCase() === authorLogin.toLowerCase());
  const isExtraReviewer = Boolean(viewerLogin && extraReviewers.has(viewerLogin));

  const approvals = (pr.latestOpinionatedReviews?.nodes ?? [])
    .filter((r: { state: string; author?: { login?: string } }) => r.author?.login)
    .map(
      (r: {
        state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED';
        submittedAt: string;
        body?: string;
        commit?: { oid?: string | null } | null;
        author: { login: string; avatarUrl?: string };
      }) => ({
        login: r.author.login,
        submittedAt: r.submittedAt,
        state: r.state,
        commitOid: r.commit?.oid ?? null,
        avatarUrl: r.author.avatarUrl ?? '',
        ...(r.body ? { body: r.body } : {}),
      }),
    );

  const reviewRequests: ReviewRequestRecord[] = [];
  for (const node of pr.reviewRequests?.nodes ?? []) {
    const rev = node?.requestedReviewer;
    if (!rev?.id) continue;
    if (rev.__typename === 'Team' && rev.slug) {
      reviewRequests.push({
        kind: 'team',
        id: rev.id,
        login: rev.slug,
        ...(rev.name ? { name: rev.name } : {}),
        ...(rev.avatarUrl ? { avatarUrl: rev.avatarUrl } : {}),
      });
    } else if (rev.login) {
      reviewRequests.push({
        kind: 'user',
        id: rev.id,
        login: rev.login,
        ...(rev.name ? { name: rev.name } : {}),
        ...(rev.avatarUrl ? { avatarUrl: rev.avatarUrl } : {}),
      });
    }
  }

  return {
    number: pr.number,
    id: pr.id,
    title: pr.title,
    url: pr.url,
    state: pr.state,
    isDraft: Boolean(pr.isDraft),
    authorLogin,
    authorAvatarUrl: pr.author?.avatarUrl ?? '',
    headRefName: pr.headRefName,
    headRefOid: pr.headRefOid,
    isCrossRepository: Boolean(pr.isCrossRepository),
    rfcPath: effectiveRfcPath,
    markdown,
    baseMarkdown,
    patch,
    files,
    approvals,
    reviewRequests,
    reviewDecision: pr.reviewDecision ?? null,
    shepherd: extractFrontmatterShepherd(markdown),
    viewerCanApprove: Boolean(viewerLogin && !isViewerAuthor && (canWriteRepo || isExtraReviewer)),
    viewerCanRequestReviews: Boolean(viewerLogin && (isViewerAuthor || canTriageRepo)),
    viewerCanMarkReady: Boolean(viewerLogin && pr.isDraft && (isViewerAuthor || canWriteRepo)),
    threads,
  };
}

/** Posts an inline review thread in a single atomic `addPullRequestReview` mutation. */
export async function createInlineThread(
  fetchFn: FetchLike,
  token: string,
  input: {
    pullRequestId: string;
    commitOID: string;
    path: string;
    startLine: number;
    endLine: number;
    side?: DiffSide;
    bodyMarkdown: string;
    anchor: AnchorSelectorV1;
  },
): Promise<unknown> {
  const side: DiffSide = input.side === 'LEFT' ? 'LEFT' : 'RIGHT';
  const fullBody = `${input.bodyMarkdown.trimEnd()}\n\n${formatAnchorFooter(input.anchor)}`;
  const thread: Record<string, unknown> = {
    path: input.path,
    line: input.endLine,
    side,
    body: fullBody,
  };
  if (input.startLine < input.endLine) {
    thread.startLine = input.startLine;
    thread.startSide = side;
  }
  return runGitHubGraphQL(fetchFn, token, CREATE_INLINE_THREAD_MUTATION, {
    pullRequestId: input.pullRequestId,
    commitOID: input.commitOID,
    threads: [thread],
  });
}

/** Fallback for unchanged lines on edit PRs: posts a PR issue comment with `path` & `line` anchor. */
export async function createAnchoredComment(
  fetchFn: FetchLike,
  token: string,
  input: {
    pullRequestId: string;
    path: string;
    line: number;
    bodyMarkdown: string;
    anchor: AnchorSelectorV1;
  },
): Promise<unknown> {
  const fullBody = `${input.bodyMarkdown.trimEnd()}\n\n${formatAnchorFooter({
    ...input.anchor,
    path: input.path,
    line: input.line,
  })}`;
  return runGitHubGraphQL(fetchFn, token, ADD_ANCHORED_COMMENT_MUTATION, {
    subjectId: input.pullRequestId,
    body: fullBody,
  });
}

export async function replyToThread(
  fetchFn: FetchLike,
  token: string,
  threadId: string,
  bodyMarkdown: string,
): Promise<unknown> {
  return runGitHubGraphQL(fetchFn, token, REPLY_THREAD_MUTATION, {
    pullRequestReviewThreadId: threadId,
    body: bodyMarkdown,
  });
}

export async function editComment(
  fetchFn: FetchLike,
  token: string,
  input: {
    source: 'review_thread' | 'issue_comment';
    commentId: string;
    bodyMarkdown: string;
    anchor?: AnchorSelectorV1 | null;
  },
): Promise<unknown> {
  const fullBody = input.anchor
    ? `${input.bodyMarkdown.trimEnd()}\n\n${formatAnchorFooter(input.anchor)}`
    : input.bodyMarkdown.trimEnd();
  if (input.source === 'issue_comment') {
    return runGitHubGraphQL(fetchFn, token, UPDATE_ISSUE_COMMENT_MUTATION, {
      id: input.commentId,
      body: fullBody,
    });
  }
  return runGitHubGraphQL(fetchFn, token, UPDATE_REVIEW_COMMENT_MUTATION, {
    pullRequestReviewCommentId: input.commentId,
    body: fullBody,
  });
}

export async function deleteComment(
  fetchFn: FetchLike,
  token: string,
  input: {
    source: 'review_thread' | 'issue_comment';
    commentId: string;
  },
): Promise<unknown> {
  return runGitHubGraphQL(
    fetchFn,
    token,
    input.source === 'issue_comment'
      ? DELETE_ISSUE_COMMENT_MUTATION
      : DELETE_REVIEW_COMMENT_MUTATION,
    { id: input.commentId },
  );
}

export async function setThreadResolved(
  fetchFn: FetchLike,
  token: string,
  threadId: string,
  resolved: boolean,
): Promise<unknown> {
  return runGitHubGraphQL(
    fetchFn,
    token,
    resolved ? RESOLVE_THREAD_MUTATION : UNRESOLVE_THREAD_MUTATION,
    { threadId },
  );
}

export async function submitPrReview(
  fetchFn: FetchLike,
  token: string,
  input: { pullRequestId: string; event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'; body?: string },
): Promise<unknown> {
  return runGitHubGraphQL(fetchFn, token, SUBMIT_REVIEW_MUTATION, input);
}

/** Lists repository collaborators eligible for GitHub PR review requests. */
export async function listReviewCandidates(
  fetchFn: FetchLike,
  token: string,
  repo: RepoConfig,
): Promise<ReviewCandidate[]> {
  const resp = await fetchFn(
    `https://api.github.com/repos/${repo.owner}/${repo.name}/collaborators?affiliation=all&per_page=100`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'a2ui-rfc-reviewer',
      },
    },
  );
  if (!resp.ok) {
    return [];
  }
  const users = (await resp.json()) as Array<{
    node_id: string;
    login: string;
    avatar_url?: string;
  }>;
  return users
    .filter((u) => u.node_id && u.login)
    .map((u): ReviewCandidate => ({
      kind: 'user',
      id: u.node_id,
      login: u.login,
      ...(u.avatar_url ? { avatarUrl: u.avatar_url } : {}),
    }))
    .sort((a, b) => a.login.localeCompare(b.login));
}

/** Requests PR reviews from one or more GitHub users (by node ID or login) or teams. */
export async function requestPrReviews(
  fetchFn: FetchLike,
  token: string,
  input: {
    pullRequestId: string;
    userIds?: string[];
    teamIds?: string[];
    logins?: string[];
  },
): Promise<unknown> {
  const userIds = new Set<string>(input.userIds ?? []);
  for (const rawLogin of input.logins ?? []) {
    const clean = rawLogin.trim().replace(/^@/, '');
    if (!clean) continue;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const userData = await runGitHubGraphQL<any>(fetchFn, token, LOOKUP_USER_ID_QUERY, {
      login: clean,
    });
    const uid = userData.user?.id;
    if (!uid) {
      const err = new Error(`GitHub user @${clean} not found`) as Error & { status?: number };
      err.status = 404;
      throw err;
    }
    userIds.add(uid);
  }
  if (userIds.size === 0 && !(input.teamIds && input.teamIds.length > 0)) {
    const err = new Error('Select at least one reviewer') as Error & { status?: number };
    err.status = 400;
    throw err;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = await runGitHubGraphQL<any>(fetchFn, token, REQUEST_REVIEWS_MUTATION, {
      pullRequestId: input.pullRequestId,
      userIds: Array.from(userIds),
      teamIds: input.teamIds ?? [],
    });
    const activeIds = new Set<string>(
      (res.requestReviews?.pullRequest?.reviewRequests?.nodes ?? [])
        .map((n: { requestedReviewer?: { id?: string } }) => n?.requestedReviewer?.id)
        .filter(Boolean),
    );
    const missingIds = Array.from(userIds).filter((id) => !activeIds.has(id));
    if (missingIds.length > 0) {
      const err = new Error(
        'GitHub only allows review requests for repository collaborators or org members (and not the PR author).',
      ) as Error & { status?: number };
      err.status = 422;
      throw err;
    }
    return res;
  } catch (err) {
    const msg = (err as Error).message ?? '';
    if (/not a collaborator|could not resolve|cannot be requested/i.test(msg)) {
      const friendly = new Error(
        'GitHub only allows review requests for repository collaborators or org members.',
      ) as Error & { status?: number };
      friendly.status = 422;
      throw friendly;
    }
    throw err;
  }
}

/** Marks a draft PR as ready for review. */
export async function markPrReadyForReview(
  fetchFn: FetchLike,
  token: string,
  pullRequestId: string,
): Promise<unknown> {
  return runGitHubGraphQL(fetchFn, token, MARK_READY_FOR_REVIEW_MUTATION, { pullRequestId });
}

/**
 * Formats a `Co-authored-by:` commit trailer, falling back to GitHub's noreply address
 * when the suggester's email is private/null.
 */
export function formatCoAuthorTrailer(suggester: {
  login: string;
  name?: string | null;
  email?: string | null;
  databaseId?: number | null;
}): string {
  const displayName = suggester.name?.trim() || suggester.login;
  const email =
    suggester.email?.trim() ||
    (suggester.databaseId
      ? `${suggester.databaseId}+${suggester.login}@users.noreply.github.com`
      : `${suggester.login}@users.noreply.github.com`);
  return `Co-authored-by: ${displayName} <${email}>`;
}

/**
 * Splices a suggestion replacement into `originalContent` after verifying that the target
 * 1-based line range still matches `expectedOriginalSlice`. Throws on mismatch to prevent corruption.
 */
export function spliceSuggestionLines(
  originalContent: string,
  startLine: number,
  endLine: number,
  expectedOriginalSlice: string,
  replacementSlice: string,
): string {
  const lines = originalContent.split('\n');
  if (
    !Number.isInteger(startLine) ||
    !Number.isInteger(endLine) ||
    startLine < 1 ||
    endLine < startLine ||
    endLine > lines.length
  ) {
    const err = new Error(`Line range ${startLine}..${endLine} out of bounds`) as Error & {
      status?: number;
    };
    err.status = 409;
    throw err;
  }
  const actualSlice = lines.slice(startLine - 1, endLine).join('\n');
  if (actualSlice !== expectedOriginalSlice) {
    const err = new Error(
      'Target lines changed since the suggestion was authored; refresh the PR before applying.',
    ) as Error & { status?: number };
    err.status = 409;
    throw err;
  }
  const replacementLines = replacementSlice === '' ? [] : replacementSlice.split('\n');
  const nextLines = [
    ...lines.slice(0, startLine - 1),
    ...replacementLines,
    ...lines.slice(endLine),
  ];
  return nextLines.join('\n');
}

const NODE_REPO_QUERY = `
query($id: ID!) {
  node(id: $id) {
    __typename
    ... on PullRequest {
      number
      repository { nameWithOwner }
    }
    ... on PullRequestReviewThread {
      pullRequest { number repository { nameWithOwner } }
    }
    ... on PullRequestReviewComment {
      pullRequest { number repository { nameWithOwner } }
    }
    ... on IssueComment {
      repository { nameWithOwner }
      issue { number }
    }
  }
}
`;

/**
 * Verifies that a GitHub GraphQL node ID belongs to the expected `owner/name` repository.
 * Throws HTTP 403 if the node belongs to a different repository or cannot be resolved.
 * Returns the associated pull request number when available.
 */
export async function assertNodeBelongsToRepo(
  fetchFn: FetchLike,
  token: string,
  nodeId: string,
  expectedRepoKey: string,
): Promise<number | null> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data = await runGitHubGraphQL<any>(fetchFn, token, NODE_REPO_QUERY, { id: nodeId });
  const node = data.node;
  const actualRepo: string | undefined =
    node?.repository?.nameWithOwner ?? node?.pullRequest?.repository?.nameWithOwner;
  if (!actualRepo || actualRepo.toLowerCase() !== expectedRepoKey.toLowerCase()) {
    const err = new Error(`Target node does not belong to allowlisted repository ${expectedRepoKey}`) as Error & {
      status?: number;
    };
    err.status = 403;
    throw err;
  }
  const rawNumber = node?.number ?? node?.pullRequest?.number ?? node?.issue?.number;
  return typeof rawNumber === 'number' && Number.isInteger(rawNumber) && rawNumber > 0
    ? rawNumber
    : null;
}

/**
 * Verifies that the bearer token has read access to the target GitHub repository.
 */
export async function canReadRepo(
  fetchFn: FetchLike,
  token: string,
  repo: RepoConfig,
): Promise<boolean> {
  const resp = await fetchFn(
    `https://api.github.com/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'a2ui-rfc-reviewer',
      },
    },
  );
  return resp.ok;
}

const reviewersCache = new Map<string, { expiresAt: number; reviewers: ReadonlySet<string> }>();
const REVIEWERS_CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * Fetches and caches the optional `repo.reviewersPath` JSON allowlist (`{ reviewers: string[] }`).
 */
export async function loadExtraReviewers(
  fetchFn: FetchLike,
  token: string,
  repo: RepoConfig,
): Promise<ReadonlySet<string>> {
  if (!repo.reviewersPath) {
    return new Set();
  }
  const cacheKey = `${repo.owner}/${repo.name}:${repo.reviewersPath}`;
  const cached = reviewersCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.reviewers;
  }
  try {
    const resp = await fetchFn(
      `https://api.github.com/repos/${repo.owner}/${repo.name}/contents/${encodeGitHubContentPath(repo.reviewersPath)}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github.raw+json',
          'User-Agent': 'a2ui-rfc-reviewer',
        },
      },
    );
    if (!resp.ok) {
      return new Set();
    }
    const parsed = (await resp.json()) as { reviewers?: unknown };
    const reviewers = new Set<string>(
      Array.isArray(parsed.reviewers)
        ? parsed.reviewers.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        : [],
    );
    reviewersCache.set(cacheKey, { expiresAt: Date.now() + REVIEWERS_CACHE_TTL_MS, reviewers });
    return reviewers;
  } catch {
    return new Set();
  }
}

export function clearReviewersCache(): void {
  reviewersCache.clear();
}

const THREAD_SUGGESTION_CONTEXT_QUERY = `
query($id: ID!) {
  node(id: $id) {
    ... on PullRequestReviewThread {
      path
      pullRequest {
        headRefName
        isCrossRepository
        repository { nameWithOwner }
      }
      comments(first: 10) {
        nodes {
          body
          author {
            login
            ... on User { databaseId name }
          }
        }
      }
    }
  }
}
`;

function extractServerSuggestion(body: string): string | null {
  return extractSuggestionBlock(body)?.suggestedText ?? null;
}

/**
 * Applies a suggestion on a same-repo PR branch via thread lookup -> blob fetch ->
 * line-slice check -> `createCommitOnBranch(expectedHeadOid)` -> `resolveReviewThread`.
 * Derives branch, path, suggestion text, and co-author attribution from the GitHub thread.
 */
export async function applySuggestion(
  fetchFn: FetchLike,
  token: string,
  target: RepoConfig,
  input: {
    branchName?: string;
    expectedHeadOid: string;
    path?: string;
    startLine: number;
    endLine: number;
    expectedOriginalSlice: string;
    replacementSlice?: string;
    threadId: string;
    suggester?: {
      login: string;
      name?: string | null;
      email?: string | null;
      databaseId?: number | null;
    };
  },
): Promise<{ commitOid: string; commitUrl: string }> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const threadData = await runGitHubGraphQL<any>(fetchFn, token, THREAD_SUGGESTION_CONTEXT_QUERY, {
    id: input.threadId,
  });
  const threadNode = threadData.node;
  const expectedRepoKey = `${target.owner}/${target.name}`;
  const actualRepoKey: string | undefined = threadNode?.pullRequest?.repository?.nameWithOwner;
  if (!threadNode || !actualRepoKey || actualRepoKey.toLowerCase() !== expectedRepoKey.toLowerCase()) {
    const err = new Error(`Target thread does not belong to allowlisted repository ${expectedRepoKey}`) as Error & {
      status?: number;
    };
    err.status = 403;
    throw err;
  }
  if (threadNode.pullRequest?.isCrossRepository) {
    const err = new Error('Cannot apply suggestions in-app on cross-repository fork PRs') as Error & {
      status?: number;
    };
    err.status = 400;
    throw err;
  }

  const branchName: string = threadNode.pullRequest?.headRefName ?? '';
  const targetPath: string = threadNode.path ?? '';
  const cleanDir = target.rfcDir.replace(/^\/+|\/+$/g, '');
  if (
    !branchName ||
    !targetPath ||
    targetPath.includes('..') ||
    targetPath.startsWith('/') ||
    !targetPath.endsWith('.md') ||
    (cleanDir && !targetPath.startsWith(`${cleanDir}/`))
  ) {
    const err = new Error('Suggestion path must be a Markdown file under the repository RFC directory') as Error & {
      status?: number;
    };
    err.status = 400;
    throw err;
  }

  // Find the matching suggestion comment in the thread (or the first comment containing a suggestion block).
  const threadComments: Array<{
    body: string;
    author?: { login?: string; name?: string | null; databaseId?: number | null } | null;
  }> = threadNode.comments?.nodes ?? [];
  const suggestionComment =
    threadComments.find((c) => {
      const extracted = extractServerSuggestion(c.body ?? '');
      return extracted !== null && (input.replacementSlice === undefined || extracted === input.replacementSlice);
    }) ?? threadComments.find((c) => extractServerSuggestion(c.body ?? '') !== null);
  const replacementSlice = suggestionComment ? extractServerSuggestion(suggestionComment.body ?? '') : null;
  if (replacementSlice === null) {
    const err = new Error('No matching suggestion block found in target review thread') as Error & {
      status?: number;
    };
    err.status = 400;
    throw err;
  }

  const suggester = {
    login: suggestionComment?.author?.login ?? 'ghost',
    name: suggestionComment?.author?.name ?? null,
    databaseId: suggestionComment?.author?.databaseId ?? null,
  };

  const blobResp = await fetchFn(
    `https://api.github.com/repos/${target.owner}/${target.name}/contents/${encodeGitHubContentPath(targetPath)}?ref=${encodeURIComponent(input.expectedHeadOid)}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github.raw+json',
        'User-Agent': 'a2ui-rfc-reviewer',
      },
    },
  );
  if (!blobResp.ok) {
    const err = new Error(`Failed to fetch file blob: HTTP ${blobResp.status}`) as Error & {
      status?: number;
    };
    err.status = blobResp.status;
    throw err;
  }
  const currentContent = await blobResp.text();
  const updatedContent = spliceSuggestionLines(
    currentContent,
    input.startLine,
    input.endLine,
    input.expectedOriginalSlice,
    replacementSlice,
  );

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const commitData = await runGitHubGraphQL<any>(
    fetchFn,
    token,
    CREATE_COMMIT_ON_BRANCH_MUTATION,
    {
      input: {
        branch: {
          repositoryNameWithOwner: expectedRepoKey,
          branchName,
        },
        expectedHeadOid: input.expectedHeadOid,
        message: {
          headline: `Apply suggestion from @${suggester.login} to ${targetPath}`,
          body: formatCoAuthorTrailer(suggester),
        },
        fileChanges: {
          additions: [
            {
              path: targetPath,
              contents: Buffer.from(updatedContent, 'utf8').toString('base64'),
            },
          ],
        },
      },
    },
  );

  await setThreadResolved(fetchFn, token, input.threadId, true).catch(() => {});

  return {
    commitOid: commitData.createCommitOnBranch.commit.oid,
    commitUrl: commitData.createCommitOnBranch.commit.url,
  };
}
