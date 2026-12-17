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

import type { ReviewThreadView } from '../../shared/types.js';

export interface CommentLinkTarget {
  readonly repoKey: string;
  readonly prNumber: number;
  readonly anchor: string;
}

export interface CommentPreviewInfo {
  readonly authorLogin: string;
  readonly snippet: string;
  readonly fullPreview: string;
  readonly isResolved: boolean;
}

/** Strict validation pattern for canonical GitHub PR comment anchors. */
export const COMMENT_ANCHOR_RE = /^(?:discussion_r\d+|issuecomment-\d+)$/;

/** Collapses comment Markdown into readable single-line plain text for chip snippets/previews. */
export function stripCommentMarkdownToPlainText(markdown: string): string {
  const withoutSuggestions = markdown.replace(/```suggestion\r?\n[\s\S]*?```/g, ' [suggestion] ');
  const withoutFences = withoutSuggestions.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, ' [code] ');
  return withoutFences
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`+([^`]*)`+/g, '$1')
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s*)/gm, '')
    .replace(/(\*\*|__|~~|\*|_)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Truncates text to `maxChars`, preferring a word boundary and appending an ellipsis. */
export function truncateWithEllipsis(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const slice = text.slice(0, Math.max(1, maxChars - 1)).trimEnd();
  const lastSpace = slice.lastIndexOf(' ');
  const clean = lastSpace > Math.floor(maxChars * 0.5) ? slice.slice(0, lastSpace) : slice;
  return `${clean}…`;
}

/** Builds a lookup map from canonical comment anchor to preview metadata for the active PR. */
export function buildCommentPreviewMap(
  threads: readonly ReviewThreadView[],
): Map<string, CommentPreviewInfo> {
  const map = new Map<string, CommentPreviewInfo>();
  for (const thread of threads) {
    for (const c of thread.comments) {
      const anchor = extractGitHubCommentAnchor(c.url);
      if (!anchor) continue;
      const plain = stripCommentMarkdownToPlainText(c.bodyMarkdown);
      map.set(anchor, {
        authorLogin: c.authorLogin,
        snippet: truncateWithEllipsis(plain, 34),
        fullPreview: truncateWithEllipsis(plain, 160),
        isResolved: thread.isResolved,
      });
    }
  }
  return map;
}

/** Formats a compact GitHub-style chip label for cross-PR or unloaded comment links. */
export function formatCrossPrCommentChipLabel(
  target: CommentLinkTarget,
  currentRepoKey?: string,
): string {
  if (currentRepoKey && target.repoKey.toLowerCase() === currentRepoKey.toLowerCase()) {
    return `#${target.prNumber} (comment)`;
  }
  return `${target.repoKey}#${target.prNumber} (comment)`;
}

function normalizeCommentHash(rawHash: string): string | null {
  const fragment = rawHash.startsWith('#') ? rawHash.slice(1) : rawHash;
  if (COMMENT_ANCHOR_RE.test(fragment)) {
    return fragment;
  }
  const filesTabMatch = fragment.match(/^r(\d+)$/);
  if (filesTabMatch) {
    return `discussion_r${filesTabMatch[1]}`;
  }
  return null;
}

/**
 * Extracts a canonical GitHub comment anchor (`discussion_r<id>` or `issuecomment-<id>`)
 * from a GitHub comment URL. Normalizes GitHub's Files-tab `#r<id>` to `discussion_r<id>`.
 */
export function extractGitHubCommentAnchor(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return normalizeCommentHash(parsed.hash);
  } catch {
    return null;
  }
}

/** Builds a canonical Reviewer permalink URL for a PR comment. */
export function buildReviewerCommentUrl(
  origin: string,
  repoKey: string,
  prNumber: number,
  anchor: string,
): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  return `${cleanOrigin}/${repoKey}/pr/${prNumber}#${anchor}`;
}

function resolveCanonicalRepoKey(
  candidate: string,
  allowedRepoKeys: ReadonlySet<string>,
): string | null {
  if (allowedRepoKeys.has(candidate)) return candidate;
  const lower = candidate.toLowerCase();
  for (const key of allowedRepoKeys) {
    if (key.toLowerCase() === lower) return key;
  }
  return null;
}

/**
 * Parses a GitHub PR comment URL (or same-origin Reviewer comment URL) targeting an
 * allowlisted repository into a canonical `CommentLinkTarget`, or `null` otherwise.
 */
export function parseGitHubCommentLink(
  href: string,
  allowedRepoKeys: ReadonlySet<string>,
  reviewerOrigin?: string,
  defaultRepoKey?: string,
): CommentLinkTarget | null {
  if (!href || allowedRepoKeys.size === 0) return null;
  let parsed: URL;
  try {
    parsed = new URL(href);
  } catch {
    return null;
  }

  const anchor = normalizeCommentHash(parsed.hash);
  if (!anchor) return null;

  if (parsed.protocol === 'https:' && parsed.hostname === 'github.com') {
    const pullMatch = parsed.pathname.match(
      /^\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)(?:\/files)?\/?$/,
    );
    if (pullMatch) {
      const repoKey = resolveCanonicalRepoKey(pullMatch[1]!, allowedRepoKeys);
      if (!repoKey) return null;
      return { repoKey, prNumber: Number(pullMatch[2]), anchor };
    }
    return null;
  }

  const cleanOrigin = reviewerOrigin?.replace(/\/+$/, '');
  if (cleanOrigin && parsed.origin === cleanOrigin) {
    const explicitMatch = parsed.pathname.match(
      /^\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pr\/(\d+)\/?$/,
    );
    if (explicitMatch) {
      const repoKey = resolveCanonicalRepoKey(explicitMatch[1]!, allowedRepoKeys);
      if (!repoKey) return null;
      return { repoKey, prNumber: Number(explicitMatch[2]), anchor };
    }
    const bareMatch = parsed.pathname.match(/^\/pr\/(\d+)\/?$/);
    if (bareMatch && defaultRepoKey) {
      const repoKey = resolveCanonicalRepoKey(defaultRepoKey, allowedRepoKeys);
      if (!repoKey) return null;
      return { repoKey, prNumber: Number(bareMatch[1]), anchor };
    }
  }

  return null;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function rewriteReviewerUrlsInProse(
  segment: string,
  urlRe: RegExp,
  defaultRepoKey: string,
): string {
  urlRe.lastIndex = 0;
  return segment.replace(
    urlRe,
    (_full, explicitRepo: string | undefined, prNum: string, anchor: string) => {
      const repo = explicitRepo || defaultRepoKey;
      return `https://github.com/${repo}/pull/${prNum}#${anchor}`;
    },
  );
}

/**
 * Rewrites Reviewer comment URLs in Markdown prose to canonical GitHub PR comment URLs
 * while leaving fenced code blocks and inline code spans untouched.
 */
export function translateReviewerLinksToGitHub(
  markdown: string,
  reviewerOrigin: string,
  defaultRepoKey: string,
): string {
  const cleanOrigin = reviewerOrigin.replace(/\/+$/, '');
  if (!cleanOrigin || !markdown.includes(cleanOrigin)) return markdown;

  const urlRe = new RegExp(
    `${escapeRegExp(cleanOrigin)}(?:\\/([A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+))?\\/pr\\/(\\d+)\\/?(?:\\?[^#\\s)\\]>]*)?#(discussion_r\\d+|issuecomment-\\d+)`,
    'g',
  );

  // Split around fenced code blocks (line-anchored ``` or ~~~) first.
  const lines = markdown.split(/(\r?\n)/);
  let inFence: { char: string; len: number } | null = null;
  let proseBuf = '';
  let out = '';

  const flushProse = () => {
    if (!proseBuf) return;
    // Skip variable-length inline code spans (`...`, ``...``, etc.) inside prose.
    let i = 0;
    let plainStart = 0;
    while (i < proseBuf.length) {
      if (proseBuf[i] === '`') {
        let tickEnd = i;
        while (tickEnd < proseBuf.length && proseBuf[tickEnd] === '`') tickEnd++;
        const tickCount = tickEnd - i;
        const closeSeq = '`'.repeat(tickCount);
        let searchFrom = tickEnd;
        let closeIdx = -1;
        while (searchFrom < proseBuf.length) {
          const found = proseBuf.indexOf(closeSeq, searchFrom);
          if (found === -1) break;
          const beforeOk = found === tickEnd || proseBuf[found - 1] !== '`';
          const afterOk =
            found + tickCount === proseBuf.length || proseBuf[found + tickCount] !== '`';
          if (beforeOk && afterOk) {
            closeIdx = found;
            break;
          }
          searchFrom = found + 1;
        }
        if (closeIdx !== -1) {
          out += rewriteReviewerUrlsInProse(proseBuf.slice(plainStart, i), urlRe, defaultRepoKey);
          out += proseBuf.slice(i, closeIdx + tickCount);
          i = closeIdx + tickCount;
          plainStart = i;
          continue;
        }
        i = tickEnd;
        continue;
      }
      i++;
    }
    out += rewriteReviewerUrlsInProse(proseBuf.slice(plainStart), urlRe, defaultRepoKey);
    proseBuf = '';
  };

  for (let idx = 0; idx < lines.length; idx += 2) {
    const line = lines[idx] ?? '';
    const eol = lines[idx + 1] ?? '';
    const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (!inFence) {
      if (fenceMatch) {
        flushProse();
        inFence = { char: fenceMatch[1]![0]!, len: fenceMatch[1]!.length };
        out += line + eol;
      } else {
        proseBuf += line + eol;
      }
    } else {
      out += line + eol;
      const closeMatch = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
      if (
        closeMatch &&
        closeMatch[1]![0] === inFence.char &&
        closeMatch[1]!.length >= inFence.len
      ) {
        inFence = null;
      }
    }
  }
  flushProse();
  return out;
}
