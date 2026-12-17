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

import { Firestore } from '@google-cloud/firestore';

import {
  hashSessionId,
  randomToken,
  sealAesGcm,
  unsealAesGcm,
  type KeyRing,
  type SealedPayload,
} from './crypto.js';

export interface SessionTokens {
  readonly accessToken: string;
  readonly refreshToken: string | null;
  readonly accessTokenExpiresAt: number;
  readonly refreshTokenExpiresAt: number | null;
  readonly login: string;
  readonly avatarUrl: string;
}

export interface StoredSessionRecord {
  readonly sealed: SealedPayload;
  readonly expiresAt: number;
  readonly refreshLockUntil: number;
  readonly updatedAt: number;
}

export interface SessionStore {
  createSession(tokens: SessionTokens, ttlMs?: number): Promise<string>;
  getSession(sessionId: string): Promise<SessionTokens | null>;
  deleteSession(sessionId: string): Promise<void>;
  /**
   * Ensures the session has a fresh access token, using a short lock lease so concurrent tabs
   * never race to redeem the same single-use `ghr_` refresh token.
   */
  getValidTokens(
    sessionId: string,
    refreshFn: (refreshToken: string, previous: SessionTokens) => Promise<SessionTokens>,
    nowMs?: number,
  ): Promise<SessionTokens | null>;
}

const MAX_WAIT_POLLS = 20;
const WAIT_POLL_MS = 250;

function isPermanentRefreshError(err: unknown): boolean {
  const status = (err as { status?: number } | null)?.status;
  return status === 400 || status === 401 || status === 403;
}

const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const REFRESH_MARGIN_MS = 5 * 60 * 1000; // Refresh 5m before 8h ghu_ expiry
const LOCK_LEASE_MS = 15 * 1000;

/**
 * In-memory SessionStore adapter used for unit tests and local development without Firestore.
 */
export class MemorySessionStore implements SessionStore {
  private readonly records = new Map<string, StoredSessionRecord>();
  private readonly ring: KeyRing;

  constructor(ring: KeyRing) {
    this.ring = ring;
  }

  async createSession(tokens: SessionTokens, ttlMs = DEFAULT_SESSION_TTL_MS): Promise<string> {
    const sessionId = randomToken(32);
    const docId = hashSessionId(sessionId);
    const now = Date.now();
    this.records.set(docId, {
      sealed: sealAesGcm(JSON.stringify(tokens), this.ring, docId),
      expiresAt: now + ttlMs,
      refreshLockUntil: 0,
      updatedAt: now,
    });
    return sessionId;
  }

  private tryUnseal(sealed: StoredSessionRecord['sealed'], docId: string): SessionTokens | null {
    try {
      return JSON.parse(unsealAesGcm(sealed, this.ring, docId)) as SessionTokens;
    } catch {
      this.records.delete(docId);
      return null;
    }
  }

  async getSession(sessionId: string): Promise<SessionTokens | null> {
    const docId = hashSessionId(sessionId);
    const rec = this.records.get(docId);
    if (!rec || rec.expiresAt < Date.now()) {
      this.records.delete(docId);
      return null;
    }
    return this.tryUnseal(rec.sealed, docId);
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.records.delete(hashSessionId(sessionId));
  }

  async getValidTokens(
    sessionId: string,
    refreshFn: (refreshToken: string, previous: SessionTokens) => Promise<SessionTokens>,
    nowMs = Date.now(),
  ): Promise<SessionTokens | null> {
    const docId = hashSessionId(sessionId);
    const rec = this.records.get(docId);
    if (!rec || rec.expiresAt < nowMs) {
      this.records.delete(docId);
      return null;
    }
    const tokens = this.tryUnseal(rec.sealed, docId);
    if (!tokens) {
      return null;
    }
    if (tokens.accessTokenExpiresAt - nowMs > REFRESH_MARGIN_MS) {
      return tokens;
    }
    if (!tokens.refreshToken) {
      return null;
    }
    if (rec.refreshLockUntil > nowMs) {
      for (let i = 0; i < MAX_WAIT_POLLS; i++) {
        await new Promise((r) => setTimeout(r, WAIT_POLL_MS));
        const latest = await this.getSession(sessionId);
        if (!latest || latest.accessTokenExpiresAt - Date.now() > REFRESH_MARGIN_MS) {
          return latest;
        }
      }
      return null;
    }
    this.records.set(docId, { ...rec, refreshLockUntil: nowMs + LOCK_LEASE_MS });
    try {
      const refreshed = await refreshFn(tokens.refreshToken, tokens);
      const updatedNow = Date.now();
      this.records.set(docId, {
        sealed: sealAesGcm(JSON.stringify(refreshed), this.ring, docId),
        expiresAt: updatedNow + DEFAULT_SESSION_TTL_MS,
        refreshLockUntil: 0,
        updatedAt: updatedNow,
      });
      return refreshed;
    } catch (err) {
      if (isPermanentRefreshError(err)) {
        this.records.delete(docId);
      } else {
        this.records.set(docId, { ...rec, refreshLockUntil: 0 });
      }
      return null;
    }
  }
}

/**
 * Cloud Firestore SessionStore storing AEAD-encrypted tokens under `sessions/{sha256(sessionId)}`
 * with transaction-locked `ghr_` refresh rotation.
 */
export class FirestoreSessionStore implements SessionStore {
  private readonly db: Firestore;
  private readonly collectionName: string;
  private readonly ring: KeyRing;

  constructor(
    ring: KeyRing,
    collectionName = 'sessions',
    db?: Firestore,
    databaseId?: string,
  ) {
    this.ring = ring;
    this.collectionName = collectionName;
    this.db = db ?? new Firestore(databaseId ? { databaseId } : {});
  }

  async createSession(tokens: SessionTokens, ttlMs = DEFAULT_SESSION_TTL_MS): Promise<string> {
    const sessionId = randomToken(32);
    const docId = hashSessionId(sessionId);
    const now = Date.now();
    await this.db.collection(this.collectionName).doc(docId).set({
      sealed: sealAesGcm(JSON.stringify(tokens), this.ring, docId),
      expiresAt: now + ttlMs,
      ttlDate: new Date(now + ttlMs),
      refreshLockUntil: 0,
      updatedAt: now,
    });
    return sessionId;
  }

  async getSession(sessionId: string): Promise<SessionTokens | null> {
    const docId = hashSessionId(sessionId);
    const snap = await this.db.collection(this.collectionName).doc(docId).get();
    if (!snap.exists) {
      return null;
    }
    const rec = snap.data() as StoredSessionRecord;
    if (!rec || rec.expiresAt < Date.now()) {
      await snap.ref.delete().catch(() => {});
      return null;
    }
    try {
      return JSON.parse(unsealAesGcm(rec.sealed, this.ring, docId)) as SessionTokens;
    } catch {
      await snap.ref.delete().catch(() => {});
      return null;
    }
  }

  async deleteSession(sessionId: string): Promise<void> {
    const docId = hashSessionId(sessionId);
    await this.db.collection(this.collectionName).doc(docId).delete().catch(() => {});
  }

  async getValidTokens(
    sessionId: string,
    refreshFn: (refreshToken: string, previous: SessionTokens) => Promise<SessionTokens>,
    nowMs = Date.now(),
  ): Promise<SessionTokens | null> {
    const current = await this.getSession(sessionId);
    if (!current) {
      return null;
    }
    if (current.accessTokenExpiresAt - nowMs > REFRESH_MARGIN_MS) {
      return current;
    }

    const docId = hashSessionId(sessionId);
    const ref = this.db.collection(this.collectionName).doc(docId);

    const outcome = await this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        return { action: 'missing' as const };
      }
      const rec = snap.data() as StoredSessionRecord;
      if (rec.expiresAt < nowMs) {
        tx.delete(ref);
        return { action: 'missing' as const };
      }
      let tokens: SessionTokens;
      try {
        tokens = JSON.parse(unsealAesGcm(rec.sealed, this.ring, docId)) as SessionTokens;
      } catch {
        tx.delete(ref);
        return { action: 'missing' as const };
      }
      if (tokens.accessTokenExpiresAt - nowMs > REFRESH_MARGIN_MS) {
        return { action: 'valid' as const, tokens };
      }
      if (!tokens.refreshToken) {
        return { action: 'missing' as const };
      }
      if (rec.refreshLockUntil > nowMs) {
        return { action: 'wait' as const };
      }
      tx.update(ref, { refreshLockUntil: nowMs + LOCK_LEASE_MS });
      return { action: 'refresh' as const, refreshToken: tokens.refreshToken, previous: tokens };
    });

    if (outcome.action === 'missing') {
      return null;
    }
    if (outcome.action === 'valid') {
      return outcome.tokens;
    }
    if (outcome.action === 'wait') {
      for (let i = 0; i < MAX_WAIT_POLLS; i++) {
        await new Promise((r) => setTimeout(r, WAIT_POLL_MS));
        const latest = await this.getSession(sessionId);
        if (!latest || latest.accessTokenExpiresAt - Date.now() > REFRESH_MARGIN_MS) {
          return latest;
        }
      }
      return null;
    }

    try {
      const refreshed = await refreshFn(outcome.refreshToken, outcome.previous);
      const updatedNow = Date.now();
      await ref.set({
        sealed: sealAesGcm(JSON.stringify(refreshed), this.ring, docId),
        expiresAt: updatedNow + DEFAULT_SESSION_TTL_MS,
        ttlDate: new Date(updatedNow + DEFAULT_SESSION_TTL_MS),
        refreshLockUntil: 0,
        updatedAt: updatedNow,
      });
      return refreshed;
    } catch (err) {
      if (isPermanentRefreshError(err)) {
        await ref.delete().catch(() => {});
      } else {
        await ref.update({ refreshLockUntil: 0 }).catch(() => {});
      }
      return null;
    }
  }
}
