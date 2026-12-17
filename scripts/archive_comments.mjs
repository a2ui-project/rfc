#!/usr/bin/env node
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

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { lintRfcsDir } from './rfc_lint.mjs';

const ANCHOR_RE = /<!--\s*a2ui-anchor:v1\s+(\{[\s\S]*?\})\s*-->\s*$/;
const DRAFT_PATH_RE = /^rfcs\/(\d{3})\.0000-([a-z0-9-]+)\.md$/;
const PERMANENT_PATH_RE = /^rfcs\/(\d{3})\.(\d{4})-([a-z0-9-]+)\.md$/;
const MEMBER_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

/**
 * Strips and parses the optional hidden `<!-- a2ui-anchor:v1 {...} -->` footer.
 */
export function parseAnchorFooter(rawBody) {
  const match = rawBody.match(ANCHOR_RE);
  if (!match) {
    return { bodyMarkdown: rawBody.trimEnd(), anchor: null };
  }
  const bodyMarkdown = rawBody.slice(0, match.index).trimEnd();
  try {
    const parsed = JSON.parse(match[1]);
    if (typeof parsed.exact === 'string') {
      return {
        bodyMarkdown,
        anchor: {
          exact: parsed.exact.slice(0, 280),
          prefix: typeof parsed.prefix === 'string' ? parsed.prefix.slice(-32) : '',
          suffix: typeof parsed.suffix === 'string' ? parsed.suffix.slice(0, 32) : '',
          ...(typeof parsed.path === 'string' ? { path: parsed.path } : {}),
          ...(typeof parsed.line === 'number' ? { line: parsed.line } : {}),
        },
      };
    }
  } catch {
    // Malformed footer degrades gracefully to unanchored comment.
  }
  return { bodyMarkdown, anchor: null };
}

/**
 * Normalizes pre-rename `rfcs/AAA.0000-slug.md` thread paths to the PR's final `AAA.NNNN` path.
 */
export function normalizeThreadPath(threadPath, canonicalRfcPath) {
  if (!threadPath || threadPath === canonicalRfcPath) {
    return canonicalRfcPath;
  }
  const draftMatch = threadPath.match(DRAFT_PATH_RE);
  const permMatch = canonicalRfcPath.match(PERMANENT_PATH_RE);
  if (draftMatch && permMatch && draftMatch[1] === permMatch[1]) {
    return canonicalRfcPath;
  }
  return threadPath;
}

/**
 * Transforms a GitHub GraphQL pullRequest payload into a deterministic ArchivedDiscussionV1 object.
 */
export function buildArchivedDiscussion(prPayload, canonicalRfcPath, extraReviewers = new Set()) {
  const rawReviews =
    prPayload.latestOpinionatedReviews?.nodes ?? prPayload.reviews?.nodes ?? [];
  const approvals = rawReviews
    .filter((r) => r.state === 'APPROVED' && r.author?.login)
    .map((r) => ({
      login: r.author.login,
      submittedAt: r.submittedAt,
      state: r.state,
      ...(r.commit?.oid ? { commitOid: r.commit.oid } : {}),
    }))
    .sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));

  const threads = [];
  const canonicalMatch = canonicalRfcPath.match(/^(.*\/)?(\d{3}\.\d{4})-[a-z0-9-]+\.md$/);
  const companionPrefix = canonicalMatch ? `${canonicalMatch[1] ?? ''}${canonicalMatch[2]}/` : null;
  const isArchivedDocPath = (p) =>
    p === canonicalRfcPath ||
    Boolean(companionPrefix && p.startsWith(companionPrefix) && p.endsWith('.md'));

  for (const rawThread of prPayload.reviewThreads?.nodes ?? []) {
    const normalizedPath = isArchivedDocPath(rawThread.path)
      ? rawThread.path
      : normalizeThreadPath(rawThread.path, canonicalRfcPath);
    if (!isArchivedDocPath(normalizedPath)) {
      continue;
    }
    const comments = (rawThread.comments?.nodes ?? []).map((c) => {
      const { bodyMarkdown, anchor } = parseAnchorFooter(c.body ?? '');
      return {
        id: c.id,
        authorLogin: c.author?.login ?? 'ghost',
        authorAvatarUrl: c.author?.avatarUrl ?? '',
        authorAssociation: c.authorAssociation ?? 'NONE',
        bodyMarkdown,
        createdAt: c.createdAt,
        reactions: (c.reactionGroups ?? [])
          .filter((g) => (g.reactors?.totalCount ?? 0) > 0)
          .map((g) => ({ content: g.content, count: g.reactors.totalCount })),
        _anchor: anchor,
      };
    });

    if (comments.length === 0) {
      continue;
    }

    const rootComment = comments[0];
    const isRootMember =
      MEMBER_ASSOCIATIONS.has(rootComment.authorAssociation) ||
      extraReviewers.has(rootComment.authorLogin);
    const hasMemberReply = comments
      .slice(1)
      .some(
        (c) =>
          MEMBER_ASSOCIATIONS.has(c.authorAssociation) || extraReviewers.has(c.authorLogin),
      );

    threads.push({
      id: rawThread.id,
      path: normalizedPath,
      ...(rawThread.path !== normalizedPath ? { originalPath: rawThread.path } : {}),
      startLine: rawThread.startLine ?? rawThread.line ?? null,
      endLine: rawThread.line ?? null,
      isResolved: Boolean(rawThread.isResolved),
      isOutdated: Boolean(rawThread.isOutdated),
      tier: isRootMember ? 'member' : 'community',
      promotedByMemberReply: !isRootMember && hasMemberReply,
      anchor: rootComment._anchor,
      comments: comments.map(({ _anchor, ...rest }) => rest),
    });
  }

  for (const rawIssueComment of prPayload.comments?.nodes ?? []) {
    const { bodyMarkdown, anchor } = parseAnchorFooter(rawIssueComment.body ?? '');
    if (!anchor) {
      continue;
    }
    const rawAnchorPath = anchor.path ?? canonicalRfcPath;
    const normalizedPath = isArchivedDocPath(rawAnchorPath)
      ? rawAnchorPath
      : normalizeThreadPath(rawAnchorPath, canonicalRfcPath);
    if (!isArchivedDocPath(normalizedPath)) {
      continue;
    }
    const login = rawIssueComment.author?.login ?? 'ghost';
    const assoc = rawIssueComment.authorAssociation ?? 'NONE';
    const isMember = MEMBER_ASSOCIATIONS.has(assoc) || extraReviewers.has(login);

    threads.push({
      id: rawIssueComment.id,
      path: normalizedPath,
      ...(anchor.path && anchor.path !== normalizedPath ? { originalPath: anchor.path } : {}),
      startLine: anchor.line ?? null,
      endLine: anchor.line ?? null,
      isResolved: false,
      isOutdated: false,
      tier: isMember ? 'member' : 'community',
      promotedByMemberReply: false,
      anchor: {
        exact: anchor.exact,
        prefix: anchor.prefix,
        suffix: anchor.suffix,
      },
      comments: [
        {
          id: rawIssueComment.id,
          authorLogin: login,
          authorAvatarUrl: rawIssueComment.author?.avatarUrl ?? '',
          authorAssociation: assoc,
          bodyMarkdown,
          createdAt: rawIssueComment.createdAt,
          reactions: (rawIssueComment.reactionGroups ?? [])
            .filter((g) => (g.reactors?.totalCount ?? 0) > 0)
            .map((g) => ({ content: g.content, count: g.reactors.totalCount })),
        },
      ],
    });
  }

  threads.sort((a, b) => (a.comments[0]?.createdAt ?? '').localeCompare(b.comments[0]?.createdAt ?? ''));

  return {
    schemaVersion: 1,
    prNumber: prPayload.number,
    prUrl: prPayload.url,
    mergedAt: prPayload.mergedAt,
    mergedCommitSha: prPayload.mergeCommit?.oid ?? '',
    approvals,
    threads,
  };
}

/**
 * Generates `rfcs/index.json` from all permanent RFCs and any adjacent `.comments.json` archives.
 */
export function buildRfcIndex(rfcsDir) {
  const { rfcs } = lintRfcsDir(rfcsDir, { checkReadyToMerge: false });
  const entries = rfcs
    .filter((r) => !r.id.endsWith('.0000'))
    .map((r) => {
      const archivePath = path.join(rfcsDir, `${path.basename(r.path, '.md')}.comments.json`);
      let archivedThreadCount = 0;
      if (fs.existsSync(archivePath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(archivePath, 'utf8'));
          archivedThreadCount = Array.isArray(parsed.threads) ? parsed.threads.length : 0;
        } catch {
          archivedThreadCount = 0;
        }
      }
      return {
        ...r,
        archivePath: fs.existsSync(archivePath)
          ? `rfcs/${path.basename(archivePath)}`
          : null,
        archivedThreadCount,
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));

  return {
    schemaVersion: 1,
    rfcs: entries,
  };
}

const PR_ARCHIVE_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number
      url
      mergedAt
      mergeCommit { oid }
      files(first: 100) {
        nodes { path }
      }
      latestOpinionatedReviews(first: 100) {
        nodes {
          state
          submittedAt
          commit { oid }
          author { login }
        }
      }
      reviewThreads(first: 100) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          path
          line
          startLine
          isResolved
          isOutdated
          comments(first: 100) {
            nodes {
              id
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

const PR_REVIEW_THREADS_PAGE_QUERY = `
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
          isResolved
          isOutdated
          comments(first: 100) {
            nodes {
              id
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

const PR_COMMENTS_PAGE_QUERY = `
query($owner: String!, $name: String!, $number: Int!, $after: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      comments(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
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

async function gqlRequest(token, query, variables) {
  const resp = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'a2ui-rfc-archiver',
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!resp.ok) {
    throw new Error(`GitHub GraphQL failed: HTTP ${resp.status}`);
  }
  const json = await resp.json();
  if (json.errors?.length) {
    throw new Error(`GitHub GraphQL errors: ${JSON.stringify(json.errors)}`);
  }
  return json.data;
}

async function fetchPrWithPagination(token, owner, name, number) {
  const data = await gqlRequest(token, PR_ARCHIVE_QUERY, { owner, name, number });
  const pr = data?.repository?.pullRequest;
  if (!pr) {
    return null;
  }

  let threadsPage = pr.reviewThreads?.pageInfo;
  while (threadsPage?.hasNextPage && threadsPage.endCursor) {
    const next = await gqlRequest(token, PR_REVIEW_THREADS_PAGE_QUERY, {
      owner,
      name,
      number,
      after: threadsPage.endCursor,
    });
    const conn = next?.repository?.pullRequest?.reviewThreads;
    if (!conn?.nodes?.length) break;
    pr.reviewThreads.nodes.push(...conn.nodes);
    threadsPage = conn.pageInfo;
  }

  let commentsPage = pr.comments?.pageInfo;
  while (commentsPage?.hasNextPage && commentsPage.endCursor) {
    const next = await gqlRequest(token, PR_COMMENTS_PAGE_QUERY, {
      owner,
      name,
      number,
      after: commentsPage.endCursor,
    });
    const conn = next?.repository?.pullRequest?.comments;
    if (!conn?.nodes?.length) break;
    pr.comments.nodes.push(...conn.nodes);
    commentsPage = conn.pageInfo;
  }

  return pr;
}

async function main() {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const rfcsDir = path.join(repoRoot, 'rfcs');

  if (process.argv.includes('--index-only')) {
    const index = buildRfcIndex(rfcsDir);
    fs.writeFileSync(path.join(rfcsDir, 'index.json'), `${JSON.stringify(index, null, 2)}\n`);
    console.log(`Wrote rfcs/index.json (${index.rfcs.length} RFCs).`);
    return;
  }

  const token = process.env.GITHUB_TOKEN;
  const repoFull = process.env.GITHUB_REPOSITORY ?? '';
  const prNumber = Number(process.env.PR_NUMBER);

  if (!token || !repoFull.includes('/') || !Number.isInteger(prNumber) || prNumber <= 0) {
    console.error('Usage: GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/name PR_NUMBER=123 node scripts/archive_comments.mjs');
    process.exitCode = 1;
    return;
  }

  const [owner, name] = repoFull.split('/');
  const pr = await fetchPrWithPagination(token, owner, name, prNumber);
  if (!pr) {
    throw new Error(`Pull request #${prNumber} not found in ${repoFull}`);
  }

  const rfcFiles = (pr.files?.nodes ?? [])
    .map((f) => f.path)
    .filter((p) => PERMANENT_PATH_RE.test(p) && !p.includes('.0000-'));

  let extraReviewers = new Set();
  const reviewersFile = path.join(repoRoot, '.github', 'rfc-reviewers.json');
  if (fs.existsSync(reviewersFile)) {
    const parsed = JSON.parse(fs.readFileSync(reviewersFile, 'utf8'));
    extraReviewers = new Set(parsed.reviewers ?? []);
  }

  for (const rfcPath of rfcFiles) {
    const archive = buildArchivedDiscussion(pr, rfcPath, extraReviewers);
    const outPath = path.join(repoRoot, rfcPath.replace(/\.md$/, '.comments.json'));
    fs.writeFileSync(outPath, `${JSON.stringify(archive, null, 2)}\n`);
    console.log(`Archived ${archive.threads.length} thread(s) to ${path.relative(repoRoot, outPath)}`);
  }

  const index = buildRfcIndex(rfcsDir);
  fs.writeFileSync(path.join(rfcsDir, 'index.json'), `${JSON.stringify(index, null, 2)}\n`);
  console.log(`Updated rfcs/index.json (${index.rfcs.length} RFCs).`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
