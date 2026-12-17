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
  extractFrontmatterDiff,
  renderFrontmatterDiffHtml,
  renderMarkdownDiffWithLineMap,
  splitHighlightedHtmlLines,
  wordOverlapSimilarity,
} from './markdown_diff.js';

const OPTS = {
  repoKey: 'a2ui-project/rfc',
  ref: 'abc123',
  rfcDir: 'rfcs',
  docPath: 'rfcs/000.0001-test.md',
  prDocPaths: new Set(['rfcs/000.0001-test.md', 'rfcs/appendix.md']),
};

describe('markdown_diff inline formatting, similarity gate, and coverage', () => {
  it('inline token diff preserves bold, inlineCode, links, and KaTeX while diffing words', () => {
    const base = 'Use **old** `foo()` with [appendix](appendix.md) and $x + 1$.';
    const head = 'Use **new** `foo()` with [appendix](appendix.md) and $x + 1$.';
    const { html } = renderMarkdownDiffWithLineMap(base, head, OPTS);

    expect(html).toContain('<del class="md-diff-del"');
    expect(html).toContain('<strong>old</strong>');
    expect(html).toContain('<ins class="md-diff-ins"><strong>new</strong></ins>');
    expect(html).toContain('<code>foo()</code>');
    expect(html).toContain('class="rfc-internal-doc-link"');
    expect(html).toContain('katex');
  });

  it('inline token diff sanitizes javascript hrefs and strips raw html nodes', () => {
    const base = 'Click [bad](javascript:alert(1)) <script>evil()</script> now.';
    const head = 'Click [bad](javascript:alert(1)) <script>evil()</script> later.';
    const { html } = renderMarkdownDiffWithLineMap(base, head, OPTS);

    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('<script>');
    expect(html).toContain('href="#"');
  });

  it('similarity gate pairs >= 0.35 and splits unrelated bullets/rows', () => {
    expect(wordOverlapSimilarity('the quick brown fox', 'the quick red fox')).toBeGreaterThanOrEqual(
      0.35,
    );
    expect(
      wordOverlapSimilarity('alpha beta gamma delta', 'epsilon zeta eta theta'),
    ).toBeLessThan(0.35);

    const base = '- First bullet about streaming SSE events\n';
    const head = '- Completely unrelated topic covering database sharding\n';
    const { html } = renderMarkdownDiffWithLineMap(base, head, OPTS);

    expect(html).toContain('md-diff-block-del');
    expect(html).toContain('md-diff-block-add');
    expect(html).not.toContain('md-diff-item-changed');
  });

  it('table header row edits render inline diffs in thead', () => {
    const base = '| Old Name | Value |\n| --- | --- |\n| a | 1 |\n';
    const head = '| New Name | Value |\n| --- | --- |\n| a | 1 |\n';
    const { html } = renderMarkdownDiffWithLineMap(base, head, OPTS);

    expect(html).toContain('<thead>');
    expect(html).toContain('<del class="md-diff-del"');
    expect(html).toContain('Old');
    expect(html).toContain('<ins class="md-diff-ins">New</ins>');
  });

  it('splitHighlightedHtmlLines balances multi-line comment spans in code diffs', () => {
    const balanced = splitHighlightedHtmlLines(
      '<span class="hljs-comment">/* line 1\nline 2 */</span>\nconst x = 1;',
    );
    expect(balanced).toEqual([
      '<span class="hljs-comment">/* line 1</span>',
      '<span class="hljs-comment">line 2 */</span>',
      'const x = 1;',
    ]);

    const base = '```ts\n/* comment\nold line */\nconst x = 1;\n```';
    const head = '```ts\n/* comment\nnew line */\nconst x = 1;\n```';
    const { html } = renderMarkdownDiffWithLineMap(base, head, OPTS);
    expect(html).toContain('class="md-diff-line md-diff-line-del" data-diff-deleted="true" data-base-line-start="3"');
    expect(html).toContain('class="md-diff-line md-diff-line-add" data-source-line-start="3"');
    expect(html).toContain('hljs-comment');
  });

  it('extractFrontmatterDiff detects status and author changes', () => {
    const base = '---\ntitle: Test\nstatus: Draft\nauthors:\n  - alice\n---\n\nHello.\n';
    const head = '---\ntitle: Test\nstatus: Accepted\nauthors:\n  - alice\n  - bob\n---\n\nHello.\n';
    const entries = extractFrontmatterDiff(base, head);
    expect(entries).toEqual([
      { key: 'status', before: 'Draft', after: 'Accepted' },
      { key: 'authors', before: 'alice', after: 'alice, bob' },
    ]);

    const strip = renderFrontmatterDiffHtml(entries);
    expect(strip).toContain('md-diff-frontmatter');
    expect(strip).toContain('Draft');
    expect(strip).toContain('Accepted');
  });

  it('preserves block children (fenced code / nested lists) in modified list items without dropping them', () => {
    const base = '- Intro step\n\n  ```ts\n  const a = 1;\n  ```\n';
    const head = '- Intro step updated\n\n  ```ts\n  const a = 2;\n  ```\n';
    const { html } = renderMarkdownDiffWithLineMap(base, head, OPTS);

    expect(html).toContain('md-diff-block-del');
    expect(html).toContain('md-diff-block-add');
    expect(html).toContain('const');
    expect(html).toContain('2');
  });
});
