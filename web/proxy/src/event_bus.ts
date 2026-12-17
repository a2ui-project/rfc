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
import { Firestore } from '@google-cloud/firestore';

import type { PrEventKind, PrEventNotice } from '../../shared/types.js';

export type PrEventListener = (notice: PrEventNotice) => void;

export interface PrEventBus {
  publish(notice: PrEventNotice): Promise<void>;
  subscribe(repoKey: string, prNumber: number, onEvent: PrEventListener): () => void;
}

const DEFAULT_EVENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const BASE_RETRY_DELAY_MS = 1000;
const MAX_RETRY_DELAY_MS = 30_000;

function busKey(repoKey: string, prNumber: number): string {
  return `${repoKey.toLowerCase()}#${prNumber}`;
}

export function formatFirestoreEventDocId(repoKey: string, prNumber: number): string {
  const sanitized = repoKey.toLowerCase().replace(/[^a-z0-9._-]+/g, '_');
  return `${sanitized}__${prNumber}`;
}

function parseEventKind(raw: unknown): PrEventKind {
  if (raw === 'comment' || raw === 'review' || raw === 'thread' || raw === 'pr') {
    return raw;
  }
  return 'pr';
}

/**
 * Process-local event bus used in unit tests and local development without Firestore.
 */
export class MemoryPrEventBus implements PrEventBus {
  private readonly channels = new Map<string, Set<PrEventListener>>();

  async publish(notice: PrEventNotice): Promise<void> {
    const key = busKey(notice.repo, notice.prNumber);
    const listeners = this.channels.get(key);
    if (!listeners || listeners.size === 0) return;
    for (const listener of [...listeners]) {
      try {
        listener(notice);
      } catch {
        // Isolate listener failures so one bad subscriber cannot block others.
      }
    }
  }

  subscribe(repoKey: string, prNumber: number, onEvent: PrEventListener): () => void {
    const key = busKey(repoKey, prNumber);
    let listeners = this.channels.get(key);
    if (!listeners) {
      listeners = new Set();
      this.channels.set(key, listeners);
    }
    listeners.add(onEvent);

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = this.channels.get(key);
      if (!current) return;
      current.delete(onEvent);
      if (current.size === 0) {
        this.channels.delete(key);
      }
    };
  }

  /** Returns the current count of active subscribers for diagnostics and tests. */
  subscriberCount(repoKey?: string, prNumber?: number): number {
    if (repoKey !== undefined && prNumber !== undefined) {
      return this.channels.get(busKey(repoKey, prNumber))?.size ?? 0;
    }
    let total = 0;
    for (const set of this.channels.values()) {
      total += set.size;
    }
    return total;
  }
}

export interface FirestoreEventDocSnapshot {
  readonly exists: boolean;
  data(): Record<string, unknown> | undefined;
}

export interface FirestoreEventDocRef {
  set(data: Record<string, unknown>): Promise<unknown>;
  onSnapshot(
    onNext: (snapshot: FirestoreEventDocSnapshot) => void,
    onError?: (error: Error) => void,
  ): () => void;
}

export interface FirestoreEventCollectionLike {
  doc(id: string): FirestoreEventDocRef;
}

export interface FirestoreEventDbLike {
  collection(name: string): FirestoreEventCollectionLike;
}

interface SharedFirestoreChannel {
  readonly docId: string;
  readonly repoKey: string;
  readonly prNumber: number;
  readonly listeners: Set<PrEventListener>;
  unsubscribe: (() => void) | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  retryAttempt: number;
  lastNonce: string | null;
}

export interface FirestorePrEventBusOptions {
  readonly collectionName?: string;
  readonly db?: FirestoreEventDbLike;
  readonly databaseId?: string;
  readonly ttlMs?: number;
  readonly baseRetryDelayMs?: number;
  readonly maxRetryDelayMs?: number;
  readonly onListenerError?: (err: Error, docId: string) => void;
}

/**
 * Cross-instance PR event bus backed by Firestore `onSnapshot` listeners.
 * Shares one Firestore document listener per `(repoKey, prNumber)` across all
 * local SSE clients on the same Cloud Run instance.
 */
export class FirestorePrEventBus implements PrEventBus {
  private readonly db: FirestoreEventDbLike;
  private readonly collectionName: string;
  private readonly ttlMs: number;
  private readonly baseRetryDelayMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly onListenerError: (err: Error, docId: string) => void;
  private readonly channels = new Map<string, SharedFirestoreChannel>();

  constructor(options: FirestorePrEventBusOptions = {}) {
    this.db =
      options.db ??
      (options.databaseId
        ? (new Firestore({ databaseId: options.databaseId }) as unknown as FirestoreEventDbLike)
        : (new Firestore() as unknown as FirestoreEventDbLike));
    this.collectionName = options.collectionName ?? 'pr_events';
    this.ttlMs = options.ttlMs ?? DEFAULT_EVENT_TTL_MS;
    this.baseRetryDelayMs = options.baseRetryDelayMs ?? BASE_RETRY_DELAY_MS;
    this.maxRetryDelayMs = options.maxRetryDelayMs ?? MAX_RETRY_DELAY_MS;
    this.onListenerError =
      options.onListenerError ??
      ((err, docId) => {
        console.warn(`FirestorePrEventBus listener error for ${docId}: ${err.message}`);
      });
  }

  async publish(notice: PrEventNotice): Promise<void> {
    const docId = formatFirestoreEventDocId(notice.repo, notice.prNumber);
    const now = Date.now();
    const nonce = notice.nonce || crypto.randomUUID();
    await this.db
      .collection(this.collectionName)
      .doc(docId)
      .set({
        repo: notice.repo,
        prNumber: notice.prNumber,
        kind: notice.kind,
        action: notice.action,
        updatedAt: notice.updatedAt || now,
        nonce,
        ttlDate: new Date(now + this.ttlMs),
      });
  }

  subscribe(repoKey: string, prNumber: number, onEvent: PrEventListener): () => void {
    const key = busKey(repoKey, prNumber);
    let channel = this.channels.get(key);
    if (!channel) {
      channel = {
        docId: formatFirestoreEventDocId(repoKey, prNumber),
        repoKey,
        prNumber,
        listeners: new Set(),
        unsubscribe: null,
        retryTimer: null,
        retryAttempt: 0,
        lastNonce: null,
      };
      this.channels.set(key, channel);
      this.attachSnapshotListener(key, channel);
    }
    channel.listeners.add(onEvent);

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = this.channels.get(key);
      if (!current) return;
      current.listeners.delete(onEvent);
      if (current.listeners.size === 0) {
        this.teardownChannel(key, current);
      }
    };
  }

  private attachSnapshotListener(key: string, channel: SharedFirestoreChannel): void {
    const docRef = this.db.collection(this.collectionName).doc(channel.docId);
    let isInitialSnapshot = true;

    const unsubscribe = docRef.onSnapshot(
      (snap) => {
        if (this.channels.get(key) !== channel) return;
        channel.retryAttempt = 0;

        if (isInitialSnapshot) {
          isInitialSnapshot = false;
          if (snap.exists) {
            const data = snap.data();
            if (typeof data?.nonce === 'string') {
              channel.lastNonce = data.nonce;
            }
          }
          return;
        }

        // Ignore TTL or manual deletions.
        if (!snap.exists) return;
        const data = snap.data();
        if (!data) return;

        const nonce = typeof data.nonce === 'string' ? data.nonce : '';
        if (nonce && nonce === channel.lastNonce) return;
        if (nonce) {
          channel.lastNonce = nonce;
        }

        const notice: PrEventNotice = {
          repo: typeof data.repo === 'string' ? data.repo : channel.repoKey,
          prNumber: typeof data.prNumber === 'number' ? data.prNumber : channel.prNumber,
          kind: parseEventKind(data.kind),
          action: typeof data.action === 'string' ? data.action : 'updated',
          updatedAt: typeof data.updatedAt === 'number' ? data.updatedAt : Date.now(),
          nonce: nonce || crypto.randomUUID(),
        };

        for (const listener of [...channel.listeners]) {
          try {
            listener(notice);
          } catch {
            // Isolate listener failures.
          }
        }
      },
      (err) => {
        if (this.channels.get(key) !== channel) return;
        this.onListenerError(err, channel.docId);
        // Evict the failed listener and reconnect with exponential backoff if subscribers remain.
        if (channel.unsubscribe) {
          try {
            channel.unsubscribe();
          } catch {
            // ignore
          }
          channel.unsubscribe = null;
        }
        if (channel.listeners.size === 0) {
          this.channels.delete(key);
          return;
        }
        const delay = Math.min(
          this.maxRetryDelayMs,
          this.baseRetryDelayMs * Math.pow(2, channel.retryAttempt),
        );
        channel.retryAttempt += 1;
        channel.retryTimer = setTimeout(() => {
          channel.retryTimer = null;
          if (this.channels.get(key) === channel && channel.listeners.size > 0) {
            this.attachSnapshotListener(key, channel);
          }
        }, delay);
        channel.retryTimer.unref?.();
      },
    );

    channel.unsubscribe = unsubscribe;
  }

  private teardownChannel(key: string, channel: SharedFirestoreChannel): void {
    if (channel.retryTimer) {
      clearTimeout(channel.retryTimer);
      channel.retryTimer = null;
    }
    if (channel.unsubscribe) {
      try {
        channel.unsubscribe();
      } catch {
        // ignore
      }
      channel.unsubscribe = null;
    }
    this.channels.delete(key);
  }
}
