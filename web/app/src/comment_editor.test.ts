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

import { describe, expect, it, vi } from 'vitest';

import { createCommentEditor, longestBacktickRun } from './comment_editor.js';

function clickAction(root: HTMLElement, action: string): void {
  const btn = root.querySelector<HTMLButtonElement>(`button[data-action="${action}"]`);
  expect(btn).not.toBeNull();
  btn!.click();
}

describe('comment_editor', () => {
  it('computes longestBacktickRun accurately', () => {
    expect(longestBacktickRun('plain text')).toBe(0);
    expect(longestBacktickRun('inline `code` here')).toBe(1);
    expect(longestBacktickRun('```ts\nconst x = 1;\n```')).toBe(3);
  });

  it('applies inline wrappers, multi-line code fences, line prefixes, and table inserts', () => {
    const editor = createCommentEditor({
      initialValue: 'hello world',
      repoKey: 'a2ui-project/rfc',
    });
    document.body.append(editor.element);

    editor.textarea.setSelectionRange(0, 5);
    clickAction(editor.element, 'bold');
    expect(editor.getValue()).toBe('**hello** world');

    editor.setValue('hello');
    editor.textarea.setSelectionRange(0, 5);
    clickAction(editor.element, 'italic');
    expect(editor.getValue()).toBe('_hello_');

    editor.setValue('a\nb');
    editor.textarea.setSelectionRange(0, 3);
    clickAction(editor.element, 'code');
    expect(editor.getValue()).toBe('```\na\nb\n```\n');

    editor.setValue('docs');
    editor.textarea.setSelectionRange(0, 4);
    clickAction(editor.element, 'link');
    expect(editor.getValue()).toBe('[docs](url)');

    editor.setValue('line one\nline two');
    editor.textarea.setSelectionRange(0, 17);
    clickAction(editor.element, 'ol');
    expect(editor.getValue()).toBe('1. line one\n2. line two');

    editor.setValue('item');
    editor.textarea.setSelectionRange(0, 4);
    clickAction(editor.element, 'task');
    expect(editor.getValue()).toBe('- [ ] item');

    editor.setValue('quote me');
    editor.textarea.setSelectionRange(0, 8);
    clickAction(editor.element, 'quote');
    expect(editor.getValue()).toBe('> quote me');

    editor.setValue('bullet');
    editor.textarea.setSelectionRange(0, 6);
    clickAction(editor.element, 'ul');
    expect(editor.getValue()).toBe('- bullet');

    editor.setValue('Title');
    editor.textarea.setSelectionRange(0, 5);
    clickAction(editor.element, 'heading');
    expect(editor.getValue()).toBe('### Title');

    // Cursor at offset 0 on a leading newline must not invert start/end
    editor.setValue('\nsecond line');
    editor.textarea.setSelectionRange(0, 0);
    clickAction(editor.element, 'ul');
    expect(editor.getValue()).toBe('- \nsecond line');

    editor.setValue('');
    editor.textarea.setSelectionRange(0, 0);
    clickAction(editor.element, 'table');
    expect(editor.getValue()).toContain('| Col 1 | Col 2 |');
    editor.element.remove();
  });

  it('inserts raw head lines into ```suggestion, pre-selects selectedExact, and uses 4-backtick fences for nested code', () => {
    const editor = createCommentEditor({
      initialValue: 'Better wording:',
      repoKey: 'a2ui-project/rfc',
      suggestionSource: {
        enabled: true,
        getOriginalSlice: () => 'The **new** approach uses SSE.',
        selectedExact: 'approach',
      },
    });
    editor.textarea.setSelectionRange(editor.getValue().length, editor.getValue().length);
    clickAction(editor.element, 'suggestion');

    expect(editor.getValue()).toBe(
      'Better wording:\n```suggestion\nThe **new** approach uses SSE.\n```\n',
    );
    const sel = editor.getValue().slice(editor.textarea.selectionStart, editor.textarea.selectionEnd);
    expect(sel).toBe('approach');

    const codeEditor = createCommentEditor({
      initialValue: '',
      repoKey: 'a2ui-project/rfc',
      suggestionSource: {
        enabled: true,
        getOriginalSlice: () => '```ts\nconst x = 1;\n```',
      },
    });
    clickAction(codeEditor.element, 'suggestion');
    expect(codeEditor.getValue()).toBe('````suggestion\n```ts\nconst x = 1;\n```\n````\n');
  });

  it('disables Insert Suggestion with contextual tooltip when disabled', () => {
    const editor = createCommentEditor({
      repoKey: 'a2ui-project/rfc',
      suggestionSource: {
        enabled: false,
        disabledReason: 'Suggestions are disabled on outdated threads',
        getOriginalSlice: () => '',
      },
    });
    const btn = editor.element.querySelector<HTMLButtonElement>('button[data-action="suggestion"]')!;
    expect(btn.disabled).toBe(true);
    expect(btn.title).toBe('Suggestions are disabled on outdated threads');
  });

  it('supports keyboard shortcuts and switches Write/Preview tabs with suggestion diff and GFM tables', () => {
    const onSubmit = vi.fn();
    const onCancel = vi.fn();
    const onLayoutChange = vi.fn();
    const editor = createCommentEditor({
      initialValue: 'Check this:\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n- [x] Done\n\n```suggestion\nNew text\n```',
      repoKey: 'a2ui-project/rfc',
      suggestionSource: {
        enabled: true,
        getOriginalSlice: () => 'Old text',
      },
      onSubmit,
      onCancel,
      onLayoutChange,
    });

    editor.textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
    expect(onSubmit).toHaveBeenCalledTimes(1);

    editor.textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(onCancel).toHaveBeenCalledTimes(1);

    const tabs = editor.element.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    tabs[1]!.click(); // Preview
    expect(onLayoutChange).toHaveBeenCalledTimes(1);
    const preview = editor.element.querySelector<HTMLElement>('.comment-editor-preview')!;
    expect(preview.hidden).toBe(false);
    expect(preview.innerHTML).toContain('<table>');
    expect(preview.innerHTML).toContain('type="checkbox"');
    expect(preview.querySelector('.suggestion-del')?.textContent).toBe('Old text');
    expect(preview.querySelector('.suggestion-add')?.textContent).toBe('New text');
  });

  it('renders comment link chips and hover previews in the Preview tab when commentRenderOpts is passed', () => {
    const editor = createCommentEditor({
      initialValue: 'See https://rfc.example.com/a2ui-project/rfc/pr/10#discussion_r99',
      repoKey: 'a2ui-project/rfc',
      commentRenderOpts: {
        repoKey: 'a2ui-project/rfc',
        currentPrNumber: 10,
        allowedRepoKeys: new Set(['a2ui-project/rfc']),
        reviewerOrigin: 'https://rfc.example.com',
        defaultRepoKey: 'a2ui-project/rfc',
        commentPreviews: new Map([
          [
            'discussion_r99',
            {
              authorLogin: 'alice',
              snippet: 'Should we make this optional…',
              fullPreview: 'Should we make this optional for v1?',
              isResolved: false,
            },
          ],
        ]),
      },
    });

    const tabs = editor.element.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    tabs[1]!.click();
    const preview = editor.element.querySelector<HTMLElement>('.comment-editor-preview')!;
    const chip = preview.querySelector<HTMLAnchorElement>('.rfc-comment-chip');
    expect(chip).not.toBeNull();
    expect(chip!.textContent).toContain('@alice');
    expect(chip!.dataset.commentPreview).toBe('@alice: Should we make this optional for v1?');
  });
});
