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
  classifyThreadTier,
  extractSuggestionBlock,
  formatAnchorFooter,
  normalizeThreadPath,
  parseAnchorFooter,
} from './types.js';

describe('anchor footer round-trip', () => {
  it('formats and parses a standard anchor footer', () => {
    const footer = formatAnchorFooter({
      exact: 'streaming tables',
      prefix: 'support for ',
      suffix: ' in v1.0',
    });
    const raw = `Should this be optional?\n\n${footer}`;
    const parsed = parseAnchorFooter(raw);
    expect(parsed.bodyMarkdown).toBe('Should this be optional?');
    expect(parsed.anchor).toEqual({
      exact: 'streaming tables',
      prefix: 'support for ',
      suffix: ' in v1.0',
    });
  });

  it('truncates exact text at 280 chars and context at 32 chars', () => {
    const longExact = 'a'.repeat(400);
    const longPrefix = 'p'.repeat(50);
    const longSuffix = 's'.repeat(50);
    const parsed = parseAnchorFooter(
      `Note\n${formatAnchorFooter({ exact: longExact, prefix: longPrefix, suffix: longSuffix })}`,
    );
    expect(parsed.anchor?.exact.length).toBe(280);
    expect(parsed.anchor?.prefix.length).toBe(32);
    expect(parsed.anchor?.suffix.length).toBe(32);
  });

  it('round-trips optional diffSpan and truncates its fields', () => {
    const footer = formatAnchorFooter({
      exact: 'The new approach',
      prefix: 'Use ',
      suffix: ' today',
      diffSpan: {
        exact: 'The oldnew approach',
        prefix: 'Use ',
        suffix: ' today',
      },
    });
    const parsed = parseAnchorFooter(`Body\n\n${footer}`);
    expect(parsed.anchor?.diffSpan).toEqual({
      exact: 'The oldnew approach',
      prefix: 'Use ',
      suffix: ' today',
    });
  });

  it('degrades gracefully on malformed JSON footers', () => {
    const parsed = parseAnchorFooter('Hello\n<!-- a2ui-anchor:v1 {not-json} -->');
    expect(parsed.bodyMarkdown).toBe('Hello');
    expect(parsed.anchor).toBeNull();
  });
});

describe('classifyThreadTier', () => {
  it('marks repo members and allowlisted reviewers as member tier', () => {
    expect(classifyThreadTier('MEMBER', 'alice', new Set(), false)).toEqual({
      tier: 'member',
      promotedByMemberReply: false,
    });
    expect(classifyThreadTier('NONE', 'wg_ext', new Set(['wg_ext']), false)).toEqual({
      tier: 'member',
      promotedByMemberReply: false,
    });
  });

  it('marks non-members as community tier and promotes on member reply', () => {
    expect(classifyThreadTier('NONE', 'outsider', new Set(), false)).toEqual({
      tier: 'community',
      promotedByMemberReply: false,
    });
    expect(classifyThreadTier('FIRST_TIME_CONTRIBUTOR', 'outsider', new Set(), true)).toEqual({
      tier: 'community',
      promotedByMemberReply: true,
    });
  });
});

describe('normalizeThreadPath', () => {
  it('rewrites AAA.0000 draft paths to the canonical permanent path for default rfcs/ and custom rfc/', () => {
    expect(
      normalizeThreadPath('rfcs/100.0000-foo.md', 'rfcs/100.0004-foo.md'),
    ).toBe('rfcs/100.0004-foo.md');
    expect(
      normalizeThreadPath('rfc/110.0000-bar.md', 'rfc/110.0002-bar.md', 'rfc'),
    ).toBe('rfc/110.0002-bar.md');
  });

  it('maps renamed companion document paths using renamedPathMap', () => {
    const renamed = new Map([['rfcs/appendix_old.md', 'rfcs/appendix_new.md']]);
    expect(
      normalizeThreadPath('rfcs/appendix_old.md', 'rfcs/100.0004-foo.md', 'rfcs', renamed),
    ).toBe('rfcs/appendix_new.md');
  });
});

describe('extractSuggestionBlock', () => {
  it('extracts standard 3-backtick suggestions', () => {
    const body = 'Consider rewording:\n```suggestion\nline one\nline two\n```';
    expect(extractSuggestionBlock(body)).toEqual({
      prose: 'Consider rewording:',
      suggestedText: 'line one\nline two',
    });
  });

  it('extracts 4-backtick suggestions wrapping nested fenced code blocks', () => {
    const body = 'Update snippet:\n````suggestion\n```ts\nconst x = 2;\n```\n````';
    expect(extractSuggestionBlock(body)).toEqual({
      prose: 'Update snippet:',
      suggestedText: '```ts\nconst x = 2;\n```',
    });
  });

  it('extracts empty suggestion blocks for line deletions', () => {
    const body = 'Remove this line:\n```suggestion\n```';
    expect(extractSuggestionBlock(body)).toEqual({
      prose: 'Remove this line:',
      suggestedText: '',
    });
  });
});
