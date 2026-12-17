// @vitest-environment jsdom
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

import type { ReviewThreadView } from '../../shared/types.js';
import {
  clampLineRangeToHunk,
  extractAnchorFromRange,
  resolveAnchorRange,
  resolveAnchorRanges,
} from './anchor_engine.js';

function makeThread(overrides: Partial<ReviewThreadView>): ReviewThreadView {
  return {
    id: 't1',
    source: 'review_thread',
    path: 'rfcs/000.0001-test.md',
    startLine: 5,
    endLine: 5,
    side: 'RIGHT',
    isResolved: false,
    isOutdated: false,
    tier: 'member',
    promotedByMemberReply: false,
    anchor: null,
    comments: [],
    ...overrides,
  };
}

describe('extractAnchorFromRange & resolveAnchorRanges (mixed diff selections)', () => {
  it('mixed drag del-to-head emits RIGHT with clean exact and full diffSpan', () => {
    const root = document.createElement('div');
    root.innerHTML =
      '<p data-source-line-start="5" data-source-line-end="5">The <del class="md-diff-del" data-diff-deleted="true" data-base-line-start="5" data-base-line-end="5">old</del><ins class="md-diff-ins">new</ins> approach works.</p>';
    const delText = root.querySelector('del')!.firstChild as Text;
    const insText = root.querySelector('ins')!.firstChild as Text;

    const range = document.createRange();
    range.setStart(delText, 0);
    range.setEnd(insText, 3);

    const extracted = extractAnchorFromRange(root, range);
    expect(extracted).not.toBeNull();
    expect(extracted!.side).toBe('RIGHT');
    expect(extracted!.startLine).toBe(5);
    expect(extracted!.anchor.exact).toBe('new');
    expect(extracted!.anchor.prefix).toBe('The ');
    expect(extracted!.anchor.suffix).toBe(' approach works.');
    expect(extracted!.anchor.diffSpan?.exact).toBe('oldnew');

    const thread = makeThread({ anchor: extracted!.anchor });
    const diffRanges = resolveAnchorRanges(root, thread);
    expect(diffRanges).toHaveLength(1);
    expect(diffRanges[0]!.toString()).toBe('oldnew');
  });

  it('mixed drag head-across-del highlights full diffSpan when Diff ON and falls back to clean exact when Diff OFF', () => {
    const diffRoot = document.createElement('div');
    diffRoot.innerHTML =
      '<p data-source-line-start="5" data-source-line-end="5">The <del class="md-diff-del" data-diff-deleted="true" data-base-line-start="5" data-base-line-end="5">old</del><ins class="md-diff-ins">new</ins> approach works.</p>';
    const p = diffRoot.querySelector('p')!;
    const range = document.createRange();
    range.setStart(p.firstChild as Text, 0);
    range.setEnd(p.lastChild as Text, ' approach'.length);

    const extracted = extractAnchorFromRange(diffRoot, range);
    expect(extracted).not.toBeNull();
    expect(extracted!.side).toBe('RIGHT');
    expect(extracted!.anchor.exact).toBe('The new approach');
    expect(extracted!.anchor.diffSpan?.exact).toBe('The oldnew approach');

    const thread = makeThread({ anchor: extracted!.anchor });
    // Diff ON: highlights full dragged span including <del>
    const onRanges = resolveAnchorRanges(diffRoot, thread);
    expect(onRanges).toHaveLength(1);
    expect(onRanges[0]!.toString()).toBe('The oldnew approach');

    // Diff OFF: falls back cleanly to exact head text
    const cleanRoot = document.createElement('div');
    cleanRoot.innerHTML =
      '<p data-source-line-start="5" data-source-line-end="5">The new approach works.</p>';
    const offRanges = resolveAnchorRanges(cleanRoot, thread);
    expect(offRanges).toHaveLength(1);
    expect(offRanges[0]!.toString()).toBe('The new approach');
  });

  it('pure del drag with trailing space in parent p still emits LEFT', () => {
    const root = document.createElement('div');
    root.innerHTML =
      '<p data-source-line-start="5" data-source-line-end="5">Use <del class="md-diff-del" data-diff-deleted="true" data-base-line-start="4" data-base-line-end="4">legacy mode</del> now.</p>';
    const p = root.querySelector('p')!;
    const delText = root.querySelector('del')!.firstChild as Text;
    const afterText = p.lastChild as Text;

    const range = document.createRange();
    range.setStart(delText, 0);
    // Include single trailing space from parent <p>
    range.setEnd(afterText, 1);

    const extracted = extractAnchorFromRange(root, range);
    expect(extracted).not.toBeNull();
    expect(extracted!.side).toBe('LEFT');
    expect(extracted!.startLine).toBe(4);
    expect(extracted!.anchor.exact).toBe('legacy mode');
    expect(extracted!.anchor.side).toBe('LEFT');
    expect(extracted!.anchor.diffSpan).toBeUndefined();
  });

  it('resolveAnchorRanges splits non-diffSpan RIGHT range around inline del', () => {
    const root = document.createElement('div');
    root.innerHTML =
      '<p data-source-line-start="5" data-source-line-end="5">The <del class="md-diff-del" data-diff-deleted="true" data-base-line-start="5" data-base-line-end="5">old</del><ins class="md-diff-ins">new</ins> approach works.</p>';
    const thread = makeThread({
      anchor: {
        exact: 'The new approach',
        prefix: '',
        suffix: ' works.',
      },
    });

    const split = resolveAnchorRanges(root, thread);
    expect(split).toHaveLength(2);
    expect(split.map((r) => r.toString())).toEqual(['The ', 'new approach']);

    // resolveAnchorRange still returns a single spanning Range for backwards compatibility
    const spanning = resolveAnchorRange(root, thread);
    expect(spanning).not.toBeNull();
    expect(spanning!.endContainer.textContent).toContain('approach');
  });
});

describe('clampLineRangeToHunk', () => {
  it('handles full, partial, disjoint two-hunk gap, and empty intersections', () => {
    const hunks = new Set([10, 11, 12, 13, 25, 26, 27, 28, 29]);

    // Full overlap
    expect(clampLineRangeToHunk(hunks, 10, 13)).toEqual({ startLine: 10, endLine: 13 });
    // Partial overlap (lines 8-9 outside hunk)
    expect(clampLineRangeToHunk(hunks, 8, 12)).toEqual({ startLine: 10, endLine: 12 });
    // Disjoint two-hunk gap: picks longer contiguous run (25..29, len 5 vs 10..13, len 4)
    expect(clampLineRangeToHunk(hunks, 10, 29)).toEqual({ startLine: 25, endLine: 29 });
    // Tie-break toward startLine (10..13 len 4 vs 25..28 len 4)
    expect(clampLineRangeToHunk(hunks, 10, 28)).toEqual({ startLine: 10, endLine: 13 });
    // Disjoint / empty
    expect(clampLineRangeToHunk(hunks, 15, 22)).toBeNull();
    expect(clampLineRangeToHunk(new Set(), 1, 5)).toBeNull();
  });
});
