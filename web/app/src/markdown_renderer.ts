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

import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import c from 'highlight.js/lib/languages/c';
import cpp from 'highlight.js/lib/languages/cpp';
import css from 'highlight.js/lib/languages/css';
import dart from 'highlight.js/lib/languages/dart';
import diff from 'highlight.js/lib/languages/diff';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import go from 'highlight.js/lib/languages/go';
import graphql from 'highlight.js/lib/languages/graphql';
import ini from 'highlight.js/lib/languages/ini';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import kotlin from 'highlight.js/lib/languages/kotlin';
import markdownLang from 'highlight.js/lib/languages/markdown';
import plaintext from 'highlight.js/lib/languages/plaintext';
import protobuf from 'highlight.js/lib/languages/protobuf';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import scss from 'highlight.js/lib/languages/scss';
import sql from 'highlight.js/lib/languages/sql';
import swift from 'highlight.js/lib/languages/swift';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import katex from 'katex';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { mathFromMarkdown } from 'mdast-util-math';
import { gfm } from 'micromark-extension-gfm';
import { math } from 'micromark-extension-math';

import {
  buildReviewerCommentUrl,
  formatCrossPrCommentChipLabel,
  parseGitHubCommentLink,
  type CommentPreviewInfo,
} from './comment_links.js';

hljs.registerLanguage('bash', bash);
hljs.registerLanguage('c', c);
hljs.registerLanguage('cpp', cpp);
hljs.registerLanguage('css', css);
hljs.registerLanguage('dart', dart);
hljs.registerLanguage('diff', diff);
hljs.registerLanguage('dockerfile', dockerfile);
hljs.registerLanguage('go', go);
hljs.registerLanguage('graphql', graphql);
hljs.registerLanguage('ini', ini);
hljs.registerLanguage('java', java);
hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('json', json);
hljs.registerLanguage('kotlin', kotlin);
hljs.registerLanguage('markdown', markdownLang);
hljs.registerLanguage('plaintext', plaintext);
hljs.registerLanguage('protobuf', protobuf);
hljs.registerLanguage('python', python);
hljs.registerLanguage('rust', rust);
hljs.registerLanguage('scss', scss);
hljs.registerLanguage('sql', sql);
hljs.registerLanguage('swift', swift);
hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('xml', xml);
hljs.registerLanguage('yaml', yaml);

const LANG_ALIASES: Readonly<Record<string, string>> = {
  tsx: 'typescript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsonc: 'json',
  toml: 'ini',
  shell: 'bash',
  zsh: 'bash',
  sh: 'bash',
  proto: 'protobuf',
  docker: 'dockerfile',
};

export function highlightCode(code: string, lang: string): string {
  const normalized = LANG_ALIASES[lang] ?? lang;
  if (normalized && hljs.getLanguage(normalized)) {
    try {
      return hljs.highlight(code, { language: normalized, ignoreIllegals: true }).value;
    } catch {
      return escapeHtml(code);
    }
  }
  return escapeHtml(code);
}

export function renderKatex(expr: string, displayMode: boolean): string {
  try {
    return katex.renderToString(expr, {
      displayMode,
      throwOnError: false,
      trust: false,
      strict: 'ignore',
    });
  } catch {
    return `<code>${escapeHtml(expr)}</code>`;
  }
}

export interface TocHeading {
  readonly id: string;
  readonly depth: number;
  readonly text: string;
  readonly startLine: number;
}

export interface RenderedMarkdownResult {
  readonly html: string;
  readonly headings: readonly TocHeading[];
}

export interface RenderMarkdownOptions {
  readonly repoKey: string;
  readonly ref: string;
  readonly rfcDir: string;
  readonly docPath?: string;
  readonly prDocPaths?: ReadonlySet<string>;
}

export function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function sanitizeHref(url: string): string {
  const trimmed = url.trim();
  if (/^(https?:|mailto:|#)/i.test(trimmed)) {
    return escapeHtml(trimmed);
  }
  return '#';
}

function resolveRelativeRepoPath(baseDir: string, relUrl: string): string {
  const cleanRel = relUrl.split('#')[0]!.split('?')[0]!.trim();
  const baseParts = baseDir.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
  const relParts = cleanRel.replace(/^\/+/, '').split('/').filter(Boolean);
  const stack = cleanRel.startsWith('/') ? [] : [...baseParts];
  for (const part of relParts) {
    if (part === '.') continue;
    if (part === '..') {
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.join('/');
}

function activeDocDir(opts: RenderMarkdownOptions): string {
  if (opts.docPath) {
    const idx = opts.docPath.lastIndexOf('/');
    return idx >= 0 ? opts.docPath.slice(0, idx) : '';
  }
  return opts.rfcDir.replace(/^\/+|\/+$/g, '');
}

export function rewriteAssetSrc(url: string, opts: RenderMarkdownOptions): string {
  const trimmed = url.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return escapeHtml(trimmed);
  }
  const fullPath = resolveRelativeRepoPath(activeDocDir(opts), trimmed);
  const params = new URLSearchParams({
    repo: opts.repoKey,
    ref: opts.ref,
    path: fullPath,
  });
  return `/api/asset?${params.toString()}`;
}

export function renderLinkOpenTag(
  url: string,
  title: string | null | undefined,
  opts: RenderMarkdownOptions,
): string {
  const rawUrl = url.trim();
  const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
  if (opts.prDocPaths && rawUrl && !/^(https?:|mailto:|#)/i.test(rawUrl)) {
    const resolved = resolveRelativeRepoPath(activeDocDir(opts), rawUrl);
    if (opts.prDocPaths.has(resolved)) {
      return `<a href="#doc:${encodeURIComponent(resolved)}" class="rfc-internal-doc-link" data-rfc-doc-path="${escapeHtml(resolved)}"${titleAttr}>`;
    }
  }
  return `<a href="${sanitizeHref(rawUrl)}" target="_blank" rel="noopener noreferrer"${titleAttr}>`;
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function extractMdastPlainText(node: any): string {
  if (typeof node.value === 'string') return node.value;
  if (Array.isArray(node.children)) {
    return node.children.map(extractMdastPlainText).join('');
  }
  return '';
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function mdastLineAttrs(node: any): string {
  const start = node.position?.start?.line;
  const end = node.position?.end?.line;
  if (typeof start === 'number' && typeof end === 'number') {
    return ` data-source-line-start="${start}" data-source-line-end="${end}"`;
  }
  return '';
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function parseMarkdownAst(markdown: string): any {
  const masked = maskFrontmatterPreserveLines(markdown);
  return fromMarkdown(masked, {
    extensions: [gfm(), math()],
    mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown()],
  });
}

/**
 * Strips YAML frontmatter while preserving line numbers by replacing frontmatter lines with
 * empty lines so mdast `position.start.line` stays 1:1 with GitHub PR diff line numbers.
 */
export function maskFrontmatterPreserveLines(markdown: string): string {
  const match = markdown.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/);
  if (!match) return markdown;
  const lineCount = match[0].split(/\r?\n/).length - 1;
  return '\n'.repeat(lineCount) + markdown.slice(match[0].length);
}

export function renderMdastNode(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  rootNode: any,
  opts: RenderMarkdownOptions,
  options: { includeLineAttrs?: boolean; headings?: TocHeading[] } = {},
): string {
  const includeLineAttrs = options.includeLineAttrs ?? true;
  const headings = options.headings;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const attrs = (node: any) => (includeLineAttrs ? mdastLineAttrs(node) : '');

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function renderNode(node: any): string {
    switch (node.type) {
      case 'root':
        return (node.children ?? []).map(renderNode).join('\n');
      case 'heading': {
        const text = extractMdastPlainText(node);
        const id = slugify(text) || `section-${node.position?.start?.line ?? 0}`;
        if (headings) {
          headings.push({
            id,
            depth: node.depth,
            text,
            startLine: node.position?.start?.line ?? 1,
          });
        }
        const tag = `h${Math.min(6, Math.max(1, node.depth))}`;
        const idAttr = includeLineAttrs ? ` id="${escapeHtml(id)}"` : '';
        return `<${tag}${idAttr}${attrs(node)}>${(node.children ?? []).map(renderNode).join('')}</${tag}>`;
      }
      case 'paragraph':
        return `<p${attrs(node)}>${(node.children ?? []).map(renderNode).join('')}</p>`;
      case 'blockquote':
        return `<blockquote${attrs(node)}>${(node.children ?? []).map(renderNode).join('\n')}</blockquote>`;
      case 'list': {
        const tag = node.ordered ? 'ol' : 'ul';
        return `<${tag}${attrs(node)}>${(node.children ?? []).map(renderNode).join('\n')}</${tag}>`;
      }
      case 'listItem':
        return `<li${attrs(node)}>${(node.children ?? []).map(renderNode).join('')}</li>`;
      case 'code': {
        const lang = typeof node.lang === 'string' ? node.lang.trim().toLowerCase() : '';
        if (lang === 'mermaid') {
          return `<div class="mermaid-block"${attrs(node)}><pre class="mermaid">${escapeHtml(node.value ?? '')}</pre></div>`;
        }
        if (lang === 'math') {
          return `<div class="math-block"${attrs(node)}>${renderKatex(node.value ?? '', true)}</div>`;
        }
        return `<pre${attrs(node)}><code class="hljs language-${escapeHtml(lang || 'text')}">${highlightCode(node.value ?? '', lang)}</code></pre>`;
      }
      case 'math':
        return `<div class="math-block"${attrs(node)}>${renderKatex(node.value ?? '', true)}</div>`;
      case 'inlineMath':
        return renderKatex(node.value ?? '', false);
      case 'table': {
        const rows = node.children ?? [];
        const [header, ...body] = rows;
        const thead = header
          ? `<thead><tr${attrs(header)}>${(header.children ?? []).map((c: unknown) => `<th>${renderNode(c)}</th>`).join('')}</tr></thead>`
          : '';
        const tbody = body
          .map(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (r: any) =>
              `<tr${attrs(r)}>${(r.children ?? []).map((c: unknown) => `<td>${renderNode(c)}</td>`).join('')}</tr>`,
          )
          .join('\n');
        return `<table${attrs(node)}>${thead}<tbody>${tbody}</tbody></table>`;
      }
      case 'tableCell':
        return (node.children ?? []).map(renderNode).join('');
      case 'thematicBreak':
        return `<hr${attrs(node)} />`;
      case 'text':
        return escapeHtml(node.value ?? '');
      case 'inlineCode':
        return `<code>${escapeHtml(node.value ?? '')}</code>`;
      case 'strong':
        return `<strong>${(node.children ?? []).map(renderNode).join('')}</strong>`;
      case 'emphasis':
        return `<em>${(node.children ?? []).map(renderNode).join('')}</em>`;
      case 'delete':
        return `<del>${(node.children ?? []).map(renderNode).join('')}</del>`;
      case 'break':
        return '<br />';
      case 'link': {
        const innerHtml = (node.children ?? []).map(renderNode).join('');
        return `${renderLinkOpenTag(String(node.url ?? ''), typeof node.title === 'string' ? node.title : null, opts)}${innerHtml}</a>`;
      }
      case 'image':
        return `<img src="${rewriteAssetSrc(node.url ?? '', opts)}" alt="${escapeHtml(node.alt ?? '')}" loading="lazy" />`;
      case 'html':
        // Never inject raw HTML from untrusted RFC Markdown.
        return '';
      default:
        return (node.children ?? []).map(renderNode).join('');
    }
  }

  return renderNode(rootNode);
}

/**
 * Parses GFM Markdown into safe HTML with `data-source-line-start` / `data-source-line-end`
 * attributes on every block and extracted TOC headings.
 */
export function renderMarkdownWithLineMap(
  markdown: string,
  opts: RenderMarkdownOptions,
): RenderedMarkdownResult {
  const tree = parseMarkdownAst(markdown);
  const headings: TocHeading[] = [];
  const html = renderMdastNode(tree, opts, { includeLineAttrs: true, headings });
  return { html, headings };
}

const GITHUB_REF_RE =
  /(^|[^a-zA-Z0-9_/.-])(?:([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+)#(\d+)|#(\d+)|@([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?))\b/g;

function linkifyGitHubText(raw: string, repoKey?: string): string {
  let out = '';
  let lastIndex = 0;
  GITHUB_REF_RE.lastIndex = 0;
  let match = GITHUB_REF_RE.exec(raw);
  while (match) {
    const [full, rawPrefix = '', crossRepo, crossNum, localNum, mention] = match;
    const prefix = rawPrefix;
    const matchStart = match.index + prefix.length;
    out += escapeHtml(raw.slice(lastIndex, matchStart));

    if (crossRepo && crossNum) {
      const label = `${crossRepo}#${crossNum}`;
      const href = `https://github.com/${crossRepo}/issues/${crossNum}`;
      out += `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`;
    } else if (localNum && repoKey) {
      const label = `#${localNum}`;
      const href = `https://github.com/${repoKey}/issues/${localNum}`;
      out += `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`;
    } else if (mention) {
      const label = `@${mention}`;
      const href = `https://github.com/${mention}`;
      out += `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`;
    } else {
      out += escapeHtml(full.slice(prefix.length));
    }

    lastIndex = match.index + full.length;
    match = GITHUB_REF_RE.exec(raw);
  }
  out += escapeHtml(raw.slice(lastIndex));
  return out;
}

export interface RenderCommentOptions {
  readonly repoKey?: string;
  readonly currentPrNumber?: number;
  readonly allowedRepoKeys?: ReadonlySet<string>;
  readonly reviewerOrigin?: string;
  readonly defaultRepoKey?: string;
  readonly commentPreviews?: ReadonlyMap<string, CommentPreviewInfo>;
}

const COMMENT_CHIP_ICON_SVG =
  '<svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor" aria-hidden="true"><path d="M1 2.75C1 1.784 1.784 1 2.75 1h10.5c.966 0 1.75.784 1.75 1.75v7.5A1.75 1.75 0 0 1 13.25 12H9.06l-2.573 2.573A1.458 1.458 0 0 1 4 13.543V12H2.75A1.75 1.75 0 0 1 1 10.25Zm1.75-.25a.25.25 0 0 0-.25.25v7.5c0 .138.112.25.25.25h2a.75.75 0 0 1 .75.75v2.19l2.72-2.72a.749.749 0 0 1 .53-.22h4.5a.25.25 0 0 0 .25-.25v-7.5a.25.25 0 0 0-.25-.25Z"/></svg>';

/**
 * Renders a GitHub comment body as safe GFM HTML (stripping raw HTML/scripts, linkifying
 * `@mentions`, `#123`, and `owner/repo#123`, intercepting allowlisted GitHub comment URLs
 * for in-app navigation, and allowing standard formatting, links, code blocks, and `https://`
 * images such as review badges).
 */
export function renderCommentMarkdown(
  markdown: string,
  repoKeyOrOpts?: string | RenderCommentOptions,
): string {
  const opts: RenderCommentOptions =
    typeof repoKeyOrOpts === 'string' ? { repoKey: repoKeyOrOpts } : (repoKeyOrOpts ?? {});
  const repoKey = opts.repoKey;
  const tree = fromMarkdown(markdown, {
    extensions: [gfm(), math()],
    mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown()],
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function renderNode(node: any, insideLink = false): string {
    switch (node.type) {
      case 'root':
        return (node.children ?? []).map((c: unknown) => renderNode(c, insideLink)).join('\n');
      case 'heading': {
        const tag = `h${Math.min(6, Math.max(3, (node.depth ?? 3) + 2))}`;
        return `<${tag}>${(node.children ?? []).map((c: unknown) => renderNode(c, insideLink)).join('')}</${tag}>`;
      }
      case 'paragraph':
        return `<p>${(node.children ?? []).map((c: unknown) => renderNode(c, insideLink)).join('')}</p>`;
      case 'blockquote':
        return `<blockquote>${(node.children ?? []).map((c: unknown) => renderNode(c, insideLink)).join('\n')}</blockquote>`;
      case 'list': {
        const tag = node.ordered ? 'ol' : 'ul';
        return `<${tag}>${(node.children ?? []).map((c: unknown) => renderNode(c, insideLink)).join('\n')}</${tag}>`;
      }
      case 'listItem': {
        const checkbox =
          typeof node.checked === 'boolean'
            ? `<input type="checkbox" disabled${node.checked ? ' checked' : ''} /> `
            : '';
        return `<li>${checkbox}${(node.children ?? []).map((c: unknown) => renderNode(c, insideLink)).join('')}</li>`;
      }
      case 'table': {
        const rows = node.children ?? [];
        const [header, ...body] = rows;
        const thead = header
          ? `<thead><tr>${(header.children ?? []).map((c: unknown) => `<th>${renderNode(c, insideLink)}</th>`).join('')}</tr></thead>`
          : '';
        const tbody = body
          .map(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (r: any) =>
              `<tr>${(r.children ?? []).map((c: unknown) => `<td>${renderNode(c, insideLink)}</td>`).join('')}</tr>`,
          )
          .join('\n');
        return `<table>${thead}<tbody>${tbody}</tbody></table>`;
      }
      case 'tableCell':
        return (node.children ?? []).map((c: unknown) => renderNode(c, insideLink)).join('');
      case 'code': {
        const lang = typeof node.lang === 'string' ? node.lang.trim().toLowerCase() : '';
        if (lang === 'math') {
          return `<div class="math-block">${renderKatex(node.value ?? '', true)}</div>`;
        }
        return `<pre><code class="hljs language-${escapeHtml(lang || 'text')}">${highlightCode(node.value ?? '', lang)}</code></pre>`;
      }
      case 'math':
        return `<div class="math-block">${renderKatex(node.value ?? '', true)}</div>`;
      case 'inlineMath':
        return renderKatex(node.value ?? '', false);
      case 'thematicBreak':
        return '<hr />';
      case 'text': {
        const value = String(node.value ?? '');
        return insideLink ? escapeHtml(value) : linkifyGitHubText(value, repoKey);
      }
      case 'inlineCode':
        return `<code>${escapeHtml(node.value ?? '')}</code>`;
      case 'strong':
        return `<strong>${(node.children ?? []).map((c: unknown) => renderNode(c, insideLink)).join('')}</strong>`;
      case 'emphasis':
        return `<em>${(node.children ?? []).map((c: unknown) => renderNode(c, insideLink)).join('')}</em>`;
      case 'delete':
        return `<del>${(node.children ?? []).map((c: unknown) => renderNode(c, insideLink)).join('')}</del>`;
      case 'break':
        return '<br />';
      case 'link': {
        const rawUrl = String(node.url ?? '').trim();
        const innerHtml = (node.children ?? []).map((c: unknown) => renderNode(c, true)).join('');
        if (opts.allowedRepoKeys && opts.allowedRepoKeys.size > 0) {
          const target = parseGitHubCommentLink(
            rawUrl,
            opts.allowedRepoKeys,
            opts.reviewerOrigin,
            opts.defaultRepoKey,
          );
          if (target) {
            const reviewerHref = opts.reviewerOrigin
              ? buildReviewerCommentUrl(
                  opts.reviewerOrigin,
                  target.repoKey,
                  target.prNumber,
                  target.anchor,
                )
              : `/${target.repoKey}/pr/${target.prNumber}#${target.anchor}`;
            const githubUrl = `https://github.com/${target.repoKey}/pull/${target.prNumber}#${target.anchor}`;
            const rawText = extractMdastPlainText(node).trim();
            const isBareUrl = rawText === rawUrl;
            const isSamePr =
              opts.currentPrNumber === target.prNumber &&
              Boolean(opts.repoKey && opts.repoKey.toLowerCase() === target.repoKey.toLowerCase());
            const preview = isSamePr ? opts.commentPreviews?.get(target.anchor) : undefined;

            const previewAttr = preview
              ? ` data-comment-preview="${escapeHtml(`@${preview.authorLogin}: ${preview.fullPreview || '(comment)'}`)}"`
              : ` title="${escapeHtml(`Open comment in ${target.repoKey}#${target.prNumber}`)}"`;

            if (isBareUrl) {
              const chipClasses = preview?.isResolved
                ? 'rfc-comment-link rfc-comment-chip is-resolved'
                : 'rfc-comment-link rfc-comment-chip';
              const chipBody = preview
                ? `<span class="rfc-comment-chip-icon">${COMMENT_CHIP_ICON_SVG}</span><span class="rfc-comment-chip-author">@${escapeHtml(preview.authorLogin)}</span>${preview.snippet ? `<span class="rfc-comment-chip-snippet">: &ldquo;${escapeHtml(preview.snippet)}&rdquo;</span>` : ''}`
                : `<span class="rfc-comment-chip-icon">${COMMENT_CHIP_ICON_SVG}</span><span>${escapeHtml(formatCrossPrCommentChipLabel(target, opts.repoKey))}</span>`;
              return `<a href="${escapeHtml(reviewerHref)}" class="${chipClasses}" data-comment-repo="${escapeHtml(target.repoKey)}" data-comment-pr="${target.prNumber}" data-comment-anchor="${escapeHtml(target.anchor)}" data-github-url="${escapeHtml(githubUrl)}"${previewAttr}>${chipBody}</a>`;
            }

            return `<a href="${escapeHtml(reviewerHref)}" class="rfc-comment-link" data-comment-repo="${escapeHtml(target.repoKey)}" data-comment-pr="${target.prNumber}" data-comment-anchor="${escapeHtml(target.anchor)}" data-github-url="${escapeHtml(githubUrl)}"${previewAttr}>${innerHtml}</a>`;
          }
        }
        return `<a href="${sanitizeHref(rawUrl)}" target="_blank" rel="noopener noreferrer">${innerHtml}</a>`;
      }
      case 'image': {
        const url = String(node.url ?? '').trim();
        if (!/^https:\/\//i.test(url)) {
          return escapeHtml(node.alt ?? '');
        }
        return `<img src="${escapeHtml(url)}" alt="${escapeHtml(node.alt ?? '')}" loading="lazy" />`;
      }
      case 'html':
        return '';
      default:
        return (node.children ?? []).map((c: unknown) => renderNode(c, insideLink)).join('');
    }
  }

  return renderNode(tree);
}
