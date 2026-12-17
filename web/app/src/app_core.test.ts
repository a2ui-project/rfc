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

import type { PrEventNotice, ReviewThreadView, RfcPrDetail } from '../../shared/types.js';
import {
  extractAnchorFromRange,
  isLineRangeInDiffHunks,
  paintHighlights,
  parseDiffHunkLines,
  parseLeftDiffHunkLines,
  resolveAnchorRange,
  resolveAnchorRanges,
} from './anchor_engine.js';
import { RfcApiClient, type EventSourceLike } from './api_client.js';
import { mountRfcApp } from './main.js';
import { renderMarkdownDiffWithLineMap } from './markdown_diff.js';
import {
  extractSuggestionBlock,
  parseAppRoute,
  shouldExpandThreadByDefault,
} from './margin_ui.js';
import { renderCommentMarkdown, renderMarkdownWithLineMap } from './markdown_renderer.js';

describe('renderMarkdownWithLineMap', () => {
  it('preserves 1-based source lines after frontmatter, rewrites images to /api/asset, and strips raw HTML', () => {
    const md = [
      '---',
      'rfc: "100.0001"',
      '---',
      '',
      '# Title Here',
      '',
      'A paragraph with ![diagram](images/flow.svg) and <script>alert(1)</script>.',
    ].join('\n');

    const { html, headings } = renderMarkdownWithLineMap(md, {
      repoKey: 'a2ui-project/rfc',
      ref: 'abc123',
      rfcDir: 'rfcs',
    });

    expect(headings).toEqual([{ id: 'title-here', depth: 1, text: 'Title Here', startLine: 5 }]);
    expect(html).toContain('data-source-line-start="5"');
    expect(html).toContain('data-source-line-start="7"');
    expect(html).toContain('/api/asset?repo=a2ui-project%2Frfc&ref=abc123&path=rfcs%2Fimages%2Fflow.svg');
    expect(html).not.toContain('<script>');
  });

  it('renders comment Markdown with https images, mentions, issue/PR refs, and strips raw HTML', () => {
    const html = renderCommentMarkdown(
      '![medium](https://www.gstatic.com/codereviewagent/medium-priority.svg)\n\ncc @gspencergoog see #10 and flutter/rfc#7 (ignore `@code` and user@example.com) **bold** <script>alert(1)</script>.',
      'a2ui-project/rfc',
    );
    expect(html).toContain('<img src="https://www.gstatic.com/codereviewagent/medium-priority.svg" alt="medium"');
    expect(html).toContain('<a href="https://github.com/gspencergoog" target="_blank" rel="noopener noreferrer">@gspencergoog</a>');
    expect(html).toContain('<a href="https://github.com/a2ui-project/rfc/issues/10" target="_blank" rel="noopener noreferrer">#10</a>');
    expect(html).toContain('<a href="https://github.com/flutter/rfc/issues/7" target="_blank" rel="noopener noreferrer">flutter/rfc#7</a>');
    expect(html).toContain('<code>@code</code>');
    expect(html).not.toContain('github.com/example');
    expect(html).toContain('<strong>bold</strong>');
    expect(html).not.toContain('<script>');
  });

  it('renders inline and display LaTeX math with KaTeX in docs and comments', () => {
    const doc = renderMarkdownWithLineMap(
      'Inline $E = mc^2$ here.\n\n$$\n\\sum_{i=1}^n i\n$$\n',
      { repoKey: 'a2ui-project/rfc', ref: 'HEAD', rfcDir: 'rfcs' },
    );
    expect(doc.html).toContain('class="katex"');
    expect(doc.html).toContain('class="math-block"');

    const comment = renderCommentMarkdown('Check $O(n \\log n)$ complexity.', 'a2ui-project/rfc');
    expect(comment).toContain('class="katex"');
  });
});

describe('anchor_engine 3-tier resolution & diff hunks', () => {
  it('parses unified diff hunks and validates line ranges', () => {
    const patch = [
      '@@ -10,3 +10,5 @@',
      ' context 10',
      '-removed',
      '+added 11',
      '+added 12',
      ' context 13',
    ].join('\n');
    const hunks = parseDiffHunkLines(patch);
    expect(isLineRangeInDiffHunks(hunks, 10, 13)).toBe(true);
    expect(isLineRangeInDiffHunks(hunks, 1, 2)).toBe(false);
  });

  it('disambiguates duplicate phrases across shifted lines using prefix/suffix and falls back on native comments', () => {
    const container = document.createElement('div');
    container.innerHTML = [
      '<p data-source-line-start="2" data-source-line-end="2">First alpha cache token here.</p>',
      '<p data-source-line-start="4" data-source-line-end="4">Second beta cache token there.</p>',
    ].join('');
    document.body.appendChild(container);

    const shiftedThread: ReviewThreadView = {
      id: 't1',
      source: 'review_thread',
      path: 'rfc/110.0002-demo.md',
      originalPath: 'rfc/110.0000-demo.md',
      startLine: 99, // shifted
      endLine: 99,
      isResolved: false,
      isOutdated: true,
      tier: 'member',
      promotedByMemberReply: false,
      anchor: { exact: 'cache token', prefix: 'Second beta ', suffix: ' there.' },
      comments: [],
    };
    const range = resolveAnchorRange(container, shiftedThread);
    expect(range?.toString()).toBe('cache token');
    expect(range?.startContainer.textContent).toContain('Second beta');

    const nativeGitHubThread: ReviewThreadView = {
      ...shiftedThread,
      id: 't2',
      startLine: 2,
      endLine: 2,
      isOutdated: false,
      anchor: null,
    };
    const fallbackRange = resolveAnchorRange(container, nativeGitHubThread);
    expect(fallbackRange?.toString()).toBe('First alpha cache token here.');
  });
});

describe('margin_ui routing, member tiering, and suggestions', () => {
  it('routes default and multi-repo paths with per-repo rfcDir', () => {
    const dirs = new Map([
      ['a2ui-project/rfc', 'rfcs'],
      ['flutter/rfc', 'rfc'],
    ]);
    expect(parseAppRoute('/', 'a2ui-project/rfc', dirs)).toEqual({
      kind: 'directory',
      repoKey: 'a2ui-project/rfc',
    });
    expect(parseAppRoute('/pr/12', 'a2ui-project/rfc', dirs)).toEqual({
      kind: 'pr',
      repoKey: 'a2ui-project/rfc',
      prNumber: 12,
    });
    expect(parseAppRoute('/flutter/rfc/pr/7', 'a2ui-project/rfc', dirs)).toEqual({
      kind: 'pr',
      repoKey: 'flutter/rfc',
      prNumber: 7,
    });
    expect(parseAppRoute('/flutter/rfc/rfc/110.0001-foo.md', 'a2ui-project/rfc', dirs)).toEqual({
      kind: 'rfc',
      repoKey: 'flutter/rfc',
      rfcPath: 'rfc/110.0001-foo.md',
    });
    expect(
      parseAppRoute(
        '/rfc/rfcs%2F000.0001-spec-driven-development.md',
        'a2ui-project/rfc',
        dirs,
      ),
    ).toEqual({
      kind: 'rfc',
      repoKey: 'a2ui-project/rfc',
      rfcPath: 'rfcs/000.0001-spec-driven-development.md',
    });
    expect(
      parseAppRoute('/rfc/000.0001-spec-driven-development.md', 'a2ui-project/rfc', dirs),
    ).toEqual({
      kind: 'rfc',
      repoKey: 'a2ui-project/rfc',
      rfcPath: 'rfcs/000.0001-spec-driven-development.md',
    });
  });

  it('expands member threads and promoted community threads, collapses unpromoted community threads', () => {
    const base: ReviewThreadView = {
      id: 't',
      source: 'review_thread',
      path: 'rfcs/100.0001-a.md',
      startLine: 1,
      endLine: 1,
      isResolved: false,
      isOutdated: false,
      tier: 'community',
      promotedByMemberReply: false,
      anchor: null,
      comments: [],
    };
    expect(shouldExpandThreadByDefault(base, false)).toBe(false);
    expect(shouldExpandThreadByDefault(base, true)).toBe(true);
    expect(shouldExpandThreadByDefault({ ...base, promotedByMemberReply: true }, false)).toBe(true);
    expect(shouldExpandThreadByDefault({ ...base, tier: 'member' }, false)).toBe(true);
  });

  it('extracts GitHub suggestion blocks cleanly', () => {
    const parsed = extractSuggestionBlock('Tighten wording:\n```suggestion\nUse 20s CDN cache.\n```');
    expect(parsed).toEqual({ prose: 'Tighten wording:', suggestedText: 'Use 20s CDN cache.' });
  });

  it('syntax-highlights fenced code blocks across core languages and safely escapes unknown ones', () => {
    const md = [
      '```dart',
      'final greeting = "hello";',
      '```',
      '```ts',
      'export const count: number = 42;',
      '```',
      '```python',
      'def greet(name: str) -> str:',
      '    return f"hi {name}"',
      '```',
      '```bash',
      'echo "ok" | cat',
      '```',
      '```swift',
      'let value: Int = 7',
      '```',
      '```kotlin',
      'val items = listOf("a", "b")',
      '```',
      '```markdown',
      '# Heading',
      '```',
      '```unknownlang',
      '<script>alert(1)</script>',
      '```',
    ].join('\n');
    const { html } = renderMarkdownWithLineMap(md, {
      repoKey: 'a2ui-project/rfc',
      ref: 'HEAD',
      rfcDir: 'rfcs',
    });
    expect(html).toContain('class="hljs language-dart"');
    expect(html).toContain('class="hljs-keyword"');
    expect(html).toContain('class="hljs language-ts"');
    expect(html).toContain('class="hljs language-python"');
    expect(html).toContain('class="hljs language-bash"');
    expect(html).toContain('class="hljs language-swift"');
    expect(html).toContain('class="hljs language-kotlin"');
    expect(html).toContain('class="hljs language-markdown"');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('resolves relative images against active docPath and wires internal PR .md links', () => {
    const md = [
      '# Appendix A',
      '',
      '![Adjacent](./arch.png)',
      '![Shared](../images/logo.svg)',
      'Back to [Main RFC](../000.0001-main.md).',
    ].join('\n');
    const { html } = renderMarkdownWithLineMap(md, {
      repoKey: 'a2ui-project/rfc',
      ref: 'abc123',
      rfcDir: 'rfcs',
      docPath: 'rfcs/000.0001/appendix-a.md',
      prDocPaths: new Set(['rfcs/000.0001-main.md', 'rfcs/000.0001/appendix-a.md']),
    });
    expect(html).toContain('path=rfcs%2F000.0001%2Farch.png');
    expect(html).toContain('path=rfcs%2Fimages%2Flogo.svg');
    expect(html).toContain('class="rfc-internal-doc-link"');
    expect(html).toContain('data-rfc-doc-path="rfcs/000.0001-main.md"');
  });
});

describe('live PR SSE updates', () => {
  function createMockEventSourceHub() {
    const sources: Array<{
      url: string;
      closed: boolean;
      listeners: Map<string, Set<(ev: MessageEvent<string>) => void>>;
      emit: (notice: PrEventNotice) => void;
    }> = [];

    const factory = (url: string): EventSourceLike => {
      const listeners = new Map<string, Set<(ev: MessageEvent<string>) => void>>();
      const record = {
        url,
        closed: false,
        listeners,
        emit: (notice: PrEventNotice) => {
          const set = listeners.get('pr-updated');
          if (!set) return;
          const ev = { data: JSON.stringify(notice) } as MessageEvent<string>;
          for (const fn of [...set]) fn(ev);
        },
      };
      sources.push(record);
      return {
        addEventListener: (type, fn) => {
          let set = listeners.get(type);
          if (!set) {
            set = new Set();
            listeners.set(type, set);
          }
          set.add(fn);
        },
        removeEventListener: (type, fn) => {
          listeners.get(type)?.delete(fn);
        },
        close: () => {
          record.closed = true;
        },
      };
    };

    return { sources, factory };
  }

  function makePrDetail(commentBodies: string[]): RfcPrDetail {
    return {
      number: 10,
      id: 'PR_10',
      title: 'RFC 000.0010: Live Updates',
      url: 'https://github.com/a2ui-project/rfc/pull/10',
      state: 'OPEN',
      isDraft: false,
      authorLogin: 'alice',
      authorAvatarUrl: '',
      headRefName: 'rfc/live',
      headRefOid: 'sha_1',
      isCrossRepository: false,
      rfcPath: 'rfcs/000.0010-live.md',
      markdown: '# Live Updates\n\nParagraph text here.\n',
      baseMarkdown: null,
      patch: '@@ -0,0 +1,3 @@\n+# Live Updates\n+\n+Paragraph text here.\n',
      approvals: [],
      reviewRequests: [],
      reviewDecision: null,
      shepherd: null,
      viewerCanApprove: false,
      viewerCanRequestReviews: false,
      viewerCanMarkReady: false,
      threads: commentBodies.map((body, idx) => ({
        id: `T_${idx}`,
        source: 'review_thread',
        path: 'rfcs/000.0010-live.md',
        startLine: 3,
        endLine: 3,
        isResolved: false,
        isOutdated: false,
        tier: 'member',
        promotedByMemberReply: false,
        anchor: { exact: 'Paragraph text', prefix: '', suffix: ' here.' },
        comments: [
          {
            id: `C_${idx}`,
            authorLogin: 'bob',
            authorAvatarUrl: '',
            authorAssociation: 'MEMBER',
            bodyMarkdown: body,
            createdAt: '2026-12-10T00:00:00Z',
            reactions: [],
          },
        ],
      })),
    };
  }

  it('debounces SSE bursts, defers refresh while replying, flushes on cancel, and closes on navigation', async () => {
    vi.useFakeTimers();
    try {
      const hub = createMockEventSourceHub();
      let prState = makePrDetail(['Initial comment']);
      let getPrCalls = 0;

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
                  displayName: 'A2UI RFCs',
                  rfcDir: 'rfcs',
                  publicReads: false,
                  isDefault: true,
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.startsWith('/api/me')) {
          return new Response(
            JSON.stringify({ authenticated: true, login: 'alice', avatarUrl: '', canPush: true }),
            { status: 200 },
          );
        }
        if (url.startsWith('/api/op/getRfcPr')) {
          getPrCalls += 1;
          return new Response(JSON.stringify(prState), { status: 200 });
        }
        if (url.startsWith('/api/op/listOpenRfcs')) {
          return new Response(JSON.stringify({ prs: [] }), { status: 200 });
        }
        if (url.startsWith('/api/op/listMergedRfcs')) {
          return new Response(JSON.stringify({ rfcs: [] }), { status: 200 });
        }
        if (url.startsWith('/api/op/getRepoIntro')) {
          return new Response(JSON.stringify({ markdown: null }), { status: 200 });
        }
        return new Response('{}', { status: 200 });
      });

      const api = new RfcApiClient(mockFetch as unknown as typeof fetch, hub.factory);
      const root = document.createElement('div');
      document.body.append(root);

      await mountRfcApp(root, api, '/pr/10');
      expect(getPrCalls).toBe(1);
      expect(hub.sources).toHaveLength(1);
      expect(hub.sources[0]?.url).toContain('/api/events?repo=a2ui-project%2Frfc&pr=10');

      // Burst of 5 SSE notices debounces into a single getRfcPr fetch when idle.
      prState = makePrDetail(['Initial comment', 'Second comment from GitHub']);
      for (let i = 0; i < 5; i++) {
        hub.sources[0]!.emit({
          repo: 'a2ui-project/rfc',
          prNumber: 10,
          kind: 'comment',
          action: 'created',
          updatedAt: 1000 + i,
          nonce: `burst-${i}`,
        });
      }
      await vi.advanceTimersByTimeAsync(550);
      expect(getPrCalls).toBe(2);
      expect(root.textContent).toContain('Second comment from GitHub');

      // Open an inline reply form -> incoming update shows banner instead of clobbering form.
      const replyBtn = Array.from(root.querySelectorAll('button')).find(
        (b) => b.textContent === 'Reply',
      );
      expect(replyBtn).toBeTruthy();
      replyBtn!.click();
      const textarea = root.querySelector<HTMLTextAreaElement>('.reply-form textarea');
      expect(textarea).toBeTruthy();
      textarea!.value = 'Draft in progress';

      prState = makePrDetail(['Initial comment', 'Second comment from GitHub', 'Third comment']);
      hub.sources[0]!.emit({
        repo: 'a2ui-project/rfc',
        prNumber: 10,
        kind: 'comment',
        action: 'created',
        updatedAt: 2000,
        nonce: 'during-reply',
      });
      await vi.advanceTimersByTimeAsync(550);
      expect(getPrCalls).toBe(2);
      const banner = root.querySelector<HTMLElement>('.pr-update-banner');
      expect(banner?.hidden).toBe(false);
      expect(root.querySelector<HTMLTextAreaElement>('.reply-form textarea')?.value).toBe(
        'Draft in progress',
      );

      // Canceling the reply form automatically flushes the deferred refresh and hides the banner.
      const cancelBtn = Array.from(root.querySelectorAll<HTMLButtonElement>('.reply-form button')).find(
        (b) => b.textContent === 'Cancel',
      );
      expect(cancelBtn).toBeTruthy();
      cancelBtn!.click();
      await vi.advanceTimersByTimeAsync(50);
      expect(getPrCalls).toBe(3);
      expect(banner?.hidden).toBe(true);
      expect(root.textContent).toContain('Third comment');

      // Navigating away closes the previous EventSource cleanly.
      await mountRfcApp(root, api, '/');
      expect(hub.sources[0]?.closed).toBe(true);
      root.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it('polls every 30s only when visible, skips false banners when unchanged, and stops on teardown', async () => {
    vi.useFakeTimers();
    try {
      const hub = createMockEventSourceHub();
      let prState = makePrDetail(['Initial comment']);
      let getPrCalls = 0;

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
                  displayName: 'A2UI RFCs',
                  rfcDir: 'rfcs',
                  publicReads: false,
                  isDefault: true,
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.startsWith('/api/me')) {
          return new Response(
            JSON.stringify({ authenticated: true, login: 'alice', avatarUrl: '', canPush: true }),
            { status: 200 },
          );
        }
        if (url.startsWith('/api/op/getRfcPr')) {
          getPrCalls += 1;
          return new Response(JSON.stringify(prState), { status: 200 });
        }
        if (url.startsWith('/api/op/listOpenRfcs')) {
          return new Response(JSON.stringify({ prs: [] }), { status: 200 });
        }
        if (url.startsWith('/api/op/listMergedRfcs')) {
          return new Response(JSON.stringify({ rfcs: [] }), { status: 200 });
        }
        if (url.startsWith('/api/op/getRepoIntro')) {
          return new Response(JSON.stringify({ markdown: null }), { status: 200 });
        }
        return new Response('{}', { status: 200 });
      });

      const api = new RfcApiClient(mockFetch as unknown as typeof fetch, hub.factory);
      const root = document.createElement('div');
      document.body.append(root);

      await mountRfcApp(root, api, '/pr/10');
      expect(getPrCalls).toBe(1);

      // Open reply form while no changes exist on GitHub -> 30s poll should NOT show banner.
      const replyBtn = Array.from(root.querySelectorAll('button')).find(
        (b) => b.textContent === 'Reply',
      );
      replyBtn!.click();
      await vi.advanceTimersByTimeAsync(30_100);
      expect(getPrCalls).toBe(2);
      const banner = root.querySelector<HTMLElement>('.pr-update-banner');
      expect(banner?.hidden).toBe(true);

      // Now GitHub has a new comment -> next 30s poll shows banner without wiping reply form.
      prState = makePrDetail(['Initial comment', 'Polled GitHub comment']);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(getPrCalls).toBe(3);
      expect(banner?.hidden).toBe(false);

      // Close reply form -> flushes deferred update immediately.
      const cancelBtn = Array.from(root.querySelectorAll<HTMLButtonElement>('.reply-form button')).find(
        (b) => b.textContent === 'Cancel',
      );
      cancelBtn!.click();
      await vi.advanceTimersByTimeAsync(50);
      expect(root.textContent).toContain('Polled GitHub comment');
      expect(banner?.hidden).toBe(true);

      // Navigate away -> polling interval stops.
      const callsBeforeNav = getPrCalls;
      await mountRfcApp(root, api, '/');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(getPrCalls).toBe(callsBeforeNav);
      root.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders actionable access-denied card naming the signed-in user on REPO_ACCESS_DENIED', async () => {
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
                displayName: 'A2UI RFCs',
                rfcDir: 'rfcs',
                publicReads: false,
                isDefault: true,
              },
              {
                key: 'flutter/rfc',
                owner: 'flutter',
                name: 'rfc',
                displayName: 'Flutter RFCs',
                rfcDir: 'rfc',
                publicReads: true,
                isDefault: false,
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith('/api/me')) {
        return new Response(
          JSON.stringify({ authenticated: true, login: 'newbie', avatarUrl: '', canPush: false }),
          { status: 200 },
        );
      }
      if (url.startsWith('/api/op/getRfcPr')) {
        return new Response(
          JSON.stringify({
            error: "Could not resolve to a Repository with the name 'a2ui-project/rfc'.",
            code: 'REPO_ACCESS_DENIED',
          }),
          { status: 403 },
        );
      }
      return new Response('{}', { status: 200 });
    });

    const api = new RfcApiClient(mockFetch as unknown as typeof fetch);
    const root = document.createElement('div');
    document.body.append(root);
    await mountRfcApp(root, api, '/pr/18');

    expect(root.textContent).toContain('Access required for a2ui-project/rfc');
    expect(root.textContent).toContain('@newbie');
    expect(root.textContent).toContain('Switch GitHub account');
    expect(root.textContent).toContain('Browse Flutter RFCs');
    root.remove();
  });
});

describe('renderMarkdownDiffWithLineMap', () => {
  it('renders inline word diffs, added/deleted blocks, code diffs, and preserves head anchor resolution', () => {
    const baseMd = [
      '# Proposal Title',
      '',
      'The old approach uses polling every minute.',
      '',
      'This paragraph will be removed.',
      '',
      '- Keep item',
      '- Old bullet text',
      '',
      '```ts',
      'const a = 1;',
      'const b = 2;',
      '```',
    ].join('\n');

    const headMd = [
      '# Proposal Title',
      '',
      'The new approach uses SSE streaming.',
      '',
      '- Keep item',
      '- Updated bullet text',
      '- Brand new bullet',
      '',
      '```ts',
      'const a = 1;',
      'const b = 3;',
      '```',
      '',
      'A newly added closing paragraph.',
    ].join('\n');

    const { html, headings, hasChanges } = renderMarkdownDiffWithLineMap(baseMd, headMd, {
      repoKey: 'a2ui-project/rfc',
      ref: 'headsha',
      rfcDir: 'rfcs',
    });

    expect(hasChanges).toBe(true);
    expect(headings.map((h) => h.text)).toEqual(['Proposal Title']);
    expect(html).toContain('<del class="md-diff-del" data-diff-deleted="true" data-base-line-start="3" data-base-line-end="3">old</del>');
    expect(html).toContain('<ins class="md-diff-ins">new</ins>');
    expect(html).toContain('md-diff-block-del');
    expect(html).toContain('md-diff-block-add');
    expect(html).toContain('md-diff-line-del');
    expect(html).toContain('md-diff-line-add');

    // Anchor resolution on head text ignores interleaved <del data-diff-deleted="true"> spans.
    const article = document.createElement('article');
    article.innerHTML = html;
    const thread: ReviewThreadView = {
      id: 'T1',
      source: 'review_thread',
      path: 'rfcs/000.0001-test.md',
      startLine: 3,
      endLine: 3,
      isResolved: false,
      isOutdated: false,
      tier: 'member',
      promotedByMemberReply: false,
      anchor: {
        exact: 'The new approach uses SSE streaming.',
        prefix: '',
        suffix: '',
      },
      comments: [],
    };
    const range = resolveAnchorRange(article, thread);
    expect(range).not.toBeNull();
    expect(range!.startContainer.textContent).toContain('The ');
    expect(range!.endContainer.textContent).toContain('.');

    // Selecting a deleted block extracts a LEFT-side anchor with base line numbers, and resolves back.
    const delBlock = article.querySelector<HTMLElement>('.md-diff-block-del');
    expect(delBlock).not.toBeNull();
    const delRange = document.createRange();
    delRange.selectNodeContents(delBlock!);
    const extractedLeft = extractAnchorFromRange(article, delRange);
    expect(extractedLeft).not.toBeNull();
    expect(extractedLeft!.side).toBe('LEFT');
    expect(extractedLeft!.startLine).toBe(5);
    expect(extractedLeft!.anchor.side).toBe('LEFT');

    const leftThread: ReviewThreadView = {
      id: 'T_LEFT',
      source: 'review_thread',
      path: 'rfcs/000.0001-test.md',
      startLine: extractedLeft!.startLine,
      endLine: extractedLeft!.endLine,
      side: 'LEFT',
      isResolved: false,
      isOutdated: false,
      tier: 'member',
      promotedByMemberReply: false,
      anchor: extractedLeft!.anchor,
      comments: [],
    };
    const resolvedLeft = resolveAnchorRange(article, leftThread);
    expect(resolvedLeft).not.toBeNull();
    expect(resolvedLeft!.toString()).toContain('This paragraph will be removed.');

    // parseLeftDiffHunkLines extracts base-side deleted and context line numbers.
    const leftLines = parseLeftDiffHunkLines('@@ -4,4 +4,2 @@\n keep\n-removed 1\n-removed 2\n+added\n keep2\n');
    expect(leftLines.has(4)).toBe(true);
    expect(leftLines.has(5)).toBe(true);
    expect(leftLines.has(6)).toBe(true);
    expect(leftLines.has(7)).toBe(true);

    // resolveAnchorRanges splits a non-diffSpan RIGHT highlight around inline <del> spans.
    const splitRanges = resolveAnchorRanges(article, thread);
    expect(splitRanges.length).toBeGreaterThanOrEqual(2);
    expect(splitRanges.map((r) => r.toString()).join('')).toBe(
      'The new approach uses SSE streaming.',
    );

    // paintHighlights accepts an array of activeRanges.
    const highlightsMap = new Map<string, unknown>();
    const prevCSS = (globalThis as { CSS?: unknown }).CSS;
    const prevHighlight = (globalThis as { Highlight?: unknown }).Highlight;
    class FakeHighlight {
      ranges: Range[];
      constructor(...ranges: Range[]) {
        this.ranges = ranges;
      }
    }
    (globalThis as { CSS?: unknown }).CSS = { highlights: highlightsMap };
    (globalThis as { Highlight?: unknown }).Highlight = FakeHighlight;
    try {
      paintHighlights([], [], splitRanges);
      const activeHl = highlightsMap.get('a2ui-active') as FakeHighlight | undefined;
      expect(activeHl?.ranges).toHaveLength(splitRanges.length);
    } finally {
      (globalThis as { CSS?: unknown }).CSS = prevCSS;
      (globalThis as { Highlight?: unknown }).Highlight = prevHighlight;
    }
  });
});

describe('renderCommentMarkdown comment link interception', () => {
  it('renders bare comment URLs as chips with same-PR hover preview and preserves custom link labels', () => {
    const allowed = new Set(['a2ui-project/rfc', 'flutter/rfc']);
    const commentPreviews = new Map([
      [
        'discussion_r99',
        {
          authorLogin: 'alice',
          snippet: 'Should we make this optional…',
          fullPreview: 'Should we make this optional for v1?',
          isResolved: false,
        },
      ],
    ]);
    const html = renderCommentMarkdown(
      'See [earlier](https://github.com/a2ui-project/rfc/pull/10#discussion_r99), https://github.com/a2ui-project/rfc/pull/10#discussion_r99, https://github.com/flutter/rfc/pull/4#issuecomment-77, and https://github.com/other/repo/pull/1#discussion_r1.',
      {
        repoKey: 'a2ui-project/rfc',
        currentPrNumber: 10,
        allowedRepoKeys: allowed,
        reviewerOrigin: 'https://rfc.example.com',
        defaultRepoKey: 'a2ui-project/rfc',
        commentPreviews,
      },
    );

    expect(html).toContain(
      '<a href="https://rfc.example.com/a2ui-project/rfc/pr/10#discussion_r99" class="rfc-comment-link" data-comment-repo="a2ui-project/rfc" data-comment-pr="10" data-comment-anchor="discussion_r99" data-github-url="https://github.com/a2ui-project/rfc/pull/10#discussion_r99" data-comment-preview="@alice: Should we make this optional for v1?">earlier</a>',
    );
    expect(html).toContain('class="rfc-comment-link rfc-comment-chip"');
    expect(html).toContain('<span class="rfc-comment-chip-author">@alice</span>');
    expect(html).toContain('Should we make this optional…');
    expect(html).toContain('flutter/rfc#4 (comment)');
    expect(html).toContain(
      '<a href="https://github.com/other/repo/pull/1#discussion_r1" target="_blank" rel="noopener noreferrer">',
    );
  });

  it('renders GFM tables and task-list checkboxes in comments', () => {
    const html = renderCommentMarkdown(
      '| Key | Value |\n| --- | --- |\n| a | 1 |\n\n- [ ] Todo\n- [x] Done',
      'a2ui-project/rfc',
    );
    expect(html).toContain('<table>');
    expect(html).toContain('<thead>');
    expect(html).toContain('<td>1</td>');
    expect(html).toContain('<input type="checkbox" disabled />');
    expect(html).toContain('<input type="checkbox" disabled checked />');
  });
});
