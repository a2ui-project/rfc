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
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type {
  AnchorSelectorV1,
  PrEventKind,
  PublicRepoInfo,
  RepoConfig,
  ViewerInfo,
} from '../../shared/types.js';
import {
  decodePkceCookie,
  encodePkceCookie,
  parseKeyRing,
  pkceChallenge,
  randomToken,
  sanitizeReturnTo,
  type KeyRing,
} from './crypto.js';
import {
  FirestorePrEventBus,
  MemoryPrEventBus,
  type PrEventBus,
} from './event_bus.js';
import {
  applySuggestion,
  assertNodeBelongsToRepo,
  canReadRepo,
  createAnchoredComment,
  createInlineThread,
  deleteComment,
  editComment,
  getMergedRfc,
  getRepoIntro,
  getRfcPr,
  listMergedRfcs,
  listOpenRfcs,
  listReviewCandidates,
  loadExtraReviewers,
  markPrReadyForReview,
  replyToThread,
  requestPrReviews,
  setThreadResolved,
  submitPrReview,
  type FetchLike,
} from './github_ops.js';
import {
  FirestoreSessionStore,
  MemorySessionStore,
  type SessionStore,
  type SessionTokens,
} from './session_store.js';
import { parseGitHubWebhookEvent, verifyGitHubWebhookSignature } from './webhook.js';

export interface AllowedReposRegistry {
  readonly repos: ReadonlyMap<string, RepoConfig>;
  readonly defaultKey: string;
}

export interface ProxyConfig {
  readonly spaOrigin: string;
  readonly allowedRepos: AllowedReposRegistry;
  readonly keyRing: KeyRing;
  readonly sessionStore: SessionStore;
  readonly githubClientId: string;
  readonly githubClientSecret: string;
  readonly githubAppId: string;
  readonly githubAppPrivateKeyPem: string;
  readonly staticDir?: string;
  readonly secureCookies?: boolean;
  readonly fetchFn?: FetchLike;
  readonly getInstallationTokenFn?: (installationId: number) => Promise<string>;
  readonly eventBus?: PrEventBus;
  readonly githubWebhookSecret?: string;
  readonly webhookOnly?: boolean;
  readonly sseHeartbeatMs?: number;
  readonly sseMaxLifetimeMs?: number;
}

const SESSION_COOKIE = 'a2ui_rfc_sid';
const PKCE_COOKIE = 'a2ui_rfc_pkce';
const PRIVATE_NO_STORE = 'private, no-store';
const PUBLIC_CDN_CACHE = 'public, s-maxage=20';
const SPA_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' https: data:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'";

const IMAGE_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

/** Parses the server-side `ALLOWED_REPOS` JSON registry. */
export function parseAllowedRepos(rawJson: string): AllowedReposRegistry {
  const parsed = JSON.parse(rawJson) as Record<string, RepoConfig> | RepoConfig[];
  const list: RepoConfig[] = Array.isArray(parsed) ? parsed : Object.values(parsed);
  const repos = new Map<string, RepoConfig>();
  let defaultKey = '';
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') {
      throw new Error('Each ALLOWED_REPOS entry must be an object');
    }
    if (typeof entry.owner !== 'string' || !entry.owner.trim() || typeof entry.name !== 'string' || !entry.name.trim()) {
      throw new Error('Each ALLOWED_REPOS entry requires string owner and name');
    }
    if (typeof entry.rfcDir !== 'string') {
      throw new Error(`ALLOWED_REPOS entry ${entry.owner}/${entry.name} requires string rfcDir`);
    }
    if (typeof entry.publicReads !== 'boolean') {
      throw new Error(`ALLOWED_REPOS entry ${entry.owner}/${entry.name} requires boolean publicReads`);
    }
    if (entry.installationId !== null && !Number.isInteger(entry.installationId)) {
      throw new Error(
        `ALLOWED_REPOS entry ${entry.owner}/${entry.name} requires integer or null installationId`,
      );
    }
    const key = `${entry.owner}/${entry.name}`;
    repos.set(key, {
      ...entry,
      rfcDir: entry.rfcDir.replace(/^\/+|\/+$/g, ''),
    });
    if (entry.isDefault || !defaultKey) {
      defaultKey = key;
    }
  }
  if (!defaultKey) {
    throw new Error('ALLOWED_REPOS must contain at least one repository');
  }
  return { repos, defaultKey };
}

/** Validates and normalizes an asset path, rejecting path traversal and non-image extensions. */
export function sanitizeAssetPath(rawPath: string | null, rfcDir: string): {
  cleanPath: string;
  contentType: string;
} | null {
  if (!rawPath || rawPath.includes('\0') || rawPath.startsWith('/') || rawPath.includes('\\')) {
    return null;
  }
  const normalized = path.posix.normalize(rawPath);
  if (normalized.startsWith('..') || normalized.includes('/../') || normalized === '.') {
    return null;
  }
  const cleanDir = rfcDir.replace(/^\/+|\/+$/g, '');
  if (cleanDir && normalized !== cleanDir && !normalized.startsWith(`${cleanDir}/`)) {
    return null;
  }
  const ext = path.posix.extname(normalized).toLowerCase();
  const contentType = IMAGE_MIME[ext];
  if (!contentType) {
    return null;
  }
  return { cleanPath: normalized, contentType };
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function buildCookie(
  name: string,
  value: string,
  opts: { maxAge: number; sameSite: 'Strict' | 'Lax'; secure: boolean; path?: string },
): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${opts.path ?? '/'}`,
    `Max-Age=${opts.maxAge}`,
    'HttpOnly',
    `SameSite=${opts.sameSite}`,
  ];
  if (opts.secure) parts.push('Secure');
  return parts.join('; ');
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  cacheControl = PRIVATE_NO_STORE,
  extraHeaders: Record<string, string | string[]> = {},
): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': cacheControl,
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function badRequest(message: string): Error & { status: number } {
  const err = new Error(message) as Error & { status: number };
  err.status = 400;
  return err;
}

async function readRawBody(req: http.IncomingMessage, maxBytes = 1_000_000): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      const err = new Error('Request body too large') as Error & { status?: number };
      err.status = 413;
      throw err;
    }
    chunks.push(buf);
  }
  return chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readRawBody(req);
  if (raw.length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw badRequest('Invalid JSON request body');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw badRequest('Request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

/** Mints a short-lived GitHub App JWT (RS256) to exchange for an installation token. */
function signGitHubAppJwt(appId: string, privateKeyPem: string): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId }),
  ).toString('base64url');
  const signingInput = `${header}.${payload}`;
  const sig = crypto
    .createSign('RSA-SHA256')
    .update(signingInput)
    .sign(privateKeyPem, 'base64url');
  return `${signingInput}.${sig}`;
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]' || lower === '::1';
}

function normalizeHostHeader(hostHeader: string, protocol: string): string | null {
  const trimmed = hostHeader.trim();
  if (!trimmed || /[\s/@?#]/.test(trimmed)) return null;
  try {
    return new URL(`${protocol}//${trimmed}`).host.toLowerCase();
  } catch {
    return null;
  }
}

function isLoopbackHostHeader(normalizedHost: string, protocol: string): boolean {
  try {
    return isLoopbackHostname(new URL(`${protocol}//${normalizedHost}`).hostname);
  } catch {
    return false;
  }
}

export function createProxyHandler(config: ProxyConfig): http.RequestListener {
  const fetchFn: FetchLike = config.fetchFn ?? fetch;
  const secureCookies = config.secureCookies ?? config.spaOrigin.startsWith('https://');
  const canonicalOrigin = new URL(config.spaOrigin);
  const canonicalHost = canonicalOrigin.host.toLowerCase();
  const canonicalIsLoopback = isLoopbackHostname(canonicalOrigin.hostname);
  const installTokenCache = new Map<number, { token: string; expiresAt: number }>();

  async function getInstallationToken(installationId: number): Promise<string> {
    if (config.getInstallationTokenFn) {
      return config.getInstallationTokenFn(installationId);
    }
    const cached = installTokenCache.get(installationId);
    if (cached && cached.expiresAt - Date.now() > 5 * 60 * 1000) {
      return cached.token;
    }
    const jwt = signGitHubAppJwt(config.githubAppId, config.githubAppPrivateKeyPem);
    const resp = await fetchFn(
      `https://api.github.com/app/installations/${installationId}/access_tokens`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'User-Agent': 'a2ui-rfc-reviewer',
        },
        body: JSON.stringify({
          permissions: {
            contents: 'read',
            pull_requests: 'read',
            issues: 'read',
            metadata: 'read',
          },
        }),
      },
    );
    if (!resp.ok) {
      throw new Error(`Installation token exchange failed: HTTP ${resp.status}`);
    }
    const json = (await resp.json()) as { token: string; expires_at: string };
    const expiresAt = Date.parse(json.expires_at);
    installTokenCache.set(installationId, { token: json.token, expiresAt });
    return json.token;
  }

  async function refreshUserToken(
    refreshToken: string,
    previous: SessionTokens,
  ): Promise<SessionTokens> {
    const resp = await fetchFn('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        client_id: config.githubClientId,
        client_secret: config.githubClientSecret,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }),
    });
    if (!resp.ok) {
      const err = new Error(`Token refresh failed: HTTP ${resp.status}`) as Error & {
        status?: number;
      };
      err.status = resp.status;
      throw err;
    }
    const json = (await resp.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      refresh_token_expires_in?: number;
      error?: string;
    };
    if (!json.access_token || json.error) {
      const err = new Error(`Token refresh error: ${json.error ?? 'missing access_token'}`) as Error & {
        status?: number;
      };
      err.status = 400;
      throw err;
    }
    const now = Date.now();
    const userResp = await fetchFn('https://api.github.com/user', {
      headers: {
        Authorization: `Bearer ${json.access_token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'a2ui-rfc-reviewer',
      },
    });
    const user = userResp.ok
      ? ((await userResp.json()) as { login?: string; avatar_url?: string })
      : null;

    return {
      accessToken: json.access_token,
      refreshToken: json.refresh_token ?? null,
      accessTokenExpiresAt: now + (json.expires_in ?? 28800) * 1000,
      refreshTokenExpiresAt: json.refresh_token_expires_in
        ? now + json.refresh_token_expires_in * 1000
        : null,
      login: user?.login || previous.login,
      avatarUrl: user?.avatar_url || previous.avatarUrl,
    };
  }

  const eventBus: PrEventBus = config.eventBus ?? new MemoryPrEventBus();
  const sseHeartbeatMs = config.sseHeartbeatMs ?? 25_000;
  const sseMaxLifetimeMs = config.sseMaxLifetimeMs ?? 50 * 60 * 1000;

  function resolveAllowedRepo(rawKey: string | null | undefined): RepoConfig | null {
    const key = rawKey && rawKey.trim() ? rawKey.trim() : config.allowedRepos.defaultKey;
    return config.allowedRepos.repos.get(key) ?? null;
  }

  function resolveAllowedRepoCaseInsensitive(
    rawKey: string,
  ): { repo: RepoConfig; canonicalKey: string } | null {
    const exact = config.allowedRepos.repos.get(rawKey);
    if (exact) {
      return { repo: exact, canonicalKey: rawKey };
    }
    const lower = rawKey.toLowerCase();
    for (const [canonicalKey, repo] of config.allowedRepos.repos.entries()) {
      if (canonicalKey.toLowerCase() === lower) {
        return { repo, canonicalKey };
      }
    }
    return null;
  }

  async function publishLocalMutation(
    repoKey: string,
    prNumber: number | null,
    kind: PrEventKind,
    action: string,
  ): Promise<void> {
    if (!prNumber) return;
    try {
      await eventBus.publish({
        repo: repoKey,
        prNumber,
        kind,
        action,
        updatedAt: Date.now(),
        nonce: crypto.randomUUID(),
      });
    } catch {
      // Never fail a succeeded GitHub mutation if event broadcast fails.
    }
  }

  async function resolveSession(req: http.IncomingMessage): Promise<{
    sessionId: string | null;
    tokens: SessionTokens | null;
    hasCookieHeader: boolean;
  }> {
    const hasCookieHeader = Boolean(req.headers.cookie);
    const cookies = parseCookies(req.headers.cookie);
    const sessionId = cookies[SESSION_COOKIE] ?? null;
    if (!sessionId) {
      return { sessionId: null, tokens: null, hasCookieHeader };
    }
    try {
      const tokens = await config.sessionStore.getValidTokens(sessionId, refreshUserToken);
      return { sessionId, tokens, hasCookieHeader };
    } catch {
      return { sessionId, tokens: null, hasCookieHeader };
    }
  }

  async function resolveReadAuth(
    repo: RepoConfig,
    req: http.IncomingMessage,
  ): Promise<
    | { ok: true; authToken: string; cacheHeader: string; tokens: SessionTokens | null }
    | { ok: false; status: number; error: string }
  > {
    const { tokens, hasCookieHeader } = await resolveSession(req);
    if (!repo.publicReads) {
      if (!tokens) {
        return { ok: false, status: 401, error: 'Authentication required for private repository' };
      }
      return { ok: true, authToken: tokens.accessToken, cacheHeader: PRIVATE_NO_STORE, tokens };
    }
    if (tokens) {
      return { ok: true, authToken: tokens.accessToken, cacheHeader: PRIVATE_NO_STORE, tokens };
    }
    if (repo.installationId !== null) {
      const authToken = await getInstallationToken(repo.installationId);
      const cacheHeader = hasCookieHeader ? PRIVATE_NO_STORE : PUBLIC_CDN_CACHE;
      return { ok: true, authToken, cacheHeader, tokens: null };
    }
    return { ok: false, status: 401, error: 'Authentication required' };
  }

  function requireStringField(body: Record<string, unknown>, field: string): string {
    const val = body[field];
    if (typeof val !== 'string' || !val.trim()) {
      throw badRequest(`Missing or invalid required field: ${field}`);
    }
    return val;
  }

  function optionalStringField(body: Record<string, unknown>, field: string): string | undefined {
    const val = body[field];
    if (val === undefined || val === null) return undefined;
    if (typeof val !== 'string') {
      throw badRequest(`Invalid string field: ${field}`);
    }
    return val;
  }

  function requirePositiveIntField(body: Record<string, unknown>, field: string): number {
    const val = body[field];
    if (typeof val !== 'number' || !Number.isInteger(val) || val < 1) {
      throw badRequest(`Missing or invalid positive integer field: ${field}`);
    }
    return val;
  }

  function requireCommentSource(
    body: Record<string, unknown>,
    field: string,
  ): 'review_thread' | 'issue_comment' {
    const val = body[field];
    if (val !== 'review_thread' && val !== 'issue_comment') {
      throw badRequest(`Invalid comment source field: ${field}`);
    }
    return val;
  }

  function requireAnchorField(body: Record<string, unknown>, field: string): AnchorSelectorV1 {
    const val = body[field];
    if (!val || typeof val !== 'object' || Array.isArray(val)) {
      throw badRequest(`Missing or invalid anchor field: ${field}`);
    }
    const obj = val as Record<string, unknown>;
    if (
      typeof obj.exact !== 'string' ||
      typeof obj.prefix !== 'string' ||
      typeof obj.suffix !== 'string'
    ) {
      throw badRequest(`Invalid anchor structure in field: ${field}`);
    }
    const anchor: AnchorSelectorV1 = {
      exact: obj.exact,
      prefix: obj.prefix,
      suffix: obj.suffix,
      ...(typeof obj.path === 'string' ? { path: obj.path } : {}),
      ...(typeof obj.line === 'number' && Number.isInteger(obj.line) ? { line: obj.line } : {}),
      ...(obj.side === 'LEFT' ? { side: 'LEFT' as const } : {}),
    };
    return anchor;
  }

  function optionalStringArrayField(
    body: Record<string, unknown>,
    field: string,
  ): string[] | undefined {
    const val = body[field];
    if (val === undefined) return undefined;
    if (!Array.isArray(val) || !val.every((item) => typeof item === 'string')) {
      throw badRequest(`Invalid string array field: ${field}`);
    }
    return val;
  }

  async function handleReadOp(
    op: string,
    url: URL,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const repo = resolveAllowedRepo(url.searchParams.get('repo'));
    if (!repo) {
      sendJson(res, 404, { error: 'Repository not allowlisted' }, PRIVATE_NO_STORE);
      return;
    }
    const auth = await resolveReadAuth(repo, req);
    if (!auth.ok) {
      sendJson(res, auth.status, { error: auth.error }, PRIVATE_NO_STORE);
      return;
    }
    const { authToken, cacheHeader, tokens } = auth;

    if (op === 'listOpenRfcs') {
      const extraReviewers = await loadExtraReviewers(fetchFn, authToken, repo);
      const prs = await listOpenRfcs(fetchFn, authToken, repo, extraReviewers);
      sendJson(res, 200, { prs }, cacheHeader);
      return;
    }
    if (op === 'listMergedRfcs') {
      const rfcs = await listMergedRfcs(fetchFn, authToken, repo);
      sendJson(res, 200, { rfcs }, cacheHeader);
      return;
    }
    if (op === 'getRepoIntro') {
      const intro = await getRepoIntro(fetchFn, authToken, repo);
      sendJson(res, 200, intro, cacheHeader);
      return;
    }
    if (op === 'getRfcPr') {
      const num = Number(url.searchParams.get('number'));
      if (!Number.isInteger(num) || num <= 0) {
        sendJson(res, 400, { error: 'Invalid PR number' }, PRIVATE_NO_STORE);
        return;
      }
      const extraReviewers = await loadExtraReviewers(fetchFn, authToken, repo);
      const detail = await getRfcPr(
        fetchFn,
        authToken,
        repo,
        num,
        extraReviewers,
        tokens?.login ?? null,
      );
      sendJson(res, 200, detail, cacheHeader);
      return;
    }
    if (op === 'listReviewCandidates') {
      if (!tokens) {
        sendJson(res, 401, { error: 'Authentication required' }, PRIVATE_NO_STORE);
        return;
      }
      const candidates = await listReviewCandidates(fetchFn, tokens.accessToken, repo);
      sendJson(res, 200, { candidates }, PRIVATE_NO_STORE);
      return;
    }
    if (op === 'getMergedRfc') {
      const rfcPath = url.searchParams.get('path') ?? '';
      const cleanDir = repo.rfcDir.replace(/^\/+|\/+$/g, '');
      if (
        !rfcPath ||
        rfcPath.includes('..') ||
        rfcPath.startsWith('/') ||
        !rfcPath.endsWith('.md') ||
        (cleanDir !== '' && !rfcPath.startsWith(`${cleanDir}/`))
      ) {
        sendJson(res, 400, { error: 'Invalid RFC path' }, PRIVATE_NO_STORE);
        return;
      }
      const merged = await getMergedRfc(fetchFn, authToken, repo, rfcPath);
      sendJson(res, 200, merged, cacheHeader);
      return;
    }
    sendJson(res, 404, { error: `Unknown read operation: ${op}` }, PRIVATE_NO_STORE);
  }

  async function handleMutationOp(
    op: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (!validateOrigin(req)) {
      sendJson(res, 403, { error: 'Invalid Origin header' }, PRIVATE_NO_STORE);
      return;
    }
    const { tokens } = await resolveSession(req);
    if (!tokens) {
      sendJson(res, 401, { error: 'Authentication required' }, PRIVATE_NO_STORE);
      return;
    }
    const body = await readJsonBody(req);
    const repo = resolveAllowedRepo(typeof body.repo === 'string' ? body.repo : null);
    if (!repo) {
      sendJson(res, 404, { error: 'Repository not allowlisted' }, PRIVATE_NO_STORE);
      return;
    }
    const repoKey = `${repo.owner}/${repo.name}`;

    if (op === 'createInlineThread') {
      const pullRequestId = requireStringField(body, 'pullRequestId');
      const commitOID = requireStringField(body, 'commitOID');
      const targetPath = requireStringField(body, 'path');
      const startLine = requirePositiveIntField(body, 'startLine');
      const endLine = requirePositiveIntField(body, 'endLine');
      const side = body.side === 'LEFT' ? 'LEFT' : 'RIGHT';
      const bodyMarkdown = requireStringField(body, 'bodyMarkdown');
      const anchor = requireAnchorField(body, 'anchor');
      const prNumber = await assertNodeBelongsToRepo(fetchFn, tokens.accessToken, pullRequestId, repoKey);
      const result = await createInlineThread(fetchFn, tokens.accessToken, {
        pullRequestId,
        commitOID,
        path: targetPath,
        startLine,
        endLine,
        side,
        bodyMarkdown,
        anchor,
      });
      await publishLocalMutation(repoKey, prNumber, 'comment', 'created');
      sendJson(res, 200, result, PRIVATE_NO_STORE);
      return;
    }
    if (op === 'createAnchoredComment') {
      const pullRequestId = requireStringField(body, 'pullRequestId');
      const targetPath = requireStringField(body, 'path');
      const line = requirePositiveIntField(body, 'line');
      const bodyMarkdown = requireStringField(body, 'bodyMarkdown');
      const anchor = requireAnchorField(body, 'anchor');
      const prNumber = await assertNodeBelongsToRepo(fetchFn, tokens.accessToken, pullRequestId, repoKey);
      const result = await createAnchoredComment(fetchFn, tokens.accessToken, {
        pullRequestId,
        path: targetPath,
        line,
        bodyMarkdown,
        anchor,
      });
      await publishLocalMutation(repoKey, prNumber, 'comment', 'created');
      sendJson(res, 200, result, PRIVATE_NO_STORE);
      return;
    }
    if (op === 'replyToThread') {
      const threadId = requireStringField(body, 'threadId');
      const bodyMarkdown = requireStringField(body, 'bodyMarkdown');
      const prNumber = await assertNodeBelongsToRepo(fetchFn, tokens.accessToken, threadId, repoKey);
      const result = await replyToThread(fetchFn, tokens.accessToken, threadId, bodyMarkdown);
      await publishLocalMutation(repoKey, prNumber, 'comment', 'created');
      sendJson(res, 200, result, PRIVATE_NO_STORE);
      return;
    }
    if (op === 'editComment') {
      const source = requireCommentSource(body, 'source');
      const commentId = requireStringField(body, 'commentId');
      const bodyMarkdown = requireStringField(body, 'bodyMarkdown');
      const anchor =
        body.anchor === undefined || body.anchor === null
          ? null
          : requireAnchorField(body, 'anchor');
      const prNumber = await assertNodeBelongsToRepo(fetchFn, tokens.accessToken, commentId, repoKey);
      const result = await editComment(fetchFn, tokens.accessToken, {
        source,
        commentId,
        bodyMarkdown,
        anchor,
      });
      await publishLocalMutation(repoKey, prNumber, 'comment', 'edited');
      sendJson(res, 200, result, PRIVATE_NO_STORE);
      return;
    }
    if (op === 'deleteComment') {
      const source = requireCommentSource(body, 'source');
      const commentId = requireStringField(body, 'commentId');
      const prNumber = await assertNodeBelongsToRepo(fetchFn, tokens.accessToken, commentId, repoKey);
      const result = await deleteComment(fetchFn, tokens.accessToken, { source, commentId });
      await publishLocalMutation(repoKey, prNumber, 'comment', 'deleted');
      sendJson(res, 200, result, PRIVATE_NO_STORE);
      return;
    }
    if (op === 'resolveThread') {
      const threadId = requireStringField(body, 'threadId');
      const prNumber = await assertNodeBelongsToRepo(fetchFn, tokens.accessToken, threadId, repoKey);
      const result = await setThreadResolved(
        fetchFn,
        tokens.accessToken,
        threadId,
        Boolean(body.resolved),
      );
      await publishLocalMutation(repoKey, prNumber, 'thread', body.resolved ? 'resolved' : 'unresolved');
      sendJson(res, 200, result, PRIVATE_NO_STORE);
      return;
    }
    if (op === 'submitReview') {
      const pullRequestId = requireStringField(body, 'pullRequestId');
      const rawEvent = body.event;
      if (rawEvent !== 'APPROVE' && rawEvent !== 'REQUEST_CHANGES' && rawEvent !== 'COMMENT') {
        throw badRequest('Invalid review event; must be APPROVE, REQUEST_CHANGES, or COMMENT');
      }
      const reviewBody = optionalStringField(body, 'body');
      const prNumber = await assertNodeBelongsToRepo(fetchFn, tokens.accessToken, pullRequestId, repoKey);
      const result = await submitPrReview(fetchFn, tokens.accessToken, {
        pullRequestId,
        event: rawEvent,
        ...(reviewBody !== undefined ? { body: reviewBody } : {}),
      });
      await publishLocalMutation(repoKey, prNumber, 'review', 'submitted');
      sendJson(res, 200, result, PRIVATE_NO_STORE);
      return;
    }
    if (op === 'requestReviews') {
      const pullRequestId = requireStringField(body, 'pullRequestId');
      const userIds = optionalStringArrayField(body, 'userIds');
      const teamIds = optionalStringArrayField(body, 'teamIds');
      const logins = optionalStringArrayField(body, 'logins');
      const prNumber = await assertNodeBelongsToRepo(fetchFn, tokens.accessToken, pullRequestId, repoKey);
      const result = await requestPrReviews(fetchFn, tokens.accessToken, {
        pullRequestId,
        ...(userIds !== undefined ? { userIds } : {}),
        ...(teamIds !== undefined ? { teamIds } : {}),
        ...(logins !== undefined ? { logins } : {}),
      });
      await publishLocalMutation(repoKey, prNumber, 'pr', 'review_requested');
      sendJson(res, 200, result, PRIVATE_NO_STORE);
      return;
    }
    if (op === 'markReadyForReview') {
      const pullRequestId = requireStringField(body, 'pullRequestId');
      const prNumber = await assertNodeBelongsToRepo(fetchFn, tokens.accessToken, pullRequestId, repoKey);
      const result = await markPrReadyForReview(fetchFn, tokens.accessToken, pullRequestId);
      await publishLocalMutation(repoKey, prNumber, 'pr', 'ready_for_review');
      sendJson(res, 200, result, PRIVATE_NO_STORE);
      return;
    }
    if (op === 'applySuggestion') {
      const threadId = requireStringField(body, 'threadId');
      const expectedHeadOid = requireStringField(body, 'expectedHeadOid');
      const startLine = requirePositiveIntField(body, 'startLine');
      const endLine = requirePositiveIntField(body, 'endLine');
      const expectedOriginalSlice =
        typeof body.expectedOriginalSlice === 'string'
          ? body.expectedOriginalSlice
          : (() => {
              throw badRequest('Missing or invalid required field: expectedOriginalSlice');
            })();
      const replacementSlice = optionalStringField(body, 'replacementSlice');
      const prNumber = await assertNodeBelongsToRepo(fetchFn, tokens.accessToken, threadId, repoKey);
      const result = await applySuggestion(fetchFn, tokens.accessToken, repo, {
        threadId,
        expectedHeadOid,
        startLine,
        endLine,
        expectedOriginalSlice,
        ...(replacementSlice !== undefined ? { replacementSlice } : {}),
      });
      await publishLocalMutation(repoKey, prNumber, 'pr', 'synchronize');
      sendJson(res, 200, result, PRIVATE_NO_STORE);
      return;
    }
    sendJson(res, 404, { error: `Unknown mutation operation: ${op}` }, PRIVATE_NO_STORE);
  }

  function validateOrigin(req: http.IncomingMessage): boolean {
    const origin = req.headers.origin;
    return Boolean(origin && origin === config.spaOrigin);
  }

  function handleOAuthLogin(url: URL, res: http.ServerResponse): void {
    const returnTo = sanitizeReturnTo(url.searchParams.get('returnTo'));
    const state = randomToken(24);
    const verifier = randomToken(32);
    const challenge = pkceChallenge(verifier);
    const pkceCookieVal = encodePkceCookie(
      { state, verifier, returnTo, exp: Date.now() + 5 * 60 * 1000 },
      config.keyRing,
    );
    const authorizeUrl = new URL('https://github.com/login/oauth/authorize');
    authorizeUrl.searchParams.set('client_id', config.githubClientId);
    authorizeUrl.searchParams.set('redirect_uri', `${config.spaOrigin}/auth/callback`);
    authorizeUrl.searchParams.set('state', state);
    authorizeUrl.searchParams.set('code_challenge', challenge);
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');
    res.writeHead(302, {
      Location: authorizeUrl.toString(),
      'Cache-Control': PRIVATE_NO_STORE,
      'Set-Cookie': buildCookie(PKCE_COOKIE, pkceCookieVal, {
        maxAge: 300,
        sameSite: 'Lax',
        secure: secureCookies,
      }),
    });
    res.end();
  }

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sendOAuthError(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  status: number,
  message: string,
  returnTo = '/',
): void {
  const accept = String(req.headers.accept ?? '');
  if (!accept.includes('text/html')) {
    sendJson(res, status, { error: message }, PRIVATE_NO_STORE);
    return;
  }
  const safeReturnTo = sanitizeReturnTo(returnTo);
  const retryHref = `/auth/login?returnTo=${encodeURIComponent(safeReturnTo)}`;
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Sign-in failed · RFC Reviewer</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; margin: 0; padding: 48px 20px; background: #f4f6f9; color: #1f2328; }
    @media (prefers-color-scheme: dark) { body { background: #0f1115; color: #e6eaf0; } .card { background: #171a20; border-color: #2e3440; } .btn { background: #22262f; color: #e6eaf0; border-color: #2e3440; } }
    .card { max-width: 520px; margin: 0 auto; background: #ffffff; border: 1px solid #dce1e8; border-radius: 12px; padding: 28px; }
    h1 { margin: 0 0 12px; font-size: 20px; }
    p { margin: 0 0 20px; line-height: 1.5; opacity: 0.88; }
    .actions { display: flex; gap: 10px; flex-wrap: wrap; }
    .btn { display: inline-block; padding: 8px 14px; border-radius: 8px; text-decoration: none; font-size: 14px; font-weight: 500; border: 1px solid #dce1e8; color: #1f2328; background: #ffffff; }
    .btn-primary { background: #1a73e8; border-color: #1a73e8; color: #ffffff; }
  </style>
</head>
<body>
  <main class="card">
    <h1>GitHub sign-in could not be completed</h1>
    <p>${escapeHtml(message)} This can happen if you refreshed or navigated back to an older sign-in page.</p>
    <div class="actions">
      <a class="btn btn-primary" href="${escapeHtml(retryHref)}">Sign in with GitHub again</a>
      <a class="btn" href="${escapeHtml(safeReturnTo)}">Return to RFC Reviewer</a>
    </div>
  </main>
</body>
</html>`;
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': PRIVATE_NO_STORE,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': SPA_CSP,
  });
  res.end(html);
}

  async function handleOAuthCallback(
    url: URL,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const cookies = parseCookies(req.headers.cookie);
    const pkceRaw = cookies[PKCE_COOKIE];
    const pkce = pkceRaw ? decodePkceCookie(pkceRaw, config.keyRing) : null;
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    if (!pkce || !code || !state || state !== pkce.state) {
      sendOAuthError(req, res, 400, 'Invalid or expired OAuth state.', pkce?.returnTo ?? '/');
      return;
    }
    const tokenResp = await fetchFn('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: config.githubClientId,
        client_secret: config.githubClientSecret,
        code,
        redirect_uri: `${config.spaOrigin}/auth/callback`,
        code_verifier: pkce.verifier,
      }),
    });
    if (!tokenResp.ok) {
      console.warn(`OAuth token exchange HTTP ${tokenResp.status}`);
      sendOAuthError(req, res, 502, 'OAuth code exchange failed.', pkce.returnTo);
      return;
    }
    const tokenJson = (await tokenResp.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      refresh_token_expires_in?: number;
      error?: string;
      error_description?: string;
    };
    if (!tokenJson.access_token) {
      const reason = tokenJson.error_description || tokenJson.error || 'missing access_token';
      console.warn(`OAuth token exchange rejected by GitHub: ${reason}`);
      sendOAuthError(
        req,
        res,
        502,
        tokenJson.error_description
          ? `OAuth code exchange failed: ${tokenJson.error_description}`
          : 'OAuth code exchange failed.',
        pkce.returnTo,
      );
      return;
    }
    const userResp = await fetchFn('https://api.github.com/user', {
      headers: {
        Authorization: `Bearer ${tokenJson.access_token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'a2ui-rfc-reviewer',
      },
    });
    if (!userResp.ok) {
      sendOAuthError(req, res, 502, 'Failed to load GitHub user profile.', pkce.returnTo);
      return;
    }
    const user = (await userResp.json()) as { login?: string; avatar_url?: string };
    if (!user.login) {
      sendOAuthError(req, res, 502, 'GitHub user profile missing login.', pkce.returnTo);
      return;
    }
    const now = Date.now();
    const sessionId = await config.sessionStore.createSession({
      accessToken: tokenJson.access_token,
      refreshToken: tokenJson.refresh_token ?? null,
      accessTokenExpiresAt: now + (tokenJson.expires_in ?? 28800) * 1000,
      refreshTokenExpiresAt: tokenJson.refresh_token_expires_in
        ? now + tokenJson.refresh_token_expires_in * 1000
        : null,
      login: user.login,
      avatarUrl: user.avatar_url ?? '',
    });
    res.writeHead(302, {
      Location: sanitizeReturnTo(pkce.returnTo),
      'Cache-Control': PRIVATE_NO_STORE,
      'Set-Cookie': [
        buildCookie(PKCE_COOKIE, '', { maxAge: 0, sameSite: 'Lax', secure: secureCookies }),
        buildCookie(SESSION_COOKIE, sessionId, {
          maxAge: 30 * 24 * 60 * 60,
          sameSite: 'Strict',
          secure: secureCookies,
        }),
      ],
    });
    res.end();
  }

  async function handleLogout(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (!validateOrigin(req)) {
      sendJson(res, 403, { error: 'Invalid Origin' }, PRIVATE_NO_STORE);
      return;
    }
    const { sessionId } = await resolveSession(req);
    if (sessionId) {
      await config.sessionStore.deleteSession(sessionId);
    }
    sendJson(
      res,
      200,
      { ok: true },
      PRIVATE_NO_STORE,
      {
        'Set-Cookie': buildCookie(SESSION_COOKIE, '', {
          maxAge: 0,
          sameSite: 'Strict',
          secure: secureCookies,
        }),
      },
    );
  }

  async function handleListRepos(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const { tokens } = await resolveSession(req);
    const list: PublicRepoInfo[] = [];
    for (const [key, r] of config.allowedRepos.repos.entries()) {
      if (!r.publicReads && !tokens) continue;
      list.push({
        key,
        owner: r.owner,
        name: r.name,
        ...(r.displayName ? { displayName: r.displayName } : {}),
        rfcDir: r.rfcDir,
        publicReads: r.publicReads,
        isDefault: key === config.allowedRepos.defaultKey,
      });
    }
    sendJson(res, 200, { repos: list, defaultRepo: config.allowedRepos.defaultKey }, PRIVATE_NO_STORE);
  }

  async function handleGetMe(
    url: URL,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const { tokens } = await resolveSession(req);
    if (!tokens) {
      const viewer: ViewerInfo = {
        authenticated: false,
        login: null,
        avatarUrl: null,
        canPush: false,
      };
      sendJson(res, 200, viewer, PRIVATE_NO_STORE);
      return;
    }
    const repo = resolveAllowedRepo(url.searchParams.get('repo'));
    let canPush = false;
    if (repo) {
      const permResp = await fetchFn(
        `https://api.github.com/repos/${repo.owner}/${repo.name}`,
        {
          headers: {
            Authorization: `Bearer ${tokens.accessToken}`,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'a2ui-rfc-reviewer',
          },
        },
      );
      if (permResp.ok) {
        const repoJson = (await permResp.json()) as { permissions?: { push?: boolean } };
        canPush = Boolean(repoJson.permissions?.push);
      }
    }
    const viewer: ViewerInfo = {
      authenticated: true,
      login: tokens.login,
      avatarUrl: tokens.avatarUrl,
      canPush,
    };
    sendJson(res, 200, viewer, PRIVATE_NO_STORE);
  }

  async function handleAsset(
    url: URL,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const repo = resolveAllowedRepo(url.searchParams.get('repo'));
    if (!repo) {
      sendJson(res, 404, { error: 'Repository not allowlisted' }, PRIVATE_NO_STORE);
      return;
    }
    const safe = sanitizeAssetPath(url.searchParams.get('path'), repo.rfcDir);
    const ref = url.searchParams.get('ref') ?? 'HEAD';
    if (!safe || !/^[a-zA-Z0-9._/-]+$/.test(ref)) {
      sendJson(res, 400, { error: 'Invalid asset path or ref' }, PRIVATE_NO_STORE);
      return;
    }
    const auth = await resolveReadAuth(repo, req);
    if (!auth.ok) {
      sendJson(res, auth.status, { error: auth.error }, PRIVATE_NO_STORE);
      return;
    }
    const { authToken, cacheHeader } = auth;

    const encodedAssetPath = safe.cleanPath
      .replace(/^\/+/, '')
      .split('/')
      .map((s) => encodeURIComponent(s))
      .join('/');
    const assetResp = await fetchFn(
      `https://api.github.com/repos/${repo.owner}/${repo.name}/contents/${encodedAssetPath}?ref=${encodeURIComponent(ref)}`,
      {
        headers: {
          Authorization: `Bearer ${authToken}`,
          Accept: 'application/vnd.github.raw+json',
          'User-Agent': 'a2ui-rfc-reviewer',
        },
      },
    );
    if (!assetResp.ok) {
      sendJson(res, assetResp.status, { error: 'Asset not found' }, PRIVATE_NO_STORE);
      return;
    }
    const buf = Buffer.from(await assetResp.arrayBuffer());
    res.writeHead(200, {
      'Content-Type': safe.contentType,
      'Cache-Control': cacheHeader,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    });
    res.end(buf);
  }

  function handleStaticSpa(pathname: string, res: http.ServerResponse): boolean {
    if (!config.staticDir) return false;
    const safeRel = path.posix.normalize(pathname).replace(/^\/+/, '');
    const candidate = path.join(config.staticDir, safeRel);
    if (
      candidate.startsWith(config.staticDir) &&
      fs.existsSync(candidate) &&
      fs.statSync(candidate).isFile()
    ) {
      const ext = path.extname(candidate).toLowerCase();
      const mimeMap: Record<string, string> = {
        '.html': 'text/html; charset=utf-8',
        '.js': 'application/javascript; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.json': 'application/json; charset=utf-8',
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
        '.woff2': 'font/woff2',
        '.woff': 'font/woff',
        '.ttf': 'font/ttf',
      };
      res.writeHead(200, {
        'Content-Type': mimeMap[ext] ?? 'application/octet-stream',
        'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
        ...(ext === '.html' ? { 'Content-Security-Policy': SPA_CSP } : {}),
      });
      fs.createReadStream(candidate).pipe(res);
      return true;
    }
    const indexHtml = path.join(config.staticDir, 'index.html');
    if (fs.existsSync(indexHtml)) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': SPA_CSP,
      });
      fs.createReadStream(indexHtml).pipe(res);
      return true;
    }
    return false;
  }

  async function handleWebhook(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const secret = config.githubWebhookSecret;
    if (!secret) {
      sendJson(res, 503, { error: 'Webhook endpoint is not configured' }, PRIVATE_NO_STORE);
      return;
    }
    const rawBody = await readRawBody(req);
    const sigHeader =
      typeof req.headers['x-hub-signature-256'] === 'string'
        ? req.headers['x-hub-signature-256']
        : undefined;
    if (!verifyGitHubWebhookSignature(rawBody, sigHeader, secret)) {
      sendJson(res, 401, { error: 'Invalid webhook signature' }, PRIVATE_NO_STORE);
      return;
    }
    let payload: unknown;
    try {
      payload = rawBody.length === 0 ? {} : JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw badRequest('Invalid JSON webhook payload');
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw badRequest('Webhook payload must be a JSON object');
    }
    const eventName =
      typeof req.headers['x-github-event'] === 'string'
        ? req.headers['x-github-event']
        : undefined;
    const parsed = parseGitHubWebhookEvent(eventName, payload as Record<string, unknown>);
    if (parsed === 'ping') {
      sendJson(res, 200, { ok: true }, PRIVATE_NO_STORE);
      return;
    }
    if (!parsed) {
      sendJson(res, 202, { ignored: true }, PRIVATE_NO_STORE);
      return;
    }
    const matched = resolveAllowedRepoCaseInsensitive(parsed.repo);
    if (!matched) {
      sendJson(res, 202, { ignored: true }, PRIVATE_NO_STORE);
      return;
    }
    await eventBus.publish({ ...parsed, repo: matched.canonicalKey });
    sendJson(res, 200, { ok: true }, PRIVATE_NO_STORE);
  }

  async function handleEvents(
    url: URL,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const repo = resolveAllowedRepo(url.searchParams.get('repo'));
    if (!repo) {
      sendJson(res, 404, { error: 'Repository not allowlisted' }, PRIVATE_NO_STORE);
      return;
    }
    const prNumber = Number(url.searchParams.get('pr'));
    if (!Number.isInteger(prNumber) || prNumber < 1) {
      sendJson(res, 400, { error: 'Missing or invalid pr parameter' }, PRIVATE_NO_STORE);
      return;
    }
    const auth = await resolveReadAuth(repo, req);
    if (!auth.ok) {
      sendJson(res, auth.status, { error: auth.error }, PRIVATE_NO_STORE);
      return;
    }
    if (!repo.publicReads) {
      const allowed = await canReadRepo(fetchFn, auth.authToken, repo);
      if (!allowed) {
        sendJson(res, 403, { error: 'Repository access denied' }, PRIVATE_NO_STORE);
        return;
      }
    }
    if (req.destroyed || res.destroyed || res.closed) {
      return;
    }

    const repoKey = `${repo.owner}/${repo.name}`;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'private, no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    });
    res.write(': connected\n\n');

    let closed = false;
    let unsubscribe: (() => void) | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let lifetimeTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (lifetimeTimer) {
        clearTimeout(lifetimeTimer);
        lifetimeTimer = null;
      }
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
    };

    req.on('close', cleanup);
    res.on('close', cleanup);

    unsubscribe = eventBus.subscribe(repoKey, prNumber, (notice) => {
      if (closed || res.writableEnded || res.destroyed) return;
      res.write(`event: pr-updated\ndata: ${JSON.stringify(notice)}\n\n`);
    });

    heartbeatTimer = setInterval(() => {
      if (closed || res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      res.write(': keepalive\n\n');
    }, sseHeartbeatMs);
    heartbeatTimer.unref?.();

    lifetimeTimer = setTimeout(() => {
      cleanup();
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    }, sseMaxLifetimeMs);
    lifetimeTimer.unref?.();
  }

  return async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', config.spaOrigin);
      const pathname = url.pathname;
      const method = req.method ?? 'GET';

      if (pathname === '/healthz' && method === 'GET') {
        sendJson(res, 200, { ok: true }, PRIVATE_NO_STORE);
        return;
      }
      if (pathname === '/api/webhook' && method === 'POST') {
        await handleWebhook(req, res);
        return;
      }
      if (config.webhookOnly) {
        sendJson(res, 404, { error: 'Not found' }, PRIVATE_NO_STORE);
        return;
      }
      if (
        !canonicalIsLoopback &&
        (method === 'GET' || method === 'HEAD') &&
        !pathname.startsWith('/api/') &&
        typeof req.headers.host === 'string'
      ) {
        const incomingHost = normalizeHostHeader(req.headers.host, canonicalOrigin.protocol);
        if (
          incomingHost &&
          incomingHost !== canonicalHost &&
          !isLoopbackHostHeader(incomingHost, canonicalOrigin.protocol)
        ) {
          const location = `${canonicalOrigin.origin}${pathname}${url.search}`;
          res.writeHead(302, {
            Location: location,
            'Cache-Control': PRIVATE_NO_STORE,
          });
          res.end();
          return;
        }
      }
      if (pathname === '/auth/login' && method === 'GET') {
        handleOAuthLogin(url, res);
        return;
      }
      if (pathname === '/auth/callback' && method === 'GET') {
        await handleOAuthCallback(url, req, res);
        return;
      }
      if (pathname === '/auth/logout' && method === 'POST') {
        await handleLogout(req, res);
        return;
      }
      if (pathname === '/api/repos' && method === 'GET') {
        await handleListRepos(req, res);
        return;
      }
      if (pathname === '/api/me' && method === 'GET') {
        await handleGetMe(url, req, res);
        return;
      }
      if (pathname === '/api/events' && method === 'GET') {
        await handleEvents(url, req, res);
        return;
      }
      if (pathname.startsWith('/api/op/') && method === 'GET') {
        await handleReadOp(pathname.slice('/api/op/'.length), url, req, res);
        return;
      }
      if (pathname === '/api/asset' && method === 'GET') {
        await handleAsset(url, req, res);
        return;
      }
      if (pathname.startsWith('/api/op/') && method === 'POST') {
        await handleMutationOp(pathname.slice('/api/op/'.length), req, res);
        return;
      }
      if (method === 'GET' && handleStaticSpa(pathname, res)) {
        return;
      }

      sendJson(res, 404, { error: 'Not found' }, PRIVATE_NO_STORE);
    } catch (err) {
      if (res.headersSent) {
        if (!res.writableEnded) {
          res.end();
        }
        return;
      }
      const e = err as Error & { status?: number; code?: string; rateLimitReset?: string | null };
      const status = e.status && e.status >= 400 && e.status < 600 ? e.status : 500;
      sendJson(
        res,
        status,
        {
          error: e.message,
          ...(e.code ? { code: e.code } : {}),
          ...(e.rateLimitReset ? { rateLimitReset: e.rateLimitReset } : {}),
        },
        PRIVATE_NO_STORE,
      );
    }
  };
}

function startServer(): void {
  const port = Number(process.env.PORT ?? 8080);
  const spaOrigin = process.env.SPA_ORIGIN || `http://localhost:${port}`;
  const defaultAllowed = JSON.stringify([
    {
      owner: 'a2ui-project',
      name: 'rfc',
      displayName: 'A2UI RFCs',
      rfcDir: 'rfcs',
      publicReads: false,
      installationId: null,
      indexPath: 'rfcs/index.json',
      reviewersPath: '.github/rfc-reviewers.json',
      isDefault: true,
    },
  ]);
  const allowedRepos = parseAllowedRepos(process.env.ALLOWED_REPOS || defaultAllowed);
  const keyRing = parseKeyRing(
    process.env.COOKIE_ENCRYPTION_KEY ?? crypto.randomBytes(32).toString('base64'),
  );
  const webhookOnly = process.env.WEBHOOK_ONLY === 'true';
  const useFirestore = process.env.SESSION_STORE === 'firestore';
  const sessionStore: SessionStore = useFirestore
    ? new FirestoreSessionStore(
        keyRing,
        'sessions',
        undefined,
        process.env.FIRESTORE_DATABASE_ID,
      )
    : new MemorySessionStore(keyRing);
  const useFirestoreEvents =
    process.env.EVENT_BUS === 'firestore' ||
    useFirestore ||
    (webhookOnly && process.env.EVENT_BUS !== 'memory');
  const eventBus: PrEventBus = useFirestoreEvents
    ? new FirestorePrEventBus({ databaseId: process.env.FIRESTORE_DATABASE_ID })
    : new MemoryPrEventBus();

  const defaultStaticCandidates = [
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../app/dist'),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../app/dist'),
  ];
  const staticDir =
    process.env.STATIC_DIR ??
    defaultStaticCandidates.find((p) => fs.existsSync(p)) ??
    defaultStaticCandidates[0]!;

  const handler = createProxyHandler({
    spaOrigin,
    allowedRepos,
    keyRing,
    sessionStore,
    eventBus,
    githubClientId: process.env.GITHUB_CLIENT_ID ?? '',
    githubClientSecret: process.env.GITHUB_CLIENT_SECRET ?? '',
    githubAppId: process.env.GITHUB_APP_ID ?? '',
    githubAppPrivateKeyPem: process.env.GITHUB_APP_PRIVATE_KEY ?? '',
    githubWebhookSecret: process.env.GITHUB_WEBHOOK_SECRET ?? '',
    webhookOnly,
    staticDir,
  });

  const server = http.createServer(handler);
  server.listen(port, () => {
    console.log(
      `A2UI RFC proxy listening on ${spaOrigin} (port ${port}${webhookOnly ? ', webhook-only' : ''})`,
    );
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer();
}
