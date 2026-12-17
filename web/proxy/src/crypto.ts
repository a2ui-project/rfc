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

export interface SealedPayload {
  readonly kid: string;
  readonly iv: string;
  readonly tag: string;
  readonly ct: string;
}

export interface KeyRing {
  readonly activeKid: string;
  readonly keys: ReadonlyMap<string, Buffer>;
}

/**
 * Builds a 256-bit key ring from a base64 or hex 32-byte key (or `kid1:b64,kid2:b64` list).
 */
export function parseKeyRing(raw: string): KeyRing {
  const keys = new Map<string, Buffer>();
  let activeKid = '';
  for (const part of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    const colon = part.indexOf(':');
    const kid = colon > 0 ? part.slice(0, colon) : 'v1';
    const secret = colon > 0 ? part.slice(colon + 1) : part;
    const buf =
      /^[0-9a-fA-F]{64}$/.test(secret)
        ? Buffer.from(secret, 'hex')
        : Buffer.from(secret, 'base64');
    if (buf.length !== 32) {
      throw new Error(`Encryption key "${kid}" must be 32 bytes (got ${buf.length})`);
    }
    if (!activeKid) {
      activeKid = kid;
    }
    keys.set(kid, buf);
  }
  if (!activeKid) {
    throw new Error('At least one 32-byte encryption key is required');
  }
  return { activeKid, keys };
}

/**
 * Seals arbitrary UTF-8 plaintext with AES-256-GCM using the active key ID.
 */
export function sealAesGcm(plaintext: string, ring: KeyRing, aad = ''): SealedPayload {
  const key = ring.keys.get(ring.activeKid);
  if (!key) {
    throw new Error(`Active key "${ring.activeKid}" not found in key ring`);
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) {
    cipher.setAAD(Buffer.from(aad, 'utf8'));
  }
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    kid: ring.activeKid,
    iv: iv.toString('base64url'),
    tag: tag.toString('base64url'),
    ct: ct.toString('base64url'),
  };
}

/**
 * Unseals an AES-256-GCM payload, throwing on tampered ciphertext, tag, or AAD mismatch.
 */
export function unsealAesGcm(sealed: SealedPayload, ring: KeyRing, aad = ''): string {
  const key = ring.keys.get(sealed.kid);
  if (!key) {
    throw new Error(`Unknown encryption key ID "${sealed.kid}"`);
  }
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(sealed.iv, 'base64url'),
  );
  if (aad) {
    decipher.setAAD(Buffer.from(aad, 'utf8'));
  }
  decipher.setAuthTag(Buffer.from(sealed.tag, 'base64url'));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(sealed.ct, 'base64url')),
    decipher.final(),
  ]);
  return plain.toString('utf8');
}

/** Generates a 256-bit URL-safe random token for opaque session IDs or PKCE state. */
export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

/** Hashes a raw `sessionId` with SHA-256 so Firestore document IDs never store raw cookies. */
export function hashSessionId(sessionId: string): string {
  return crypto.createHash('sha256').update(sessionId, 'utf8').digest('hex');
}

/** Computes the S256 PKCE code_challenge for a given code_verifier. */
export function pkceChallenge(verifier: string): string {
  return crypto.createHash('sha256').update(verifier, 'utf8').digest('base64url');
}

export interface PkceCookieData {
  readonly state: string;
  readonly verifier: string;
  readonly returnTo: string;
  readonly exp: number;
}

/** Seals the 5-minute OAuth PKCE cookie payload. */
export function encodePkceCookie(data: PkceCookieData, ring: KeyRing): string {
  const sealed = sealAesGcm(JSON.stringify(data), ring, 'pkce-v1');
  return Buffer.from(JSON.stringify(sealed), 'utf8').toString('base64url');
}

/** Verifies, decrypts, and checks expiry of the 5-minute OAuth PKCE cookie. */
export function decodePkceCookie(
  rawCookie: string,
  ring: KeyRing,
  nowMs = Date.now(),
): PkceCookieData | null {
  try {
    const sealed = JSON.parse(
      Buffer.from(rawCookie, 'base64url').toString('utf8'),
    ) as SealedPayload;
    const data = JSON.parse(unsealAesGcm(sealed, ring, 'pkce-v1')) as PkceCookieData;
    if (typeof data.exp !== 'number' || data.exp < nowMs) {
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

const RELATIVE_RETURN_TO_RE = /^\/[a-zA-Z0-9/._-]*$/;

/** Validates `returnTo` as a safe same-origin relative path, preventing open redirects. */
export function sanitizeReturnTo(raw: string | null | undefined): string {
  if (!raw || !RELATIVE_RETURN_TO_RE.test(raw) || raw.startsWith('//') || raw.includes('..')) {
    return '/';
  }
  return raw;
}
