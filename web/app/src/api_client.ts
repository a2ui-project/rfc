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
  AnchorSelectorV1,
  ApiErrorCode,
  ArchivedDiscussionV1,
  CompanionDocSummary,
  DiffSide,
  OpenRfcSummary,
  PrEventNotice,
  PublicRepoInfo,
  ReviewCandidate,
  RfcIndexEntry,
  RfcPrDetail,
  ViewerInfo,
} from '../../shared/types.js';

export interface EventSourceLike {
  addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void;
  removeEventListener(type: string, listener: (event: MessageEvent<string>) => void): void;
  close(): void;
}

export type EventSourceFactory = (url: string) => EventSourceLike;

export class ApiError extends Error {
  readonly status: number;
  readonly rateLimitReset: string | null;
  readonly code: ApiErrorCode | null;

  constructor(
    message: string,
    status: number,
    rateLimitReset: string | null = null,
    code: ApiErrorCode | null = null,
  ) {
    super(message);
    this.status = status;
    this.rateLimitReset = rateLimitReset;
    this.code = code;
  }
}

export class RfcApiClient {
  private readonly fetchFn: typeof fetch;
  private readonly eventSourceFactory?: EventSourceFactory;

  constructor(
    fetchFn: typeof fetch = fetch.bind(globalThis),
    eventSourceFactory?: EventSourceFactory,
  ) {
    this.fetchFn = fetchFn;
    this.eventSourceFactory = eventSourceFactory;
  }

  private async requestJson<T>(url: string, init?: RequestInit): Promise<T> {
    const resp = await this.fetchFn(url, {
      credentials: 'same-origin',
      ...init,
    });
    if (!resp.ok) {
      let msg = `HTTP ${resp.status}`;
      let rateLimitReset: string | null = null;
      let code: ApiErrorCode | null = null;
      try {
        const body = (await resp.json()) as {
          error?: string;
          rateLimitReset?: string;
          code?: ApiErrorCode;
        };
        if (body.error) msg = body.error;
        if (body.rateLimitReset) rateLimitReset = body.rateLimitReset;
        if (body.code) code = body.code;
      } catch {
        // ignore
      }
      throw new ApiError(msg, resp.status, rateLimitReset, code);
    }
    return (await resp.json()) as T;
  }

  getRepos(): Promise<{ repos: PublicRepoInfo[]; defaultRepo: string }> {
    return this.requestJson('/api/repos');
  }

  getMe(repoKey?: string): Promise<ViewerInfo> {
    const q = repoKey ? `?repo=${encodeURIComponent(repoKey)}` : '';
    return this.requestJson(`/api/me${q}`);
  }

  listOpenRfcs(repoKey: string): Promise<{ prs: OpenRfcSummary[] }> {
    return this.requestJson(`/api/op/listOpenRfcs?repo=${encodeURIComponent(repoKey)}`);
  }

  listMergedRfcs(repoKey: string): Promise<{ rfcs: RfcIndexEntry[] }> {
    return this.requestJson(`/api/op/listMergedRfcs?repo=${encodeURIComponent(repoKey)}`);
  }

  getRepoIntro(repoKey: string): Promise<{ markdown: string | null }> {
    return this.requestJson(`/api/op/getRepoIntro?repo=${encodeURIComponent(repoKey)}`);
  }

  getRfcPr(repoKey: string, prNumber: number): Promise<RfcPrDetail> {
    return this.requestJson(
      `/api/op/getRfcPr?repo=${encodeURIComponent(repoKey)}&number=${prNumber}`,
    );
  }

  getMergedRfc(
    repoKey: string,
    rfcPath: string,
  ): Promise<{
    path: string;
    markdown: string;
    archive: ArchivedDiscussionV1 | null;
    companions?: readonly CompanionDocSummary[];
  }> {
    return this.requestJson(
      `/api/op/getMergedRfc?repo=${encodeURIComponent(repoKey)}&path=${encodeURIComponent(rfcPath)}`,
    );
  }

  listReviewCandidates(repoKey: string): Promise<{ candidates: ReviewCandidate[] }> {
    return this.requestJson(`/api/op/listReviewCandidates?repo=${encodeURIComponent(repoKey)}`);
  }

  createInlineThread(input: {
    repo: string;
    pullRequestId: string;
    commitOID: string;
    path: string;
    startLine: number;
    endLine: number;
    side?: DiffSide;
    bodyMarkdown: string;
    anchor: AnchorSelectorV1;
  }): Promise<unknown> {
    return this.requestJson('/api/op/createInlineThread', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  createAnchoredComment(input: {
    repo: string;
    pullRequestId: string;
    path: string;
    line: number;
    bodyMarkdown: string;
    anchor: AnchorSelectorV1;
  }): Promise<unknown> {
    return this.requestJson('/api/op/createAnchoredComment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  replyToThread(repo: string, threadId: string, bodyMarkdown: string): Promise<unknown> {
    return this.requestJson('/api/op/replyToThread', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo, threadId, bodyMarkdown }),
    });
  }

  editComment(input: {
    repo: string;
    source: 'review_thread' | 'issue_comment';
    commentId: string;
    bodyMarkdown: string;
    anchor?: AnchorSelectorV1 | null;
  }): Promise<unknown> {
    return this.requestJson('/api/op/editComment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  deleteComment(input: {
    repo: string;
    source: 'review_thread' | 'issue_comment';
    commentId: string;
  }): Promise<unknown> {
    return this.requestJson('/api/op/deleteComment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  resolveThread(repo: string, threadId: string, resolved: boolean): Promise<unknown> {
    return this.requestJson('/api/op/resolveThread', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo, threadId, resolved }),
    });
  }

  submitReview(input: {
    repo: string;
    pullRequestId: string;
    event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';
    body?: string;
  }): Promise<unknown> {
    return this.requestJson('/api/op/submitReview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  requestReviews(input: {
    repo: string;
    pullRequestId: string;
    userIds?: string[];
    teamIds?: string[];
    logins?: string[];
  }): Promise<unknown> {
    return this.requestJson('/api/op/requestReviews', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  markReadyForReview(repo: string, pullRequestId: string): Promise<unknown> {
    return this.requestJson('/api/op/markReadyForReview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo, pullRequestId }),
    });
  }

  applySuggestion(input: {
    repo: string;
    branchName: string;
    expectedHeadOid: string;
    path: string;
    startLine: number;
    endLine: number;
    expectedOriginalSlice: string;
    replacementSlice: string;
    threadId: string;
    suggester: { login: string; name?: string | null; email?: string | null; databaseId?: number | null };
  }): Promise<{ commitOid: string; commitUrl: string }> {
    return this.requestJson('/api/op/applySuggestion', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  logout(): Promise<{ ok: boolean }> {
    return this.requestJson('/auth/logout', { method: 'POST' });
  }

  subscribePrEvents(
    repoKey: string,
    prNumber: number,
    onUpdate: (notice: PrEventNotice) => void,
  ): () => void {
    const factory =
      this.eventSourceFactory ??
      (typeof EventSource !== 'undefined'
        ? (url: string) => new EventSource(url) as unknown as EventSourceLike
        : null);
    if (!factory) {
      return () => {};
    }
    const url = `/api/events?repo=${encodeURIComponent(repoKey)}&pr=${prNumber}`;
    const source = factory(url);
    const handler = (event: MessageEvent<string>) => {
      try {
        const parsed = JSON.parse(event.data) as PrEventNotice;
        if (parsed && typeof parsed.prNumber === 'number') {
          onUpdate(parsed);
        }
      } catch {
        // Ignore malformed SSE payloads.
      }
    };
    source.addEventListener('pr-updated', handler);
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      source.removeEventListener('pr-updated', handler);
      source.close();
    };
  }
}

const DRAFT_PREFIX = 'a2ui_rfc_draft:';

export function saveDraft(key: string, value: string): void {
  try {
    if (!value.trim()) {
      localStorage.removeItem(`${DRAFT_PREFIX}${key}`);
    } else {
      localStorage.setItem(`${DRAFT_PREFIX}${key}`, value);
    }
  } catch {
    // Ignore storage quota errors.
  }
}

export function loadDraft(key: string): string {
  try {
    return localStorage.getItem(`${DRAFT_PREFIX}${key}`) ?? '';
  } catch {
    return '';
  }
}
