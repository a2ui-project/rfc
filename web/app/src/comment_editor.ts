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

import { extractSuggestionBlock } from '../../shared/types.js';
import { renderCommentMarkdown, type RenderCommentOptions } from './markdown_renderer.js';

export interface SuggestionSource {
  readonly enabled: boolean;
  readonly disabledReason?: string;
  readonly getOriginalSlice: () => string;
  readonly selectedExact?: string;
}

export interface CommentEditorOptions {
  readonly initialValue?: string;
  readonly placeholder?: string;
  readonly rows?: number;
  readonly repoKey: string;
  readonly commentRenderOpts?: RenderCommentOptions;
  readonly suggestionSource?: SuggestionSource;
  readonly onInput?: (value: string) => void;
  readonly onSubmit?: () => void;
  readonly onCancel?: () => void;
  readonly onLayoutChange?: () => void;
}

export interface CommentEditorHandle {
  readonly element: HTMLElement;
  readonly textarea: HTMLTextAreaElement;
  getValue(): string;
  setValue(value: string): void;
  focus(): void;
}

type ToolbarAction =
  | 'suggestion'
  | 'heading'
  | 'bold'
  | 'italic'
  | 'code'
  | 'link'
  | 'quote'
  | 'ul'
  | 'ol'
  | 'task'
  | 'table';

const DEFAULT_DISABLED_SUGGESTION_REASON =
  'Suggestions apply to current (non-deleted) lines inside the PR diff';

/** Returns the length of the longest contiguous run of backticks in `text`. */
export function longestBacktickRun(text: string): number {
  let max = 0;
  let current = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '`') {
      current += 1;
      if (current > max) max = current;
    } else {
      current = 0;
    }
  }
  return max;
}

function replaceTextareaRange(
  textarea: HTMLTextAreaElement,
  start: number,
  end: number,
  replacement: string,
  selectStart: number,
  selectEnd: number,
): void {
  textarea.focus();
  textarea.setSelectionRange(start, end);
  const before = textarea.value;
  let inserted = false;
  if (typeof document.execCommand === 'function') {
    try {
      inserted = document.execCommand('insertText', false, replacement);
    } catch {
      inserted = false;
    }
  }
  if (!inserted || textarea.value === before) {
    if (typeof textarea.setRangeText === 'function') {
      textarea.setRangeText(replacement, start, end, 'end');
    } else {
      textarea.value = before.slice(0, start) + replacement + before.slice(end);
    }
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  }
  textarea.setSelectionRange(selectStart, selectEnd);
}

function applyInlineWrap(
  textarea: HTMLTextAreaElement,
  prefix: string,
  suffix: string,
  placeholder: string,
): void {
  const start = textarea.selectionStart;
  const end = textarea.selectionEnd;
  const selected = textarea.value.slice(start, end);
  const inner = selected || placeholder;
  const text = `${prefix}${inner}${suffix}`;
  replaceTextareaRange(
    textarea,
    start,
    end,
    text,
    start + prefix.length,
    start + prefix.length + inner.length,
  );
}

function applyCodeFormat(textarea: HTMLTextAreaElement): void {
  const start = textarea.selectionStart;
  const end = textarea.selectionEnd;
  const selected = textarea.value.slice(start, end);
  if (selected.includes('\n')) {
    const needsLead = start > 0 && textarea.value[start - 1] !== '\n' ? '\n' : '';
    const fence = '`'.repeat(Math.max(3, longestBacktickRun(selected) + 1));
    const open = `${needsLead}${fence}\n`;
    const text = `${open}${selected}\n${fence}\n`;
    replaceTextareaRange(
      textarea,
      start,
      end,
      text,
      start + open.length,
      start + open.length + selected.length,
    );
    return;
  }
  applyInlineWrap(textarea, '`', '`', 'code');
}

function applyLinkFormat(textarea: HTMLTextAreaElement): void {
  const start = textarea.selectionStart;
  const end = textarea.selectionEnd;
  const selected = textarea.value.slice(start, end);
  if (/^https?:\/\/\S+$/i.test(selected.trim())) {
    const url = selected.trim();
    const text = `[text](${url})`;
    replaceTextareaRange(textarea, start, end, text, start + 1, start + 5);
    return;
  }
  const label = selected || 'text';
  const text = `[${label}](url)`;
  const urlStart = start + label.length + 3;
  replaceTextareaRange(textarea, start, end, text, urlStart, urlStart + 3);
}

function applyLinePrefix(
  textarea: HTMLTextAreaElement,
  prefixForLine: (index: number) => string,
): void {
  const val = textarea.value;
  const selStart = textarea.selectionStart;
  const selEnd = textarea.selectionEnd;
  const lineStart = selStart === 0 ? 0 : val.lastIndexOf('\n', selStart - 1) + 1;
  const nextNewline = val.indexOf('\n', selEnd);
  const lineEnd = nextNewline === -1 ? val.length : nextNewline;
  const block = val.slice(lineStart, lineEnd);
  const lines = block.split('\n');
  const prefixed = lines.map((line, i) => `${prefixForLine(i)}${line}`).join('\n');
  const firstPrefixLen = prefixForLine(0).length;
  replaceTextareaRange(
    textarea,
    lineStart,
    lineEnd,
    prefixed,
    selStart + firstPrefixLen,
    lineStart + prefixed.length,
  );
}

function applyTableInsert(textarea: HTMLTextAreaElement): void {
  const start = textarea.selectionStart;
  const end = textarea.selectionEnd;
  const needsLead = start > 0 && textarea.value[start - 1] !== '\n' ? '\n' : '';
  const snippet = `${needsLead}| Col 1 | Col 2 |\n| --- | --- |\n|  |  |\n`;
  const col1Start = start + needsLead.length + 2;
  replaceTextareaRange(textarea, start, end, snippet, col1Start, col1Start + 5);
}

function applySuggestionInsert(
  textarea: HTMLTextAreaElement,
  source: SuggestionSource,
): void {
  if (!source.enabled) return;
  const start = textarea.selectionStart;
  const end = textarea.selectionEnd;
  const rawLines = source.getOriginalSlice();
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(rawLines) + 1));
  const needsLead = start > 0 && textarea.value[start - 1] !== '\n' ? '\n' : '';
  const open = `${needsLead}${fence}suggestion\n`;
  const text = `${open}${rawLines}\n${fence}\n`;
  const contentStart = start + open.length;
  let selectStart = contentStart;
  let selectEnd = contentStart + rawLines.length;
  const exact = source.selectedExact?.trim();
  if (exact) {
    const idx = rawLines.indexOf(exact);
    if (idx >= 0) {
      selectStart = contentStart + idx;
      selectEnd = selectStart + exact.length;
    }
  }
  replaceTextareaRange(textarea, start, end, text, selectStart, selectEnd);
}

const TOOLBAR_ITEMS: ReadonlyArray<{
  readonly action: ToolbarAction;
  readonly label: string;
  readonly title: string;
  readonly iconHtml: string;
  readonly dividerAfter?: boolean;
}> = [
  {
    action: 'suggestion',
    label: 'Insert suggestion',
    title: 'Insert a suggestion',
    iconHtml:
      '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M3 2.5h10v11H3z"/><path d="M8 5.2v3.6M6.2 7h3.6M6.2 10.8h3.6"/></svg>',
    dividerAfter: true,
  },
  {
    action: 'heading',
    label: 'Heading',
    title: 'Add heading',
    iconHtml: '<span class="ce-icon-text">H</span>',
  },
  {
    action: 'bold',
    label: 'Bold',
    title: 'Bold (Ctrl/Cmd+B)',
    iconHtml: '<span class="ce-icon-text ce-icon-bold">B</span>',
  },
  {
    action: 'italic',
    label: 'Italic',
    title: 'Italic (Ctrl/Cmd+I)',
    iconHtml: '<span class="ce-icon-text ce-icon-italic">I</span>',
  },
  {
    action: 'code',
    label: 'Code',
    title: 'Code (Ctrl/Cmd+E)',
    iconHtml:
      '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5"/></svg>',
  },
  {
    action: 'link',
    label: 'Link',
    title: 'Add link (Ctrl/Cmd+K)',
    iconHtml:
      '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M6.8 9.2a3 3 0 0 0 4.2 0l1.8-1.8a3 3 0 0 0-4.2-4.2L7.5 4.3"/><path d="M9.2 6.8a3 3 0 0 0-4.2 0L3.2 8.6a3 3 0 1 0 4.2 4.2l1.1-1.1"/></svg>',
    dividerAfter: true,
  },
  {
    action: 'quote',
    label: 'Quote',
    title: 'Add quote',
    iconHtml:
      '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M3 4v8M6.5 5h6.5M6.5 8h6.5M6.5 11h4.5"/></svg>',
  },
  {
    action: 'ul',
    label: 'Bullet list',
    title: 'Add bullet list',
    iconHtml:
      '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="3" cy="4.5" r="0.8" fill="currentColor"/><path d="M6 4.5h7"/><circle cx="3" cy="8" r="0.8" fill="currentColor"/><path d="M6 8h7"/><circle cx="3" cy="11.5" r="0.8" fill="currentColor"/><path d="M6 11.5h7"/></svg>',
  },
  {
    action: 'ol',
    label: 'Ordered list',
    title: 'Add numbered list',
    iconHtml:
      '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M2.5 4.5h1v2M2.2 10.5h1.8l-1.8 2h1.8M6.5 4.5h6.5M6.5 8h6.5M6.5 11.5h6.5"/></svg>',
  },
  {
    action: 'task',
    label: 'Task list',
    title: 'Add task list',
    iconHtml:
      '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="4" height="4" rx="0.8"/><path d="M8 5h6"/><rect x="2" y="9" width="4" height="4" rx="0.8"/><path d="M8 11h6"/></svg>',
  },
  {
    action: 'table',
    label: 'Table',
    title: 'Add table',
    iconHtml:
      '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="3" width="12" height="10" rx="1"/><path d="M2 6.5h12M2 9.8h12M6.5 3v10"/></svg>',
  },
];

function runToolbarAction(
  action: ToolbarAction,
  textarea: HTMLTextAreaElement,
  suggestionSource?: SuggestionSource,
): void {
  switch (action) {
    case 'suggestion':
      if (suggestionSource) applySuggestionInsert(textarea, suggestionSource);
      return;
    case 'heading':
      applyLinePrefix(textarea, () => '### ');
      return;
    case 'bold':
      applyInlineWrap(textarea, '**', '**', 'bold text');
      return;
    case 'italic':
      applyInlineWrap(textarea, '_', '_', 'italic text');
      return;
    case 'code':
      applyCodeFormat(textarea);
      return;
    case 'link':
      applyLinkFormat(textarea);
      return;
    case 'quote':
      applyLinePrefix(textarea, () => '> ');
      return;
    case 'ul':
      applyLinePrefix(textarea, () => '- ');
      return;
    case 'ol':
      applyLinePrefix(textarea, (i) => `${i + 1}. `);
      return;
    case 'task':
      applyLinePrefix(textarea, () => '- [ ] ');
      return;
    case 'table':
      applyTableInsert(textarea);
      return;
  }
}

/**
 * Creates a reusable GitHub-style Markdown comment editor with Write/Preview tabs,
 * formatting toolbar, keyboard shortcuts, and raw-line suggestion insertion.
 */
export function createCommentEditor(opts: CommentEditorOptions): CommentEditorHandle {
  const root = document.createElement('div');
  root.className = 'comment-editor';
  root.addEventListener('click', (ev) => ev.stopPropagation());

  const header = document.createElement('div');
  header.className = 'comment-editor-header';

  const tabs = document.createElement('div');
  tabs.className = 'comment-editor-tabs';
  tabs.setAttribute('role', 'tablist');

  const writeTab = document.createElement('button');
  writeTab.type = 'button';
  writeTab.className = 'comment-editor-tab active';
  writeTab.setAttribute('role', 'tab');
  writeTab.setAttribute('aria-selected', 'true');
  writeTab.textContent = 'Write';

  const previewTab = document.createElement('button');
  previewTab.type = 'button';
  previewTab.className = 'comment-editor-tab';
  previewTab.setAttribute('role', 'tab');
  previewTab.setAttribute('aria-selected', 'false');
  previewTab.textContent = 'Preview';

  tabs.append(writeTab, previewTab);

  const toolbar = document.createElement('div');
  toolbar.className = 'comment-editor-toolbar';
  toolbar.setAttribute('role', 'toolbar');
  toolbar.setAttribute('aria-label', 'Markdown formatting');

  const textarea = document.createElement('textarea');
  textarea.className = 'comment-editor-textarea';
  textarea.rows = opts.rows ?? 4;
  textarea.placeholder = opts.placeholder ?? 'Write a comment...';
  textarea.value = opts.initialValue ?? '';

  const preview = document.createElement('div');
  preview.className = 'comment-editor-preview comment-markdown';
  preview.hidden = true;

  for (const item of TOOLBAR_ITEMS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'comment-editor-btn';
    btn.dataset.action = item.action;
    btn.setAttribute('aria-label', item.label);
    btn.innerHTML = item.iconHtml;

    if (item.action === 'suggestion' && !opts.suggestionSource?.enabled) {
      btn.disabled = true;
      btn.title = opts.suggestionSource?.disabledReason ?? DEFAULT_DISABLED_SUGGESTION_REASON;
    } else {
      btn.title = item.title;
      btn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        runToolbarAction(item.action, textarea, opts.suggestionSource);
      });
    }
    toolbar.append(btn);
    if (item.dividerAfter) {
      const sep = document.createElement('span');
      sep.className = 'comment-editor-sep';
      sep.setAttribute('aria-hidden', 'true');
      toolbar.append(sep);
    }
  }

  const renderPreview = () => {
    preview.innerHTML = '';
    const raw = textarea.value.trim();
    if (!raw) {
      const empty = document.createElement('p');
      empty.className = 'comment-editor-empty';
      empty.textContent = 'Nothing to preview';
      preview.append(empty);
      return;
    }
    const renderOpts = opts.commentRenderOpts ?? opts.repoKey;
    const suggestion = extractSuggestionBlock(raw);
    if (suggestion) {
      if (suggestion.prose) {
        const proseDiv = document.createElement('div');
        proseDiv.innerHTML = renderCommentMarkdown(suggestion.prose, renderOpts);
        preview.append(proseDiv);
      }
      if (opts.suggestionSource?.enabled) {
        const delPre = document.createElement('pre');
        delPre.className = 'suggestion-del';
        delPre.textContent = opts.suggestionSource.getOriginalSlice();
        preview.append(delPre);
      }
      const addPre = document.createElement('pre');
      addPre.className = 'suggestion-add';
      addPre.textContent = suggestion.suggestedText;
      preview.append(addPre);
    } else {
      preview.innerHTML = renderCommentMarkdown(raw, renderOpts);
    }
  };

  const setMode = (mode: 'write' | 'preview') => {
    const isWrite = mode === 'write';
    writeTab.classList.toggle('active', isWrite);
    writeTab.setAttribute('aria-selected', String(isWrite));
    previewTab.classList.toggle('active', !isWrite);
    previewTab.setAttribute('aria-selected', String(!isWrite));
    toolbar.hidden = !isWrite;
    textarea.hidden = !isWrite;
    preview.hidden = isWrite;
    if (!isWrite) {
      renderPreview();
    } else {
      textarea.focus();
    }
    opts.onLayoutChange?.();
  };

  writeTab.addEventListener('click', () => setMode('write'));
  previewTab.addEventListener('click', () => setMode('preview'));

  textarea.addEventListener('input', () => {
    opts.onInput?.(textarea.value);
  });

  textarea.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      ev.stopPropagation();
      opts.onCancel?.();
      return;
    }
    const mod = ev.metaKey || ev.ctrlKey;
    if (!mod) return;
    const key = ev.key.toLowerCase();
    if (key === 'enter' && opts.onSubmit) {
      ev.preventDefault();
      ev.stopPropagation();
      opts.onSubmit();
    } else if (key === 'b') {
      ev.preventDefault();
      runToolbarAction('bold', textarea);
    } else if (key === 'i') {
      ev.preventDefault();
      runToolbarAction('italic', textarea);
    } else if (key === 'k') {
      ev.preventDefault();
      runToolbarAction('link', textarea);
    } else if (key === 'e') {
      ev.preventDefault();
      runToolbarAction('code', textarea);
    }
  });

  header.append(tabs, toolbar);
  root.append(header, textarea, preview);

  return {
    element: root,
    textarea,
    getValue: () => textarea.value,
    setValue: (value: string) => {
      textarea.value = value;
      if (!preview.hidden) renderPreview();
    },
    focus: () => textarea.focus(),
  };
}
