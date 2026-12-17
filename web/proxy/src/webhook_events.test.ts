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

import crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import type { PrEventNotice } from '../../shared/types.js';
import {
  FirestorePrEventBus,
  MemoryPrEventBus,
  formatFirestoreEventDocId,
  type FirestoreEventDbLike,
  type FirestoreEventDocRef,
  type FirestoreEventDocSnapshot,
} from './event_bus.js';
import { parseGitHubWebhookEvent, verifyGitHubWebhookSignature } from './webhook.js';

function sign(body: string, secret: string): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(Buffer.from(body, 'utf8')).digest('hex')}`;
}

describe('verifyGitHubWebhookSignature', () => {
  it('accepts a valid sha256 signature and rejects invalid or missing ones', () => {
    const secret = 'super-secret-key';
    const raw = Buffer.from('{"action":"created"}', 'utf8');
    const validSig = sign('{"action":"created"}', secret);

    expect(verifyGitHubWebhookSignature(raw, validSig, secret)).toBe(true);
    expect(verifyGitHubWebhookSignature(raw, validSig.toUpperCase().replace('SHA256=', 'sha256='), secret)).toBe(true);
    expect(verifyGitHubWebhookSignature(raw, undefined, secret)).toBe(false);
    expect(verifyGitHubWebhookSignature(raw, 'sha1=deadbeef', secret)).toBe(false);
    expect(verifyGitHubWebhookSignature(raw, 'sha256=nothex', secret)).toBe(false);
    expect(verifyGitHubWebhookSignature(raw, sign('{"action":"edited"}', secret), secret)).toBe(false);
    expect(verifyGitHubWebhookSignature(raw, validSig, '')).toBe(false);
  });
});

describe('parseGitHubWebhookEvent', () => {
  const repo = { full_name: 'a2ui-project/rfc' };

  it('recognizes ping events', () => {
    expect(parseGitHubWebhookEvent('ping', { zen: 'Keep it logically awesome.' })).toBe('ping');
  });

  it('parses pull_request_review_comment, pull_request_review, and pull_request_review_thread', () => {
    const commentNotice = parseGitHubWebhookEvent(
      'pull_request_review_comment',
      { action: 'created', repository: repo, pull_request: { number: 10 } },
      1234,
    );
    expect(commentNotice).toMatchObject({
      repo: 'a2ui-project/rfc',
      prNumber: 10,
      kind: 'comment',
      action: 'created',
      updatedAt: 1234,
    });

    const reviewNotice = parseGitHubWebhookEvent(
      'pull_request_review',
      { action: 'submitted', repository: repo, pull_request: { number: 10 } },
      1235,
    );
    expect(reviewNotice).toMatchObject({ kind: 'review', action: 'submitted', prNumber: 10 });

    const threadNotice = parseGitHubWebhookEvent(
      'pull_request_review_thread',
      { action: 'resolved', repository: repo, pull_request: { number: 10 } },
      1236,
    );
    expect(threadNotice).toMatchObject({ kind: 'thread', action: 'resolved', prNumber: 10 });
  });

  it('accepts issue_comment only for pull requests and ignores plain issues', () => {
    expect(
      parseGitHubWebhookEvent('issue_comment', {
        action: 'created',
        repository: repo,
        issue: { number: 5 },
      }),
    ).toBeNull();

    const prComment = parseGitHubWebhookEvent('issue_comment', {
      action: 'created',
      repository: repo,
      issue: { number: 10, pull_request: { url: 'https://api.github.com/repos/a2ui-project/rfc/pulls/10' } },
    });
    expect(prComment).toMatchObject({ kind: 'comment', prNumber: 10, action: 'created' });
  });

  it('filters pull_request actions to relevant review lifecycle events', () => {
    expect(
      parseGitHubWebhookEvent('pull_request', {
        action: 'synchronize',
        repository: repo,
        pull_request: { number: 10 },
      }),
    ).toMatchObject({ kind: 'pr', action: 'synchronize', prNumber: 10 });

    expect(
      parseGitHubWebhookEvent('pull_request', {
        action: 'labeled',
        repository: repo,
        pull_request: { number: 10 },
      }),
    ).toBeNull();
  });
});

describe('MemoryPrEventBus', () => {
  it('delivers notices case-insensitively and cleans up on unsubscribe', async () => {
    const bus = new MemoryPrEventBus();
    const received: PrEventNotice[] = [];
    const unsub = bus.subscribe('a2ui-project/rfc', 10, (n) => received.push(n));

    await bus.publish({
      repo: 'A2UI-Project/RFC',
      prNumber: 10,
      kind: 'comment',
      action: 'created',
      updatedAt: 100,
      nonce: 'n1',
    });
    expect(received).toHaveLength(1);
    expect(bus.subscriberCount('a2ui-project/rfc', 10)).toBe(1);

    unsub();
    expect(bus.subscriberCount('a2ui-project/rfc', 10)).toBe(0);

    await bus.publish({
      repo: 'a2ui-project/rfc',
      prNumber: 10,
      kind: 'comment',
      action: 'edited',
      updatedAt: 200,
      nonce: 'n2',
    });
    expect(received).toHaveLength(1);
  });
});

describe('FirestorePrEventBus', () => {
  function createFakeDb() {
    const writes: Array<{ docId: string; data: Record<string, unknown> }> = [];
    const activeSnapshots: Array<{
      docId: string;
      onNext: (snap: FirestoreEventDocSnapshot) => void;
      onError?: (err: Error) => void;
      unsubscribed: boolean;
    }> = [];

    const db: FirestoreEventDbLike = {
      collection: () => ({
        doc: (docId: string): FirestoreEventDocRef => ({
          set: async (data) => {
            writes.push({ docId, data });
          },
          onSnapshot: (onNext, onError) => {
            const entry = { docId, onNext, onError, unsubscribed: false };
            activeSnapshots.push(entry);
            return () => {
              entry.unsubscribed = true;
            };
          },
        }),
      }),
    };

    return { db, writes, activeSnapshots };
  }

  it('shares one onSnapshot listener, skips initial snapshot and TTL deletion, and deduplicates by nonce', async () => {
    const { db, writes, activeSnapshots } = createFakeDb();
    const bus = new FirestorePrEventBus({ db, ttlMs: 1000 });

    await bus.publish({
      repo: 'a2ui-project/rfc',
      prNumber: 10,
      kind: 'comment',
      action: 'created',
      updatedAt: 500,
      nonce: 'nonce-1',
    });
    expect(writes).toHaveLength(1);
    expect(writes[0]?.docId).toBe(formatFirestoreEventDocId('a2ui-project/rfc', 10));
    expect(writes[0]?.data.ttlDate).toBeInstanceOf(Date);

    const a: PrEventNotice[] = [];
    const b: PrEventNotice[] = [];
    const unsubA = bus.subscribe('a2ui-project/rfc', 10, (n) => a.push(n));
    const unsubB = bus.subscribe('a2ui-project/rfc', 10, (n) => b.push(n));
    expect(activeSnapshots).toHaveLength(1);

    const listener = activeSnapshots[0]!;
    // Initial snapshot should be ignored (not delivered to subscribers).
    listener.onNext({
      exists: true,
      data: () => ({
        repo: 'a2ui-project/rfc',
        prNumber: 10,
        kind: 'comment',
        action: 'created',
        updatedAt: 500,
        nonce: 'nonce-initial',
      }),
    });
    expect(a).toHaveLength(0);
    expect(b).toHaveLength(0);

    // TTL deletion (!exists) should be ignored.
    listener.onNext({ exists: false, data: () => undefined });
    expect(a).toHaveLength(0);

    // Real update delivers to both subscribers.
    listener.onNext({
      exists: true,
      data: () => ({
        repo: 'a2ui-project/rfc',
        prNumber: 10,
        kind: 'review',
        action: 'submitted',
        updatedAt: 600,
        nonce: 'nonce-2',
      }),
    });
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(a[0]?.kind).toBe('review');

    // Duplicate nonce is suppressed.
    listener.onNext({
      exists: true,
      data: () => ({
        repo: 'a2ui-project/rfc',
        prNumber: 10,
        kind: 'review',
        action: 'submitted',
        updatedAt: 600,
        nonce: 'nonce-2',
      }),
    });
    expect(a).toHaveLength(1);

    // Unsubscribing only one keeps the shared snapshot alive; unsubscribing the last tears it down.
    unsubA();
    expect(listener.unsubscribed).toBe(false);
    unsubB();
    expect(listener.unsubscribed).toBe(true);
  });

  it('evicts and reconnects the shared listener after an onError callback', async () => {
    vi.useFakeTimers();
    try {
      const { db, activeSnapshots } = createFakeDb();
      const errors: string[] = [];
      const bus = new FirestorePrEventBus({
        db,
        baseRetryDelayMs: 50,
        onListenerError: (err) => errors.push(err.message),
      });

      const received: PrEventNotice[] = [];
      const unsub = bus.subscribe('a2ui-project/rfc', 10, (n) => received.push(n));
      expect(activeSnapshots).toHaveLength(1);

      activeSnapshots[0]!.onError?.(new Error('transient stream drop'));
      expect(errors).toEqual(['transient stream drop']);
      expect(activeSnapshots[0]!.unsubscribed).toBe(true);

      await vi.advanceTimersByTimeAsync(60);
      expect(activeSnapshots).toHaveLength(2);

      // New listener skips its initial snapshot, then delivers subsequent updates.
      activeSnapshots[1]!.onNext({ exists: false, data: () => undefined });
      activeSnapshots[1]!.onNext({
        exists: true,
        data: () => ({
          repo: 'a2ui-project/rfc',
          prNumber: 10,
          kind: 'comment',
          action: 'created',
          updatedAt: 700,
          nonce: 'nonce-after-reconnect',
        }),
      });
      expect(received).toHaveLength(1);
      expect(received[0]?.nonce).toBe('nonce-after-reconnect');
      unsub();
    } finally {
      vi.useRealTimers();
    }
  });
});
