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

import { describe, expect, it } from 'vitest';

import type { RepoConfig } from '../../shared/types.js';
import { getRfcPr } from './github_ops.js';

const REPO: RepoConfig = {
  owner: 'a2ui-project',
  name: 'rfc',
  rfcDir: 'rfcs',
  publicReads: true,
  installationId: null,
  indexPath: null,
  reviewersPath: null,
};

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeTextResponse(body: string, status = 200): Response {
  return new Response(body, { status });
}

describe('getRfcPr removed and renamed Markdown file handling', () => {
  it('includes removed companion md file fetched from baseRefOid', async () => {
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/graphql')) {
        return makeJsonResponse({
          data: {
            repository: {
              viewerPermission: 'WRITE',
              pullRequest: {
                id: 'PR_1',
                number: 42,
                title: 'Remove obsolete appendix',
                url: 'https://github.com/a2ui-project/rfc/pull/42',
                state: 'OPEN',
                isDraft: false,
                reviewDecision: null,
                headRefName: 'cleanup',
                headRefOid: 'head-sha',
                baseRefOid: 'base-sha',
                isCrossRepository: false,
                author: { login: 'alice', avatarUrl: '' },
                files: {
                  nodes: [
                    { path: 'rfcs/100.0001-main.md', changeType: 'MODIFIED' },
                    { path: 'rfcs/appendix_old.md', changeType: 'DELETED' },
                  ],
                },
                latestOpinionatedReviews: { nodes: [] },
                reviewRequests: { nodes: [] },
                reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
                comments: { pageInfo: { hasNextPage: false }, nodes: [] },
              },
            },
          },
        });
      }
      if (url.includes('/pulls/42/files')) {
        return makeJsonResponse([
          { filename: 'rfcs/100.0001-main.md', status: 'modified', patch: '@@ -1 +1 @@\n-old\n+new' },
          { filename: 'rfcs/appendix_old.md', status: 'removed', patch: '@@ -1,2 +0,0 @@\n-# Old Appendix\n-Bye' },
        ]);
      }
      if (url.includes('rfcs/100.0001-main.md?ref=head-sha')) {
        return makeTextResponse('# Main RFC\n\nUpdated body.');
      }
      if (url.includes('rfcs/100.0001-main.md?ref=base-sha')) {
        return makeTextResponse('# Main RFC\n\nOriginal body.');
      }
      if (url.includes('rfcs/appendix_old.md?ref=base-sha')) {
        return makeTextResponse('# Old Appendix\n\nBye.');
      }
      return makeTextResponse('Not Found', 404);
    };

    const pr = await getRfcPr(fetchMock, 'tok', REPO, 42);
    expect(pr.files).toHaveLength(2);
    const removed = pr.files!.find((f) => f.path === 'rfcs/appendix_old.md');
    expect(removed).toBeDefined();
    expect(removed!.status).toBe('removed');
    expect(removed!.markdown).toBe('');
    expect(removed!.baseMarkdown).toContain('Old Appendix');
    expect(removed!.title).toBe('Old Appendix');
  });

  it('handles removed primary RFC file without throwing 404 and derives title from baseMarkdown', async () => {
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/graphql')) {
        return makeJsonResponse({
          data: {
            repository: {
              viewerPermission: 'WRITE',
              pullRequest: {
                id: 'PR_2',
                number: 43,
                title: 'Delete withdrawn RFC',
                url: 'https://github.com/a2ui-project/rfc/pull/43',
                state: 'OPEN',
                isDraft: false,
                reviewDecision: null,
                headRefName: 'del-rfc',
                headRefOid: 'head-sha',
                baseRefOid: 'base-sha',
                isCrossRepository: false,
                author: { login: 'alice', avatarUrl: '' },
                files: {
                  nodes: [{ path: 'rfcs/100.0002-withdrawn.md', changeType: 'DELETED' }],
                },
                latestOpinionatedReviews: { nodes: [] },
                reviewRequests: { nodes: [] },
                reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
                comments: { pageInfo: { hasNextPage: false }, nodes: [] },
              },
            },
          },
        });
      }
      if (url.includes('/pulls/43/files')) {
        return makeJsonResponse([
          { filename: 'rfcs/100.0002-withdrawn.md', status: 'removed', patch: '@@ -1 +0,0 @@\n-# Withdrawn RFC' },
        ]);
      }
      if (url.includes('rfcs/100.0002-withdrawn.md?ref=base-sha')) {
        return makeTextResponse('# Withdrawn RFC\n\nOld text.');
      }
      return makeTextResponse('Not Found', 404);
    };

    const pr = await getRfcPr(fetchMock, 'tok', REPO, 43);
    expect(pr.files).toHaveLength(1);
    expect(pr.files![0]!.status).toBe('removed');
    expect(pr.files![0]!.title).toBe('Withdrawn RFC');
    expect(pr.markdown).toBe('');
    expect(pr.baseMarkdown).toContain('Withdrawn RFC');
  });

  it('populates previousPath and status on renamed companion docs and maps their threads', async () => {
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/graphql')) {
        return makeJsonResponse({
          data: {
            repository: {
              viewerPermission: 'WRITE',
              pullRequest: {
                id: 'PR_3',
                number: 44,
                title: 'Rename companion doc',
                url: 'https://github.com/a2ui-project/rfc/pull/44',
                state: 'OPEN',
                isDraft: false,
                reviewDecision: null,
                headRefName: 'rename-doc',
                headRefOid: 'head-sha',
                baseRefOid: 'base-sha',
                isCrossRepository: false,
                author: { login: 'alice', avatarUrl: '' },
                files: {
                  nodes: [
                    { path: 'rfcs/100.0001-main.md', changeType: 'MODIFIED' },
                    { path: 'rfcs/guide_v2.md', changeType: 'RENAMED' },
                  ],
                },
                latestOpinionatedReviews: { nodes: [] },
                reviewRequests: { nodes: [] },
                reviewThreads: {
                  pageInfo: { hasNextPage: false },
                  nodes: [
                    {
                      id: 'T_1',
                      path: 'rfcs/guide_v1.md',
                      line: 3,
                      startLine: 3,
                      diffSide: 'RIGHT',
                      isResolved: false,
                      isOutdated: false,
                      comments: {
                        nodes: [
                          {
                            id: 'C_1',
                            url: '',
                            body: 'Comment on old path',
                            createdAt: '2026-12-10T00:00:00Z',
                            authorAssociation: 'MEMBER',
                            author: { login: 'bob', avatarUrl: '' },
                            reactionGroups: [],
                          },
                        ],
                      },
                    },
                  ],
                },
                comments: { pageInfo: { hasNextPage: false }, nodes: [] },
              },
            },
          },
        });
      }
      if (url.includes('/pulls/44/files')) {
        return makeJsonResponse([
          { filename: 'rfcs/100.0001-main.md', status: 'modified', patch: '' },
          {
            filename: 'rfcs/guide_v2.md',
            previous_filename: 'rfcs/guide_v1.md',
            status: 'renamed',
            patch: '',
          },
        ]);
      }
      if (url.includes('rfcs/100.0001-main.md')) {
        return makeTextResponse('# Main RFC');
      }
      if (url.includes('rfcs/guide_v2.md?ref=head-sha')) {
        return makeTextResponse('# Guide V2');
      }
      if (url.includes('rfcs/guide_v1.md?ref=base-sha')) {
        return makeTextResponse('# Guide V1');
      }
      return makeTextResponse('Not Found', 404);
    };

    const pr = await getRfcPr(fetchMock, 'tok', REPO, 44);
    const guide = pr.files!.find((f) => f.path === 'rfcs/guide_v2.md');
    expect(guide?.previousPath).toBe('rfcs/guide_v1.md');
    expect(guide?.status).toBe('renamed');
    expect(pr.threads).toHaveLength(1);
    expect(pr.threads[0]!.path).toBe('rfcs/guide_v2.md');
    expect(pr.threads[0]!.originalPath).toBe('rfcs/guide_v1.md');
  });
});
