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

import type {
  AnchorDiffSpan,
  AnchorSelectorV1,
  DiffSide,
  ReviewThreadView,
} from '../../shared/types.js';

/**
 * Parses a unified GitHub PR file `patch` string and returns the set of 1-based RIGHT-side
 * line numbers that belong to PR diff hunks (valid targets for native PR review threads).
 */
export function parseDiffHunkLines(patch: string): Set<number> {
  const lines = new Set<number>();
  if (!patch) return lines;
  let currentLine = 0;
  for (const rawLine of patch.split('\n')) {
    const hunkMatch = rawLine.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunkMatch) {
      currentLine = Number(hunkMatch[1]);
      continue;
    }
    if (currentLine === 0) continue;
    if (rawLine.startsWith('-')) {
      continue;
    }
    if (rawLine.startsWith('+') || rawLine.startsWith(' ')) {
      lines.add(currentLine);
      currentLine++;
    }
  }
  return lines;
}

/**
 * Parses a unified GitHub PR file `patch` string and returns the set of 1-based LEFT-side
 * (base-file) line numbers that belong to PR diff hunks (valid targets for `side: LEFT` threads).
 */
export function parseLeftDiffHunkLines(patch: string): Set<number> {
  const lines = new Set<number>();
  if (!patch) return lines;
  let currentLine = 0;
  for (const rawLine of patch.split('\n')) {
    const hunkMatch = rawLine.match(/^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/);
    if (hunkMatch) {
      currentLine = Number(hunkMatch[1]);
      continue;
    }
    if (currentLine === 0) continue;
    if (rawLine.startsWith('+')) {
      continue;
    }
    if (rawLine.startsWith('-') || rawLine.startsWith(' ')) {
      lines.add(currentLine);
      currentLine++;
    }
  }
  return lines;
}

/** Checks whether a 1-based line range is fully inside the PR's diff hunks. */
export function isLineRangeInDiffHunks(
  hunkLines: ReadonlySet<number>,
  startLine: number,
  endLine: number,
): boolean {
  if (hunkLines.size === 0 || startLine < 1 || endLine < startLine) {
    return false;
  }
  for (let line = startLine; line <= endLine; line++) {
    if (!hunkLines.has(line)) return false;
  }
  return true;
}

/**
 * Finds the longest gap-free contiguous subset of `[startLine..endLine]` present in `hunkLines`
 * (tie-breaking toward `startLine`). Returns `null` when no line in the range is in `hunkLines`.
 */
export function clampLineRangeToHunk(
  hunkLines: ReadonlySet<number>,
  startLine: number,
  endLine: number,
): { startLine: number; endLine: number } | null {
  if (hunkLines.size === 0 || startLine < 1 || endLine < startLine) {
    return null;
  }
  let bestStart = 0;
  let bestEnd = -1;
  let runStart = 0;

  for (let line = startLine; line <= endLine; line++) {
    if (hunkLines.has(line)) {
      if (runStart === 0) runStart = line;
      if (line - runStart > bestEnd - bestStart) {
        bestStart = runStart;
        bestEnd = line;
      }
    } else {
      runStart = 0;
    }
  }
  return bestEnd >= bestStart && bestStart > 0 ? { startLine: bestStart, endLine: bestEnd } : null;
}

function isInsideDeletedDiff(node: Node | null): boolean {
  let curr: Node | null = node;
  while (curr) {
    if (curr instanceof HTMLElement && curr.dataset.diffDeleted === 'true') {
      return true;
    }
    curr = curr.parentNode;
  }
  return false;
}

/** Finds the closest enclosing block element carrying `data-source-line-start`. */
export function findSourceBlock(node: Node | null): HTMLElement | null {
  if (isInsideDeletedDiff(node)) return null;
  let curr: Node | null = node;
  while (curr) {
    if (curr instanceof HTMLElement && curr.dataset.sourceLineStart) {
      return curr;
    }
    curr = curr.parentNode;
  }
  return null;
}

/** Finds the closest enclosing deleted diff element carrying `data-base-line-start`. */
export function findBaseBlock(node: Node | null): HTMLElement | null {
  let curr: Node | null = node;
  while (curr) {
    if (curr instanceof HTMLElement && curr.dataset.baseLineStart) {
      return curr;
    }
    curr = curr.parentNode;
  }
  return null;
}

interface RangeTextSlice {
  readonly node: Text;
  readonly text: string;
  readonly sliceStart: number;
  readonly isDeleted: boolean;
}

function collectTextSlicesInRange(root: HTMLElement, range: Range): RangeTextSlice[] {
  const doc = root.ownerDocument ?? document;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const slices: RangeTextSlice[] = [];
  const nodeRange = doc.createRange();
  let curr = walker.nextNode();
  while (curr) {
    const textNode = curr as Text;
    if (textNode.data.length > 0) {
      nodeRange.selectNodeContents(textNode);
      const endsAtOrBeforeStart =
        nodeRange.compareBoundaryPoints(Range.START_TO_END, range) <= 0;
      const startsAtOrAfterEnd =
        nodeRange.compareBoundaryPoints(Range.END_TO_START, range) >= 0;
      if (!endsAtOrBeforeStart && !startsAtOrAfterEnd) {
        const sliceStart = textNode === range.startContainer ? range.startOffset : 0;
        const sliceEnd = textNode === range.endContainer ? range.endOffset : textNode.data.length;
        if (sliceEnd > sliceStart) {
          slices.push({
            node: textNode,
            text: textNode.data.slice(sliceStart, sliceEnd),
            sliceStart,
            isDeleted: isInsideDeletedDiff(textNode),
          });
        }
      }
      if (startsAtOrAfterEnd) break;
    }
    curr = walker.nextNode();
  }
  return slices;
}

function extractContextForSlices(
  container: Node,
  slices: readonly RangeTextSlice[],
  exact: string,
  includeDeleted: boolean,
): { prefix: string; suffix: string } {
  const nodes = collectTextNodes(container, includeDeleted);
  const fullText = nodes.map((n) => n.node.data).join('');
  const firstNonEmpty = slices.find((s) => s.text.trim().length > 0);
  if (!firstNonEmpty) return { prefix: '', suffix: '' };

  const leadingWs = firstNonEmpty.text.length - firstNonEmpty.text.trimStart().length;
  const entry = nodes.find((n) => n.node === firstNonEmpty.node);
  const offset = entry
    ? entry.start + firstNonEmpty.sliceStart + leadingWs
    : fullText.indexOf(exact);
  if (offset < 0) return { prefix: '', suffix: '' };

  return {
    prefix: fullText.slice(Math.max(0, offset - 32), offset),
    suffix: fullText.slice(offset + exact.length, offset + exact.length + 32),
  };
}

/**
 * Extracts a `TextQuoteSelector`, diff side (`LEFT` for deleted text, `RIGHT` for head text),
 * and 1-based source line span from a browser `Range`.
 *
 * Mixed selections spanning regular/added and deleted text anchor to `RIGHT` with clean head
 * `exact`/`prefix`/`suffix` and attach `diffSpan` so Diff-ON highlights stay pinned to the full
 * dragged span. Selections with only deleted text (ignoring boundary whitespace) emit `LEFT`.
 */
export function extractAnchorFromRange(
  root: HTMLElement,
  range: Range,
): { startLine: number; endLine: number; side: DiffSide; anchor: AnchorSelectorV1 } | null {
  const allSlices = collectTextSlicesInRange(root, range);
  if (allSlices.length === 0) return null;

  const headSlices = allSlices.filter((s) => !s.isDeleted);
  const deletedSlices = allSlices.filter((s) => s.isDeleted);
  const headExact = headSlices.map((s) => s.text).join('').trim();
  const deletedExact = deletedSlices.map((s) => s.text).join('').trim();

  if (!headExact) {
    if (!deletedExact) return null;
    const nonEmptyDel = deletedSlices.filter((s) => s.text.trim().length > 0);
    const firstDel = nonEmptyDel[0]!;
    const lastDel = nonEmptyDel[nonEmptyDel.length - 1]!;
    const startBase = findBaseBlock(firstDel.node);
    if (!startBase || !root.contains(startBase)) return null;
    const rawEndBase = findBaseBlock(lastDel.node);
    const endBase = rawEndBase && root.contains(rawEndBase) ? rawEndBase : startBase;
    const startLine = Number(startBase.dataset.baseLineStart);
    const endLine = Number(endBase.dataset.baseLineEnd ?? endBase.dataset.baseLineStart);
    const trimmedExact = deletedExact.slice(0, 280);
    const { prefix, suffix } = extractContextForSlices(startBase, nonEmptyDel, trimmedExact, true);
    return {
      startLine,
      endLine,
      side: 'LEFT',
      anchor: {
        exact: trimmedExact,
        prefix,
        suffix,
        side: 'LEFT',
      },
    };
  }

  const nonEmptyHead = headSlices.filter((s) => s.text.trim().length > 0);
  const firstHead = nonEmptyHead[0]!;
  const lastHead = nonEmptyHead[nonEmptyHead.length - 1]!;
  const startBlock = findSourceBlock(firstHead.node);
  if (!startBlock || !root.contains(startBlock)) return null;
  const rawEndBlock = findSourceBlock(lastHead.node);
  const endBlock = rawEndBlock && root.contains(rawEndBlock) ? rawEndBlock : startBlock;

  const startLine = Number(startBlock.dataset.sourceLineStart);
  const endLine = Number(endBlock.dataset.sourceLineEnd ?? endBlock.dataset.sourceLineStart);
  const trimmedExact = headExact.slice(0, 280);
  const { prefix, suffix } = extractContextForSlices(root, nonEmptyHead, trimmedExact, false);

  let diffSpan: AnchorDiffSpan | undefined;
  if (deletedExact) {
    const rawAll = allSlices.map((s) => s.text).join('').trim().slice(0, 280);
    if (rawAll) {
      const diffCtx = extractContextForSlices(root, allSlices, rawAll, true);
      diffSpan = { exact: rawAll, prefix: diffCtx.prefix, suffix: diffCtx.suffix };
    }
  }

  return {
    startLine,
    endLine,
    side: 'RIGHT',
    anchor: {
      exact: trimmedExact,
      prefix,
      suffix,
      ...(diffSpan ? { diffSpan } : {}),
    },
  };
}

function collectTextNodes(
  container: Node,
  includeDeleted = false,
): Array<{ node: Text; start: number; end: number }> {
  const result: Array<{ node: Text; start: number; end: number }> = [];
  const doc = container.ownerDocument ?? document;
  const walker = doc.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let pos = 0;
  let curr = walker.nextNode();
  while (curr) {
    const textNode = curr as Text;
    if (includeDeleted || !isInsideDeletedDiff(textNode)) {
      const len = textNode.data.length;
      if (len > 0) {
        result.push({ node: textNode, start: pos, end: pos + len });
        pos += len;
      }
    }
    curr = walker.nextNode();
  }
  return result;
}

function rangeFromCharOffsets(
  container: Node,
  startOffset: number,
  endOffset: number,
  includeDeleted = false,
): Range | null {
  const nodes = collectTextNodes(container, includeDeleted);
  let startNode: Text | null = null;
  let startLocal = 0;
  let endNode: Text | null = null;
  let endLocal = 0;

  for (const item of nodes) {
    if (!startNode && startOffset >= item.start && startOffset <= item.end) {
      startNode = item.node;
      startLocal = startOffset - item.start;
    }
    if (endOffset >= item.start && endOffset <= item.end) {
      endNode = item.node;
      endLocal = endOffset - item.start;
      break;
    }
  }
  if (!startNode || !endNode) return null;
  const doc = container.ownerDocument ?? document;
  const range = doc.createRange();
  range.setStart(startNode, startLocal);
  range.setEnd(endNode, endLocal);
  return range;
}

function scoreContextMatch(
  fullText: string,
  index: number,
  exactLen: number,
  prefix: string,
  suffix: string,
): number {
  let score = 0;
  if (prefix) {
    const actualPrefix = fullText.slice(Math.max(0, index - prefix.length), index);
    for (let i = 1; i <= Math.min(prefix.length, actualPrefix.length); i++) {
      if (prefix[prefix.length - i] === actualPrefix[actualPrefix.length - i]) score++;
      else break;
    }
  }
  if (suffix) {
    const actualSuffix = fullText.slice(index + exactLen, index + exactLen + suffix.length);
    for (let i = 0; i < Math.min(suffix.length, actualSuffix.length); i++) {
      if (suffix[i] === actualSuffix[i]) score++;
      else break;
    }
  }
  return score;
}

function findBestQuoteOffsets(
  container: Node,
  quote: { readonly exact: string; readonly prefix: string; readonly suffix: string },
  includeDeleted = false,
): { startOffset: number; endOffset: number } | null {
  const nodes = collectTextNodes(container, includeDeleted);
  const fullText = nodes.map((n) => n.node.data).join('');
  if (!quote.exact) return null;
  const matches: number[] = [];
  let idx = fullText.indexOf(quote.exact);
  while (idx !== -1) {
    matches.push(idx);
    idx = fullText.indexOf(quote.exact, idx + 1);
  }
  if (matches.length === 0) return null;

  let bestIdx = matches[0]!;
  let bestScore = -1;
  for (const candidate of matches) {
    const score = scoreContextMatch(
      fullText,
      candidate,
      quote.exact.length,
      quote.prefix,
      quote.suffix,
    );
    if (score > bestScore) {
      bestScore = score;
      bestIdx = candidate;
    }
  }
  return { startOffset: bestIdx, endOffset: bestIdx + quote.exact.length };
}

function findBestQuoteRange(
  container: Node,
  quote: { readonly exact: string; readonly prefix: string; readonly suffix: string },
  includeDeleted = false,
): Range | null {
  const match = findBestQuoteOffsets(container, quote, includeDeleted);
  if (!match) return null;
  return rangeFromCharOffsets(container, match.startOffset, match.endOffset, includeDeleted);
}

/**
 * Splits a non-deleted character span `[startOffset, endOffset]` into contiguous `Range` runs
 * so that interleaved `[data-diff-deleted="true"]` nodes are excluded from highlights.
 */
function rangesFromHeadOffsetsSplit(
  container: Node,
  startOffset: number,
  endOffset: number,
): Range[] {
  const doc = container.ownerDocument ?? document;
  const walker = doc.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const ranges: Range[] = [];
  let headPos = 0;
  let runStartNode: Text | null = null;
  let runStartLocal = 0;
  let runEndNode: Text | null = null;
  let runEndLocal = 0;

  const flushRun = () => {
    if (runStartNode && runEndNode) {
      const r = doc.createRange();
      r.setStart(runStartNode, runStartLocal);
      r.setEnd(runEndNode, runEndLocal);
      ranges.push(r);
    }
    runStartNode = null;
    runEndNode = null;
  };

  let curr = walker.nextNode();
  while (curr) {
    const textNode = curr as Text;
    const len = textNode.data.length;
    if (len > 0) {
      if (isInsideDeletedDiff(textNode)) {
        flushRun();
      } else {
        const nodeStart = headPos;
        const nodeEnd = headPos + len;
        headPos = nodeEnd;
        const ovStart = Math.max(startOffset, nodeStart);
        const ovEnd = Math.min(endOffset, nodeEnd);
        if (ovEnd > ovStart) {
          if (!runStartNode) {
            runStartNode = textNode;
            runStartLocal = ovStart - nodeStart;
          }
          runEndNode = textNode;
          runEndLocal = ovEnd - nodeStart;
        } else if (nodeStart >= endOffset) {
          break;
        }
      }
    }
    curr = walker.nextNode();
  }
  flushRun();
  return ranges;
}

function hasDeletedDiffNodes(root: HTMLElement): boolean {
  return root.querySelector('[data-diff-deleted="true"]') !== null;
}

function findBlockByLine(root: HTMLElement, targetLine: number): HTMLElement | null {
  const blocks = root.querySelectorAll<HTMLElement>('[data-source-line-start]');
  for (const el of blocks) {
    const start = Number(el.dataset.sourceLineStart);
    const end = Number(el.dataset.sourceLineEnd ?? start);
    if (targetLine >= start && targetLine <= end) {
      return el;
    }
  }
  return null;
}

function findBaseBlockByLine(root: HTMLElement, targetLine: number): HTMLElement | null {
  const blocks = root.querySelectorAll<HTMLElement>('[data-base-line-start]');
  for (const el of blocks) {
    const start = Number(el.dataset.baseLineStart);
    const end = Number(el.dataset.baseLineEnd ?? start);
    if (targetLine >= start && targetLine <= end) {
      return el;
    }
  }
  return null;
}

/**
 * 3-tier anchor resolution:
 * 1. Exact `exact` match inside the thread's `startLine..endLine` DOM block.
 * 2. Exact `exact` match anywhere in the document (disambiguated by `prefix` + `suffix`),
 *    recovering threads shifted by edits or `AAA.0000` -> `AAA.NNNN` renames.
 * 3. Block-level fallback on `startLine..endLine` (for native GitHub comments lacking `a2ui-anchor`).
 * 4. Returns `null` when outdated and unmatchable (caller places thread in Outdated drawer).
 */
export function resolveAnchorRange(root: HTMLElement, thread: ReviewThreadView): Range | null {
  const targetLine = thread.startLine ?? thread.endLine;
  const isLeft = thread.side === 'LEFT' || thread.anchor?.side === 'LEFT';

  if (isLeft) {
    const baseBlock = targetLine !== null ? findBaseBlockByLine(root, targetLine) : null;
    if (thread.anchor && baseBlock) {
      const r = findBestQuoteRange(baseBlock, thread.anchor, true);
      if (r) return r;
    }
    if (thread.anchor) {
      for (const delEl of root.querySelectorAll<HTMLElement>('[data-diff-deleted="true"]')) {
        const r = findBestQuoteRange(delEl, thread.anchor, true);
        if (r) return r;
      }
    }
    if (!thread.isOutdated && baseBlock) {
      const range = root.ownerDocument.createRange();
      range.selectNodeContents(baseBlock);
      return range;
    }
    return null;
  }

  const targetBlock = targetLine !== null ? findBlockByLine(root, targetLine) : null;

  // Mixed-drag diffSpan takes precedence while Diff mode is ON so highlights do not shrink.
  if (thread.anchor?.diffSpan && hasDeletedDiffNodes(root)) {
    if (targetBlock) {
      const r = findBestQuoteRange(targetBlock, thread.anchor.diffSpan, true);
      if (r) return r;
    }
    const r = findBestQuoteRange(root, thread.anchor.diffSpan, true);
    if (r) return r;
  }

  // Tier 1: line-scoped quote match
  if (thread.anchor && targetBlock) {
    const r = findBestQuoteRange(targetBlock, thread.anchor, false);
    if (r) return r;
  }

  // Tier 2: document-wide quote match with prefix/suffix tie-break
  if (thread.anchor) {
    const r = findBestQuoteRange(root, thread.anchor, false);
    if (r) return r;
  }

  // Tier 3: block-level fallback if not outdated
  if (!thread.isOutdated && targetBlock) {
    const range = root.ownerDocument.createRange();
    range.selectNodeContents(targetBlock);
    return range;
  }

  return null;
}

/**
 * Resolves a thread into one or more DOM `Range`s for CSS Custom Highlight painting.
 *
 * - For `RIGHT` threads with `diffSpan` while Diff mode is ON, returns the full unsplit range
 *   covering the exact span the user dragged across (including `<del>`).
 * - For `RIGHT` threads without `diffSpan`, splits the range around inline `<del>` nodes so
 *   yellow highlights do not paint over unrelated red deletions.
 */
export function resolveAnchorRanges(root: HTMLElement, thread: ReviewThreadView): Range[] {
  const isLeft = thread.side === 'LEFT' || thread.anchor?.side === 'LEFT';
  if (isLeft) {
    const r = resolveAnchorRange(root, thread);
    return r ? [r] : [];
  }

  const targetLine = thread.startLine ?? thread.endLine;
  const targetBlock = targetLine !== null ? findBlockByLine(root, targetLine) : null;
  const diffActive = hasDeletedDiffNodes(root);

  if (thread.anchor?.diffSpan && diffActive) {
    if (targetBlock) {
      const r = findBestQuoteRange(targetBlock, thread.anchor.diffSpan, true);
      if (r) return [r];
    }
    const r = findBestQuoteRange(root, thread.anchor.diffSpan, true);
    if (r) return [r];
  }

  if (thread.anchor && targetBlock) {
    const match = findBestQuoteOffsets(targetBlock, thread.anchor, false);
    if (match) {
      return diffActive
        ? rangesFromHeadOffsetsSplit(targetBlock, match.startOffset, match.endOffset)
        : [
            rangeFromCharOffsets(targetBlock, match.startOffset, match.endOffset, false)!,
          ].filter(Boolean);
    }
  }

  if (thread.anchor) {
    const match = findBestQuoteOffsets(root, thread.anchor, false);
    if (match) {
      return diffActive
        ? rangesFromHeadOffsetsSplit(root, match.startOffset, match.endOffset)
        : [rangeFromCharOffsets(root, match.startOffset, match.endOffset, false)!].filter(Boolean);
    }
  }

  if (!thread.isOutdated && targetBlock) {
    if (diffActive) {
      const headLen = collectTextNodes(targetBlock, false).reduce(
        (sum, n) => sum + n.node.data.length,
        0,
      );
      if (headLen > 0) {
        return rangesFromHeadOffsetsSplit(targetBlock, 0, headLen);
      }
    }
    const range = root.ownerDocument.createRange();
    range.selectNodeContents(targetBlock);
    return [range];
  }

  return [];
}

/** Paints resolved highlights using the browser CSS Custom Highlight API when supported. */
export function paintHighlights(
  memberRanges: readonly Range[],
  communityRanges: readonly Range[],
  activeRanges: readonly Range[] | Range | null,
): void {
  const cssAny = globalThis.CSS as unknown as { highlights?: Map<string, unknown> } | undefined;
  const HighlightCtor = (globalThis as unknown as { Highlight?: new (...r: Range[]) => unknown })
    .Highlight;
  if (!cssAny?.highlights || !HighlightCtor) return;

  cssAny.highlights.set('a2ui-member', new HighlightCtor(...memberRanges));
  cssAny.highlights.set('a2ui-community', new HighlightCtor(...communityRanges));
  const normalizedActive =
    activeRanges === null ? [] : Array.isArray(activeRanges) ? activeRanges : [activeRanges];
  if (normalizedActive.length > 0) {
    cssAny.highlights.set('a2ui-active', new HighlightCtor(...normalizedActive));
  } else {
    cssAny.highlights.delete('a2ui-active');
  }
}
