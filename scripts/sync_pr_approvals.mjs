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

import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const START_MARKER = '<!-- rfc-approvals:start -->';
export const END_MARKER = '<!-- rfc-approvals:end -->';

/**
 * Formats a Markdown approvals table from GitHub's native `latestOpinionatedReviews` and
 * `reviewRequests` data. GitHub PR reviews remain the sole source of truth.
 */
export function renderApprovalsSection({
  headRefOid = '',
  reviews = [],
  reviewRequests = [],
}) {
  const rows = [];
  const seen = new Set();

  for (const r of reviews) {
    const login = r.author?.login;
    if (!login || seen.has(login.toLowerCase())) continue;
    seen.add(login.toLowerCase());
    const stale = headRefOid && r.commit?.oid && r.commit.oid !== headRefOid;
    let status = r.state;
    if (r.state === 'APPROVED') {
      status = stale ? 'Approved (earlier revision)' : 'Approved';
    } else if (r.state === 'CHANGES_REQUESTED') {
      status = 'Changes requested';
    }
    const date = r.submittedAt ? r.submittedAt.slice(0, 10) : '';
    rows.push(`| @${login} | ${status} | ${date} |`);
  }

  for (const req of reviewRequests) {
    const rev = req.requestedReviewer;
    if (!rev) continue;
    const handle = rev.__typename === 'Team' && rev.slug ? rev.slug : rev.login;
    if (!handle || seen.has(handle.toLowerCase())) continue;
    seen.add(handle.toLowerCase());
    const label = rev.__typename === 'Team' ? `@${handle} (team)` : `@${handle}`;
    rows.push(`| ${label} | Review requested | — |`);
  }

  const body =
    rows.length > 0
      ? [
          '### RFC Approvals',
          '',
          '| Reviewer | Status | Updated |',
          '| --- | --- | --- |',
          ...rows,
        ].join('\n')
      : ['### RFC Approvals', '', '_No approvals or review requests yet._'].join('\n');

  return `${START_MARKER}\n${body}\n${END_MARKER}`;
}

/**
 * Replaces the fenced approvals block in `existingBody`, or appends it cleanly when absent.
 */
export function spliceApprovalsBlock(existingBody, renderedSection) {
  const body = existingBody ?? '';
  const startIdx = body.indexOf(START_MARKER);
  const endIdx = body.indexOf(END_MARKER);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    return `${body.slice(0, startIdx)}${renderedSection}${body.slice(endIdx + END_MARKER.length)}`;
  }
  const trimmed = body.trimEnd();
  return trimmed ? `${trimmed}\n\n${renderedSection}\n` : `${renderedSection}\n`;
}

const PR_APPROVALS_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id
      body
      headRefOid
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
      reviewRequests(first: 50) {
        nodes {
          requestedReviewer {
            __typename
            ... on User { login }
            ... on Team { slug }
          }
        }
      }
    }
  }
}
`;

const UPDATE_PR_BODY_MUTATION = `
mutation($pullRequestId: ID!, $body: String!) {
  updatePullRequest(input: { pullRequestId: $pullRequestId, body: $body }) {
    pullRequest { id }
  }
}
`;

async function main() {
  const token = process.env.GITHUB_TOKEN;
  const repoFull = process.env.GITHUB_REPOSITORY ?? '';
  const prNumber = Number(process.env.PR_NUMBER);
  if (!token || !repoFull.includes('/') || !Number.isInteger(prNumber) || prNumber <= 0) {
    console.error(
      'Usage: GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/name PR_NUMBER=123 node scripts/sync_pr_approvals.mjs',
    );
    process.exitCode = 1;
    return;
  }

  const [owner, name] = repoFull.split('/');
  const gql = async (query, variables) => {
    const resp = await fetch('https://api.github.com/graphql', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'a2ui-rfc-approvals-sync',
      },
      body: JSON.stringify({ query, variables }),
    });
    if (!resp.ok) throw new Error(`GitHub GraphQL HTTP ${resp.status}`);
    const json = await resp.json();
    if (json.errors?.length) throw new Error(json.errors.map((e) => e.message).join('; '));
    return json.data;
  };

  const data = await gql(PR_APPROVALS_QUERY, { owner, name, number: prNumber });
  const pr = data.repository?.pullRequest;
  if (!pr) throw new Error(`PR #${prNumber} not found`);

  const files = (pr.files?.nodes ?? []).map((f) => f.path);
  const touchesRfc = files.some((p) => /^rfcs\/\d{3}\.\d{4}-[a-z0-9-]+\.md$/.test(p));
  if (!touchesRfc) {
    console.log(`PR #${prNumber} does not touch an RFC file; skipping approvals table.`);
    return;
  }

  const section = renderApprovalsSection({
    headRefOid: pr.headRefOid,
    reviews: pr.latestOpinionatedReviews?.nodes ?? [],
    reviewRequests: pr.reviewRequests?.nodes ?? [],
  });
  const nextBody = spliceApprovalsBlock(pr.body ?? '', section);
  if (nextBody === (pr.body ?? '')) {
    console.log(`PR #${prNumber} approvals table already up to date.`);
    return;
  }

  await gql(UPDATE_PR_BODY_MUTATION, { pullRequestId: pr.id, body: nextBody });
  console.log(`Updated approvals table in PR #${prNumber} description.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
