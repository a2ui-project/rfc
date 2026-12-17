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

import type { PrEventKind, PrEventNotice } from '../../shared/types.js';

const SUPPORTED_PR_ACTIONS = new Set([
  'synchronize',
  'edited',
  'ready_for_review',
  'converted_to_draft',
  'review_requested',
  'review_request_removed',
  'closed',
  'reopened',
]);

/**
 * Verifies GitHub's `X-Hub-Signature-256` HMAC-SHA256 signature against the raw request bytes
 * using constant-time comparison.
 */
export function verifyGitHubWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!secret || !signatureHeader || !signatureHeader.startsWith('sha256=')) {
    return false;
  }
  const providedHex = signatureHeader.slice('sha256='.length);
  if (!/^[0-9a-f]{64}$/i.test(providedHex)) {
    return false;
  }
  const expectedHex = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const providedBuf = Buffer.from(providedHex, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractRepoFullName(payload: Record<string, unknown>): string | null {
  const repo = asObject(payload.repository);
  const fullName = repo?.full_name;
  return typeof fullName === 'string' && fullName.includes('/') ? fullName : null;
}

function extractPositiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

function buildNotice(
  repo: string,
  prNumber: number,
  kind: PrEventKind,
  action: unknown,
  nowMs: number,
): PrEventNotice {
  return {
    repo,
    prNumber,
    kind,
    action: typeof action === 'string' && action ? action : 'updated',
    updatedAt: nowMs,
    nonce: crypto.randomUUID(),
  };
}

/**
 * Maps a GitHub webhook event + JSON payload to a normalized `PrEventNotice`,
 * `'ping'` for GitHub's webhook ping event, or `null` for unsupported/irrelevant events.
 */
export function parseGitHubWebhookEvent(
  eventName: string | undefined,
  payload: Record<string, unknown>,
  nowMs = Date.now(),
): PrEventNotice | 'ping' | null {
  if (!eventName) return null;
  if (eventName === 'ping') return 'ping';

  const repo = extractRepoFullName(payload);
  if (!repo) return null;

  if (eventName === 'pull_request_review_comment') {
    const prNumber = extractPositiveNumber(asObject(payload.pull_request)?.number);
    return prNumber ? buildNotice(repo, prNumber, 'comment', payload.action, nowMs) : null;
  }

  if (eventName === 'pull_request_review') {
    const prNumber = extractPositiveNumber(asObject(payload.pull_request)?.number);
    return prNumber ? buildNotice(repo, prNumber, 'review', payload.action, nowMs) : null;
  }

  if (eventName === 'pull_request_review_thread') {
    const prNumber = extractPositiveNumber(asObject(payload.pull_request)?.number);
    return prNumber ? buildNotice(repo, prNumber, 'thread', payload.action, nowMs) : null;
  }

  if (eventName === 'issue_comment') {
    const issue = asObject(payload.issue);
    if (!issue || !asObject(issue.pull_request)) {
      return null;
    }
    const prNumber = extractPositiveNumber(issue.number);
    return prNumber ? buildNotice(repo, prNumber, 'comment', payload.action, nowMs) : null;
  }

  if (eventName === 'pull_request') {
    const action = typeof payload.action === 'string' ? payload.action : '';
    if (!SUPPORTED_PR_ACTIONS.has(action)) {
      return null;
    }
    const prNumber =
      extractPositiveNumber(payload.number) ??
      extractPositiveNumber(asObject(payload.pull_request)?.number);
    return prNumber ? buildNotice(repo, prNumber, 'pr', action, nowMs) : null;
  }

  return null;
}
