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

import {
  buildCommentPreviewMap,
  buildReviewerCommentUrl,
  COMMENT_ANCHOR_RE,
  extractGitHubCommentAnchor,
  formatCrossPrCommentChipLabel,
  parseGitHubCommentLink,
  stripCommentMarkdownToPlainText,
  translateReviewerLinksToGitHub,
  truncateWithEllipsis,
} from './comment_links.js';

const ORIGIN = 'https://a2ui-rfc-reviewer.run.app';
const ALLOWED = new Set(['a2ui-project/rfc', 'flutter/rfc']);

describe('comment_links URL parsing and rewriting', () => {
  it('extractGitHubCommentAnchor parses discussion_r, issuecomment, and Files-tab r anchors', () => {
    expect(
      extractGitHubCommentAnchor('https://github.com/a2ui-project/rfc/pull/10#discussion_r12345'),
    ).toBe('discussion_r12345');
    expect(
      extractGitHubCommentAnchor('https://github.com/a2ui-project/rfc/pull/10#issuecomment-98765'),
    ).toBe('issuecomment-98765');
    expect(
      extractGitHubCommentAnchor('https://github.com/a2ui-project/rfc/pull/10/files#r555'),
    ).toBe('discussion_r555');
    expect(extractGitHubCommentAnchor('https://github.com/a2ui-project/rfc/pull/10#top')).toBeNull();
    expect(extractGitHubCommentAnchor(undefined)).toBeNull();

    // Selector-injection guard
    expect(COMMENT_ANCHOR_RE.test('discussion_r123')).toBe(true);
    expect(COMMENT_ANCHOR_RE.test('issuecomment-456')).toBe(true);
    expect(COMMENT_ANCHOR_RE.test('discussion_r1"]')).toBe(false);
  });

  it('parseGitHubCommentLink validates host/origin, allowlist, canonical casing, and issues URLs', () => {
    expect(
      parseGitHubCommentLink(
        'https://github.com/A2UI-Project/RFC/pull/10#discussion_r42',
        ALLOWED,
        ORIGIN,
        'a2ui-project/rfc',
      ),
    ).toEqual({ repoKey: 'a2ui-project/rfc', prNumber: 10, anchor: 'discussion_r42' });

    // Plain GitHub Issue comments must NOT be rewritten to PR routes
    expect(
      parseGitHubCommentLink(
        'https://github.com/flutter/rfc/issues/7#issuecomment-99',
        ALLOWED,
        ORIGIN,
        'a2ui-project/rfc',
      ),
    ).toBeNull();

    // Same-origin reviewer URL (bare default repo)
    expect(
      parseGitHubCommentLink(
        `${ORIGIN}/pr/10#discussion_r42`,
        ALLOWED,
        ORIGIN,
        'a2ui-project/rfc',
      ),
    ).toEqual({ repoKey: 'a2ui-project/rfc', prNumber: 10, anchor: 'discussion_r42' });

    // Non-allowlisted repo or lookalike host must be rejected
    expect(
      parseGitHubCommentLink('https://github.com/other/repo/pull/1#discussion_r1', ALLOWED),
    ).toBeNull();
    expect(
      parseGitHubCommentLink('https://evil-github.com/a2ui-project/rfc/pull/1#discussion_r1', ALLOWED),
    ).toBeNull();
    expect(
      parseGitHubCommentLink('javascript:alert(1)#discussion_r1', ALLOWED),
    ).toBeNull();
  });

  it('translateReviewerLinksToGitHub rewrites explicit/default repo URLs while skipping fenced and multi-backtick code spans and preserving trailing punctuation', () => {
    const md = [
      `See (${ORIGIN}/pr/10#discussion_r11).`,
      `Also [this thread](${ORIGIN}/flutter/rfc/pr/5?file=rfcs%2Ffoo.md#issuecomment-22)!`,
      `Inline code: \`${ORIGIN}/pr/10#discussion_r33\` and \`\`${ORIGIN}/pr/10#discussion_r44 with \` tick\`\`.`,
      '```md',
      `${ORIGIN}/pr/10#discussion_r55`,
      '```',
      `After fence: ${ORIGIN}/a2ui-project/rfc/pr/12#discussion_r66.`,
    ].join('\n');

    const out = translateReviewerLinksToGitHub(md, ORIGIN, 'a2ui-project/rfc');
    expect(out).toContain('See (https://github.com/a2ui-project/rfc/pull/10#discussion_r11).');
    expect(out).toContain(
      'Also [this thread](https://github.com/flutter/rfc/pull/5#issuecomment-22)!',
    );
    expect(out).toContain(`Inline code: \`${ORIGIN}/pr/10#discussion_r33\``);
    expect(out).toContain(`\`\`${ORIGIN}/pr/10#discussion_r44 with \` tick\`\`.`);
    expect(out).toContain(`\`\`\`md\n${ORIGIN}/pr/10#discussion_r55\n\`\`\``);
    expect(out).toContain(
      'After fence: https://github.com/a2ui-project/rfc/pull/12#discussion_r66.',
    );

    expect(buildReviewerCommentUrl(ORIGIN, 'a2ui-project/rfc', 10, 'discussion_r11')).toBe(
      `${ORIGIN}/a2ui-project/rfc/pr/10#discussion_r11`,
    );
  });

  it('builds plain-text snippets, preview maps, and cross-PR chip labels', () => {
    expect(
      stripCommentMarkdownToPlainText('**Should** we make [this](https://example.com) `optional`?'),
    ).toBe('Should we make this optional?');
    expect(truncateWithEllipsis('Should we make this optional for v1?', 25)).toBe(
      'Should we make this…',
    );
    expect(
      formatCrossPrCommentChipLabel(
        { repoKey: 'a2ui-project/rfc', prNumber: 12, anchor: 'discussion_r1' },
        'a2ui-project/rfc',
      ),
    ).toBe('#12 (comment)');
    expect(
      formatCrossPrCommentChipLabel(
        { repoKey: 'flutter/rfc', prNumber: 7, anchor: 'discussion_r1' },
        'a2ui-project/rfc',
      ),
    ).toBe('flutter/rfc#7 (comment)');

    const previews = buildCommentPreviewMap([
      {
        id: 'T1',
        source: 'review_thread',
        path: 'rfcs/000.0001-test.md',
        startLine: 1,
        endLine: 1,
        isResolved: true,
        isOutdated: false,
        tier: 'member',
        promotedByMemberReply: false,
        anchor: null,
        comments: [
          {
            id: 'C1',
            url: 'https://github.com/a2ui-project/rfc/pull/10#discussion_r99',
            authorLogin: 'alice',
            authorAvatarUrl: '',
            authorAssociation: 'MEMBER',
            bodyMarkdown: 'Should we make this optional for v1?',
            createdAt: '2026-12-10T00:00:00Z',
            reactions: [],
          },
        ],
      },
    ]);
    expect(previews.get('discussion_r99')).toEqual({
      authorLogin: 'alice',
      snippet: 'Should we make this optional…',
      fullPreview: 'Should we make this optional for v1?',
      isResolved: true,
    });
  });
});
