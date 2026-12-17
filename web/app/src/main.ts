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

import 'katex/dist/katex.min.css';
import mermaid from 'mermaid';

import type {
  AnchorSelectorV1,
  ApprovalRecord,
  DiffSide,
  PublicRepoInfo,
  ReviewCandidate,
  ReviewThreadView,
  RfcDocumentFile,
  RfcPrDetail,
  ViewerInfo,
} from '../../shared/types.js';
import {
  clampLineRangeToHunk,
  extractAnchorFromRange,
  paintHighlights,
  parseDiffHunkLines,
  parseLeftDiffHunkLines,
  resolveAnchorRanges,
} from './anchor_engine.js';
import { ApiError, loadDraft, RfcApiClient, saveDraft } from './api_client.js';
import { createCommentEditor, type SuggestionSource } from './comment_editor.js';
import {
  buildCommentPreviewMap,
  buildReviewerCommentUrl,
  COMMENT_ANCHOR_RE,
  extractGitHubCommentAnchor,
  translateReviewerLinksToGitHub,
} from './comment_links.js';
import {
  extractSuggestionBlock,
  parseAppRoute,
  shouldExpandThreadByDefault,
} from './margin_ui.js';
import {
  extractFrontmatterDiff,
  renderFrontmatterDiffHtml,
  renderMarkdownDiffWithLineMap,
} from './markdown_diff.js';
import {
  renderCommentMarkdown,
  renderMarkdownWithLineMap,
  type RenderCommentOptions,
} from './markdown_renderer.js';

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  children: Array<Node | string> = [],
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, v);
  }
  for (const child of children) {
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function setButtonLoading(btn: HTMLButtonElement, loading: boolean): void {
  btn.disabled = loading;
  btn.classList.toggle('btn-loading', loading);
}

function skeletonLine(width: string): HTMLElement {
  return el('div', { class: 'skeleton skeleton-line', style: `width: ${width}` });
}

function buildSkeletonRow(): HTMLElement {
  return el('div', { class: 'skeleton-row' }, [
    el('div', { class: 'skeleton-row-main' }, [
      el('div', { class: 'skeleton skeleton-pill' }),
      el('div', { class: 'skeleton skeleton-line', style: 'width: 48%; margin-bottom: 0' }),
    ]),
    el('div', { class: 'skeleton skeleton-line', style: 'width: 110px; margin-bottom: 0' }),
  ]);
}

function buildDirectorySkeleton(): HTMLElement {
  return el('main', { class: 'directory', 'aria-busy': 'true' }, [
    el('h2', { class: 'directory-loading-heading' }, [
      'Open Proposals',
      el('span', { class: 'spinner', 'aria-hidden': 'true' }),
    ]),
    buildSkeletonRow(),
    buildSkeletonRow(),
    buildSkeletonRow(),
    el('h2', {}, ['Accepted & Merged RFCs']),
    buildSkeletonRow(),
    buildSkeletonRow(),
    buildSkeletonRow(),
  ]);
}

function buildDocumentSkeleton(withMargin: boolean): HTMLElement {
  const toc = el('aside', { class: 'toc-rail' }, [
    el('div', { class: 'skeleton skeleton-line', style: 'width: 72px; margin-bottom: 14px' }),
    skeletonLine('85%'),
    skeletonLine('70%'),
    skeletonLine('90%'),
    skeletonLine('62%'),
  ]);
  const prose = el('article', { class: 'prose-canvas' }, [
    el('div', { class: 'skeleton skeleton-title' }),
    skeletonLine('96%'),
    skeletonLine('92%'),
    skeletonLine('78%'),
    el('div', { class: 'skeleton skeleton-heading' }),
    skeletonLine('98%'),
    skeletonLine('94%'),
    skeletonLine('88%'),
    skeletonLine('64%'),
    el('div', { class: 'skeleton skeleton-heading' }),
    skeletonLine('95%'),
    skeletonLine('84%'),
  ]);
  const margin = el('aside', { class: 'margin-rail static-stack' }, withMargin ? [
    el('div', { class: 'skeleton-card' }, [
      skeletonLine('45%'),
      skeletonLine('95%'),
      skeletonLine('75%'),
    ]),
    el('div', { class: 'skeleton-card' }, [
      skeletonLine('52%'),
      skeletonLine('90%'),
      skeletonLine('68%'),
    ]),
  ] : []);
  const layout = el(
    'div',
    { class: withMargin ? 'review-layout' : 'review-layout no-margin' },
    withMargin ? [toc, prose, margin] : [toc, prose],
  );
  const header = el('div', { class: 'review-header' }, [
    el('div', { class: 'skeleton-row-main' }, [
      el('div', { class: 'skeleton skeleton-pill' }),
      el('div', { class: 'skeleton skeleton-line', style: 'width: 320px; margin-bottom: 0' }),
    ]),
  ]);
  return el('div', { 'aria-busy': 'true' }, [header, layout]);
}

const AUTH_REDIRECT_KEY = 'rfc_auth_redirect_ts';
const AUTH_REDIRECT_COOLDOWN_MS = 10_000;
const THEME_STORAGE_KEY = 'a2ui_rfc_theme';
const PALETTE_STORAGE_KEY = 'a2ui_rfc_palette';
const INTRO_COLLAPSED_KEY = 'a2ui_rfc_intro_collapsed';

export function loadIntroCollapsed(): boolean {
  try {
    return window.localStorage.getItem(INTRO_COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
}

export function saveIntroCollapsed(collapsed: boolean): void {
  try {
    window.localStorage.setItem(INTRO_COLLAPSED_KEY, collapsed ? '1' : '0');
  } catch {
    // Ignore storage errors.
  }
}

function defaultRepoIntroMarkdown(repoTitle: string, repoKey: string): string {
  return [
    `Welcome to ${repoTitle}. This site is the review surface for design proposals stored as Markdown pull requests in \`${repoKey}\`.`,
    'Open any proposal above to read the rendered document, highlight text to start an inline comment or suggestion, and track approvals. Every comment, reply, and approval maps directly to the underlying GitHub pull request, so discussions stay visible in GitHub, IDEs, and coding agents. Once an RFC is approved and merged, it moves to the Merged RFCs list alongside an archive of its review discussion.',
  ].join('\n\n');
}

export type ThemePreference = 'system' | 'light' | 'dark';
export type ThemePalette = 'default' | 'violet' | 'vibrant' | 'high-contrast';

export function loadThemePreference(): ThemePreference {
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'system') return raw;
  } catch {
    // Ignore storage errors.
  }
  return 'system';
}

export function loadThemePalette(): ThemePalette {
  try {
    const raw = window.localStorage.getItem(PALETTE_STORAGE_KEY);
    if (raw === 'default' || raw === 'violet' || raw === 'vibrant' || raw === 'high-contrast') {
      return raw;
    }
  } catch {
    // Ignore storage errors.
  }
  return 'default';
}

export function resolveEffectiveTheme(pref: ThemePreference): 'light' | 'dark' {
  if (pref === 'light' || pref === 'dark') return pref;
  const prefersDark =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches;
  return prefersDark ? 'dark' : 'light';
}

export function applyThemePreference(pref: ThemePreference): 'light' | 'dark' {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, pref);
  } catch {
    // Ignore storage errors.
  }
  const effective = resolveEffectiveTheme(pref);
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = pref;
    document.documentElement.dataset.resolvedTheme = effective;
  }
  return effective;
}

export function applyThemePalette(palette: ThemePalette): ThemePalette {
  try {
    window.localStorage.setItem(PALETTE_STORAGE_KEY, palette);
  } catch {
    // Ignore storage errors.
  }
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.palette = palette;
  }
  return palette;
}

export function formatRepoTitle(
  repo: PublicRepoInfo | undefined,
  activeRepo: string,
): string {
  if (repo?.displayName?.trim()) {
    return repo.displayName.trim();
  }
  const [rawOwner = '', rawName = ''] = activeRepo.split('/');
  if (!rawOwner) return 'RFC Reviewer';
  const cleanedOwner = rawOwner.replace(/-(project|org|lang)$/i, '');
  const ownerLabel = cleanedOwner
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) =>
      word.toLowerCase() === 'a2ui'
        ? 'A2UI'
        : word.charAt(0).toUpperCase() + word.slice(1),
    )
    .join(' ');
  const nameLower = rawName.toLowerCase();
  if (!rawName || nameLower === 'rfc' || nameLower === 'rfcs') {
    return `${ownerLabel} RFCs`;
  }
  const nameLabel = rawName
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) =>
      word.toLowerCase() === 'rfc' || word.toLowerCase() === 'rfcs'
        ? 'RFCs'
        : word.charAt(0).toUpperCase() + word.slice(1),
    )
    .join(' ');
  return `${ownerLabel} ${nameLabel}`;
}

if (typeof document !== 'undefined') {
  applyThemePreference(loadThemePreference());
  applyThemePalette(loadThemePalette());
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
      if (loadThemePreference() === 'system') {
        applyThemePreference('system');
      }
    });
  }
}

function renderSignInCard(
  container: HTMLElement,
  repoKey: string,
  pathname: string,
  autoRedirect: boolean,
): void {
  const loginUrl = `/auth/login?returnTo=${encodeURIComponent(pathname)}`;
  if (autoRedirect && typeof window !== 'undefined') {
    let recentlyRedirected = false;
    try {
      const last = Number(window.sessionStorage.getItem(AUTH_REDIRECT_KEY) ?? '0');
      if (Number.isFinite(last) && Date.now() - last < AUTH_REDIRECT_COOLDOWN_MS) {
        recentlyRedirected = true;
      } else {
        window.sessionStorage.setItem(AUTH_REDIRECT_KEY, String(Date.now()));
      }
    } catch {
      // sessionStorage may be unavailable; still render the sign-in card.
    }
    if (!recentlyRedirected) {
      try {
        window.location.assign(loginUrl);
      } catch {
        // JSDOM or restricted navigation environments fall through to the card.
      }
    }
  }

  const wrap = el('main', { class: 'directory' }, [
    el('div', { class: 'comment-card' }, [
      el('h2', {}, ['Sign in required']),
      el('p', {}, [
        `${repoKey} is private. Sign in with GitHub to read and review RFCs.`,
      ]),
      el('a', { class: 'btn btn-primary', href: loginUrl }, ['Sign in with GitHub']),
    ]),
  ]);
  container.append(wrap);
}

function getMermaidThemeVariables(
  effectiveTheme: 'light' | 'dark',
  palette: ThemePalette,
): Record<string, string | boolean> {
  const fontFamily =
    "'Google Sans', 'Google Sans Text', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
  const isDark = effectiveTheme === 'dark';

  if (palette === 'violet') {
    return isDark
      ? {
          darkMode: true,
          fontFamily,
          fontSize: '14px',
          background: '#181426',
          primaryColor: '#2a2244',
          primaryTextColor: '#f1edff',
          primaryBorderColor: '#a78bfa',
          secondaryColor: '#231c38',
          secondaryTextColor: '#e2dbfa',
          secondaryBorderColor: '#7c5cc4',
          tertiaryColor: '#1e1830',
          tertiaryTextColor: '#d8cef7',
          tertiaryBorderColor: '#5b468f',
          lineColor: '#b794f6',
          textColor: '#ede9fe',
          clusterBkg: '#1e1832',
          clusterBorder: '#5b468f',
          edgeLabelBackground: '#261f3d',
          actorBkg: '#2a2244',
          actorBorder: '#a78bfa',
          actorTextColor: '#f1edff',
          signalColor: '#c4b5fd',
        }
      : {
          darkMode: false,
          fontFamily,
          fontSize: '14px',
          background: '#ffffff',
          primaryColor: '#f3edff',
          primaryTextColor: '#1e1633',
          primaryBorderColor: '#7c3aed',
          secondaryColor: '#faf5ff',
          secondaryTextColor: '#2b1d47',
          secondaryBorderColor: '#a78bfa',
          tertiaryColor: '#f6f3fc',
          tertiaryTextColor: '#2b1d47',
          tertiaryBorderColor: '#c4b5fd',
          lineColor: '#6d28d9',
          textColor: '#1e1633',
          clusterBkg: '#f8f5ff',
          clusterBorder: '#c4b5fd',
          edgeLabelBackground: '#ffffff',
          actorBkg: '#f3edff',
          actorBorder: '#7c3aed',
          actorTextColor: '#1e1633',
          signalColor: '#6d28d9',
        };
  }

  if (palette === 'vibrant') {
    return isDark
      ? {
          darkMode: true,
          fontFamily,
          fontSize: '14px',
          background: '#151c2e',
          primaryColor: '#1e3054',
          primaryTextColor: '#f0f6ff',
          primaryBorderColor: '#4285f4',
          secondaryColor: '#1a3629',
          secondaryTextColor: '#e6f7ec',
          secondaryBorderColor: '#34a853',
          tertiaryColor: '#3a2d14',
          tertiaryTextColor: '#fff3cd',
          tertiaryBorderColor: '#fbbc04',
          lineColor: '#66a3ff',
          textColor: '#f0f5ff',
          clusterBkg: '#192238',
          clusterBorder: '#3b5998',
          edgeLabelBackground: '#202a45',
          actorBkg: '#1e3054',
          actorBorder: '#4285f4',
          actorTextColor: '#f0f6ff',
          signalColor: '#66a3ff',
        }
      : {
          darkMode: false,
          fontFamily,
          fontSize: '14px',
          background: '#ffffff',
          primaryColor: '#e8f0fe',
          primaryTextColor: '#172030',
          primaryBorderColor: '#4285f4',
          secondaryColor: '#e6f4ea',
          secondaryTextColor: '#133822',
          secondaryBorderColor: '#34a853',
          tertiaryColor: '#fef7e0',
          tertiaryTextColor: '#4a3200',
          tertiaryBorderColor: '#fbbc04',
          lineColor: '#4285f4',
          textColor: '#172030',
          clusterBkg: '#f6f9ff',
          clusterBorder: '#a8c7fa',
          edgeLabelBackground: '#ffffff',
          actorBkg: '#e8f0fe',
          actorBorder: '#4285f4',
          actorTextColor: '#172030',
          signalColor: '#1a73e8',
        };
  }

  if (palette === 'high-contrast') {
    return isDark
      ? {
          darkMode: true,
          fontFamily,
          fontSize: '14px',
          background: '#000000',
          primaryColor: '#121212',
          primaryTextColor: '#ffffff',
          primaryBorderColor: '#ffffff',
          secondaryColor: '#1a1a1a',
          secondaryTextColor: '#ffffff',
          secondaryBorderColor: '#7cc4ff',
          tertiaryColor: '#000000',
          tertiaryTextColor: '#ffffff',
          tertiaryBorderColor: '#b8c2cc',
          lineColor: '#7cc4ff',
          textColor: '#ffffff',
          clusterBkg: '#0a0a0a',
          clusterBorder: '#b8c2cc',
          edgeLabelBackground: '#000000',
          actorBkg: '#121212',
          actorBorder: '#ffffff',
          actorTextColor: '#ffffff',
          signalColor: '#7cc4ff',
        }
      : {
          darkMode: false,
          fontFamily,
          fontSize: '14px',
          background: '#ffffff',
          primaryColor: '#ffffff',
          primaryTextColor: '#000000',
          primaryBorderColor: '#000000',
          secondaryColor: '#f0f0f0',
          secondaryTextColor: '#000000',
          secondaryBorderColor: '#0039a6',
          tertiaryColor: '#ffffff',
          tertiaryTextColor: '#000000',
          tertiaryBorderColor: '#333333',
          lineColor: '#0039a6',
          textColor: '#000000',
          clusterBkg: '#f7f7f7',
          clusterBorder: '#333333',
          edgeLabelBackground: '#ffffff',
          actorBkg: '#ffffff',
          actorBorder: '#000000',
          actorTextColor: '#000000',
          signalColor: '#0039a6',
        };
  }

  // Default slate + blue palette
  return isDark
    ? {
        darkMode: true,
        fontFamily,
        fontSize: '14px',
        background: '#171a20',
        primaryColor: '#222836',
        primaryTextColor: '#e6eaf0',
        primaryBorderColor: '#669df6',
        secondaryColor: '#1e242e',
        secondaryTextColor: '#dce3ee',
        secondaryBorderColor: '#4a5568',
        tertiaryColor: '#1b2028',
        tertiaryTextColor: '#cbd5e1',
        tertiaryBorderColor: '#3b4354',
        lineColor: '#8ab4f8',
        textColor: '#e6eaf0',
        clusterBkg: '#1c2028',
        clusterBorder: '#3b4354',
        edgeLabelBackground: '#22262f',
        actorBkg: '#222836',
        actorBorder: '#669df6',
        actorTextColor: '#e6eaf0',
        signalColor: '#8ab4f8',
      }
    : {
        darkMode: false,
        fontFamily,
        fontSize: '14px',
        background: '#ffffff',
        primaryColor: '#eef4fe',
        primaryTextColor: '#1f2328',
        primaryBorderColor: '#4285f4',
        secondaryColor: '#f4f6f9',
        secondaryTextColor: '#1f2328',
        secondaryBorderColor: '#9aa5b5',
        tertiaryColor: '#f8fafc',
        tertiaryTextColor: '#1f2328',
        tertiaryBorderColor: '#cbd5e1',
        lineColor: '#4b6b96',
        textColor: '#1f2328',
        clusterBkg: '#f6f8fb',
        clusterBorder: '#c5d0e0',
        edgeLabelBackground: '#ffffff',
        actorBkg: '#eef4fe',
        actorBorder: '#4285f4',
        actorTextColor: '#1f2328',
        signalColor: '#1a73e8',
      };
}

function configureMermaid(
  effectiveTheme: 'light' | 'dark',
  palette: ThemePalette,
): void {
  mermaid.initialize({
    startOnLoad: false,
    theme: 'base',
    look: 'neo',
    securityLevel: 'strict',
    flowchart: {
      curve: 'basis',
      padding: 16,
      nodeSpacing: 45,
      rankSpacing: 55,
      htmlLabels: true,
      wrappingWidth: 220,
    },
    sequence: {
      mirrorActors: false,
      boxMargin: 12,
      messageMargin: 40,
    },
    themeVariables: getMermaidThemeVariables(effectiveTheme, palette),
  });
}

function openMermaidLightbox(sourceSvg: SVGSVGElement): void {
  const existing = document.querySelector('.mermaid-lightbox');
  existing?.remove();

  const svgClone = sourceSvg.cloneNode(true) as SVGSVGElement;
  svgClone.removeAttribute('style');
  const vb = svgClone.viewBox?.baseVal;
  const naturalW = vb && vb.width > 0 ? vb.width : sourceSvg.getBoundingClientRect().width || 600;
  const naturalH = vb && vb.height > 0 ? vb.height : sourceSvg.getBoundingClientRect().height || 400;
  svgClone.style.width = `${naturalW}px`;
  svgClone.style.height = `${naturalH}px`;
  svgClone.style.maxWidth = 'none';

  let scale = 1;
  let panX = 0;
  let panY = 0;
  let dragging = false;
  let dragStartX = 0;
  let dragStartY = 0;

  const stage = el('div', { class: 'mermaid-lightbox-stage' }, [svgClone]);
  const zoomLabel = el('button', {
    class: 'mermaid-tool-btn mermaid-zoom-readout',
    type: 'button',
    title: 'Reset zoom & pan',
  }, ['100%']);

  const applyTransform = () => {
    svgClone.style.transform = `translate(${panX}px, ${panY}px) scale(${scale})`;
    zoomLabel.textContent = `${Math.round(scale * 100)}%`;
  };

  const fitToViewport = () => {
    const availW = Math.max(300, window.innerWidth - 96);
    const availH = Math.max(240, window.innerHeight - 130);
    const fitScale = Math.min(availW / naturalW, availH / naturalH, 2.5);
    scale = Math.max(0.4, Math.min(4, Number(fitScale.toFixed(2))));
    panX = 0;
    panY = 0;
    applyTransform();
  };

  const zoomOutBtn = el('button', { class: 'mermaid-tool-btn', type: 'button', title: 'Zoom out' }, ['−']);
  const zoomInBtn = el('button', { class: 'mermaid-tool-btn', type: 'button', title: 'Zoom in' }, ['+']);
  const fitBtn = el('button', { class: 'mermaid-tool-btn', type: 'button', title: 'Fit to screen' }, ['Fit']);
  const closeBtn = el('button', { class: 'mermaid-tool-btn', type: 'button', title: 'Close (Esc)' }, ['✕']);

  const overlay = el('div', { class: 'mermaid-lightbox', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Mermaid diagram viewer' }, [
    el('div', { class: 'mermaid-lightbox-bar' }, [
      el('span', { class: 'mermaid-lightbox-hint' }, ['Scroll to zoom · Drag to pan']),
      el('div', { class: 'mermaid-lightbox-actions' }, [
        zoomOutBtn,
        zoomLabel,
        zoomInBtn,
        fitBtn,
        closeBtn,
      ]),
    ]),
    stage,
  ]);

  const close = () => {
    document.removeEventListener('keydown', onKeyDown);
    overlay.remove();
  };
  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      close();
    } else if (ev.key === '+' || ev.key === '=') {
      scale = Math.min(5, Number((scale * 1.2).toFixed(2)));
      applyTransform();
    } else if (ev.key === '-') {
      scale = Math.max(0.25, Number((scale / 1.2).toFixed(2)));
      applyTransform();
    } else if (ev.key === '0') {
      fitToViewport();
    }
  };

  zoomOutBtn.addEventListener('click', () => {
    scale = Math.max(0.25, Number((scale / 1.25).toFixed(2)));
    applyTransform();
  });
  zoomInBtn.addEventListener('click', () => {
    scale = Math.min(5, Number((scale * 1.25).toFixed(2)));
    applyTransform();
  });
  zoomLabel.addEventListener('click', () => {
    scale = 1;
    panX = 0;
    panY = 0;
    applyTransform();
  });
  fitBtn.addEventListener('click', () => fitToViewport());
  closeBtn.addEventListener('click', () => close());

  overlay.addEventListener('click', (ev) => {
    if (ev.target === overlay || ev.target === stage) {
      close();
    }
  });

  stage.addEventListener(
    'wheel',
    (ev) => {
      ev.preventDefault();
      const factor = ev.deltaY < 0 ? 1.12 : 1 / 1.12;
      scale = Math.max(0.25, Math.min(5, Number((scale * factor).toFixed(3))));
      applyTransform();
    },
    { passive: false },
  );

  stage.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    dragging = true;
    dragStartX = ev.clientX - panX;
    dragStartY = ev.clientY - panY;
    stage.classList.add('dragging');
    stage.setPointerCapture?.(ev.pointerId);
  });
  stage.addEventListener('pointermove', (ev) => {
    if (!dragging) return;
    panX = ev.clientX - dragStartX;
    panY = ev.clientY - dragStartY;
    applyTransform();
  });
  const endDrag = () => {
    dragging = false;
    stage.classList.remove('dragging');
  };
  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);

  document.addEventListener('keydown', onKeyDown);
  document.body.append(overlay);
  fitToViewport();
}

function attachMermaidControls(block: HTMLElement, svg: SVGSVGElement): void {
  block.querySelector('.mermaid-toolbar')?.remove();

  const vb = svg.viewBox?.baseVal;
  const baseWidth = vb && vb.width > 0 ? vb.width : svg.getBoundingClientRect().width || 0;
  let zoom = 1;

  const zoomOutBtn = el('button', { class: 'mermaid-tool-btn', type: 'button', title: 'Zoom out' }, ['−']);
  const zoomResetBtn = el('button', { class: 'mermaid-tool-btn mermaid-zoom-readout', type: 'button', title: 'Reset zoom' }, ['100%']);
  const zoomInBtn = el('button', { class: 'mermaid-tool-btn', type: 'button', title: 'Zoom in' }, ['+']);
  const expandBtn = el('button', { class: 'mermaid-tool-btn', type: 'button', title: 'Expand diagram' }, ['⤢']);

  const applyInlineZoom = () => {
    zoomResetBtn.textContent = `${Math.round(zoom * 100)}%`;
    if (zoom === 1) {
      svg.style.removeProperty('width');
      svg.style.removeProperty('max-width');
      block.classList.remove('is-zoomed');
    } else if (baseWidth > 0) {
      svg.style.maxWidth = 'none';
      svg.style.width = `${Math.round(baseWidth * zoom)}px`;
      block.classList.add('is-zoomed');
    } else {
      svg.style.maxWidth = 'none';
      svg.style.width = `${Math.round(zoom * 100)}%`;
      block.classList.add('is-zoomed');
    }
    if (block.scrollWidth > block.clientWidth) {
      block.scrollLeft = Math.round((block.scrollWidth - block.clientWidth) / 2);
    }
    window.dispatchEvent(new Event('resize'));
  };

  const stop = (ev: Event) => ev.stopPropagation();
  const toolbar = el('div', { class: 'mermaid-toolbar' }, [
    zoomOutBtn,
    zoomResetBtn,
    zoomInBtn,
    expandBtn,
  ]);
  toolbar.addEventListener('click', stop);
  toolbar.addEventListener('mousedown', stop);
  toolbar.addEventListener('mouseup', stop);

  zoomOutBtn.addEventListener('click', () => {
    zoom = Math.max(0.5, Number((zoom - 0.25).toFixed(2)));
    applyInlineZoom();
  });
  zoomResetBtn.addEventListener('click', () => {
    zoom = 1;
    applyInlineZoom();
  });
  zoomInBtn.addEventListener('click', () => {
    zoom = Math.min(3, Number((zoom + 0.25).toFixed(2)));
    applyInlineZoom();
  });
  expandBtn.addEventListener('click', () => openMermaidLightbox(svg));

  block.prepend(toolbar);
}

function enhanceMermaidSvgs(root: ParentNode): void {
  for (const block of root.querySelectorAll<HTMLElement>('.mermaid-block')) {
    const svg = block.querySelector<SVGSVGElement>('svg');
    if (!svg) continue;
    // Round sharp square-cornered flowchart/cluster/actor rectangles.
    for (const rect of svg.querySelectorAll<SVGRectElement>(
      '.node rect, .cluster rect, rect.basic, rect.actor',
    )) {
      const currentRx = Number(rect.getAttribute('rx') ?? '0');
      if (!Number.isFinite(currentRx) || currentRx < 4) {
        const isCluster = Boolean(rect.closest('.cluster'));
        const radius = isCluster ? '12' : '8';
        rect.setAttribute('rx', radius);
        rect.setAttribute('ry', radius);
      }
    }
    // Scale up tiny default arrowheads so directionality is clear.
    for (const marker of svg.querySelectorAll<SVGMarkerElement>('defs marker')) {
      if (marker.dataset.scaledArrow === 'true') continue;
      const mw = Number(marker.getAttribute('markerWidth') ?? '0');
      const mh = Number(marker.getAttribute('markerHeight') ?? '0');
      if (mw > 0 && mh > 0) {
        marker.setAttribute('markerWidth', (mw * 1.4).toFixed(2));
        marker.setAttribute('markerHeight', (mh * 1.4).toFixed(2));
        marker.dataset.scaledArrow = 'true';
      }
    }
    attachMermaidControls(block, svg);
  }
}

async function renderMermaidDiagrams(root: ParentNode = document): Promise<void> {
  const nodes = Array.from(root.querySelectorAll<HTMLElement>('.mermaid'));
  if (nodes.length === 0) return;
  for (const node of nodes) {
    if (!node.dataset.mermaidSource) {
      node.dataset.mermaidSource = node.textContent ?? '';
    } else {
      node.removeAttribute('data-processed');
      node.textContent = node.dataset.mermaidSource;
    }
  }
  try {
    await mermaid.run({ nodes });
    enhanceMermaidSvgs(root);
  } catch {
    // Non-fatal if a diagram fails to parse in JSDOM or browser.
  }
}

let activeViewCleanup: (() => void) | null = null;
let mountGeneration = 0;
let pagehideBound = false;

function runActiveViewCleanup(): void {
  if (!activeViewCleanup) return;
  const cleanup = activeViewCleanup;
  activeViewCleanup = null;
  cleanup();
}

export async function mountRfcApp(
  container: HTMLElement,
  api = new RfcApiClient(),
  pathname = window.location.pathname,
): Promise<void> {
  runActiveViewCleanup();
  const thisGeneration = ++mountGeneration;
  const isCurrentMount = () => thisGeneration === mountGeneration;
  if (!pagehideBound && typeof window !== 'undefined') {
    pagehideBound = true;
    window.addEventListener('pagehide', () => runActiveViewCleanup());
  }

  const effectiveTheme = applyThemePreference(loadThemePreference());
  const activePalette = applyThemePalette(loadThemePalette());
  configureMermaid(effectiveTheme, activePalette);

  container.innerHTML = '';
  container.append(
    el('header', { class: 'topbar' }, [
      el('div', { class: 'topbar-left' }, [
        el('div', { class: 'brand' }, [
          el('img', {
            class: 'brand-logo',
            src: '/favicon.svg',
            alt: '',
            width: '26',
            height: '26',
            'aria-hidden': 'true',
          }),
          el('span', { class: 'brand-title' }, ['RFC Reviewer']),
        ]),
      ]),
    ]),
    el('div', { class: 'bootstrap-loading', role: 'status', 'aria-live': 'polite' }, [
      el('span', { class: 'spinner spinner-lg', 'aria-hidden': 'true' }),
      el('span', {}, ['Loading RFC Reviewer...']),
    ]),
  );

  const { repos, defaultRepo } = await api.getRepos();
  if (!isCurrentMount()) return;
  const rfcDirByRepo = new Map<string, string>(repos.map((r) => [r.key, r.rfcDir]));
  const route = parseAppRoute(pathname, defaultRepo, rfcDirByRepo);
  const viewer = await api.getMe(route.repoKey);
  if (!isCurrentMount()) return;

  if (viewer.authenticated) {
    try {
      window.sessionStorage.removeItem(AUTH_REDIRECT_KEY);
    } catch {
      // Ignore storage errors.
    }
  }

  container.innerHTML = '';
  container.append(renderTopBar(repos, route.repoKey, viewer, api));

  try {
    if (route.kind === 'directory') {
      await renderDirectoryView(
        container,
        api,
        route.repoKey,
        defaultRepo,
        rfcDirByRepo.get(route.repoKey) ?? 'rfcs',
        repos.find((r) => r.key === route.repoKey),
      );
      return;
    }
    const allowedRepoKeys = new Set(repos.map((r) => r.key));
    if (route.kind === 'pr') {
      const cleanup = await renderPrReviewView(
        container,
        api,
        route.repoKey,
        rfcDirByRepo.get(route.repoKey) ?? 'rfcs',
        route.prNumber,
        viewer,
        isCurrentMount,
        allowedRepoKeys,
        defaultRepo,
      );
      if (!isCurrentMount()) {
        cleanup();
        return;
      }
      activeViewCleanup = cleanup;
      return;
    }
    if (route.kind === 'rfc') {
      await renderMergedRfcView(
        container,
        api,
        route.repoKey,
        defaultRepo,
        rfcDirByRepo.get(route.repoKey) ?? 'rfcs',
        route.rfcPath,
        allowedRepoKeys,
      );
      return;
    }
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      renderSignInCard(container, route.repoKey, pathname, !viewer.authenticated);
      return;
    }
    renderErrorCard(container, err, {
      repoKey: route.repoKey,
      defaultRepo,
      repos,
      viewer,
      api,
      pathname,
    });
  }
}

function renderErrorCard(
  container: HTMLElement,
  err: unknown,
  ctx: {
    repoKey: string;
    defaultRepo: string;
    repos: readonly PublicRepoInfo[];
    viewer: ViewerInfo;
    api: RfcApiClient;
    pathname: string;
  },
): void {
  const apiErr = err instanceof ApiError ? err : null;
  const code = apiErr?.code ?? null;
  const rawMessage = err instanceof Error ? err.message : String(err);
  const repoPrefix = ctx.repoKey === ctx.defaultRepo ? '' : `/${ctx.repoKey}`;
  const actions: HTMLElement[] = [];

  const makeSwitchAccountBtn = (label = 'Switch GitHub account') => {
    const btn = el('button', { class: 'btn btn-primary', type: 'button' }, [label]);
    btn.addEventListener('click', async () => {
      setButtonLoading(btn, true);
      try {
        await ctx.api.logout();
      } catch {
        // Proceed to sign-in even if logout fails.
      }
      window.location.href = `/auth/login?returnTo=${encodeURIComponent(ctx.pathname)}`;
    });
    return btn;
  };

  const makeRetryBtn = () => {
    const btn = el('button', { class: 'btn', type: 'button' }, ['Retry']);
    btn.addEventListener('click', () => window.location.reload());
    return btn;
  };

  let heading = 'Unable to load RFC';
  let bodyText = rawMessage;
  let detailText: string | null = null;

  if (code === 'REPO_ACCESS_DENIED') {
    heading = `Access required for ${ctx.repoKey}`;
    bodyText = ctx.viewer.login
      ? `Your GitHub account (@${ctx.viewer.login}) does not have read access to the private repository ${ctx.repoKey}. Ask an organization or repository admin to add @${ctx.viewer.login}, or sign in with a different GitHub account.`
      : `You do not have read access to ${ctx.repoKey}. Sign in with a GitHub account that has access to this repository.`;
    actions.push(makeSwitchAccountBtn(ctx.viewer.login ? 'Switch GitHub account' : 'Sign in with GitHub'));
    actions.push(makeRetryBtn());
    for (const other of ctx.repos) {
      if (other.key !== ctx.repoKey) {
        const href = other.key === ctx.defaultRepo ? '/' : `/${other.key}/`;
        actions.push(el('a', { class: 'btn', href }, [`Browse ${other.displayName ?? other.key}`]));
      }
    }
  } else if (code === 'SAML_SSO_REQUIRED') {
    heading = 'Organization SSO authorization required';
    bodyText = `The GitHub organization owning ${ctx.repoKey} requires SAML SSO authorization before this app can read the repository. Authorize SSO for this app on GitHub, then sign in again.`;
    actions.push(makeSwitchAccountBtn('Sign in again'));
    actions.push(makeRetryBtn());
  } else if (code === 'PR_NOT_FOUND') {
    heading = 'Pull request not found';
    bodyText = `That pull request could not be found in ${ctx.repoKey}. It may have been deleted or the URL may have the wrong number.`;
    actions.push(el('a', { class: 'btn btn-primary', href: `${repoPrefix}/` }, ['Back to RFC directory']));
  } else if (code === 'RATE_LIMITED') {
    heading = 'GitHub API rate limit reached';
    const resetEpoch = apiErr?.rateLimitReset ? Number(apiErr.rateLimitReset) : NaN;
    const resetLabel = Number.isFinite(resetEpoch)
      ? formatFullLocalTime(new Date(resetEpoch * 1000).toISOString())
      : null;
    bodyText = resetLabel
      ? `GitHub temporarily rate-limited requests for this session. Try again after ${resetLabel}.`
      : 'GitHub temporarily rate-limited requests for this session. Please wait a few minutes and try again.';
    actions.push(makeRetryBtn());
  } else if (code === 'FORBIDDEN') {
    heading = `Permission denied for ${ctx.repoKey}`;
    bodyText = ctx.viewer.login
      ? `GitHub denied access for @${ctx.viewer.login} on ${ctx.repoKey}.`
      : `GitHub denied access to ${ctx.repoKey}.`;
    detailText = rawMessage;
    actions.push(makeSwitchAccountBtn());
    actions.push(makeRetryBtn());
  } else {
    actions.push(makeRetryBtn());
  }

  container.append(
    el('main', { class: 'directory' }, [
      el('div', { class: 'comment-card' }, [
        el('h2', {}, [heading]),
        el('p', {}, [bodyText]),
        ...(detailText ? [el('p', { class: 'comment-time' }, [detailText])] : []),
        el('div', { class: 'composer-actions', style: 'margin-top: 14px;' }, actions),
      ]),
    ]),
  );
}

function renderTopBar(
  repos: readonly PublicRepoInfo[],
  activeRepo: string,
  viewer: ViewerInfo,
  api: RfcApiClient,
): HTMLElement {
  const select = el('select', { class: 'repo-select', 'aria-label': 'Select RFC repository' });
  for (const r of repos) {
    const opt = el('option', { value: r.key }, [r.key]);
    if (r.key === activeRepo) opt.selected = true;
    select.append(opt);
  }
  select.addEventListener('change', () => {
    window.location.href = `/${select.value}/`;
  });

  const right = el('div', { class: 'topbar-right' });
  if (!viewer.authenticated) {
    const loginLink = el(
      'a',
      {
        class: 'btn btn-primary',
        href: `/auth/login?returnTo=${encodeURIComponent(window.location.pathname)}`,
      },
      ['Sign in with GitHub'],
    );
    right.append(loginLink);
  }

  const gearBtn = el('button', {
    class: 'icon-btn',
    type: 'button',
    'aria-label': 'Settings',
    'aria-haspopup': 'true',
    'aria-expanded': 'false',
    title: 'Settings',
  });
  gearBtn.innerHTML =
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';

  const popover = el('div', { class: 'settings-popover', role: 'menu', hidden: '' });
  const segmented = el('div', {
    class: 'theme-segmented',
    role: 'radiogroup',
    'aria-label': 'Appearance',
  });
  const themeButtons = new Map<ThemePreference, HTMLButtonElement>();
  const currentPref = loadThemePreference();

  const updateThemeButtons = (active: ThemePreference) => {
    for (const [pref, btn] of themeButtons.entries()) {
      const isSelected = pref === active;
      btn.classList.toggle('active', isSelected);
      btn.setAttribute('aria-checked', String(isSelected));
    }
  };

  for (const [pref, label] of [
    ['light', 'Light'],
    ['dark', 'Dark'],
    ['system', 'System'],
  ] as const) {
    const btn = el(
      'button',
      {
        class: 'theme-seg-btn',
        type: 'button',
        role: 'radio',
        'aria-checked': String(pref === currentPref),
      },
      [label],
    );
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const prevEffective = document.documentElement.dataset.resolvedTheme;
      const nextEffective = applyThemePreference(pref);
      updateThemeButtons(pref);
      if (prevEffective !== nextEffective && document.querySelector('.mermaid-block')) {
        configureMermaid(nextEffective, loadThemePalette());
        void renderMermaidDiagrams(document);
      }
    });
    themeButtons.set(pref, btn);
    segmented.append(btn);
  }
  updateThemeButtons(currentPref);

  const paletteSegmented = el('div', {
    class: 'theme-segmented palette-segmented',
    role: 'radiogroup',
    'aria-label': 'Color theme',
  });
  const paletteButtons = new Map<ThemePalette, HTMLButtonElement>();
  const currentPalette = loadThemePalette();

  const updatePaletteButtons = (active: ThemePalette) => {
    for (const [palette, btn] of paletteButtons.entries()) {
      const isSelected = palette === active;
      btn.classList.toggle('active', isSelected);
      btn.setAttribute('aria-checked', String(isSelected));
    }
  };

  for (const [palette, label, swatchClass] of [
    ['default', 'Default', 'swatch-default'],
    ['violet', 'Violet', 'swatch-violet'],
    ['vibrant', 'Vibrant', 'swatch-vibrant'],
    ['high-contrast', 'High Contrast', 'swatch-high-contrast'],
  ] as const) {
    const btn = el(
      'button',
      {
        class: 'theme-seg-btn palette-seg-btn',
        type: 'button',
        role: 'radio',
        'aria-checked': String(palette === currentPalette),
      },
      [el('span', { class: `palette-swatch ${swatchClass}`, 'aria-hidden': 'true' }), label],
    );
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const prevPalette = document.documentElement.dataset.palette;
      applyThemePalette(palette);
      updatePaletteButtons(palette);
      if (prevPalette !== palette && document.querySelector('.mermaid-block')) {
        configureMermaid(resolveEffectiveTheme(loadThemePreference()), palette);
        void renderMermaidDiagrams(document);
      }
    });
    paletteButtons.set(palette, btn);
    paletteSegmented.append(btn);
  }
  updatePaletteButtons(currentPalette);

  popover.append(
    el('div', { class: 'settings-label' }, ['Appearance']),
    segmented,
    el('div', { class: 'settings-label' }, ['Color theme']),
    paletteSegmented,
  );

  if (viewer.authenticated && viewer.login) {
    const logoutBtn = el('button', { class: 'btn settings-signout', type: 'button' }, ['Sign out']);
    logoutBtn.addEventListener('click', async () => {
      setButtonLoading(logoutBtn, true);
      try {
        await api.logout();
        window.location.reload();
      } catch {
        setButtonLoading(logoutBtn, false);
      }
    });
    popover.append(
      el('div', { class: 'settings-divider' }),
      el('div', { class: 'settings-account' }, [`Signed in as @${viewer.login}`]),
      logoutBtn,
    );
  }

  const menuWrap = el('div', { class: 'settings-menu-wrap' }, [gearBtn, popover]);
  const closePopover = () => {
    popover.hidden = true;
    gearBtn.setAttribute('aria-expanded', 'false');
  };
  gearBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const opening = popover.hidden;
    popover.hidden = !opening;
    gearBtn.setAttribute('aria-expanded', String(opening));
  });
  document.addEventListener('click', (ev) => {
    if (!popover.hidden && !menuWrap.contains(ev.target as Node)) {
      closePopover();
    }
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && !popover.hidden) {
      closePopover();
    }
  });

  right.append(menuWrap);

  const activeRepoInfo = repos.find((r) => r.key === activeRepo);
  const brandTitle = formatRepoTitle(activeRepoInfo, activeRepo);
  const brandHref = activeRepoInfo?.isDefault === false ? `/${activeRepo}/` : '/';
  if (typeof document !== 'undefined') {
    document.title = brandTitle;
  }

  return el('header', { class: 'topbar' }, [
    el('div', { class: 'topbar-left' }, [
      el('a', { class: 'brand', href: brandHref }, [
        el('img', {
          class: 'brand-logo',
          src: '/favicon.svg',
          alt: '',
          width: '26',
          height: '26',
          'aria-hidden': 'true',
        }),
        el('span', { class: 'brand-title' }, [brandTitle]),
      ]),
      ...(repos.length > 1 ? [select] : []),
    ]),
    right,
  ]);
}

function formatAuthorList(authors: readonly string[]): string {
  const clean = authors
    .map((a) => a.trim())
    .filter(Boolean)
    .map((a) => (a.startsWith('@') ? a : `@${a}`));
  if (clean.length === 0) return '';
  if (clean.length <= 2) return clean.join(', ');
  return `${clean[0]}, ${clean[1]} +${clean.length - 2}`;
}

async function renderDirectoryView(
  container: HTMLElement,
  api: RfcApiClient,
  repoKey: string,
  defaultRepo: string,
  rfcDir: string,
  repoInfo?: PublicRepoInfo,
): Promise<void> {
  const skeleton = buildDirectorySkeleton();
  container.append(skeleton);
  let prs: Awaited<ReturnType<RfcApiClient['listOpenRfcs']>>['prs'];
  let rfcs: Awaited<ReturnType<RfcApiClient['listMergedRfcs']>>['rfcs'];
  let introRes: { markdown: string | null };
  try {
    const [openRes, mergedRes, intro] = await Promise.all([
      api.listOpenRfcs(repoKey),
      api.listMergedRfcs(repoKey),
      api.getRepoIntro(repoKey).catch(() => ({ markdown: null })),
    ]);
    prs = openRes.prs;
    rfcs = mergedRes.rfcs;
    introRes = intro;
  } finally {
    skeleton.remove();
  }
  const wrap = el('main', { class: 'directory' });
  container.append(wrap);
  const prefix = repoKey === defaultRepo ? '' : `/${repoKey}`;

  wrap.append(el('h2', {}, [`Open Proposals (${prs.length})`]));
  if (prs.length === 0) {
    wrap.append(el('p', {}, ['No open RFC pull requests right now.']));
  }
  for (const pr of prs) {
    const metaItems: Array<Node | string> = [];
    if (pr.authorLogin) {
      if (pr.authorAvatarUrl) {
        metaItems.push(
          el('img', {
            class: 'rfc-row-avatar',
            src: pr.authorAvatarUrl,
            alt: '',
            width: '16',
            height: '16',
            loading: 'lazy',
            'aria-hidden': 'true',
          }),
        );
      }
      metaItems.push(el('span', {}, [`@${pr.authorLogin}`]));
    }
    if (pr.isDraft) {
      metaItems.push(el('span', { class: 'rfc-row-dot', 'aria-hidden': 'true' }, ['·']));
      metaItems.push(el('span', { class: 'rfc-row-draft' }, ['Draft']));
    }
    const updatedLabel = formatShortTime(pr.updatedAt);
    if (updatedLabel) {
      if (metaItems.length > 0) {
        metaItems.push(el('span', { class: 'rfc-row-dot', 'aria-hidden': 'true' }, ['·']));
      }
      metaItems.push(el('span', {}, [`updated ${updatedLabel}`]));
    }
    wrap.append(
      el('a', { class: 'rfc-row', href: `${prefix}/pr/${pr.number}` }, [
        el('div', { class: 'rfc-row-main' }, [
          el('div', { class: 'rfc-row-title' }, [
            el('span', { class: 'badge' }, [pr.rfcId ?? `PR #${pr.number}`]),
            el('strong', {}, [pr.title]),
          ]),
          ...(metaItems.length > 0 ? [el('div', { class: 'rfc-row-meta' }, metaItems)] : []),
        ]),
        el('div', { class: 'rfc-row-stats' }, [
          `${pr.approvalCount} approvals · ${pr.openMemberThreadCount} open threads`,
        ]),
      ]),
    );
  }

  wrap.append(el('h2', {}, [`Accepted & Merged RFCs (${rfcs.length})`]));
  const cleanDir = rfcDir.replace(/^\/+|\/+$/g, '');
  for (const rfc of rfcs) {
    const relPath =
      cleanDir && rfc.path.startsWith(`${cleanDir}/`)
        ? rfc.path.slice(cleanDir.length + 1)
        : rfc.path;
    const encodedRelPath = relPath.split('/').map(encodeURIComponent).join('/');
    const authorsLabel = formatAuthorList(rfc.authors);
    const metaParts: string[] = [];
    if (authorsLabel) metaParts.push(`by ${authorsLabel}`);
    if (rfc.status) metaParts.push(rfc.status);
    if (rfc.created) metaParts.push(rfc.created);
    wrap.append(
      el('a', { class: 'rfc-row', href: `${prefix}/rfc/${encodedRelPath}` }, [
        el('div', { class: 'rfc-row-main' }, [
          el('div', { class: 'rfc-row-title' }, [
            el('span', { class: 'badge' }, [rfc.id]),
            el('strong', {}, [rfc.title]),
          ]),
          ...(metaParts.length > 0
            ? [el('div', { class: 'rfc-row-meta' }, [metaParts.join(' · ')])]
            : []),
        ]),
        ...(rfc.archivedThreadCount > 0
          ? [el('div', { class: 'rfc-row-stats' }, [`${rfc.archivedThreadCount} archived threads`])]
          : []),
      ]),
    );
  }

  const repoTitle = formatRepoTitle(repoInfo, repoKey);
  const introMarkdown = introRes.markdown || defaultRepoIntroMarkdown(repoTitle, repoKey);
  const introCard = el('details', { class: 'intro-card' });
  introCard.open = !loadIntroCollapsed();
  const introChevron = el('span', { class: 'intro-card-chevron', 'aria-hidden': 'true' });
  introChevron.innerHTML =
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg>';
  const introSummary = el('summary', { class: 'intro-card-summary' }, [
    introChevron,
    el('span', {}, [`About ${repoTitle}`]),
  ]);
  const introBody = el('div', { class: 'intro-card-body' });
  introBody.innerHTML = renderCommentMarkdown(introMarkdown, repoKey);
  introCard.append(introSummary, introBody);
  introCard.addEventListener('toggle', () => {
    saveIntroCollapsed(!introCard.open);
  });
  wrap.append(introCard);
}

function formatShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function formatFullLocalTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'long' });
}

function getRangeTopRelativeTo(range: Range | null, railRect: DOMRect): number | null {
  if (!range || typeof range.getClientRects !== 'function') return null;
  const rects = range.getClientRects();
  const rect = rects.length > 0 ? rects[0]! : range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0 && rect.top === 0) return null;
  return Math.max(0, rect.top - railRect.top);
}

function pointInRange(range: Range, clientX: number, clientY: number): boolean {
  for (const rect of Array.from(range.getClientRects())) {
    if (
      clientX >= rect.left &&
      clientX <= rect.right &&
      clientY >= rect.top &&
      clientY <= rect.bottom
    ) {
      return true;
    }
  }
  return false;
}

function chevronSvg(direction: 'left' | 'right'): string {
  const path = direction === 'left' ? 'M15 18l-6-6 6-6' : 'M9 18l6-6-6-6';
  return `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
}

function buildCollapsibleLayout(
  tocRail: HTMLElement,
  proseCanvas: HTMLElement,
  marginRail: HTMLElement,
  opts: { initiallyNoMargin?: boolean; onLayoutChange?: () => void } = {},
): { layout: HTMLElement; openComments: () => void } {
  const layout = el('div', {
    class: opts.initiallyNoMargin ? 'review-layout no-margin' : 'review-layout',
  });

  const notify = () => {
    opts.onLayoutChange?.();
    window.dispatchEvent(new Event('resize'));
  };

  const collapseTocBtn = el('button', {
    class: 'panel-edge-btn',
    type: 'button',
    title: 'Hide contents',
    'aria-label': 'Hide contents',
  });
  collapseTocBtn.innerHTML = chevronSvg('left');
  collapseTocBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    layout.classList.add('toc-collapsed');
    notify();
  });
  const tocDivider = el('div', { class: 'panel-divider divider-left' }, [
    el('div', { class: 'panel-divider-stick' }, [collapseTocBtn]),
  ]);
  const tocWrap = el('div', { class: 'toc-panel-wrap' }, [tocRail, tocDivider]);

  const expandTocBtn = el('button', {
    class: 'panel-edge-btn panel-expand-btn',
    type: 'button',
    title: 'Show contents',
    'aria-label': 'Show contents',
  });
  expandTocBtn.innerHTML = chevronSvg('right');
  expandTocBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    layout.classList.remove('toc-collapsed');
    notify();
  });
  const expandTocZone = el('div', { class: 'panel-reopen-zone reopen-left' }, [expandTocBtn]);

  const collapseCommentsBtn = el('button', {
    class: 'panel-edge-btn',
    type: 'button',
    title: 'Hide comments',
    'aria-label': 'Hide comments',
  });
  collapseCommentsBtn.innerHTML = chevronSvg('right');
  collapseCommentsBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    layout.classList.add('comments-collapsed');
    notify();
  });
  const marginDivider = el('div', { class: 'panel-divider divider-right' }, [
    el('div', { class: 'panel-divider-stick' }, [collapseCommentsBtn]),
  ]);
  const marginWrap = el('div', { class: 'margin-panel-wrap' }, [marginDivider, marginRail]);

  const expandCommentsBtn = el('button', {
    class: 'panel-edge-btn panel-expand-btn',
    type: 'button',
    title: 'Show comments',
    'aria-label': 'Show comments',
  });
  expandCommentsBtn.innerHTML = chevronSvg('left');
  expandCommentsBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    layout.classList.remove('comments-collapsed');
    notify();
  });
  const expandCommentsZone = el('div', { class: 'panel-reopen-zone reopen-right' }, [
    expandCommentsBtn,
  ]);

  layout.append(tocWrap, proseCanvas, marginWrap, expandTocZone, expandCommentsZone);

  const openComments = () => {
    if (layout.classList.contains('comments-collapsed')) {
      layout.classList.remove('comments-collapsed');
      notify();
    }
  };

  return { layout, openComments };
}

async function renderPrReviewView(
  container: HTMLElement,
  api: RfcApiClient,
  repoKey: string,
  rfcDir: string,
  prNumber: number,
  viewer: ViewerInfo,
  isCurrentMount: () => boolean = () => true,
  allowedRepoKeys: ReadonlySet<string> = new Set([repoKey]),
  defaultRepo: string = repoKey,
): Promise<() => void> {
  const reviewerOrigin = typeof window !== 'undefined' ? window.location.origin : '';
  const buildPrCommentRenderOpts = (): RenderCommentOptions => ({
    repoKey,
    currentPrNumber: pr.number,
    allowedRepoKeys,
    reviewerOrigin,
    defaultRepoKey: defaultRepo,
    commentPreviews: buildCommentPreviewMap(pr.threads),
  });
  const skeleton = buildDocumentSkeleton(true);
  container.append(skeleton);
  let pr: RfcPrDetail;
  try {
    pr = await api.getRfcPr(repoKey, prNumber);
  } finally {
    skeleton.remove();
  }
  if (!isCurrentMount()) {
    return () => {};
  }
  const getPrDocs = (): readonly RfcDocumentFile[] =>
    pr.files && pr.files.length > 0
      ? pr.files
      : [
          {
            path: pr.rfcPath,
            title: pr.title,
            isPrimary: true,
            markdown: pr.markdown,
            baseMarkdown: pr.baseMarkdown,
            patch: pr.patch,
          },
        ];

  const initialFileParam =
    typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('file') : null;
  const initialDocs = getPrDocs();
  let activeDocPath =
    initialFileParam && initialDocs.some((d) => d.path === initialFileParam)
      ? initialFileParam
      : initialDocs[0]!.path;
  const getActiveDoc = (): RfcDocumentFile =>
    getPrDocs().find((d) => d.path === activeDocPath) ?? getPrDocs()[0]!;

  let showAllCommunity = false;
  let showResolved = false;
  let showDiff = true;
  let activeThreadId: string | null = null;
  let activeComposer: { card: HTMLElement; range: Range; diagramBlock?: HTMLElement } | null = null;
  let selectionPrompt: { card: HTMLElement; range: Range; diagramBlock?: HTMLElement } | null = null;
  const threadRanges = new Map<string, readonly Range[]>();
  const threadCards = new Map<string, HTMLElement>();

  const hasToggleableDiff = (doc: RfcDocumentFile): boolean =>
    Boolean(
      doc.status !== 'removed' &&
        doc.baseMarkdown !== null &&
        doc.baseMarkdown !== undefined &&
        doc.baseMarkdown !== doc.markdown,
    );

  const isDiffEffective = (doc: RfcDocumentFile): boolean =>
    Boolean(
      doc.baseMarkdown !== null &&
        doc.baseMarkdown !== undefined &&
        (doc.status === 'removed' || (showDiff && doc.baseMarkdown !== doc.markdown)),
    );

  const diffBtn = el(
    'button',
    {
      class: 'btn',
      type: 'button',
      title: 'Toggle rendered Markdown diff against base branch',
    },
    ['Diff'],
  );
  const communityBtn = el('button', { class: 'btn', type: 'button' }, ['Community (0)']);
  const resolvedBtn = el('button', { class: 'btn', type: 'button' }, ['Resolved (0)']);
  const draftBadge = el('span', { class: 'badge' }, [pr.isDraft ? 'Draft' : 'In Review']);

  const updateHeaderButtons = () => {
    const docThreads = pr.threads.filter((t) => t.path === activeDocPath);
    const communityCount = docThreads.filter(
      (t) => t.tier === 'community' && !t.promotedByMemberReply && !t.isResolved,
    ).length;
    const resolvedCount = docThreads.filter((t) => t.isResolved).length;
    const activeDoc = getActiveDoc();
    const canToggleDiff = hasToggleableDiff(activeDoc);
    diffBtn.hidden = !canToggleDiff;
    diffBtn.classList.toggle('btn-active', showDiff && canToggleDiff);
    diffBtn.setAttribute('aria-pressed', String(showDiff && canToggleDiff));
    communityBtn.textContent = `Community (${communityCount})`;
    communityBtn.classList.toggle('btn-active', showAllCommunity);
    resolvedBtn.textContent = `Resolved (${resolvedCount})`;
    resolvedBtn.classList.toggle('btn-active', showResolved);
    draftBadge.textContent = pr.isDraft ? 'Draft' : 'In Review';
  };
  updateHeaderButtons();

  const updateBannerBtn = el('button', { class: 'btn btn-sm btn-primary', type: 'button' }, [
    'Refresh',
  ]);
  const updateBanner = el(
    'div',
    { class: 'pr-update-banner', role: 'status', 'aria-live': 'polite', hidden: '' },
    [el('span', {}, ['New updates available']), updateBannerBtn],
  );
  const headerActions = el('div', { class: 'topbar-right' }, [
    updateBanner,
    diffBtn,
    communityBtn,
    resolvedBtn,
  ]);

  if (pr.viewerCanMarkReady) {
    const readyBtn = el('button', { class: 'btn', type: 'button' }, ['Ready for review']);
    readyBtn.addEventListener('click', async () => {
      setButtonLoading(readyBtn, true);
      try {
        await api.markReadyForReview(repoKey, pr.id);
        pr = { ...pr, isDraft: false, viewerCanMarkReady: false };
        readyBtn.remove();
        updateHeaderButtons();
      } catch {
        setButtonLoading(readyBtn, false);
      }
    });
    headerActions.append(readyBtn);
  }

  let approveMainBtn: HTMLButtonElement | null = null;
  if (pr.viewerCanApprove) {
    const existingSelfReview = pr.approvals.find(
      (a) => viewer.login && a.login.toLowerCase() === viewer.login.toLowerCase(),
    );
    const mainBtn = el(
      'button',
      { class: 'btn btn-primary split-btn-main', type: 'button' },
      [existingSelfReview?.state === 'APPROVED' ? 'Approved ✓' : 'Approve PR'],
    );
    approveMainBtn = mainBtn;
    const caretBtn = el(
      'button',
      {
        class: 'btn btn-primary split-btn-caret',
        type: 'button',
        'aria-label': 'More review options',
        'aria-expanded': 'false',
      },
      ['▾'],
    );
    const reviewPopover = el('div', { class: 'review-popover', hidden: '' });
    const summaryArea = el('textarea', {
      class: 'reply-textarea',
      rows: '2',
      placeholder: 'Optional review summary...',
    });
    const reviewErr = el('div', { class: 'error-inline' });
    const submitApproveBtn = el('button', { class: 'btn btn-primary btn-sm', type: 'button' }, [
      'Approve',
    ]);
    const submitChangesBtn = el('button', { class: 'btn btn-danger btn-sm', type: 'button' }, [
      'Request changes',
    ]);

    const doSubmitReview = async (
      event: 'APPROVE' | 'REQUEST_CHANGES',
      triggerBtn: HTMLButtonElement,
      body?: string,
    ) => {
      mainBtn.disabled = true;
      submitApproveBtn.disabled = true;
      submitChangesBtn.disabled = true;
      setButtonLoading(triggerBtn, true);
      reviewErr.textContent = '';
      try {
        const translatedBody = body
          ? translateReviewerLinksToGitHub(body, reviewerOrigin, defaultRepo)
          : undefined;
        await api.submitReview({
          repo: repoKey,
          pullRequestId: pr.id,
          event,
          ...(translatedBody ? { body: translatedBody } : {}),
        });
        reviewPopover.hidden = true;
        caretBtn.setAttribute('aria-expanded', 'false');
        summaryArea.value = '';
        if (viewer.login) {
          const nextApproval: ApprovalRecord = {
            login: viewer.login,
            submittedAt: new Date().toISOString(),
            state: event === 'APPROVE' ? 'APPROVED' : 'CHANGES_REQUESTED',
            commitOid: pr.headRefOid,
            ...(translatedBody ? { body: translatedBody } : {}),
          };
          const filtered = pr.approvals.filter(
            (a) => a.login.toLowerCase() !== viewer.login!.toLowerCase(),
          );
          const remainingReqs = pr.reviewRequests.filter(
            (r) => r.kind !== 'user' || r.login.toLowerCase() !== viewer.login!.toLowerCase(),
          );
          pr = { ...pr, approvals: [...filtered, nextApproval], reviewRequests: remainingReqs };
          mainBtn.textContent = event === 'APPROVE' ? 'Approved ✓' : 'Changes requested';
          renderApprovalStrip();
        }
      } catch (err) {
        reviewErr.textContent = (err as Error).message;
      } finally {
        setButtonLoading(triggerBtn, false);
        mainBtn.disabled = false;
        submitApproveBtn.disabled = false;
        submitChangesBtn.disabled = false;
      }
    };

    mainBtn.addEventListener('click', () => void doSubmitReview('APPROVE', mainBtn));
    submitApproveBtn.addEventListener('click', () =>
      void doSubmitReview('APPROVE', submitApproveBtn, summaryArea.value.trim() || undefined),
    );
    submitChangesBtn.addEventListener('click', () =>
      void doSubmitReview(
        'REQUEST_CHANGES',
        submitChangesBtn,
        summaryArea.value.trim() || undefined,
      ),
    );

    reviewPopover.append(
      el('div', { class: 'settings-label' }, ['Submit review']),
      summaryArea,
      reviewErr,
      el('div', { class: 'composer-actions' }, [submitApproveBtn, submitChangesBtn]),
    );

    const splitWrap = el('div', { class: 'split-btn-wrap' }, [mainBtn, caretBtn, reviewPopover]);
    caretBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const opening = reviewPopover.hidden;
      reviewPopover.hidden = !opening;
      caretBtn.setAttribute('aria-expanded', String(opening));
      if (opening) summaryArea.focus();
    });
    document.addEventListener('click', (ev) => {
      if (!reviewPopover.hidden && !splitWrap.contains(ev.target as Node)) {
        reviewPopover.hidden = true;
        caretBtn.setAttribute('aria-expanded', 'false');
      }
    });
    headerActions.append(splitWrap);
  }

  const reviewHeader = el('div', { class: 'review-header' }, [
    el('div', {}, [
      draftBadge,
      el(
        'a',
        {
          class: 'review-title-link',
          href: pr.url,
          target: '_blank',
          rel: 'noopener noreferrer',
        },
        [pr.title],
      ),
      el('a', { class: 'pr-link', href: pr.url, target: '_blank', rel: 'noopener noreferrer' }, [
        `PR #${pr.number} ↗`,
      ]),
    ]),
    headerActions,
  ]);

  const approvalStrip = el('div', { class: 'approval-strip' });
  let cachedCandidates: ReviewCandidate[] | null = null;
  let approvalStripAbort: AbortController | null = null;

  const renderApprovalStrip = () => {
    approvalStripAbort?.abort();
    approvalStripAbort = new AbortController();
    const stripSignal = approvalStripAbort.signal;
    approvalStrip.innerHTML = '';
    approvalStrip.append(el('span', { class: 'approval-strip-label' }, ['Approvals']));

    const shepherdLower = pr.shepherd?.toLowerCase() ?? null;
    const seenLower = new Set<string>();

    for (const rev of pr.approvals) {
      if (rev.state !== 'APPROVED' && rev.state !== 'CHANGES_REQUESTED') continue;
      seenLower.add(rev.login.toLowerCase());
      const isStale = Boolean(
        rev.state === 'APPROVED' && rev.commitOid && rev.commitOid !== pr.headRefOid,
      );
      const isShepherd = Boolean(shepherdLower && rev.login.toLowerCase() === shepherdLower);
      const cls =
        rev.state === 'APPROVED'
          ? isStale
            ? 'approval-chip approved stale'
            : 'approval-chip approved'
          : 'approval-chip changes-requested';
      const icon = rev.state === 'APPROVED' ? '✓' : '!';
      const fullTime = formatFullLocalTime(rev.submittedAt);
      const tooltip =
        rev.state === 'APPROVED'
          ? isStale
            ? `Approved on earlier revision · ${fullTime}`
            : `Approved · ${fullTime}`
          : `Changes requested · ${fullTime}`;
      approvalStrip.append(
        el('span', { class: cls, 'data-tooltip': tooltip }, [
          `${icon} @${rev.login}`,
          ...(isStale ? [el('span', { class: 'comment-time' }, ['(older rev)'])] : []),
          ...(isShepherd ? [el('span', { class: 'shepherd-tag' }, ['shepherd'])] : []),
        ]),
      );
    }

    for (const req of pr.reviewRequests) {
      seenLower.add(req.login.toLowerCase());
      const isShepherd = Boolean(
        req.kind === 'user' && shepherdLower && req.login.toLowerCase() === shepherdLower,
      );
      const label = req.kind === 'team' ? `○ @${req.login} (team)` : `○ @${req.login}`;
      approvalStrip.append(
        el('span', { class: 'approval-chip pending', 'data-tooltip': 'Review requested' }, [
          label,
          ...(isShepherd ? [el('span', { class: 'shepherd-tag' }, ['shepherd'])] : []),
        ]),
      );
    }

    if (seenLower.size === 0) {
      approvalStrip.append(el('span', { class: 'comment-time' }, ['None yet']));
    }

    if (
      pr.viewerCanRequestReviews &&
      pr.shepherd &&
      !seenLower.has(pr.shepherd.toLowerCase()) &&
      pr.shepherd.toLowerCase() !== pr.authorLogin.toLowerCase()
    ) {
      const shepherdLogin = pr.shepherd;
      const reqShepherdBtn = el('button', { class: 'btn btn-sm', type: 'button' }, [
        `+ Request shepherd (@${shepherdLogin})`,
      ]);
      reqShepherdBtn.addEventListener('click', async () => {
        setButtonLoading(reqShepherdBtn, true);
        try {
          await api.requestReviews({ repo: repoKey, pullRequestId: pr.id, logins: [shepherdLogin] });
          await refreshPrThreads();
        } catch (err) {
          setButtonLoading(reqShepherdBtn, false);
          approvalStrip.append(el('span', { class: 'error-inline' }, [(err as Error).message]));
        }
      });
      approvalStrip.append(reqShepherdBtn);
    }

    if (pr.viewerCanRequestReviews) {
      const reqBtn = el('button', { class: 'btn btn-sm', type: 'button' }, ['+ Request review']);
      const pickerPopover = el('div', { class: 'picker-popover', hidden: '' });
      const searchInput = el('input', {
        class: 'picker-input',
        type: 'text',
        placeholder: 'Filter collaborators or enter @handle...',
      });
      const listEl = el('div', { class: 'picker-list' });
      const errEl = el('div', { class: 'error-inline' });

      const requestByHandle = async (
        opts: { userId?: string; login: string },
        triggerBtn?: HTMLButtonElement,
      ) => {
        errEl.textContent = '';
        if (triggerBtn) setButtonLoading(triggerBtn, true);
        try {
          await api.requestReviews({
            repo: repoKey,
            pullRequestId: pr.id,
            ...(opts.userId ? { userIds: [opts.userId] } : { logins: [opts.login] }),
          });
          pickerPopover.hidden = true;
          await refreshPrThreads();
        } catch (err) {
          if (triggerBtn) setButtonLoading(triggerBtn, false);
          errEl.textContent = (err as Error).message;
        }
      };

      const renderCandidates = () => {
        listEl.innerHTML = '';
        const q = searchInput.value.trim().replace(/^@/, '').toLowerCase();
        const filtered = (cachedCandidates ?? []).filter(
          (c) =>
            c.login.toLowerCase() !== pr.authorLogin.toLowerCase() &&
            !seenLower.has(c.login.toLowerCase()) &&
            (!q || c.login.toLowerCase().includes(q)),
        );
        for (const c of filtered.slice(0, 12)) {
          const item = el('button', { class: 'picker-item', type: 'button' }, [
            `@${c.login}`,
            ...(shepherdLower && c.login.toLowerCase() === shepherdLower
              ? [el('span', { class: 'shepherd-tag' }, ['shepherd'])]
              : []),
          ]);
          item.addEventListener('click', () =>
            void requestByHandle({ userId: c.id, login: c.login }, item),
          );
          listEl.append(item);
        }
        if (q && !filtered.some((c) => c.login.toLowerCase() === q)) {
          const manualBtn = el('button', { class: 'picker-item', type: 'button' }, [
            `Request @${q}`,
          ]);
          manualBtn.addEventListener('click', () => void requestByHandle({ login: q }, manualBtn));
          listEl.append(manualBtn);
        } else if (filtered.length === 0 && !q) {
          listEl.append(el('span', { class: 'comment-time' }, ['No additional collaborators found']));
        }
      };

      searchInput.addEventListener('input', renderCandidates);
      searchInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          const q = searchInput.value.trim().replace(/^@/, '');
          if (q) void requestByHandle({ login: q });
        } else if (ev.key === 'Escape') {
          pickerPopover.hidden = true;
        }
      });

      pickerPopover.append(
        el('div', { class: 'settings-label' }, ['Request review']),
        searchInput,
        listEl,
        errEl,
      );

      const pickerWrap = el('div', { class: 'picker-wrap' }, [reqBtn, pickerPopover]);
      reqBtn.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        const opening = pickerPopover.hidden;
        pickerPopover.hidden = !opening;
        if (opening) {
          errEl.textContent = '';
          searchInput.value = '';
          if (cachedCandidates === null) {
            listEl.innerHTML = '';
            listEl.append(
              el('div', { class: 'picker-loading-row' }, [
                el('span', { class: 'spinner spinner-sm', 'aria-hidden': 'true' }),
                el('span', {}, ['Loading collaborators...']),
              ]),
            );
            try {
              const res = await api.listReviewCandidates(repoKey);
              cachedCandidates = res.candidates;
            } catch {
              cachedCandidates = [];
            }
          }
          renderCandidates();
          searchInput.focus();
        }
      });
      document.addEventListener(
        'click',
        (ev) => {
          if (!pickerPopover.hidden && !pickerWrap.contains(ev.target as Node)) {
            pickerPopover.hidden = true;
          }
        },
        { signal: stripSignal },
      );
      approvalStrip.append(pickerWrap);
    }

    if (approveMainBtn && viewer.login) {
      const selfRev = pr.approvals.find(
        (a) => a.login.toLowerCase() === viewer.login!.toLowerCase(),
      );
      if (selfRev?.state === 'APPROVED') approveMainBtn.textContent = 'Approved ✓';
      else if (selfRev?.state === 'CHANGES_REQUESTED') approveMainBtn.textContent = 'Changes requested';
      else approveMainBtn.textContent = 'Approve PR';
    }
  };
  renderApprovalStrip();

  const tocRail = el('aside', { class: 'toc-rail' });
  const proseCanvas = el('article', { class: 'prose-canvas' });
  const marginRail = el('aside', { class: 'margin-rail' });
  let openCommentsPanel: () => void = () => {};

  const isThreadVisible = (thread: ReviewThreadView): boolean =>
    thread.path === activeDocPath && (!thread.isResolved || showResolved);

  const isThreadExpanded = (thread: ReviewThreadView): boolean =>
    thread.id === activeThreadId || shouldExpandThreadByDefault(thread, showAllCommunity);

  const getDiagramBlockForRange = (range: Range | null): HTMLElement | null => {
    if (!range) return null;
    const node = range.startContainer;
    const elNode = node instanceof Element ? node : node.parentElement;
    return elNode?.closest<HTMLElement>('.mermaid-block') ?? null;
  };

  const updateHighlights = () => {
    const memberRanges: Range[] = [];
    const communityRanges: Range[] = [];
    let activeRanges: Range[] = activeComposer ? [activeComposer.range] : [];

    for (const block of proseCanvas.querySelectorAll<HTMLElement>('.mermaid-block')) {
      block.classList.remove('has-comment', 'active-comment', 'diagram-selected');
    }
    if (selectionPrompt?.diagramBlock) {
      selectionPrompt.diagramBlock.classList.add('diagram-selected');
    }
    if (activeComposer?.diagramBlock) {
      activeComposer.diagramBlock.classList.add('active-comment');
    }

    for (const thread of pr.threads) {
      if (!isThreadVisible(thread)) continue;
      const ranges = threadRanges.get(thread.id);
      if (!ranges || ranges.length === 0) continue;
      const diagramBlock = getDiagramBlockForRange(ranges[0] ?? null);
      if (diagramBlock) {
        diagramBlock.classList.add('has-comment');
        if (!activeComposer && thread.id === activeThreadId) {
          diagramBlock.classList.add('active-comment');
        }
        continue;
      }
      if (activeRanges.length === 0 && thread.id === activeThreadId) {
        activeRanges = [...ranges];
        continue;
      }
      if (thread.isResolved) {
        communityRanges.push(...ranges);
        continue;
      }
      if (isThreadExpanded(thread)) memberRanges.push(...ranges);
      else communityRanges.push(...ranges);
    }
    paintHighlights(memberRanges, communityRanges, activeComposer?.diagramBlock ? [] : activeRanges);
  };

  const layoutMarginCards = () => {
    const railRect = marginRail.getBoundingClientRect();
    const items: Array<{ el: HTMLElement; targetTop: number; order: number }> = [];
    let order = 0;

    if (activeComposer) {
      const top = getRangeTopRelativeTo(activeComposer.range, railRect) ?? 0;
      items.push({ el: activeComposer.card, targetTop: top, order: order++ });
    }
    if (selectionPrompt) {
      const top = getRangeTopRelativeTo(selectionPrompt.range, railRect) ?? 0;
      items.push({ el: selectionPrompt.card, targetTop: top, order: order++ });
    }

    const unanchored: Array<{ el: HTMLElement; order: number }> = [];
    for (const thread of pr.threads) {
      if (!isThreadVisible(thread)) continue;
      const card = threadCards.get(thread.id);
      if (!card) continue;
      const ranges = threadRanges.get(thread.id);
      const range = ranges?.[0] ?? null;
      const top = getRangeTopRelativeTo(range, railRect);
      if (top !== null) {
        items.push({ el: card, targetTop: top, order: order++ });
      } else {
        unanchored.push({ el: card, order: order++ });
      }
    }

    items.sort((a, b) => a.targetTop - b.targetTop || a.order - b.order);

    const CARD_GAP = 12;
    let cursorY = 0;
    for (const item of items) {
      const y = Math.max(item.targetTop, cursorY);
      item.el.style.top = `${Math.round(y)}px`;
      cursorY = y + (item.el.offsetHeight || 96) + CARD_GAP;
    }
    for (const item of unanchored) {
      item.el.style.top = `${Math.round(cursorY)}px`;
      cursorY += (item.el.offsetHeight || 96) + CARD_GAP;
    }
    marginRail.style.minHeight = `${Math.max(200, Math.round(cursorY))}px`;
  };

  const scrollIntoViewIfOffscreen = (rect: DOMRect | undefined, targetEl: Element | null | undefined) => {
    if (!targetEl) return;
    if (rect && rect.top >= 120 && rect.bottom <= window.innerHeight - 40) {
      return;
    }
    targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  const selectThread = (threadId: string | null, opts: { scrollCard?: boolean; scrollProse?: boolean } = {}) => {
    const prevId = activeThreadId;
    const needsRerender =
      prevId !== threadId &&
      [prevId, threadId].some((id) => {
        if (!id) return false;
        const t = pr.threads.find((item) => item.id === id);
        return Boolean(t && !shouldExpandThreadByDefault(t, showAllCommunity));
      });
    activeThreadId = threadId;
    if (needsRerender) {
      renderThreads();
    } else {
      for (const [id, card] of threadCards.entries()) {
        card.classList.toggle('active', id === activeThreadId);
      }
      updateHighlights();
    }
    if (threadId && opts.scrollCard) {
      const card = threadCards.get(threadId);
      scrollIntoViewIfOffscreen(card?.getBoundingClientRect(), card);
    }
    if (threadId && opts.scrollProse) {
      const range = threadRanges.get(threadId)?.[0];
      const node = range?.startContainer;
      const targetEl = node instanceof Element ? node : node?.parentElement;
      scrollIntoViewIfOffscreen(range?.getBoundingClientRect(), targetEl);
    }
  };

  const renderTocRail = (headings: readonly { id: string; text: string }[]) => {
    tocRail.innerHTML = '';
    const docs = getPrDocs();
    if (docs.length > 1) {
      const docList = el('div', { class: 'doc-list' }, [el('strong', {}, ['Documents'])]);
      for (const doc of docs) {
        const openCount = pr.threads.filter((t) => t.path === doc.path && !t.isResolved).length;
        const isActive = doc.path === activeDocPath;
        const btn = el(
          'button',
          {
            class: [
              'doc-list-item',
              isActive ? 'active' : '',
              doc.status === 'removed' ? 'doc-list-item-removed' : '',
            ]
              .filter(Boolean)
              .join(' '),
            type: 'button',
            title: doc.path,
          },
          [
            el('span', { class: 'doc-list-title' }, [doc.title]),
            ...(doc.status === 'removed'
              ? [el('span', { class: 'doc-list-badge doc-list-badge-removed' }, ['Deleted'])]
              : []),
            ...(openCount > 0
              ? [el('span', { class: 'doc-list-badge' }, [String(openCount)])]
              : []),
          ],
        );
        btn.addEventListener('click', () => {
          if (doc.path !== activeDocPath) {
            void switchDocument(doc.path);
          }
        });
        docList.append(btn);
      }
      tocRail.append(docList, el('div', { class: 'toc-divider' }));
    }
    tocRail.append(
      el('strong', {}, ['Contents']),
      ...headings.map((h) => el('a', { href: `#${h.id}` }, [h.text])),
    );
  };

  let currentHeadings: readonly { id: string; text: string }[] = [];

  const renderActiveDocument = async () => {
    const activeDoc = getActiveDoc();
    const docs = getPrDocs();
    const prDocPaths = new Set(docs.map((d) => d.path));
    const renderOpts = {
      repoKey,
      ref: pr.headRefOid,
      rfcDir,
      docPath: activeDoc.path,
      prDocPaths,
    };
    const diffOn = isDiffEffective(activeDoc);
    const { html, headings } =
      diffOn && activeDoc.baseMarkdown !== null && activeDoc.baseMarkdown !== undefined
        ? renderMarkdownDiffWithLineMap(activeDoc.baseMarkdown, activeDoc.markdown, renderOpts)
        : renderMarkdownWithLineMap(activeDoc.markdown, renderOpts);
    const frontmatterStrip =
      diffOn && activeDoc.baseMarkdown !== null && activeDoc.baseMarkdown !== undefined
        ? renderFrontmatterDiffHtml(extractFrontmatterDiff(activeDoc.baseMarkdown, activeDoc.markdown))
        : '';
    currentHeadings = headings;
    proseCanvas.innerHTML = frontmatterStrip + html;
    for (const link of proseCanvas.querySelectorAll<HTMLAnchorElement>('.rfc-internal-doc-link')) {
      const targetPath = link.dataset.rfcDocPath;
      if (!targetPath) continue;
      link.addEventListener('click', (ev) => {
        ev.preventDefault();
        void switchDocument(targetPath);
      });
    }
    for (const img of proseCanvas.querySelectorAll<HTMLImageElement>('img')) {
      if (!img.complete) {
        img.addEventListener('load', () => scheduleLayoutMarginCards(), { once: true });
        img.addEventListener('error', () => scheduleLayoutMarginCards(), { once: true });
      }
    }
    renderTocRail(headings);
    renderThreads();
    await renderMermaidDiagrams(proseCanvas);
    layoutMarginCards();
  };

  const switchDocument = async (
    nextPath: string,
    opts: { preserveHash?: boolean; scrollTop?: boolean } = {},
  ) => {
    dismissSelectionPrompt();
    if (activeComposer) {
      activeComposer.card.remove();
      activeComposer = null;
    }
    activeThreadId = null;
    activeDocPath = nextPath;
    if (typeof window !== 'undefined' && window.history?.replaceState) {
      const url = new URL(window.location.href);
      if (nextPath === getPrDocs()[0]?.path) {
        url.searchParams.delete('file');
      } else {
        url.searchParams.set('file', nextPath);
      }
      window.history.replaceState(
        null,
        '',
        url.pathname + url.search + (opts.preserveHash ? url.hash : ''),
      );
    }
    updateHeaderButtons();
    await renderActiveDocument();
    if (opts.scrollTop !== false) {
      window.scrollTo?.({ top: 0, behavior: 'smooth' });
    }
  };

  let flashTimer: ReturnType<typeof setTimeout> | null = null;
  let flashedEl: HTMLElement | null = null;

  const focusCommentAnchor = async (rawAnchor: string): Promise<boolean> => {
    const anchor = rawAnchor.startsWith('#') ? rawAnchor.slice(1) : rawAnchor;
    if (!COMMENT_ANCHOR_RE.test(anchor)) return false;
    const targetThread = pr.threads.find((t) =>
      t.comments.some((c) => extractGitHubCommentAnchor(c.url) === anchor),
    );
    if (!targetThread) return false;

    openCommentsPanel?.();

    if (targetThread.path !== activeDocPath) {
      await switchDocument(targetThread.path, { preserveHash: true, scrollTop: false });
    }
    if (targetThread.isResolved && !showResolved) {
      showResolved = true;
      updateHeaderButtons();
      renderThreads();
    }
    const activeDoc = getActiveDoc();
    const isLeftThread = targetThread.side === 'LEFT' || targetThread.anchor?.side === 'LEFT';
    if (isLeftThread && !isDiffEffective(activeDoc) && hasToggleableDiff(activeDoc)) {
      showDiff = true;
      updateHeaderButtons();
      await renderActiveDocument();
    }

    selectThread(targetThread.id, { scrollProse: false, scrollCard: false });

    const entryEl =
      marginRail.querySelector<HTMLElement>(`.comment-entry[data-comment-anchor="${anchor}"]`) ??
      threadCards.get(targetThread.id) ??
      null;
    if (entryEl) {
      entryEl.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
      if (flashTimer !== null) clearTimeout(flashTimer);
      flashedEl?.classList.remove('comment-entry-flash');
      // Restart animation if clicking the same comment twice.
      void entryEl.offsetWidth;
      entryEl.classList.add('comment-entry-flash');
      flashedEl = entryEl;
      flashTimer = setTimeout(() => {
        entryEl.classList.remove('comment-entry-flash');
        if (flashedEl === entryEl) flashedEl = null;
        flashTimer = null;
      }, 1600);
    }
    return true;
  };

  let disposed = false;
  let pendingRemoteUpdate = false;
  let remoteRefreshInFlight = false;
  let queuedRemoteRefresh = false;

  const isEditingOrSelecting = (): boolean =>
    activeComposer !== null ||
    selectionPrompt !== null ||
    marginRail.querySelector('.reply-form, .edit-form') !== null;

  const setUpdateBannerVisible = (visible: boolean) => {
    updateBanner.hidden = !visible;
  };

  const hasPrChanged = (prev: RfcPrDetail, next: RfcPrDetail): boolean =>
    prev.headRefOid !== next.headRefOid ||
    prev.state !== next.state ||
    prev.isDraft !== next.isDraft ||
    prev.title !== next.title ||
    JSON.stringify(prev.approvals) !== JSON.stringify(next.approvals) ||
    JSON.stringify(prev.reviewRequests) !== JSON.stringify(next.reviewRequests) ||
    JSON.stringify(prev.threads) !== JSON.stringify(next.threads);

  const applyPrSnapshot = async (nextPr: RfcPrDetail) => {
    const headChanged = nextPr.headRefOid !== pr.headRefOid;
    pr = nextPr;
    const docs = getPrDocs();
    if (!docs.some((d) => d.path === activeDocPath)) {
      activeDocPath = docs[0]!.path;
    }
    if (activeThreadId && !pr.threads.some((t) => t.id === activeThreadId && isThreadVisible(t))) {
      activeThreadId = null;
    }
    pendingRemoteUpdate = false;
    setUpdateBannerVisible(false);
    updateHeaderButtons();
    renderApprovalStrip();
    if (headChanged) {
      await renderActiveDocument();
    } else {
      renderTocRail(currentHeadings);
      renderThreads();
    }
  };

  const applyRemoteUpdate = async (
    opts: { force?: boolean; skipIfUnchanged?: boolean } = {},
  ) => {
    if (disposed) return;
    if (!opts.force && !opts.skipIfUnchanged && isEditingOrSelecting()) {
      pendingRemoteUpdate = true;
      setUpdateBannerVisible(true);
      return;
    }
    if (remoteRefreshInFlight) {
      queuedRemoteRefresh = true;
      return;
    }
    remoteRefreshInFlight = true;
    try {
      const nextPr = await api.getRfcPr(repoKey, prNumber);
      if (disposed) return;
      if (opts.skipIfUnchanged && !hasPrChanged(pr, nextPr)) {
        return;
      }
      if (!opts.force && isEditingOrSelecting()) {
        pendingRemoteUpdate = true;
        setUpdateBannerVisible(true);
        return;
      }
      await applyPrSnapshot(nextPr);
    } catch {
      // Keep current view intact if a background refresh fails transiently.
    } finally {
      remoteRefreshInFlight = false;
      if (queuedRemoteRefresh && !disposed) {
        queuedRemoteRefresh = false;
        void applyRemoteUpdate({ force: false, skipIfUnchanged: true });
      }
    }
  };

  const flushDeferredUpdateIfIdle = () => {
    if (disposed || !pendingRemoteUpdate) return;
    if (!isEditingOrSelecting()) {
      void applyRemoteUpdate({ force: false });
    }
  };

  updateBannerBtn.addEventListener('click', () => {
    dismissSelectionPrompt();
    if (activeComposer) {
      activeComposer.card.remove();
      activeComposer = null;
    }
    void applyRemoteUpdate({ force: true });
  });

  const refreshPrThreads = async () => {
    const nextPr = await api.getRfcPr(repoKey, prNumber);
    if (disposed) return;
    await applyPrSnapshot(nextPr);
  };

  const renderThreads = () => {
    marginRail.innerHTML = '';
    threadRanges.clear();
    threadCards.clear();

    if (activeComposer) {
      marginRail.append(activeComposer.card);
    }
    if (selectionPrompt) {
      marginRail.append(selectionPrompt.card);
    }

    const activeDoc = getActiveDoc();
    const diffOffWithBase = !isDiffEffective(activeDoc) && hasToggleableDiff(activeDoc);
    const commentRenderOpts = buildPrCommentRenderOpts();

    for (const thread of pr.threads) {
      if (!isThreadVisible(thread)) continue;
      const ranges = resolveAnchorRanges(proseCanvas, thread);
      if (ranges.length > 0) {
        threadRanges.set(thread.id, ranges);
      }
      const expanded = isThreadExpanded(thread);

      const card = buildThreadCard(
        thread,
        expanded,
        thread.id === activeThreadId,
        pr,
        activeDoc,
        repoKey,
        defaultRepo,
        commentRenderOpts,
        viewer,
        api,
        {
          onSelect: () => selectThread(thread.id, { scrollProse: true }),
          onExpandCommunity: () => selectThread(thread.id, { scrollProse: true }),
          onFocusCommentAnchor: (anchor) => void focusCommentAnchor(anchor),
          onMutated: () => void refreshPrThreads(),
          onLayoutChange: () => layoutMarginCards(),
          onFormClosed: () => flushDeferredUpdateIfIdle(),
        },
      );
      const isLeftThread = thread.side === 'LEFT' || thread.anchor?.side === 'LEFT';
      if (ranges.length === 0 && isLeftThread && diffOffWithBase) {
        const showDiffLink = el('button', { class: 'btn-link', type: 'button' }, ['Show diff']);
        showDiffLink.addEventListener('click', (ev) => {
          ev.stopPropagation();
          showDiff = true;
          updateHeaderButtons();
          void renderActiveDocument().then(() => selectThread(thread.id, { scrollProse: true }));
        });
        card.prepend(
          el('div', { class: 'md-diff-off-badge' }, [
            el('span', {}, ['On deleted text']),
            showDiffLink,
          ]),
        );
      }
      threadCards.set(thread.id, card);
      marginRail.append(card);
    }

    updateHighlights();
    layoutMarginCards();
  };

  diffBtn.addEventListener('click', () => {
    showDiff = !showDiff;
    updateHeaderButtons();
    void renderActiveDocument();
  });

  communityBtn.addEventListener('click', () => {
    showAllCommunity = !showAllCommunity;
    updateHeaderButtons();
    renderThreads();
  });

  resolvedBtn.addEventListener('click', () => {
    showResolved = !showResolved;
    if (!showResolved && activeThreadId) {
      const active = pr.threads.find((t) => t.id === activeThreadId);
      if (active?.isResolved) activeThreadId = null;
    }
    updateHeaderButtons();
    renderThreads();
  });

  // Hit-test clicks & hovers on highlighted prose spans
  const findHitThreadId = (clientX: number, clientY: number): string | null => {
    for (const [threadId, ranges] of threadRanges.entries()) {
      for (const range of ranges) {
        if (pointInRange(range, clientX, clientY)) {
          return threadId;
        }
      }
    }
    return null;
  };

  proseCanvas.addEventListener('mousemove', (ev) => {
    const hit = findHitThreadId(ev.clientX, ev.clientY);
    proseCanvas.classList.toggle('over-highlight', hit !== null);
  });

  const openSelectionPrompt = (
    range: Range,
    extracted: { startLine: number; endLine: number; side?: DiffSide; anchor: AnchorSelectorV1 },
    diagramBlock?: HTMLElement,
  ) => {
    const activeDoc = getActiveDoc();
    const side: DiffSide = extracted.side === 'LEFT' ? 'LEFT' : 'RIGHT';
    const hunkLines =
      side === 'LEFT'
        ? parseLeftDiffHunkLines(activeDoc.patch)
        : parseDiffHunkLines(activeDoc.patch);
    const clamped = clampLineRangeToHunk(hunkLines, extracted.startLine, extracted.endLine);
    const inHunk = clamped !== null;
    const effectiveStartLine = clamped ? clamped.startLine : extracted.startLine;
    const effectiveEndLine = clamped ? clamped.endLine : extracted.endLine;
    const commentBtn = el(
      'button',
      { class: 'btn btn-primary margin-comment-trigger', type: 'button' },
      [diagramBlock ? '+ Comment on diagram' : '+ Add comment'],
    );
    commentBtn.addEventListener('mousedown', (ev) => ev.preventDefault());
    commentBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      dismissSelectionPrompt();
      if (activeComposer) {
        activeComposer.card.remove();
        activeComposer = null;
      }
      const composerCard = buildComposerCard({
        repoKey,
        defaultRepo,
        commentRenderOpts: buildPrCommentRenderOpts(),
        pr,
        activeDoc,
        docPath: activeDoc.path,
        isDiagram: Boolean(diagramBlock),
        viewer,
        inHunk,
        startLine: effectiveStartLine,
        endLine: effectiveEndLine,
        side,
        anchor: extracted.anchor,
        api,
        onLayoutChange: () => layoutMarginCards(),
        onCancel: () => {
          composerCard.remove();
          activeComposer = null;
          updateHighlights();
          layoutMarginCards();
          flushDeferredUpdateIfIdle();
        },
        onPosted: async () => {
          composerCard.remove();
          activeComposer = null;
          await refreshPrThreads();
        },
      });
      activeComposer = { card: composerCard, range, diagramBlock };
      marginRail.prepend(composerCard);
      updateHighlights();
      layoutMarginCards();
      composerCard.querySelector<HTMLTextAreaElement>('textarea')?.focus();
    });

    openCommentsPanel();
    selectionPrompt = { card: commentBtn, range, diagramBlock };
    marginRail.prepend(commentBtn);
    updateHighlights();
    layoutMarginCards();
  };

  proseCanvas.addEventListener('click', (ev) => {
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;

    const clickedDiagram = (ev.target as Element | null)?.closest<HTMLElement>('.mermaid-block');
    if (clickedDiagram) {
      ev.stopPropagation();
      dismissSelectionPrompt();
      const existingThread = pr.threads.find(
        (t) =>
          isThreadVisible(t) &&
          getDiagramBlockForRange(threadRanges.get(t.id)?.[0] ?? null) === clickedDiagram,
      );
      if (existingThread) {
        selectThread(existingThread.id, { scrollCard: true });
      }
      if (viewer.authenticated) {
        const startLine = Number(clickedDiagram.dataset.sourceLineStart ?? 1);
        const endLine = Number(clickedDiagram.dataset.sourceLineEnd ?? startLine);
        const range = document.createRange();
        range.selectNode(clickedDiagram);
        openSelectionPrompt(
          range,
          {
            startLine,
            endLine,
            anchor: { exact: '[Mermaid diagram]', prefix: '', suffix: '' },
          },
          clickedDiagram,
        );
      }
      return;
    }

    const hit = findHitThreadId(ev.clientX, ev.clientY);
    if (hit) {
      ev.stopPropagation();
      openCommentsPanel();
      selectThread(hit, { scrollCard: true });
    } else if (activeThreadId !== null) {
      selectThread(null);
    }
  });

  // Deselect active thread when clicking background outside cards/highlights
  document.addEventListener('click', (ev) => {
    if (activeThreadId === null) return;
    const target = ev.target as Node | null;
    if (!target) return;
    if (marginRail.contains(target) && (target as Element).closest?.('.comment-card')) {
      return;
    }
    if (proseCanvas.contains(target)) {
      return;
    }
    selectThread(null);
  });

  // Margin comment trigger aligned with the current prose selection
  const dismissSelectionPrompt = () => {
    if (selectionPrompt) {
      selectionPrompt.card.remove();
      selectionPrompt = null;
      updateHighlights();
      layoutMarginCards();
      flushDeferredUpdateIfIdle();
    }
  };

  document.addEventListener('mousedown', (ev) => {
    const target = ev.target as Node | null;
    if (
      selectionPrompt &&
      target &&
      !selectionPrompt.card.contains(target) &&
      (!selectionPrompt.diagramBlock || !selectionPrompt.diagramBlock.contains(target))
    ) {
      dismissSelectionPrompt();
    }
  });

  document.addEventListener('selectionchange', () => {
    if (selectionPrompt?.diagramBlock) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      dismissSelectionPrompt();
    }
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      dismissSelectionPrompt();
      if (activeThreadId !== null && !activeComposer) {
        selectThread(null);
      }
    }
  });

  document.addEventListener('mouseup', (ev) => {
    const target = ev.target as Node | null;
    if (target && selectionPrompt?.card.contains(target)) return;
    if (target && activeComposer?.card.contains(target)) return;
    if ((target as Element | null)?.closest?.('.mermaid-block')) return;
    dismissSelectionPrompt();
    if (!viewer.authenticated) return;
    window.setTimeout(() => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
      const range = sel.getRangeAt(0).cloneRange();
      if (!proseCanvas.contains(range.startContainer) || !proseCanvas.contains(range.endContainer)) {
        return;
      }
      const extracted = extractAnchorFromRange(proseCanvas, range);
      if (!extracted) return;
      openSelectionPrompt(range, extracted);
    }, 0);
  });

  const { layout, openComments } = buildCollapsibleLayout(tocRail, proseCanvas, marginRail, {
    onLayoutChange: () => layoutMarginCards(),
  });
  openCommentsPanel = openComments;

  let layoutRafId: number | null = null;
  const scheduleLayoutMarginCards = () => {
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
      layoutMarginCards();
      return;
    }
    if (layoutRafId !== null) return;
    layoutRafId = window.requestAnimationFrame(() => {
      layoutRafId = null;
      layoutMarginCards();
    });
  };

  marginRail.addEventListener(
    'click',
    (ev) => {
      if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button !== 0) return;
      const link = (ev.target as Element | null)?.closest<HTMLAnchorElement>('a.rfc-comment-link');
      if (!link) return;
      const targetRepo = link.dataset.commentRepo;
      const targetPr = Number(link.dataset.commentPr);
      const targetAnchor = link.dataset.commentAnchor;
      if (targetRepo === repoKey && targetPr === pr.number && targetAnchor) {
        ev.preventDefault();
        ev.stopPropagation();
        const existsInPr = pr.threads.some((t) =>
          t.comments.some((c) => extractGitHubCommentAnchor(c.url) === targetAnchor),
        );
        if (existsInPr) {
          if (typeof window !== 'undefined' && window.history?.pushState) {
            window.history.pushState(null, '', `#${targetAnchor}`);
          }
          void focusCommentAnchor(targetAnchor);
        } else {
          const fallbackUrl = link.dataset.githubUrl;
          if (fallbackUrl) {
            window.open(fallbackUrl, '_blank', 'noopener,noreferrer');
          }
        }
      } else {
        ev.stopPropagation();
      }
    },
    { capture: true },
  );

  const onHashChange = () => {
    if (typeof window === 'undefined' || !window.location.hash) return;
    void focusCommentAnchor(window.location.hash.slice(1));
  };
  window.addEventListener('hashchange', onHashChange);

  const onWindowResize = () => scheduleLayoutMarginCards();
  window.addEventListener('resize', onWindowResize);
  let proseResizeObserver: ResizeObserver | null = null;
  if (typeof ResizeObserver !== 'undefined') {
    proseResizeObserver = new ResizeObserver(() => scheduleLayoutMarginCards());
    proseResizeObserver.observe(proseCanvas);
  }

  const FALLBACK_POLL_INTERVAL_MS = 30_000;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleRemoteUpdate = () => {
    if (disposed) return;
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void applyRemoteUpdate({ force: false });
    }, 500);
  };
  const unsubscribeEvents = api.subscribePrEvents(repoKey, prNumber, () => {
    scheduleRemoteUpdate();
  });

  const runVisibilityAwarePoll = () => {
    if (disposed) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    void applyRemoteUpdate({ force: false, skipIfUnchanged: true });
  };
  const pollTimer = setInterval(runVisibilityAwarePoll, FALLBACK_POLL_INTERVAL_MS);
  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      runVisibilityAwarePoll();
    }
  };
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  const cleanupView = () => {
    if (disposed) return;
    disposed = true;
    clearInterval(pollTimer);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    unsubscribeEvents();
    window.removeEventListener('resize', onWindowResize);
    window.removeEventListener('hashchange', onHashChange);
    if (flashTimer !== null) {
      clearTimeout(flashTimer);
      flashTimer = null;
    }
    if (proseResizeObserver) {
      proseResizeObserver.disconnect();
      proseResizeObserver = null;
    }
    if (layoutRafId !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(layoutRafId);
      layoutRafId = null;
    }
  };

  container.append(reviewHeader, approvalStrip, layout);

  await renderActiveDocument();
  if (typeof window !== 'undefined' && window.location.hash.length > 1) {
    void focusCommentAnchor(window.location.hash.slice(1));
  }
  return cleanupView;
}

function buildThreadCard(
  thread: ReviewThreadView,
  expanded: boolean,
  isActive: boolean,
  pr: RfcPrDetail,
  activeDoc: RfcDocumentFile,
  repoKey: string,
  defaultRepo: string,
  commentRenderOpts: RenderCommentOptions,
  viewer: ViewerInfo,
  api: RfcApiClient,
  callbacks: {
    onSelect: () => void;
    onExpandCommunity: () => void;
    onFocusCommentAnchor?: (anchor: string) => void;
    onMutated: () => void;
    onLayoutChange: () => void;
    onFormClosed?: () => void;
  },
): HTMLElement {
  const root = thread.comments[0];
  if (!expanded && root) {
    const pill = el('div', { class: 'comment-card community-collapsed' }, [
      `@${root.authorLogin} · community · ${thread.comments.length} comment(s)`,
    ]);
    pill.addEventListener('click', (ev) => {
      ev.stopPropagation();
      callbacks.onExpandCommunity();
    });
    return pill;
  }

  const classes = ['comment-card'];
  if (thread.isResolved) classes.push('resolved');
  if (isActive) classes.push('active');
  const card = el('div', { class: classes.join(' ') });
  card.addEventListener('click', (ev) => {
    ev.stopPropagation();
    callbacks.onSelect();
  });

  if (thread.isResolved) {
    card.append(
      el('div', { style: 'margin-bottom:6px;' }, [
        el('span', { class: 'badge badge-resolved' }, ['Resolved']),
      ]),
    );
  }

  const hasThreadActionsRow = viewer.authenticated && thread.source === 'review_thread';
  const threadDocLines = activeDoc.markdown.split('\n');
  const threadSuggestionSource: SuggestionSource = (() => {
    if (thread.source !== 'review_thread') {
      return {
        enabled: false,
        disabledReason: 'Suggestions require lines inside the PR diff',
        getOriginalSlice: () => '',
      };
    }
    if (thread.side === 'LEFT') {
      return {
        enabled: false,
        disabledReason: 'Suggestions apply to current (non-deleted) lines',
        getOriginalSlice: () => '',
      };
    }
    if (thread.isOutdated) {
      return {
        enabled: false,
        disabledReason: 'Suggestions are disabled on outdated threads',
        getOriginalSlice: () => '',
      };
    }
    const start = thread.startLine;
    const end = thread.endLine ?? start;
    if (start === null || end === null || start < 1 || end < start || start > threadDocLines.length) {
      return {
        enabled: false,
        disabledReason: 'Suggestions require valid line numbers',
        getOriginalSlice: () => '',
      };
    }
    return {
      enabled: true,
      getOriginalSlice: () => threadDocLines.slice(start - 1, end).join('\n'),
      selectedExact: thread.anchor?.exact,
    };
  })();
  let actionsRow: HTMLElement | null = null;
  let hoistedSuggestionSlot: HTMLElement | null = null;
  let initialHoistedSuggestionBtn: HTMLElement | null = null;
  const setCardActionsVisible = (visible: boolean) => {
    if (actionsRow) actionsRow.style.display = visible ? '' : 'none';
  };

  for (let idx = 0; idx < thread.comments.length; idx++) {
    const c = thread.comments[idx]!;
    const isLastComment = idx === thread.comments.length - 1;
    const isOwn = viewer.authenticated && Boolean(viewer.login) && viewer.login === c.authorLogin;
    const commentAnchor = extractGitHubCommentAnchor(c.url);
    const entry = el(
      'div',
      commentAnchor ? { class: 'comment-entry', 'data-comment-anchor': commentAnchor } : { class: 'comment-entry' },
    );
    const bodySlot = el('div');
    const timeLabel = formatShortTime(c.createdAt);

    const renderEntryBody = (markdown: string) => {
      bodySlot.innerHTML = '';
      if (isLastComment && hoistedSuggestionSlot) {
        hoistedSuggestionSlot.innerHTML = '';
      }
      const suggestion = extractSuggestionBlock(markdown);
      if (suggestion) {
        if (suggestion.prose) {
          const proseDiv = el('div', { class: 'comment-markdown' });
          proseDiv.innerHTML = renderCommentMarkdown(suggestion.prose, commentRenderOpts);
          bodySlot.append(proseDiv);
        }
        bodySlot.append(el('pre', { class: 'suggestion-add' }, [suggestion.suggestedText]));
        const canAcceptInApp =
          viewer.authenticated &&
          viewer.canPush &&
          !pr.isCrossRepository &&
          thread.startLine !== null &&
          thread.side !== 'LEFT';
        let suggestionActionEl: HTMLElement | null = null;
        if (canAcceptInApp) {
          const acceptBtn = el('button', { class: 'btn btn-primary btn-sm', type: 'button' }, [
            'Accept suggestion',
          ]);
          acceptBtn.addEventListener('click', async (ev) => {
            ev.stopPropagation();
            setButtonLoading(acceptBtn, true);
            const lines = activeDoc.markdown.split('\n');
            const start = thread.startLine!;
            const end = thread.endLine ?? start;
            try {
              await api.applySuggestion({
                repo: repoKey,
                branchName: pr.headRefName,
                expectedHeadOid: pr.headRefOid,
                path: activeDoc.path,
                startLine: start,
                endLine: end,
                expectedOriginalSlice: lines.slice(start - 1, end).join('\n'),
                replacementSlice: suggestion.suggestedText,
                threadId: thread.id,
                suggester: { login: c.authorLogin },
              });
              window.location.reload();
            } catch (err) {
              setButtonLoading(acceptBtn, false);
              bodySlot.append(
                el('div', { class: 'error-inline' }, [
                  `Failed to apply suggestion: ${(err as Error).message}`,
                ]),
              );
              callbacks.onLayoutChange();
            }
          });
          suggestionActionEl = acceptBtn;
        } else if (c.url) {
          suggestionActionEl = el(
            'a',
            { class: 'btn btn-sm', href: c.url, target: '_blank', rel: 'noopener noreferrer' },
            ['Commit on GitHub ↗'],
          );
        }
        if (suggestionActionEl) {
          if (isLastComment && hasThreadActionsRow) {
            if (hoistedSuggestionSlot) {
              hoistedSuggestionSlot.append(suggestionActionEl);
            } else {
              initialHoistedSuggestionBtn = suggestionActionEl;
            }
          } else {
            bodySlot.append(suggestionActionEl);
          }
        }
      } else {
        const mdDiv = el('div', { class: 'comment-markdown' });
        mdDiv.innerHTML = renderCommentMarkdown(markdown, commentRenderOpts);
        bodySlot.append(mdDiv);
      }
    };

    const metaRight = el('div', { class: 'comment-meta-right' });
    if (isOwn) {
      const editBtn = el('button', { class: 'btn-link', type: 'button' }, ['Edit']);
      const deleteBtn = el('button', { class: 'btn-link danger', type: 'button' }, ['Delete']);

      editBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        editBtn.style.display = 'none';
        deleteBtn.style.display = 'none';
        setCardActionsVisible(false);
        bodySlot.innerHTML = '';

        const saveBtn = el('button', { class: 'btn btn-primary btn-sm', type: 'button' }, ['Save']);
        const cancelEditBtn = el('button', { class: 'btn btn-sm', type: 'button' }, ['Cancel']);

        const cancelEdit = () => {
          editBtn.style.display = '';
          deleteBtn.style.display = '';
          setCardActionsVisible(true);
          renderEntryBody(c.bodyMarkdown);
          callbacks.onLayoutChange();
          callbacks.onFormClosed?.();
        };

        const submitEdit = async () => {
          const rawNextBody = editEditor.getValue().trim();
          if (!rawNextBody) return;
          const nextBody = translateReviewerLinksToGitHub(
            rawNextBody,
            commentRenderOpts.reviewerOrigin ?? '',
            defaultRepo,
          );
          entry.classList.add('pending');
          renderEntryBody(nextBody);
          callbacks.onLayoutChange();
          try {
            const preservedAnchor =
              idx === 0 && thread.anchor
                ? thread.source === 'issue_comment'
                  ? {
                      ...thread.anchor,
                      path: thread.path,
                      ...(thread.startLine !== null ? { line: thread.startLine } : {}),
                    }
                  : thread.anchor
                : null;
            await api.editComment({
              repo: repoKey,
              source: thread.source,
              commentId: c.id,
              bodyMarkdown: nextBody,
              anchor: preservedAnchor,
            });
            callbacks.onMutated();
          } catch (err) {
            entry.classList.remove('pending');
            editBtn.style.display = '';
            deleteBtn.style.display = '';
            setCardActionsVisible(true);
            renderEntryBody(c.bodyMarkdown);
            bodySlot.append(
              el('div', { class: 'error-inline' }, [
                `Failed to edit comment: ${(err as Error).message}`,
              ]),
            );
            callbacks.onLayoutChange();
          }
        };

        const editEditor = createCommentEditor({
          initialValue: c.bodyMarkdown,
          placeholder: 'Edit comment...',
          rows: 3,
          repoKey,
          commentRenderOpts,
          suggestionSource: threadSuggestionSource,
          onSubmit: () => void submitEdit(),
          onCancel: cancelEdit,
          onLayoutChange: callbacks.onLayoutChange,
        });

        cancelEditBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          cancelEdit();
        });
        saveBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          void submitEdit();
        });

        bodySlot.append(
          el('div', { class: 'edit-form' }, [
            editEditor.element,
            el('div', { class: 'composer-actions' }, [saveBtn, cancelEditBtn]),
          ]),
        );
        callbacks.onLayoutChange();
        editEditor.focus();
      });

      deleteBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (bodySlot.querySelector('.delete-confirm')) return;
        setCardActionsVisible(false);
        const confirmBtn = el('button', { class: 'btn btn-primary btn-sm', type: 'button' }, [
          'Delete',
        ]);
        const cancelDelBtn = el('button', { class: 'btn btn-sm', type: 'button' }, ['Cancel']);
        const confirmBar = el('div', { class: 'composer-actions delete-confirm' }, [
          el('span', { class: 'comment-time' }, ['Delete this comment?']),
          confirmBtn,
          cancelDelBtn,
        ]);
        cancelDelBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          confirmBar.remove();
          setCardActionsVisible(true);
          callbacks.onLayoutChange();
        });
        confirmBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          confirmBar.remove();
          entry.classList.add('pending');
          callbacks.onLayoutChange();
          try {
            await api.deleteComment({
              repo: repoKey,
              source: thread.source,
              commentId: c.id,
            });
            callbacks.onMutated();
          } catch (err) {
            entry.classList.remove('pending');
            setCardActionsVisible(true);
            bodySlot.append(
              el('div', { class: 'error-inline' }, [
                `Failed to delete comment: ${(err as Error).message}`,
              ]),
            );
            callbacks.onLayoutChange();
          }
        });
        bodySlot.append(confirmBar);
        callbacks.onLayoutChange();
      });

      metaRight.append(editBtn, deleteBtn);
    }
    const permalinkUrl =
      commentAnchor && commentRenderOpts.reviewerOrigin
        ? buildReviewerCommentUrl(
            commentRenderOpts.reviewerOrigin,
            repoKey,
            pr.number,
            commentAnchor,
          )
        : commentAnchor
          ? `/${repoKey}/pr/${pr.number}#${commentAnchor}`
          : null;

    if (timeLabel) {
      const timeEl = el(
        'time',
        {
          class: 'comment-time',
          datetime: c.createdAt,
          'data-tooltip': formatFullLocalTime(c.createdAt),
        },
        [timeLabel],
      );
      if (permalinkUrl && commentAnchor) {
        const permalink = el(
          'a',
          {
            class: 'comment-permalink',
            href: permalinkUrl,
            title: 'Permalink to comment',
          },
          [timeEl],
        );
        permalink.addEventListener('click', (ev) => {
          if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button !== 0) return;
          ev.preventDefault();
          ev.stopPropagation();
          if (typeof window !== 'undefined' && window.history?.replaceState) {
            window.history.replaceState(null, '', `#${commentAnchor}`);
          }
          callbacks.onFocusCommentAnchor?.(commentAnchor);
        });
        metaRight.append(permalink);
      } else {
        metaRight.append(timeEl);
      }
    }

    if (permalinkUrl) {
      const LINK_ICON_SVG =
        '<svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor" aria-hidden="true"><path d="M7.775 3.275a.75.75 0 0 0 1.06 1.06l1.25-1.25a2 2 0 1 1 2.83 2.83l-2.5 2.5a2 2 0 0 1-2.83 0 .75.75 0 0 0-1.06 1.06 3.5 3.5 0 0 0 4.95 0l2.5-2.5a3.5 3.5 0 0 0-4.95-4.95l-1.25 1.25Zm-4.69 9.64a2 2 0 0 1 0-2.83l2.5-2.5a2 2 0 0 1 2.83 0 .75.75 0 0 0 1.06-1.06 3.5 3.5 0 0 0-4.95 0l-2.5 2.5a3.5 3.5 0 0 0 4.95 4.95l1.25-1.25a.75.75 0 0 0-1.06-1.06l-1.25 1.25a2 2 0 0 1-2.83 0Z"/></svg>';
      const CHECK_ICON_SVG =
        '<svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor" aria-hidden="true"><path d="M13.78 4.22a.75.75 0 0 1 0 1.06l-7.25 7.25a.75.75 0 0 1-1.06 0L2.22 9.28a.75.75 0 0 1 1.06-1.06L6 10.94l6.72-6.72a.75.75 0 0 1 1.06 0Z"/></svg>';
      const copyBtn = el('button', {
        class: 'icon-btn comment-copy-link',
        type: 'button',
        title: 'Copy link to comment',
        'aria-label': 'Copy link to comment',
      });
      copyBtn.innerHTML = LINK_ICON_SVG;
      let copiedTimer: ReturnType<typeof setTimeout> | null = null;
      copyBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const write = navigator.clipboard?.writeText?.(permalinkUrl);
        if (write) {
          void write.catch(() => {});
        }
        copyBtn.innerHTML = CHECK_ICON_SVG;
        copyBtn.classList.add('copied');
        copyBtn.title = 'Copied';
        if (copiedTimer !== null) clearTimeout(copiedTimer);
        copiedTimer = setTimeout(() => {
          copyBtn.innerHTML = LINK_ICON_SVG;
          copyBtn.classList.remove('copied');
          copyBtn.title = 'Copy link to comment';
          copiedTimer = null;
        }, 1500);
      });
      metaRight.append(copyBtn);
    }

    entry.append(
      el('div', { class: 'comment-meta' }, [el('strong', {}, [`@${c.authorLogin}`]), metaRight]),
      bodySlot,
    );
    renderEntryBody(c.bodyMarkdown);
    card.append(entry);
  }

  if (hasThreadActionsRow) {
    const replyContainer = el('div');
    hoistedSuggestionSlot = el('span', { class: 'suggestion-action-slot' });
    if (initialHoistedSuggestionBtn) {
      hoistedSuggestionSlot.append(initialHoistedSuggestionBtn);
    }
    actionsRow = el('div', { class: 'card-actions' });

    const replyBtn = el('button', { class: 'btn btn-sm', type: 'button' }, ['Reply']);
    const resolveBtn = el('button', { class: 'btn btn-sm', type: 'button' }, [
      thread.isResolved ? 'Reopen' : 'Resolve',
    ]);

    replyBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (replyContainer.childElementCount > 0) {
        replyContainer.querySelector<HTMLTextAreaElement>('textarea')?.focus();
        return;
      }
      setCardActionsVisible(false);
      const sendBtn = el('button', { class: 'btn btn-primary btn-sm', type: 'button' }, ['Reply']);
      const cancelReplyBtn = el('button', { class: 'btn btn-sm', type: 'button' }, ['Cancel']);

      const closeReply = () => {
        replyContainer.innerHTML = '';
        setCardActionsVisible(true);
        callbacks.onLayoutChange();
        callbacks.onFormClosed?.();
      };

      const submitReply = async () => {
        const rawBody = replyEditor.getValue().trim();
        if (!rawBody) return;
        const body = translateReviewerLinksToGitHub(
          rawBody,
          commentRenderOpts.reviewerOrigin ?? '',
          defaultRepo,
        );
        replyContainer.innerHTML = '';
        const pendingEntry = el('div', { class: 'comment-entry pending' }, [
          el('div', { class: 'comment-meta' }, [
            el('strong', {}, [`@${viewer.login ?? 'you'}`]),
            el('span', { class: 'comment-time' }, ['Posting...']),
          ]),
          el('p', { class: 'comment-body' }, [body]),
        ]);
        card.insertBefore(pendingEntry, replyContainer);
        callbacks.onLayoutChange();
        try {
          await api.replyToThread(repoKey, thread.id, body);
          callbacks.onMutated();
        } catch (err) {
          pendingEntry.remove();
          setCardActionsVisible(true);
          replyContainer.append(
            el('div', { class: 'error-inline' }, [
              `Failed to post reply: ${(err as Error).message}`,
            ]),
          );
          callbacks.onLayoutChange();
        }
      };

      const replyEditor = createCommentEditor({
        placeholder: 'Write a reply...',
        rows: 3,
        repoKey,
        commentRenderOpts,
        suggestionSource: threadSuggestionSource,
        onSubmit: () => void submitReply(),
        onCancel: closeReply,
        onLayoutChange: callbacks.onLayoutChange,
      });

      cancelReplyBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeReply();
      });

      sendBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void submitReply();
      });

      replyContainer.append(
        el('div', { class: 'reply-form' }, [
          replyEditor.element,
          el('div', { class: 'composer-actions' }, [sendBtn, cancelReplyBtn]),
        ]),
      );
      callbacks.onLayoutChange();
      replyEditor.focus();
    });

    resolveBtn.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      setButtonLoading(resolveBtn, true);
      try {
        await api.resolveThread(repoKey, thread.id, !thread.isResolved);
        callbacks.onMutated();
      } catch (err) {
        setButtonLoading(resolveBtn, false);
        card.append(
          el('div', { class: 'error-inline' }, [
            `Failed to update thread: ${(err as Error).message}`,
          ]),
        );
        callbacks.onLayoutChange();
      }
    });

    actionsRow.append(hoistedSuggestionSlot, replyBtn, resolveBtn);
    card.append(replyContainer, actionsRow);
  }
  return card;
}

function buildComposerCard(opts: {
  repoKey: string;
  defaultRepo?: string;
  pr: RfcPrDetail;
  activeDoc: RfcDocumentFile;
  docPath: string;
  isDiagram: boolean;
  viewer: ViewerInfo;
  inHunk: boolean;
  startLine: number;
  endLine: number;
  side: DiffSide;
  anchor: AnchorSelectorV1;
  commentRenderOpts?: RenderCommentOptions;
  api: RfcApiClient;
  onLayoutChange: () => void;
  onCancel: () => void;
  onPosted: () => Promise<void>;
}): HTMLElement {
  const draftKey = `${opts.repoKey}#${opts.pr.number}:${opts.docPath}:${opts.side}:${opts.startLine}-${opts.endLine}`;
  const card = el('div', { class: 'comment-card active' });
  const docLines = opts.activeDoc.markdown.split('\n');
  const suggestionSource: SuggestionSource = (() => {
    if (opts.isDiagram) {
      return {
        enabled: false,
        disabledReason: 'Suggestions are not supported on Mermaid diagrams',
        getOriginalSlice: () => '',
      };
    }
    if (opts.side === 'LEFT') {
      return {
        enabled: false,
        disabledReason: 'Suggestions apply to current (non-deleted) lines',
        getOriginalSlice: () => '',
      };
    }
    if (!opts.inHunk) {
      return {
        enabled: false,
        disabledReason: 'Suggestions require lines inside the PR diff',
        getOriginalSlice: () => '',
      };
    }
    if (opts.startLine < 1 || opts.endLine < opts.startLine || opts.startLine > docLines.length) {
      return {
        enabled: false,
        disabledReason: 'Suggestions require valid line numbers',
        getOriginalSlice: () => '',
      };
    }
    return {
      enabled: true,
      getOriginalSlice: () => docLines.slice(opts.startLine - 1, opts.endLine).join('\n'),
      selectedExact: opts.anchor.exact,
    };
  })();

  const renderForm = (initialValue: string, errorMessage?: string) => {
    card.className = 'comment-card active';
    card.innerHTML = '';

    const postBtn = el('button', { class: 'btn btn-primary btn-sm', type: 'button' }, [
      'Post comment',
    ]);
    const cancelBtn = el('button', { class: 'btn btn-sm', type: 'button' }, ['Cancel']);

    const submitPost = async () => {
      const rawBody = editor.getValue().trim();
      if (!rawBody) return;
      const bodyMarkdown = translateReviewerLinksToGitHub(
        rawBody,
        typeof window !== 'undefined' ? window.location.origin : '',
        opts.defaultRepo ?? opts.repoKey,
      );

      // Immediately replace the composer with an optimistic placeholder card.
      card.className = 'comment-card pending';
      card.innerHTML = '';
      card.append(
        el('div', { class: 'comment-entry' }, [
          el('div', { class: 'comment-meta' }, [
            el('strong', {}, [`@${opts.viewer.login ?? 'you'}`]),
            el('span', { class: 'comment-time' }, ['Posting...']),
          ]),
          el('p', { class: 'comment-body' }, [bodyMarkdown]),
        ]),
      );
      opts.onLayoutChange();

      try {
        if (opts.inHunk) {
          await opts.api.createInlineThread({
            repo: opts.repoKey,
            pullRequestId: opts.pr.id,
            commitOID: opts.pr.headRefOid,
            path: opts.docPath,
            startLine: opts.startLine,
            endLine: opts.endLine,
            side: opts.side,
            bodyMarkdown,
            anchor: opts.anchor,
          });
        } else {
          await opts.api.createAnchoredComment({
            repo: opts.repoKey,
            pullRequestId: opts.pr.id,
            path: opts.docPath,
            line: opts.startLine,
            bodyMarkdown,
            anchor: opts.anchor,
          });
        }
        saveDraft(draftKey, '');
        await opts.onPosted();
      } catch (err) {
        renderForm(bodyMarkdown, `Failed to post comment: ${(err as Error).message}`);
        opts.onLayoutChange();
      }
    };

    const editor = createCommentEditor({
      initialValue,
      placeholder: 'Write a review comment...',
      rows: 4,
      repoKey: opts.repoKey,
      commentRenderOpts: opts.commentRenderOpts,
      suggestionSource,
      onInput: (val) => saveDraft(draftKey, val),
      onSubmit: () => void submitPost(),
      onCancel: opts.onCancel,
      onLayoutChange: opts.onLayoutChange,
    });

    cancelBtn.addEventListener('click', () => opts.onCancel());
    postBtn.addEventListener('click', () => void submitPost());

    const lineLabel =
      opts.side === 'LEFT'
        ? `New comment (deleted lines ${opts.startLine}–${opts.endLine})`
        : `New comment (lines ${opts.startLine}–${opts.endLine})`;
    card.append(
      el('div', {}, [el('strong', {}, [lineLabel])]),
      editor.element,
      ...(errorMessage ? [el('div', { class: 'error-inline' }, [errorMessage])] : []),
      el('div', { class: 'composer-actions' }, [postBtn, cancelBtn]),
    );
  };

  renderForm(loadDraft(draftKey));
  return card;
}

async function renderMergedRfcView(
  container: HTMLElement,
  api: RfcApiClient,
  repoKey: string,
  defaultRepo: string,
  rfcDir: string,
  rfcPath: string,
  allowedRepoKeys: ReadonlySet<string> = new Set([repoKey]),
): Promise<void> {
  const skeleton = buildDocumentSkeleton(false);
  container.append(skeleton);
  let merged: Awaited<ReturnType<RfcApiClient['getMergedRfc']>>;
  try {
    merged = await api.getMergedRfc(repoKey, rfcPath);
  } finally {
    skeleton.remove();
  }
  let showArchive = false;

  const archiveBtn = merged.archive
    ? el('button', { class: 'btn', type: 'button' }, [
        `Show archived discussion (${merged.archive.threads.length})`,
      ])
    : null;

  const header = el('div', { class: 'review-header' }, [
    el('div', {}, [
      el('span', { class: 'badge' }, ['Merged']),
      el('span', { class: 'review-title' }, [rfcPath]),
    ]),
    ...(archiveBtn ? [el('div', { class: 'topbar-right' }, [archiveBtn])] : []),
  ]);

  const { html, headings } = renderMarkdownWithLineMap(merged.markdown, {
    repoKey,
    ref: 'HEAD',
    rfcDir,
    docPath: rfcPath,
  });

  const cleanDir = rfcDir.replace(/^\/+|\/+$/g, '');
  const prefix = repoKey === defaultRepo ? '' : `/${repoKey}`;
  const tocRail = el('aside', { class: 'toc-rail' });
  const companions = merged.companions ?? [];
  if (companions.length > 1) {
    const docList = el('div', { class: 'doc-list' }, [el('strong', {}, ['Documents'])]);
    for (const comp of companions) {
      const relPath =
        cleanDir && comp.path.startsWith(`${cleanDir}/`)
          ? comp.path.slice(cleanDir.length + 1)
          : comp.path;
      const encodedRelPath = relPath.split('/').map(encodeURIComponent).join('/');
      const isActive = comp.path === rfcPath;
      docList.append(
        el(
          'a',
          {
            class: isActive ? 'doc-list-item active' : 'doc-list-item',
            href: `${prefix}/rfc/${encodedRelPath}`,
            title: comp.path,
          },
          [el('span', { class: 'doc-list-title' }, [comp.title])],
        ),
      );
    }
    tocRail.append(docList, el('div', { class: 'toc-divider' }));
  }
  tocRail.append(
    el('strong', {}, ['Contents']),
    ...headings.map((h) => el('a', { href: `#${h.id}` }, [h.text])),
  );
  const proseCanvas = el('article', { class: 'prose-canvas' });
  proseCanvas.innerHTML = html;
  const marginRail = el('aside', { class: 'margin-rail static-stack' });

  const { layout } = buildCollapsibleLayout(tocRail, proseCanvas, marginRail, {
    initiallyNoMargin: true,
  });

  archiveBtn?.addEventListener('click', () => {
    showArchive = !showArchive;
    layout.classList.toggle('no-margin', !showArchive);
    if (showArchive) {
      layout.classList.remove('comments-collapsed');
    }
    archiveBtn.classList.toggle('btn-active', showArchive);
    marginRail.innerHTML = '';
    if (showArchive && merged.archive) {
      for (const t of merged.archive.threads) {
        const root = t.comments[0];
        if (!root) continue;
        const bodyDiv = el('div', { class: 'comment-markdown' });
        bodyDiv.innerHTML = renderCommentMarkdown(root.bodyMarkdown, {
          repoKey,
          allowedRepoKeys,
          reviewerOrigin: typeof window !== 'undefined' ? window.location.origin : '',
          defaultRepoKey: defaultRepo,
        });
        marginRail.append(
          el('div', { class: 'comment-card' }, [
            el('div', { class: 'comment-meta' }, [el('strong', {}, [`@${root.authorLogin}`])]),
            bodyDiv,
          ]),
        );
      }
    }
  });

  const mergedApprovals = merged.archive?.approvals ?? [];
  const mergedApprovalStrip =
    mergedApprovals.length > 0
      ? el('div', { class: 'approval-strip' }, [
          el('span', { class: 'approval-strip-label' }, ['Approved by']),
          ...mergedApprovals.map((a) =>
            el(
              'span',
              {
                class: 'approval-chip approved',
                'data-tooltip': `Approved · ${formatFullLocalTime(a.submittedAt)}`,
              },
              [`✓ @${a.login}`],
            ),
          ),
        ])
      : null;

  container.append(
    header,
    ...(mergedApprovalStrip ? [mergedApprovalStrip] : []),
    layout,
  );
  await renderMermaidDiagrams(proseCanvas);
}

if (typeof document !== 'undefined') {
  const root = document.getElementById('app');
  if (root) {
    mountRfcApp(root).catch((err) => {
      root.textContent = `Error loading RFC Reviewer: ${(err as Error).message}`;
    });
  }
}
