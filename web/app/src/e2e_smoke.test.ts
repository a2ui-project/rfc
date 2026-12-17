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

// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';

import { ApiError, loadDraft, RfcApiClient, saveDraft } from './api_client.js';
import { mountRfcApp } from './main.js';

describe('Wave 3 E2E smoke tests (mocked proxy)', () => {
  it('preserves unsent drafts in localStorage and surfaces rateLimitReset on 403/429', async () => {
    saveDraft('a2ui-project/rfc#42:10-12', 'Draft feedback text');
    expect(loadDraft('a2ui-project/rfc#42:10-12')).toBe('Draft feedback text');

    const mockFetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: 'Rate limit exceeded', rateLimitReset: '1700000000' }), {
        status: 429,
      }),
    );
    const api = new RfcApiClient(mockFetch as unknown as typeof fetch);
    await expect(api.listOpenRfcs('a2ui-project/rfc')).rejects.toMatchObject({
      status: 429,
      rateLimitReset: '1700000000',
    } satisfies Partial<ApiError>);
  });

  it('mounts multi-repo PR review view, renders collapsed community pill, and shows fork-PR GitHub deep link', async () => {
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/repos')) {
        return new Response(
          JSON.stringify({
            defaultRepo: 'a2ui-project/rfc',
            repos: [
              {
                key: 'a2ui-project/rfc',
                owner: 'a2ui-project',
                name: 'rfc',
                rfcDir: 'rfcs',
                publicReads: false,
                isDefault: true,
              },
              {
                key: 'flutter/rfc',
                owner: 'flutter',
                name: 'rfc',
                rfcDir: 'rfc',
                publicReads: true,
                isDefault: false,
              },
            ],
          }),
        );
      }
      if (url.startsWith('/api/me')) {
        return new Response(
          JSON.stringify({ authenticated: true, login: 'gspencer', avatarUrl: '', canPush: true }),
        );
      }
      if (url.startsWith('/api/op/getRfcPr')) {
        return new Response(
          JSON.stringify({
            number: 7,
            id: 'PR_7',
            title: 'RFC 110.0000: Test Proposal',
            url: 'https://github.com/flutter/rfc/pull/7',
            state: 'OPEN',
            isDraft: false,
            authorLogin: 'external',
            authorAvatarUrl: '',
            headRefName: 'my-rfc',
            headRefOid: 'abc123',
            isCrossRepository: true,
            rfcPath: 'rfc/110.0000-test.md',
            markdown: '# Test Proposal\n\nOriginal sentence here.\n',
            baseMarkdown: null,
            patch: '@@ -0,0 +1,3 @@\n+# Test Proposal\n+\n+Original sentence here.\n',
            approvals: [
              {
                login: 'alice',
                submittedAt: '2026-12-09T10:00:00Z',
                state: 'APPROVED',
                commitOid: 'older-sha',
              },
            ],
            reviewRequests: [{ kind: 'user', id: 'U_2', login: 'bob' }],
            reviewDecision: null,
            shepherd: 'alice',
            viewerCanApprove: false,
            viewerCanRequestReviews: true,
            viewerCanMarkReady: false,
            threads: [
              {
                id: 'T_COMM',
                source: 'review_thread',
                path: 'rfc/110.0000-test.md',
                startLine: 3,
                endLine: 3,
                isResolved: false,
                isOutdated: false,
                tier: 'community',
                promotedByMemberReply: false,
                anchor: { exact: 'Original sentence', prefix: '', suffix: '' },
                comments: [
                  {
                    id: 'C_1',
                    authorLogin: 'passerby',
                    authorAvatarUrl: '',
                    authorAssociation: 'NONE',
                    bodyMarkdown: 'Community note',
                    createdAt: '2026-12-09T12:00:00Z',
                    reactions: [],
                  },
                ],
              },
              {
                id: 'T_SUGG',
                source: 'review_thread',
                path: 'rfc/110.0000-test.md',
                startLine: 3,
                endLine: 3,
                isResolved: false,
                isOutdated: false,
                tier: 'member',
                promotedByMemberReply: false,
                anchor: { exact: 'Original sentence', prefix: '', suffix: '' },
                comments: [
                  {
                    id: 'C_2',
                    url: 'https://github.com/flutter/rfc/pull/7#discussion_r99',
                    authorLogin: 'gspencer',
                    authorAvatarUrl: '',
                    authorAssociation: 'MEMBER',
                    bodyMarkdown: 'Tighten:\n```suggestion\nImproved sentence here.\n```',
                    createdAt: '2026-12-09T12:05:00Z',
                    reactions: [],
                  },
                ],
              },
            ],
          }),
        );
      }
      return new Response('{}', { status: 404 });
    });

    const root = document.createElement('div');
    document.body.appendChild(root);
    await mountRfcApp(root, new RfcApiClient(mockFetch as unknown as typeof fetch), '/flutter/rfc/pr/7');

    // Repo switcher dropdown rendered with flutter/rfc selected and repo-specific brand title + logo
    const select = root.querySelector<HTMLSelectElement>('select.repo-select');
    expect(select?.value).toBe('flutter/rfc');
    expect(root.querySelector('.brand-title')?.textContent).toBe('Flutter RFCs');
    expect(root.querySelector<HTMLImageElement>('img.brand-logo')?.getAttribute('src')).toBe(
      '/favicon.svg',
    );

    // Palette switcher updates dataset.palette and persists choice
    const violetBtn = Array.from(root.querySelectorAll<HTMLButtonElement>('.palette-seg-btn')).find(
      (b) => b.textContent?.includes('Violet'),
    );
    expect(violetBtn).toBeTruthy();
    violetBtn?.click();
    expect(document.documentElement.dataset.palette).toBe('violet');
    expect(window.localStorage.getItem('a2ui_rfc_palette')).toBe('violet');

    // Community thread collapsed as muted pill
    expect(root.querySelector('.community-collapsed')?.textContent).toContain('@passerby');

    // Fork PR disables in-app Accept and renders native GitHub deep link
    expect(root.textContent).not.toContain('Accept suggestion');
    expect(root.textContent).toContain('Commit on GitHub');

    // Approval strip shows stale approval with shepherd tag, pending reviewer, and hides Approve PR when viewerCanApprove=false
    expect(root.querySelector('.approval-chip.approved.stale')?.textContent).toContain('@alice');
    expect(root.querySelector('.approval-chip.approved.stale')?.textContent).toContain('shepherd');
    expect(root.querySelector('.approval-chip.pending')?.textContent).toContain('@bob');
    expect(root.querySelector('.split-btn-main')).toBeNull();
  });

  it('handles 401 on private merged RFC routes with topbar intact and sign-in returnTo link', async () => {
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/repos')) {
        return new Response(
          JSON.stringify({
            defaultRepo: 'a2ui-project/rfc',
            repos: [
              {
                key: 'a2ui-project/rfc',
                owner: 'a2ui-project',
                name: 'rfc',
                rfcDir: 'rfcs',
                publicReads: false,
                isDefault: true,
              },
            ],
          }),
        );
      }
      if (url.startsWith('/api/me')) {
        return new Response(JSON.stringify({ authenticated: false, login: null, avatarUrl: '', canPush: false }));
      }
      return new Response(JSON.stringify({ error: 'Sign in required for private repository' }), {
        status: 401,
      });
    });

    const root = document.createElement('div');
    document.body.appendChild(root);
    await mountRfcApp(
      root,
      new RfcApiClient(mockFetch as unknown as typeof fetch),
      '/rfc/000.0001-spec-driven-development.md',
    );

    expect(root.querySelector('header.topbar')).not.toBeNull();
    const link = root.querySelector<HTMLAnchorElement>('main a[href^="/auth/login"]');
    expect(link?.getAttribute('href')).toBe(
      '/auth/login?returnTo=%2Frfc%2F000.0001-spec-driven-development.md',
    );
  });
});
