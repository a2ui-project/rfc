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

import { diffArrays } from 'diff';

import {
  escapeHtml,
  extractMdastPlainText,
  highlightCode,
  mdastLineAttrs,
  parseMarkdownAst,
  renderKatex,
  renderLinkOpenTag,
  renderMdastNode,
  rewriteAssetSrc,
  type RenderMarkdownOptions,
  type RenderedMarkdownResult,
  type TocHeading,
} from './markdown_renderer.js';

export interface RenderedMarkdownDiffResult extends RenderedMarkdownResult {
  readonly hasChanges: boolean;
}

export interface FrontmatterDiffEntry {
  readonly key: string;
  readonly before: string | null;
  readonly after: string | null;
}

const PAIR_SIMILARITY_THRESHOLD = 0.35;

/**
 * Computes Dice word-overlap similarity in `[0, 1]` over lowercased alphanumeric tokens.
 */
export function wordOverlapSimilarity(a: string, b: string): number {
  const wordsA = a.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const wordsB = b.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  if (wordsA.length === 0 && wordsB.length === 0) return 1;
  if (wordsA.length === 0 || wordsB.length === 0) return 0;

  const setA = new Set(wordsA);
  const setB = new Set(wordsB);
  let overlap = 0;
  for (const w of setA) {
    if (setB.has(w)) overlap++;
  }
  return (2 * overlap) / (setA.size + setB.size);
}

/**
 * Splits syntax-highlighted HTML into per-line fragments while balancing open `<span>` tags
 * across line breaks so multi-line tokens never corrupt DOM nesting.
 */
export function splitHighlightedHtmlLines(html: string): string[] {
  const tokenRe = /<span\b[^>]*>|<\/span>|\n/g;
  const lines: string[] = [];
  const openTags: string[] = [];
  let current = '';
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(html)) !== null) {
    current += html.slice(lastIndex, match.index);
    const tok = match[0];
    if (tok === '\n') {
      current += '</span>'.repeat(openTags.length);
      lines.push(current);
      current = openTags.join('');
    } else if (tok === '</span>') {
      if (openTags.length > 0) openTags.pop();
      current += tok;
    } else {
      openTags.push(tok);
      current += tok;
    }
    lastIndex = match.index + tok.length;
  }

  current += html.slice(lastIndex);
  current += '</span>'.repeat(openTags.length);
  lines.push(current);
  return lines;
}

function parseFrontmatterFields(markdown: string): Map<string, string> {
  const map = new Map<string, string>();
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return map;
  const lines = match[1]!.split(/\r?\n/);
  let activeKey: string | null = null;
  let listItems: string[] = [];

  const flushList = () => {
    if (activeKey && listItems.length > 0) {
      map.set(activeKey, listItems.join(', '));
    }
    activeKey = null;
    listItems = [];
  };

  for (const raw of lines) {
    const listMatch = raw.match(/^\s+-\s+(.*)$/);
    if (listMatch && activeKey) {
      listItems.push(listMatch[1]!.trim().replace(/^["']|["']$/g, ''));
      continue;
    }
    flushList();
    const kvMatch = raw.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kvMatch) continue;
    const key = kvMatch[1]!;
    const val = kvMatch[2]!.trim().replace(/^["']|["']$/g, '');
    if (val) {
      map.set(key, val);
    } else {
      activeKey = key;
    }
  }
  flushList();
  return map;
}

/** Extracts changed YAML frontmatter key/value entries between `baseMarkdown` and `headMarkdown`. */
export function extractFrontmatterDiff(
  baseMarkdown: string,
  headMarkdown: string,
): FrontmatterDiffEntry[] {
  const baseFields = parseFrontmatterFields(baseMarkdown);
  const headFields = parseFrontmatterFields(headMarkdown);
  const keys = new Set<string>([...baseFields.keys(), ...headFields.keys()]);
  const entries: FrontmatterDiffEntry[] = [];
  for (const key of keys) {
    const before = baseFields.get(key) ?? null;
    const after = headFields.get(key) ?? null;
    if (before !== after) {
      entries.push({ key, before, after });
    }
  }
  return entries;
}

/** Renders a compact HTML metadata diff strip for changed YAML frontmatter entries. */
export function renderFrontmatterDiffHtml(entries: readonly FrontmatterDiffEntry[]): string {
  if (entries.length === 0) return '';
  const rows = entries
    .map((e) => {
      const beforeHtml =
        e.before !== null
          ? `<del class="md-diff-del" data-diff-deleted="true">${escapeHtml(e.before)}</del>`
          : '';
      const arrow = e.before !== null && e.after !== null ? ' &rarr; ' : '';
      const afterHtml =
        e.after !== null ? `<ins class="md-diff-ins">${escapeHtml(e.after)}</ins>` : '';
      return `<div class="md-diff-fm-row"><span class="md-diff-fm-key">${escapeHtml(e.key)}</span><span class="md-diff-fm-val">${beforeHtml}${arrow}${afterHtml}</span></div>`;
    })
    .join('');
  return `<div class="md-diff-frontmatter" aria-label="Frontmatter changes"><div class="md-diff-fm-title">Metadata changes</div>${rows}</div>`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function blockSignature(node: any): string {
  const type = String(node.type ?? '');
  const depth = typeof node.depth === 'number' ? `:${node.depth}` : '';
  const lang = typeof node.lang === 'string' ? `:${node.lang.trim().toLowerCase()}` : '';
  const ordered = typeof node.ordered === 'boolean' ? `:${node.ordered ? 'ol' : 'ul'}` : '';
  return `${type}${depth}${lang}${ordered}|${extractMdastPlainText(node)}`;
}

function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function baseLineAttrs(node: any): string {
  const start = node?.position?.start?.line;
  const end = node?.position?.end?.line;
  if (typeof start === 'number' && typeof end === 'number') {
    return ` data-base-line-start="${start}" data-base-line-end="${end}"`;
  }
  return '';
}

interface InlineMarks {
  readonly strong: boolean;
  readonly emphasis: boolean;
  readonly strike: boolean;
  readonly linkUrl: string | null;
  readonly linkTitle: string | null;
}

interface InlineToken {
  readonly key: string;
  readonly html: string;
  readonly marks: InlineMarks;
}

const EMPTY_MARKS: InlineMarks = {
  strong: false,
  emphasis: false,
  strike: false,
  linkUrl: null,
  linkTitle: null,
};

function marksEqual(a: InlineMarks, b: InlineMarks): boolean {
  return (
    a.strong === b.strong &&
    a.emphasis === b.emphasis &&
    a.strike === b.strike &&
    a.linkUrl === b.linkUrl &&
    a.linkTitle === b.linkTitle
  );
}

function wrapWithMarks(innerHtml: string, marks: InlineMarks, opts: RenderMarkdownOptions): string {
  let out = innerHtml;
  if (marks.strike) out = `<del>${out}</del>`;
  if (marks.emphasis) out = `<em>${out}</em>`;
  if (marks.strong) out = `<strong>${out}</strong>`;
  if (marks.linkUrl !== null) {
    out = `${renderLinkOpenTag(marks.linkUrl, marks.linkTitle, opts)}${out}</a>`;
  }
  return out;
}

function extractInlineTokens(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  node: any,
  opts: RenderMarkdownOptions,
  marks: InlineMarks = EMPTY_MARKS,
  out: InlineToken[] = [],
): InlineToken[] {
  if (!node) return out;
  switch (node.type) {
    case 'text': {
      const value = String(node.value ?? '');
      const pieces = value.match(/\s+|\S+/g) ?? [];
      for (const piece of pieces) {
        out.push({ key: `t:${piece}`, html: escapeHtml(piece), marks });
      }
      return out;
    }
    case 'strong':
      for (const child of node.children ?? []) {
        extractInlineTokens(child, opts, { ...marks, strong: true }, out);
      }
      return out;
    case 'emphasis':
      for (const child of node.children ?? []) {
        extractInlineTokens(child, opts, { ...marks, emphasis: true }, out);
      }
      return out;
    case 'delete':
      for (const child of node.children ?? []) {
        extractInlineTokens(child, opts, { ...marks, strike: true }, out);
      }
      return out;
    case 'link': {
      const linkMarks: InlineMarks = {
        ...marks,
        linkUrl: String(node.url ?? ''),
        linkTitle: typeof node.title === 'string' ? node.title : null,
      };
      for (const child of node.children ?? []) {
        extractInlineTokens(child, opts, linkMarks, out);
      }
      return out;
    }
    case 'inlineCode': {
      const val = String(node.value ?? '');
      out.push({ key: `code:${val}`, html: `<code>${escapeHtml(val)}</code>`, marks });
      return out;
    }
    case 'inlineMath': {
      const val = String(node.value ?? '');
      out.push({ key: `math:${val}`, html: renderKatex(val, false), marks });
      return out;
    }
    case 'image': {
      const url = String(node.url ?? '');
      const alt = String(node.alt ?? '');
      out.push({
        key: `img:${url}|${alt}`,
        html: `<img src="${rewriteAssetSrc(url, opts)}" alt="${escapeHtml(alt)}" loading="lazy" />`,
        marks,
      });
      return out;
    }
    case 'break':
      out.push({ key: 'br', html: '<br />', marks });
      return out;
    case 'html':
      // Never inject raw HTML from untrusted RFC Markdown.
      return out;
    default:
      for (const child of node.children ?? []) {
        extractInlineTokens(child, opts, marks, out);
      }
      return out;
  }
}

function renderTokenRun(
  tokens: readonly InlineToken[],
  opts: RenderMarkdownOptions,
  kind: 'added' | 'removed' | 'unchanged',
  baseAttrs: string,
): string {
  if (tokens.length === 0) return '';
  const groups: Array<{ marks: InlineMarks; html: string }> = [];
  for (const tok of tokens) {
    const prev = groups[groups.length - 1];
    if (prev && marksEqual(prev.marks, tok.marks)) {
      prev.html += tok.html;
    } else {
      groups.push({ marks: tok.marks, html: tok.html });
    }
  }
  const inner = groups.map((g) => wrapWithMarks(g.html, g.marks, opts)).join('');
  if (kind === 'added') {
    return `<ins class="md-diff-ins">${inner}</ins>`;
  }
  if (kind === 'removed') {
    return `<del class="md-diff-del" data-diff-deleted="true"${baseAttrs}>${inner}</del>`;
  }
  return inner;
}

function renderInlineTokenDiff(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  oldNode: any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  newNode: any,
  opts: RenderMarkdownOptions,
  baseAttrs = '',
): string {
  const oldTokens = extractInlineTokens(oldNode, opts);
  const newTokens = extractInlineTokens(newNode, opts);
  const hunks = diffArrays(
    oldTokens.map((t) => t.key),
    newTokens.map((t) => t.key),
  );
  const parts: string[] = [];
  let oi = 0;
  let ni = 0;

  for (const hunk of hunks) {
    const len = hunk.value.length;
    if (hunk.added) {
      parts.push(renderTokenRun(newTokens.slice(ni, ni + len), opts, 'added', baseAttrs));
      ni += len;
    } else if (hunk.removed) {
      parts.push(renderTokenRun(oldTokens.slice(oi, oi + len), opts, 'removed', baseAttrs));
      oi += len;
    } else {
      parts.push(renderTokenRun(newTokens.slice(ni, ni + len), opts, 'unchanged', baseAttrs));
      oi += len;
      ni += len;
    }
  }
  return parts.join('');
}

function renderCodeDiff(
  oldCode: string,
  newCode: string,
  headAttrs: string,
  lang = '',
  baseStartLine?: number,
  headStartLine?: number,
): string {
  const oldRaw = oldCode ? oldCode.replace(/\n$/, '').split('\n') : [];
  const newRaw = newCode ? newCode.replace(/\n$/, '').split('\n') : [];
  const oldHighlighted = oldCode ? splitHighlightedHtmlLines(highlightCode(oldCode.replace(/\n$/, ''), lang)) : [];
  const newHighlighted = newCode ? splitHighlightedHtmlLines(highlightCode(newCode.replace(/\n$/, ''), lang)) : [];

  const hunks = diffArrays(oldRaw, newRaw);
  const linesHtml: string[] = [];
  // Code block content starts on the line after the opening fence (```lang).
  let baseLine = typeof baseStartLine === 'number' ? baseStartLine + 1 : null;
  let headLine = typeof headStartLine === 'number' ? headStartLine + 1 : null;
  let oi = 0;
  let ni = 0;

  for (const hunk of hunks) {
    const len = hunk.value.length;
    for (let k = 0; k < len; k++) {
      if (hunk.added) {
        const lineAttr =
          headLine !== null
            ? ` data-source-line-start="${headLine}" data-source-line-end="${headLine}"`
            : '';
        if (headLine !== null) headLine += 1;
        const lineHtml = newHighlighted[ni] ?? escapeHtml(newRaw[ni] ?? '');
        ni += 1;
        linesHtml.push(
          `<span class="md-diff-line md-diff-line-add"${lineAttr}><span class="md-diff-gutter" aria-hidden="true">+</span>${lineHtml}</span>`,
        );
      } else if (hunk.removed) {
        const lineAttr =
          baseLine !== null
            ? ` data-base-line-start="${baseLine}" data-base-line-end="${baseLine}"`
            : '';
        if (baseLine !== null) baseLine += 1;
        const lineHtml = oldHighlighted[oi] ?? escapeHtml(oldRaw[oi] ?? '');
        oi += 1;
        linesHtml.push(
          `<span class="md-diff-line md-diff-line-del" data-diff-deleted="true"${lineAttr}><span class="md-diff-gutter" aria-hidden="true">-</span>${lineHtml}</span>`,
        );
      } else {
        const lineAttr =
          headLine !== null
            ? ` data-source-line-start="${headLine}" data-source-line-end="${headLine}"`
            : '';
        if (baseLine !== null) baseLine += 1;
        if (headLine !== null) headLine += 1;
        const lineHtml = newHighlighted[ni] ?? escapeHtml(newRaw[ni] ?? '');
        oi += 1;
        ni += 1;
        linesHtml.push(
          `<span class="md-diff-line"${lineAttr}><span class="md-diff-gutter" aria-hidden="true"> </span>${lineHtml}</span>`,
        );
      }
    }
  }
  return `<pre class="md-diff-code"${headAttrs}><code class="hljs language-${escapeHtml(lang || 'text')}">${linesHtml.join('\n')}</code></pre>`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function renderDeletedListItem(oldItem: any, opts: RenderMarkdownOptions): string {
  const inner = renderMdastNode(oldItem, opts, { includeLineAttrs: false });
  return inner.replace(
    /^<li/,
    `<li class="md-diff-block-del" data-diff-deleted="true"${baseLineAttrs(oldItem)}`,
  );
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function renderAddedListItem(newItem: any, opts: RenderMarkdownOptions): string {
  const inner = renderMdastNode(newItem, opts, { includeLineAttrs: true });
  return inner.replace(/^<li/, '<li class="md-diff-block-add"');
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isSimpleParagraphListItem(item: any): boolean {
  return Array.isArray(item?.children) && item.children.length === 1 && item.children[0]?.type === 'paragraph';
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function renderListDiff(baseList: any, headList: any, opts: RenderMarkdownOptions): string {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const baseItems: any[] = baseList.children ?? [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const headItems: any[] = headList.children ?? [];
  const baseKeys = baseItems.map(blockSignature);
  const headKeys = headItems.map(blockSignature);
  const hunks = diffArrays(baseKeys, headKeys);

  const tag = headList.ordered ? 'ol' : 'ul';
  const renderedItems: string[] = [];
  let bi = 0;
  let hi = 0;

  for (let idx = 0; idx < hunks.length; idx++) {
    const hunk = hunks[idx]!;
    const count = hunk.value.length;

    if (!hunk.added && !hunk.removed) {
      for (let k = 0; k < count; k++) {
        renderedItems.push(renderMdastNode(headItems[hi + k], opts, { includeLineAttrs: true }));
      }
      bi += count;
      hi += count;
      continue;
    }

    if (hunk.removed && hunks[idx + 1]?.added) {
      const nextHunk = hunks[idx + 1]!;
      const remCount = count;
      const addCount = nextHunk.value.length;
      const pairCount = Math.min(remCount, addCount);

      for (let k = 0; k < pairCount; k++) {
        const oldItem = baseItems[bi + k];
        const newItem = headItems[hi + k];
        const sim = wordOverlapSimilarity(
          extractMdastPlainText(oldItem),
          extractMdastPlainText(newItem),
        );
        if (
          sim >= PAIR_SIMILARITY_THRESHOLD &&
          isSimpleParagraphListItem(oldItem) &&
          isSimpleParagraphListItem(newItem)
        ) {
          renderedItems.push(
            `<li class="md-diff-item-changed"${mdastLineAttrs(newItem)}>${renderInlineTokenDiff(oldItem.children[0], newItem.children[0], opts, baseLineAttrs(oldItem))}</li>`,
          );
        } else {
          renderedItems.push(renderDeletedListItem(oldItem, opts));
          renderedItems.push(renderAddedListItem(newItem, opts));
        }
      }
      for (let k = pairCount; k < remCount; k++) {
        renderedItems.push(renderDeletedListItem(baseItems[bi + k], opts));
      }
      for (let k = pairCount; k < addCount; k++) {
        renderedItems.push(renderAddedListItem(headItems[hi + k], opts));
      }

      bi += remCount;
      hi += addCount;
      idx += 1;
      continue;
    }

    if (hunk.removed) {
      for (let k = 0; k < count; k++) {
        renderedItems.push(renderDeletedListItem(baseItems[bi + k], opts));
      }
      bi += count;
    } else if (hunk.added) {
      for (let k = 0; k < count; k++) {
        renderedItems.push(renderAddedListItem(headItems[hi + k], opts));
      }
      hi += count;
    }
  }

  return `<${tag}${mdastLineAttrs(headList)}>\n${renderedItems.join('\n')}\n</${tag}>`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function renderTableHeaderDiff(baseHeader: any, headHeader: any, opts: RenderMarkdownOptions): string {
  if (!headHeader) return '';
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const baseCells: any[] = baseHeader?.children ?? [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const headCells: any[] = headHeader.children ?? [];
  const cellsHtml = headCells
    .map((cell, ci) => {
      const oldCell = baseCells[ci];
      if (!oldCell) {
        return `<th><ins class="md-diff-ins">${renderMdastNode(cell, opts, { includeLineAttrs: false })}</ins></th>`;
      }
      if (extractMdastPlainText(oldCell) === extractMdastPlainText(cell)) {
        return `<th>${renderMdastNode(cell, opts, { includeLineAttrs: false })}</th>`;
      }
      return `<th>${renderInlineTokenDiff(oldCell, cell, opts, baseLineAttrs(baseHeader))}</th>`;
    })
    .join('');
  return `<thead><tr${mdastLineAttrs(headHeader)}>${cellsHtml}</tr></thead>`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function renderTableDiff(baseTable: any, headTable: any, opts: RenderMarkdownOptions): string {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const baseRows: any[] = baseTable.children ?? [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const headRows: any[] = headTable.children ?? [];
  const thead = renderTableHeaderDiff(baseRows[0], headRows[0], opts);
  const baseBody = baseRows.slice(1);
  const headBody = headRows.slice(1);

  const baseKeys = baseBody.map(blockSignature);
  const headKeys = headBody.map(blockSignature);
  const hunks = diffArrays(baseKeys, headKeys);
  const renderedRows: string[] = [];
  let bi = 0;
  let hi = 0;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const renderRow = (row: any, rowClass: string, includeAttrs: boolean, deleted = false) => {
    const cls = rowClass ? ` class="${rowClass}"` : '';
    const delAttr = deleted ? ` data-diff-deleted="true"${baseLineAttrs(row)}` : '';
    const lineAttr = includeAttrs ? mdastLineAttrs(row) : '';
    const cells = (row.children ?? [])
      .map((c: unknown) => `<td>${renderMdastNode(c, opts, { includeLineAttrs: false })}</td>`)
      .join('');
    return `<tr${cls}${delAttr}${lineAttr}>${cells}</tr>`;
  };

  for (let idx = 0; idx < hunks.length; idx++) {
    const hunk = hunks[idx]!;
    const count = hunk.value.length;

    if (!hunk.added && !hunk.removed) {
      for (let k = 0; k < count; k++) {
        renderedRows.push(renderRow(headBody[hi + k], '', true));
      }
      bi += count;
      hi += count;
      continue;
    }

    if (hunk.removed && hunks[idx + 1]?.added) {
      const nextHunk = hunks[idx + 1]!;
      const remCount = count;
      const addCount = nextHunk.value.length;
      const pairCount = Math.min(remCount, addCount);

      for (let k = 0; k < pairCount; k++) {
        const oldRow = baseBody[bi + k];
        const newRow = headBody[hi + k];
        const sim = wordOverlapSimilarity(
          extractMdastPlainText(oldRow),
          extractMdastPlainText(newRow),
        );
        if (sim < PAIR_SIMILARITY_THRESHOLD) {
          renderedRows.push(renderRow(oldRow, 'md-diff-row-del', false, true));
          renderedRows.push(renderRow(newRow, 'md-diff-row-add', true));
          continue;
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const oldCells: any[] = oldRow.children ?? [];
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const newCells: any[] = newRow.children ?? [];
        const cellsHtml = newCells
          .map((cell, ci) => {
            const oldCell = oldCells[ci];
            if (!oldCell) {
              return `<td><ins class="md-diff-ins">${renderMdastNode(cell, opts, { includeLineAttrs: false })}</ins></td>`;
            }
            if (extractMdastPlainText(oldCell) === extractMdastPlainText(cell)) {
              return `<td>${renderMdastNode(cell, opts, { includeLineAttrs: false })}</td>`;
            }
            return `<td>${renderInlineTokenDiff(oldCell, cell, opts, baseLineAttrs(oldRow))}</td>`;
          })
          .join('');
        renderedRows.push(`<tr class="md-diff-row-changed"${mdastLineAttrs(newRow)}>${cellsHtml}</tr>`);
      }
      for (let k = pairCount; k < remCount; k++) {
        renderedRows.push(renderRow(baseBody[bi + k], 'md-diff-row-del', false, true));
      }
      for (let k = pairCount; k < addCount; k++) {
        renderedRows.push(renderRow(headBody[hi + k], 'md-diff-row-add', true));
      }

      bi += remCount;
      hi += addCount;
      idx += 1;
      continue;
    }

    if (hunk.removed) {
      for (let k = 0; k < count; k++) {
        renderedRows.push(renderRow(baseBody[bi + k], 'md-diff-row-del', false, true));
      }
      bi += count;
    } else if (hunk.added) {
      for (let k = 0; k < count; k++) {
        renderedRows.push(renderRow(headBody[hi + k], 'md-diff-row-add', true));
      }
      hi += count;
    }
  }

  return `<table${mdastLineAttrs(headTable)}>${thead}<tbody>${renderedRows.join('\n')}</tbody></table>`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function renderReplacedPair(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  baseNode: any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  headNode: any,
  opts: RenderMarkdownOptions,
  headings: TocHeading[],
): string | null {
  if (baseNode.type !== headNode.type) return null;

  if (headNode.type === 'paragraph') {
    const sim = wordOverlapSimilarity(
      extractMdastPlainText(baseNode),
      extractMdastPlainText(headNode),
    );
    if (sim < PAIR_SIMILARITY_THRESHOLD) return null;
    return `<p class="md-diff-para-changed"${mdastLineAttrs(headNode)}>${renderInlineTokenDiff(baseNode, headNode, opts, baseLineAttrs(baseNode))}</p>`;
  }

  if (headNode.type === 'heading') {
    const oldText = extractMdastPlainText(baseNode);
    const newText = extractMdastPlainText(headNode);
    if (wordOverlapSimilarity(oldText, newText) < PAIR_SIMILARITY_THRESHOLD) return null;
    const id = slugifyHeading(newText) || `section-${headNode.position?.start?.line ?? 0}`;
    headings.push({
      id,
      depth: headNode.depth,
      text: newText,
      startLine: headNode.position?.start?.line ?? 1,
    });
    const tag = `h${Math.min(6, Math.max(1, headNode.depth))}`;
    return `<${tag} id="${escapeHtml(id)}" class="md-diff-heading-changed"${mdastLineAttrs(headNode)}>${renderInlineTokenDiff(baseNode, headNode, opts, baseLineAttrs(baseNode))}</${tag}>`;
  }

  if (headNode.type === 'list') {
    return renderListDiff(baseNode, headNode, opts);
  }

  if (headNode.type === 'table') {
    return renderTableDiff(baseNode, headNode, opts);
  }

  if (headNode.type === 'code') {
    const baseLang = typeof baseNode.lang === 'string' ? baseNode.lang.trim().toLowerCase() : '';
    const headLang = typeof headNode.lang === 'string' ? headNode.lang.trim().toLowerCase() : '';
    if (headLang === 'mermaid' && baseLang === 'mermaid') {
      const renderedHead = renderMdastNode(headNode, opts, { includeLineAttrs: true });
      const sourceDiff = renderCodeDiff(
        String(baseNode.value ?? ''),
        String(headNode.value ?? ''),
        '',
        'text',
        baseNode.position?.start?.line,
        headNode.position?.start?.line,
      );
      return `<div class="md-diff-block md-diff-block-changed"><div class="md-diff-label">Mermaid diagram updated</div>${renderedHead}<details class="md-diff-diagram-source"><summary>Show diagram source diff</summary>${sourceDiff}</details></div>`;
    }
    if (headLang !== 'mermaid' && headLang !== 'math' && baseLang !== 'mermaid' && baseLang !== 'math') {
      return renderCodeDiff(
        String(baseNode.value ?? ''),
        String(headNode.value ?? ''),
        mdastLineAttrs(headNode),
        headLang,
        baseNode.position?.start?.line,
        headNode.position?.start?.line,
      );
    }
  }

  return null;
}

/**
 * Renders a rich, readable diff between `baseMarkdown` and `headMarkdown` while preserving
 * `data-source-line-start` / `data-source-line-end` on head blocks so inline commenting and
 * anchor resolution continue to work accurately.
 */
export function renderMarkdownDiffWithLineMap(
  baseMarkdown: string,
  headMarkdown: string,
  opts: RenderMarkdownOptions,
): RenderedMarkdownDiffResult {
  const baseTree = parseMarkdownAst(baseMarkdown);
  const headTree = parseMarkdownAst(headMarkdown);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const baseBlocks: any[] = baseTree.children ?? [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const headBlocks: any[] = headTree.children ?? [];

  const baseKeys = baseBlocks.map(blockSignature);
  const headKeys = headBlocks.map(blockSignature);
  const hunks = diffArrays(baseKeys, headKeys);

  const headings: TocHeading[] = [];
  const htmlParts: string[] = [];
  const fmEntries = extractFrontmatterDiff(baseMarkdown, headMarkdown);
  let hasChanges = fmEntries.length > 0;
  let bi = 0;
  let hi = 0;

  for (let idx = 0; idx < hunks.length; idx++) {
    const hunk = hunks[idx]!;
    const count = hunk.value.length;

    if (!hunk.added && !hunk.removed) {
      for (let k = 0; k < count; k++) {
        htmlParts.push(renderMdastNode(headBlocks[hi + k], opts, { includeLineAttrs: true, headings }));
      }
      bi += count;
      hi += count;
      continue;
    }

    hasChanges = true;

    if (hunk.removed && hunks[idx + 1]?.added) {
      const nextHunk = hunks[idx + 1]!;
      const remSlice = baseBlocks.slice(bi, bi + count);
      const addSlice = headBlocks.slice(hi, hi + nextHunk.value.length);
      const typeKey = (n: { type?: string; lang?: string }) =>
        n.type === 'code'
          ? `code:${(n.lang ?? '').trim().toLowerCase() === 'mermaid' ? 'mermaid' : 'text'}`
          : String(n.type ?? '');
      const typeHunks = diffArrays(remSlice.map(typeKey), addSlice.map(typeKey));
      let ri = 0;
      let ai = 0;

      for (const th of typeHunks) {
        const len = th.value.length;
        if (!th.added && !th.removed) {
          for (let k = 0; k < len; k++) {
            const oldNode = remSlice[ri + k];
            const newNode = addSlice[ai + k];
            const paired = renderReplacedPair(oldNode, newNode, opts, headings);
            if (paired !== null) {
              htmlParts.push(paired);
            } else {
              htmlParts.push(
                `<div class="md-diff-block md-diff-block-del" data-diff-deleted="true"${baseLineAttrs(oldNode)}>${renderMdastNode(oldNode, opts, { includeLineAttrs: false })}</div>`,
              );
              htmlParts.push(
                `<div class="md-diff-block md-diff-block-add">${renderMdastNode(newNode, opts, { includeLineAttrs: true, headings })}</div>`,
              );
            }
          }
          ri += len;
          ai += len;
        } else if (th.removed) {
          for (let k = 0; k < len; k++) {
            const oldNode = remSlice[ri + k];
            htmlParts.push(
              `<div class="md-diff-block md-diff-block-del" data-diff-deleted="true"${baseLineAttrs(oldNode)}>${renderMdastNode(oldNode, opts, { includeLineAttrs: false })}</div>`,
            );
          }
          ri += len;
        } else if (th.added) {
          for (let k = 0; k < len; k++) {
            htmlParts.push(
              `<div class="md-diff-block md-diff-block-add">${renderMdastNode(addSlice[ai + k], opts, { includeLineAttrs: true, headings })}</div>`,
            );
          }
          ai += len;
        }
      }

      bi += count;
      hi += nextHunk.value.length;
      idx += 1;
      continue;
    }

    if (hunk.removed) {
      for (let k = 0; k < count; k++) {
        const oldNode = baseBlocks[bi + k];
        htmlParts.push(
          `<div class="md-diff-block md-diff-block-del" data-diff-deleted="true"${baseLineAttrs(oldNode)}>${renderMdastNode(oldNode, opts, { includeLineAttrs: false })}</div>`,
        );
      }
      bi += count;
    } else if (hunk.added) {
      for (let k = 0; k < count; k++) {
        htmlParts.push(
          `<div class="md-diff-block md-diff-block-add">${renderMdastNode(headBlocks[hi + k], opts, { includeLineAttrs: true, headings })}</div>`,
        );
      }
      hi += count;
    }
  }

  return { html: htmlParts.join('\n'), headings, hasChanges };
}
