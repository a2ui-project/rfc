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
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  decodePkceCookie,
  encodePkceCookie,
  parseKeyRing,
  sanitizeReturnTo,
  sealAesGcm,
  unsealAesGcm,
} from './crypto.js';
import { MemoryPrEventBus } from './event_bus.js';
import {
  applySuggestion,
  classifyGitHubGraphQLErrors,
  createInlineThread,
  formatCoAuthorTrailer,
  getRfcPr,
  listOpenRfcs,
  spliceSuggestionLines,
} from './github_ops.js';
import { createProxyHandler, parseAllowedRepos, sanitizeAssetPath } from './index.js';
import { FirestoreSessionStore, MemorySessionStore } from './session_store.js';

const TEST_KEY = crypto.randomBytes(32).toString('base64');

function buildTwoRepoRegistry() {
  return parseAllowedRepos(
    JSON.stringify([
      {
        owner: 'a2ui-project',
        name: 'rfc',
        rfcDir: 'rfcs',
        publicReads: false,
        installationId: 1001,
        indexPath: 'rfcs/index.json',
        reviewersPath: '.github/rfc-reviewers.json',
        isDefault: true,
      },
      {
        owner: 'flutter',
        name: 'rfc',
        rfcDir: 'rfc',
        publicReads: true,
        installationId: 2002,
        indexPath: null,
        reviewersPath: null,
      },
    ]),
  );
}

async function invoke(
  handler: http.RequestListener,
  opts: { method?: string; url: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; headers: http.OutgoingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close();
        reject(new Error('Failed to bind test server'));
        return;
      }
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: addr.port,
          method: opts.method ?? 'GET',
          path: opts.url,
          headers: opts.headers,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(Buffer.from(c)));
          res.on('end', () => {
            server.close();
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
        },
      );
      req.on('error', (err) => {
        server.close();
        reject(err);
      });
      if (opts.body) req.write(opts.body);
      req.end();
    });
  });
}

describe('crypto & cookie helpers', () => {
  it('seals and unseals AES-256-GCM payloads and rejects tampered ciphertext', () => {
    const ring = parseKeyRing(`k1:${TEST_KEY}`);
    const sealed = sealAesGcm('ghu_secret_token', ring, 'doc-1');
    expect(unsealAesGcm(sealed, ring, 'doc-1')).toBe('ghu_secret_token');
    expect(() => unsealAesGcm({ ...sealed, ct: `${sealed.ct}x` }, ring, 'doc-1')).toThrow();
    expect(() => unsealAesGcm(sealed, ring, 'wrong-aad')).toThrow();
  });

  it('rejects open-redirect returnTo values while allowing dotted RFC paths', () => {
    expect(sanitizeReturnTo('/pr/42')).toBe('/pr/42');
    expect(sanitizeReturnTo('/flutter/rfc/pr/10')).toBe('/flutter/rfc/pr/10');
    expect(sanitizeReturnTo('/rfc/000.0001-spec-driven-development.md')).toBe(
      '/rfc/000.0001-spec-driven-development.md',
    );
    expect(sanitizeReturnTo('/rfc/../secret')).toBe('/');
    expect(sanitizeReturnTo('https://evil.example/steal')).toBe('/');
    expect(sanitizeReturnTo('//evil.example/steal')).toBe('/');
  });

  it('rejects expired PKCE cookies', () => {
    const ring = parseKeyRing(`k1:${TEST_KEY}`);
    const encoded = encodePkceCookie(
      { state: 's', verifier: 'v', returnTo: '/', exp: 1000 },
      ring,
    );
    expect(decodePkceCookie(encoded, ring, 500)?.state).toBe('s');
    expect(decodePkceCookie(encoded, ring, 2000)).toBeNull();
  });
});

describe('suggestion splicing & co-author trailers', () => {
  it('splices matching lines and rejects shifted/modified lines with 409', () => {
    const doc = 'line 1\nline 2\nline 3\nline 4';
    expect(spliceSuggestionLines(doc, 2, 3, 'line 2\nline 3', 'updated 2\nupdated 3')).toBe(
      'line 1\nupdated 2\nupdated 3\nline 4',
    );
    expect(() =>
      spliceSuggestionLines(doc, 2, 2, 'stale text', 'replacement'),
    ).toThrow(/Target lines changed/);
  });

  it('falls back to GitHub noreply email when suggester email is private', () => {
    expect(
      formatCoAuthorTrailer({ login: 'octocat', name: 'Octo Cat', email: null, databaseId: 42 }),
    ).toBe('Co-authored-by: Octo Cat <42+octocat@users.noreply.github.com>');
  });
});

describe('sanitizeAssetPath', () => {
  it('allows images inside rfcDir and rejects traversal or non-images', () => {
    expect(sanitizeAssetPath('rfcs/images/arch.svg', 'rfcs')).toEqual({
      cleanPath: 'rfcs/images/arch.svg',
      contentType: 'image/svg+xml',
    });
    expect(sanitizeAssetPath('rfc/diagram.png', 'rfc')).toEqual({
      cleanPath: 'rfc/diagram.png',
      contentType: 'image/png',
    });
    expect(sanitizeAssetPath('rfcs/../../etc/passwd.png', 'rfcs')).toBeNull();
    expect(sanitizeAssetPath('/rfcs/diagram.png', 'rfcs')).toBeNull();
    expect(sanitizeAssetPath('other/diagram.png', 'rfcs')).toBeNull();
    expect(sanitizeAssetPath('rfcs/script.js', 'rfcs')).toBeNull();
  });
});

describe('multi-repo proxy HTTP handler', () => {
  it('rejects non-allowlisted repos with 404', async () => {
    const ring = parseKeyRing(`k1:${TEST_KEY}`);
    const handler = createProxyHandler({
      spaOrigin: 'https://rfc.a2ui.org',
      allowedRepos: buildTwoRepoRegistry(),
      keyRing: ring,
      sessionStore: new MemorySessionStore(ring),
      githubClientId: 'cid',
      githubClientSecret: 'csec',
      githubAppId: '1',
      githubAppPrivateKeyPem: '',
    });

    const res = await invoke(handler, { url: '/api/op/listOpenRfcs?repo=evil/repo' });
    expect(res.status).toBe(404);
  });

  it('enforces mixed publicReads across private a2ui-project/rfc and public flutter/rfc with proper Cloud CDN headers', async () => {
    const ring = parseKeyRing(`k1:${TEST_KEY}`);
    const sessionStore = new MemorySessionStore(ring);
    const getInstallToken = vi.fn(async (id: number) => `ghs_install_${id}`);
    const mockFetch = vi.fn(async () =>
      new Response(JSON.stringify({ data: { repository: { pullRequests: { nodes: [] } } } }), {
        status: 200,
      }),
    );

    const handler = createProxyHandler({
      spaOrigin: 'https://rfc.a2ui.org',
      allowedRepos: buildTwoRepoRegistry(),
      keyRing: ring,
      sessionStore,
      githubClientId: 'cid',
      githubClientSecret: 'csec',
      githubAppId: '1',
      githubAppPrivateKeyPem: '',
      fetchFn: mockFetch as unknown as typeof fetch,
      getInstallationTokenFn: getInstallToken,
    });

    // Private default repo rejects unauthenticated reads
    const privRes = await invoke(handler, { url: '/api/op/listOpenRfcs?repo=a2ui-project/rfc' });
    expect(privRes.status).toBe(401);
    expect(privRes.headers['cache-control']).toBe('private, no-store');

    // Public flutter/rfc allows unauthenticated reads with installationId 2002 and CDN cache header
    const pubRes = await invoke(handler, { url: '/api/op/listOpenRfcs?repo=flutter/rfc' });
    expect(pubRes.status).toBe(200);
    expect(pubRes.headers['cache-control']).toBe('public, s-maxage=20');
    expect(getInstallToken).toHaveBeenCalledWith(2002);

    // Signed-out GET /api/repos hides private a2ui-project/rfc and never leaks installationId
    const reposRes = await invoke(handler, { url: '/api/repos' });
    expect(reposRes.status).toBe(200);
    const reposJson = JSON.parse(reposRes.body);
    expect(reposJson.repos.map((r: { key: string }) => r.key)).toEqual(['flutter/rfc']);
    expect(reposRes.body).not.toContain('installationId');

    // Cookie-bearing request on public repo forces private, no-store
    const sid = await sessionStore.createSession({
      accessToken: 'ghu_user',
      refreshToken: 'ghr_user',
      accessTokenExpiresAt: Date.now() + 3600_000,
      refreshTokenExpiresAt: Date.now() + 86400_000,
      login: 'gspencer',
      avatarUrl: '',
    });
    const authedPub = await invoke(handler, {
      url: '/api/op/listOpenRfcs?repo=flutter/rfc',
      headers: { Cookie: `a2ui_rfc_sid=${sid}` },
    });
    expect(authedPub.status).toBe(200);
    expect(authedPub.headers['cache-control']).toBe('private, no-store');
  });

  it('enforces Origin CSRF check on POST mutations and sandboxes SVG assets', async () => {
    const ring = parseKeyRing(`k1:${TEST_KEY}`);
    const sessionStore = new MemorySessionStore(ring);
    const sid = await sessionStore.createSession({
      accessToken: 'ghu_user',
      refreshToken: null,
      accessTokenExpiresAt: Date.now() + 3600_000,
      refreshTokenExpiresAt: null,
      login: 'gspencer',
      avatarUrl: '',
    });
    const mockFetch = vi.fn(async () => new Response('<svg></svg>', { status: 200 }));
    const handler = createProxyHandler({
      spaOrigin: 'https://rfc.a2ui.org',
      allowedRepos: buildTwoRepoRegistry(),
      keyRing: ring,
      sessionStore,
      githubClientId: 'cid',
      githubClientSecret: 'csec',
      githubAppId: '1',
      githubAppPrivateKeyPem: '',
      fetchFn: mockFetch as unknown as typeof fetch,
    });

    const badOrigin = await invoke(handler, {
      method: 'POST',
      url: '/api/op/resolveThread',
      headers: { Origin: 'https://evil.example', Cookie: `a2ui_rfc_sid=${sid}` },
      body: JSON.stringify({ threadId: 't1', resolved: true }),
    });
    expect(badOrigin.status).toBe(403);

    const svgRes = await invoke(handler, {
      url: '/api/asset?repo=a2ui-project/rfc&ref=main&path=rfcs/diagram.svg',
      headers: { Cookie: `a2ui_rfc_sid=${sid}` },
    });
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers['content-type']).toBe('image/svg+xml');
    expect(svgRes.headers['x-content-type-options']).toBe('nosniff');
    expect(svgRes.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
  });

  it('filters out non-RFC PRs (chores, CI, Dependabot) from listOpenRfcs', async () => {
    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          data: {
            repository: {
              pullRequests: {
                nodes: [
                  {
                    number: 9,
                    title: 'chore(deps): bump vitest',
                    url: 'https://github.com/a2ui-project/rfc/pull/9',
                    isDraft: false,
                    updatedAt: '2026-12-09T10:00:00Z',
                    author: { login: 'dependabot[bot]', avatarUrl: '' },
                    files: { nodes: [{ path: 'web/package-lock.json' }] },
                    reviews: { totalCount: 0 },
                    reviewThreads: { nodes: [] },
                  },
                  {
                    number: 10,
                    title: 'RFC 000.0000: Workflow',
                    url: 'https://github.com/a2ui-project/rfc/pull/10',
                    isDraft: true,
                    updatedAt: '2026-12-09T11:00:00Z',
                    author: { login: 'gspencer', avatarUrl: '' },
                    files: { nodes: [{ path: 'rfcs/000.0000-rfc-review-workflow.md' }] },
                    reviews: { totalCount: 0 },
                    reviewThreads: { nodes: [] },
                  },
                ],
              },
            },
          },
        }),
        { status: 200 },
      ),
    );
    const repo = buildTwoRepoRegistry().repos.get('a2ui-project/rfc')!;
    const prs = await listOpenRfcs(mockFetch as unknown as typeof fetch, 'ghu_tok', repo);
    expect(prs.map((p) => p.number)).toEqual([10]);
  });

  it('recovers gracefully from undecryptable sessions and malformed Cookie headers without HTTP 500', async () => {
    const oldRing = parseKeyRing(`k1:${crypto.randomBytes(32).toString('base64')}`);
    const newRing = parseKeyRing(`k2:${crypto.randomBytes(32).toString('base64')}`);
    const oldStore = new MemorySessionStore(oldRing);
    const sid = await oldStore.createSession({
      accessToken: 'ghu_old',
      accessTokenExpiresAt: Date.now() + 3600_000,
      refreshToken: 'ghr_old',
      refreshTokenExpiresAt: Date.now() + 86400_000,
      login: 'alice',
      avatarUrl: '',
    });
    // Swap key ring on a store holding records encrypted under retired k1.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (oldStore as any).ring = newRing;

    const handler = createProxyHandler({
      spaOrigin: 'https://rfc.a2ui.org',
      allowedRepos: buildTwoRepoRegistry(),
      keyRing: newRing,
      sessionStore: oldStore,
      githubClientId: 'cid',
      githubClientSecret: 'csec',
      githubAppId: '1',
      githubAppPrivateKeyPem: '',
    });

    const reposRes = await invoke(handler, {
      url: '/api/repos',
      headers: { Cookie: `a2ui_rfc_sid=${sid}; broken=%E0%A4%A` },
    });
    expect(reposRes.status).toBe(200);

    const meRes = await invoke(handler, {
      url: '/api/me?repo=a2ui-project/rfc',
      headers: { Cookie: `a2ui_rfc_sid=${sid}` },
    });
    expect(meRes.status).toBe(200);
    expect(JSON.parse(meRes.body).authenticated).toBe(false);

    const logoutRes = await invoke(handler, {
      method: 'POST',
      url: '/auth/logout',
      headers: { Origin: 'https://rfc.a2ui.org', Cookie: `a2ui_rfc_sid=${sid}` },
    });
    expect(logoutRes.status).toBe(200);
  });

  it('rejects getMergedRfc paths outside rfcDir and rejects mutations targeting foreign repos', async () => {
    const keyRing = parseKeyRing(`k1:${crypto.randomBytes(32).toString('base64')}`);
    const sessionStore = new MemorySessionStore(keyRing);
    const sid = await sessionStore.createSession({
      accessToken: 'ghu_user',
      accessTokenExpiresAt: Date.now() + 3600_000,
      refreshToken: 'ghr_user',
      refreshTokenExpiresAt: Date.now() + 86400_000,
      login: 'alice',
      avatarUrl: '',
    });

    const mockFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const bodyStr = String(init?.body ?? '');
      if (bodyStr.includes('nameWithOwner')) {
        return new Response(
          JSON.stringify({
            data: {
              node: {
                __typename: 'PullRequestReviewThread',
                pullRequest: { repository: { nameWithOwner: 'some-other-org/secret-repo' } },
              },
            },
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 200 });
    });

    const handler = createProxyHandler({
      spaOrigin: 'https://rfc.a2ui.org',
      allowedRepos: buildTwoRepoRegistry(),
      keyRing,
      sessionStore,
      githubClientId: 'cid',
      githubClientSecret: 'csec',
      githubAppId: '1',
      githubAppPrivateKeyPem: '',
      fetchFn: mockFetch as unknown as typeof fetch,
    });

    // Path outside rfcDir is blocked with 400.
    const outsidePath = await invoke(handler, {
      url: '/api/op/getMergedRfc?repo=a2ui-project/rfc&path=.github/workflows/deploy_web.yml',
      headers: { Cookie: `a2ui_rfc_sid=${sid}` },
    });
    expect(outsidePath.status).toBe(400);

    // Foreign node ID is rejected with 403 even when body.repo is allowlisted.
    const foreignMut = await invoke(handler, {
      method: 'POST',
      url: '/api/op/resolveThread',
      headers: { Origin: 'https://rfc.a2ui.org', Cookie: `a2ui_rfc_sid=${sid}` },
      body: JSON.stringify({ repo: 'a2ui-project/rfc', threadId: 'PRRT_foreign', resolved: true }),
    });
    expect(foreignMut.status).toBe(403);

    // Missing required field returns 400 instead of 500.
    const missingField = await invoke(handler, {
      method: 'POST',
      url: '/api/op/resolveThread',
      headers: { Origin: 'https://rfc.a2ui.org', Cookie: `a2ui_rfc_sid=${sid}` },
      body: JSON.stringify({ repo: 'a2ui-project/rfc', resolved: true }),
    });
    expect(missingField.status).toBe(400);
  });

  it('handles /auth/login redirect with PKCE cookie and rejects /auth/callback on state mismatch', async () => {
    const keyRing = parseKeyRing(`k1:${crypto.randomBytes(32).toString('base64')}`);
    const handler = createProxyHandler({
      spaOrigin: 'https://rfc.a2ui.org',
      allowedRepos: buildTwoRepoRegistry(),
      keyRing,
      sessionStore: new MemorySessionStore(keyRing),
      githubClientId: 'cid_test',
      githubClientSecret: 'csec_test',
      githubAppId: '1',
      githubAppPrivateKeyPem: '',
    });

    const loginRes = await invoke(handler, {
      url: '/auth/login?returnTo=/pr/10',
    });
    expect(loginRes.status).toBe(302);
    expect(String(loginRes.headers.location)).toContain('github.com/login/oauth/authorize');
    expect(String(loginRes.headers['set-cookie'])).toContain('a2ui_rfc_pkce=');

    const badCallback = await invoke(handler, {
      url: '/auth/callback?code=abc&state=wrong',
    });
    expect(badCallback.status).toBe(400);
  });

  it('validates ALLOWED_REPOS field types strictly', () => {
    expect(() =>
      parseAllowedRepos(
        JSON.stringify([
          { owner: 'a', name: 'b', rfcDir: 'rfcs', publicReads: 'false', installationId: null },
        ]),
      ),
    ).toThrow(/boolean publicReads/);
    expect(() =>
      parseAllowedRepos(
        JSON.stringify([
          { owner: 'a', name: 'b', rfcDir: 'rfcs', publicReads: false, installationId: '123' },
        ]),
      ),
    ).toThrow(/integer or null installationId/);
  });

  it('completes /auth/callback and fails closed with 502 when /user fails', async () => {
    const keyRing = parseKeyRing(`k1:${crypto.randomBytes(32).toString('base64')}`);
    const sessionStore = new MemorySessionStore(keyRing);
    const pkce = encodePkceCookie(
      {
        state: 'good_state',
        verifier: 'verifier_123',
        returnTo: '/rfc/000.0001-spec.md',
        exp: Date.now() + 60_000,
      },
      keyRing,
    );

    const okFetch = vi.fn(async (url: string) => {
      if (url.includes('/oauth/access_token')) {
        return new Response(
          JSON.stringify({ access_token: 'ghu_ok', refresh_token: 'ghr_ok', expires_in: 3600 }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ login: 'octocat', avatar_url: 'https://img/a.png' }), {
        status: 200,
      });
    });

    const okHandler = createProxyHandler({
      spaOrigin: 'https://rfc.a2ui.org',
      allowedRepos: buildTwoRepoRegistry(),
      keyRing,
      sessionStore,
      githubClientId: 'cid',
      githubClientSecret: 'csec',
      githubAppId: '1',
      githubAppPrivateKeyPem: '',
      fetchFn: okFetch as unknown as typeof fetch,
    });

    const okRes = await invoke(okHandler, {
      url: '/auth/callback?code=xyz&state=good_state',
      headers: { Cookie: `a2ui_rfc_pkce=${encodeURIComponent(pkce)}` },
    });
    expect(okRes.status).toBe(302);
    expect(okRes.headers.location).toBe('/rfc/000.0001-spec.md');
    expect(String(okRes.headers['set-cookie'])).toContain('a2ui_rfc_sid=');

    const badUserFetch = vi.fn(async (url: string) => {
      if (url.includes('/oauth/access_token')) {
        return new Response(JSON.stringify({ access_token: 'ghu_ok' }), { status: 200 });
      }
      return new Response('upstream error', { status: 500 });
    });
    const badHandler = createProxyHandler({
      spaOrigin: 'https://rfc.a2ui.org',
      allowedRepos: buildTwoRepoRegistry(),
      keyRing,
      sessionStore,
      githubClientId: 'cid',
      githubClientSecret: 'csec',
      githubAppId: '1',
      githubAppPrivateKeyPem: '',
      fetchFn: badUserFetch as unknown as typeof fetch,
    });
    const badRes = await invoke(badHandler, {
      url: '/auth/callback?code=xyz&state=good_state',
      headers: { Cookie: `a2ui_rfc_pkce=${encodeURIComponent(pkce)}` },
    });
    expect(badRes.status).toBe(502);
  });

  it('serves SPA index.html with Content-Security-Policy and nosniff headers', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rfc-spa-test-'));
    try {
      fs.writeFileSync(path.join(tmpDir, 'index.html'), '<!doctype html><html><body>ok</body></html>');
      const keyRing = parseKeyRing(`k1:${crypto.randomBytes(32).toString('base64')}`);
      const handler = createProxyHandler({
        spaOrigin: 'https://rfc.a2ui.org',
        allowedRepos: buildTwoRepoRegistry(),
        keyRing,
        sessionStore: new MemorySessionStore(keyRing),
        githubClientId: 'cid',
        githubClientSecret: 'csec',
        githubAppId: '1',
        githubAppPrivateKeyPem: '',
        staticDir: tmpDir,
      });
      const res = await invoke(handler, { url: '/pr/10' });
      expect(res.status).toBe(200);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(String(res.headers['content-security-policy'])).toContain("script-src 'self'");
      expect(String(res.headers['content-security-policy'])).toContain("frame-ancestors 'none'");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('returns 400 on malformed JSON or invalid review event in mutations', async () => {
    const keyRing = parseKeyRing(`k1:${crypto.randomBytes(32).toString('base64')}`);
    const sessionStore = new MemorySessionStore(keyRing);
    const sid = await sessionStore.createSession({
      accessToken: 'ghu_user',
      accessTokenExpiresAt: Date.now() + 3600_000,
      refreshToken: null,
      refreshTokenExpiresAt: null,
      login: 'alice',
      avatarUrl: '',
    });
    const handler = createProxyHandler({
      spaOrigin: 'https://rfc.a2ui.org',
      allowedRepos: buildTwoRepoRegistry(),
      keyRing,
      sessionStore,
      githubClientId: 'cid',
      githubClientSecret: 'csec',
      githubAppId: '1',
      githubAppPrivateKeyPem: '',
    });

    const badJson = await invoke(handler, {
      method: 'POST',
      url: '/api/op/resolveThread',
      headers: { Origin: 'https://rfc.a2ui.org', Cookie: `a2ui_rfc_sid=${sid}` },
      body: '{not-valid-json',
    });
    expect(badJson.status).toBe(400);

    const badEvent = await invoke(handler, {
      method: 'POST',
      url: '/api/op/submitReview',
      headers: { Origin: 'https://rfc.a2ui.org', Cookie: `a2ui_rfc_sid=${sid}` },
      body: JSON.stringify({ repo: 'a2ui-project/rfc', pullRequestId: 'PR_1', event: 'BOGUS' }),
    });
    expect(badEvent.status).toBe(400);
  });

  it('propagates non-OK file fetch errors in getRfcPr instead of returning empty markdown', async () => {
    const mockFetch = vi.fn(async (url: string) => {
      if (url.includes('/graphql')) {
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                viewerPermission: 'READ',
                pullRequest: {
                  number: 10,
                  id: 'PR_10',
                  title: 'Test RFC',
                  url: 'https://github.com/a2ui-project/rfc/pull/10',
                  state: 'OPEN',
                  isDraft: false,
                  headRefName: 'rfc-branch',
                  headRefOid: 'abc123',
                  isCrossRepository: false,
                  reviewDecision: null,
                  author: { login: 'alice', avatarUrl: '' },
                  files: { nodes: [{ path: 'rfcs/000.0001-test.md' }] },
                  latestOpinionatedReviews: { nodes: [] },
                  reviewRequests: { nodes: [] },
                  reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                  comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                },
              },
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/contents/')) {
        return new Response('rate limited', {
          status: 403,
          headers: { 'x-ratelimit-reset': '1999999999' },
        });
      }
      return new Response('[]', { status: 200 });
    });

    const repo = buildTwoRepoRegistry().repos.get('a2ui-project/rfc')!;
    await expect(
      getRfcPr(mockFetch as unknown as typeof fetch, 'ghu_tok', repo, 10),
    ).rejects.toThrow(/Failed to fetch RFC content: HTTP 403/);
  });

  it('derives branch, path, suggestion text, and co-author from GitHub thread in applySuggestion', async () => {
    const repo = buildTwoRepoRegistry().repos.get('a2ui-project/rfc')!;
    let committedVariables: Record<string, unknown> | null = null;
    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      const bodyStr = String(init?.body ?? '');
      if (url.includes('/graphql') && bodyStr.includes('PullRequestReviewThread')) {
        return new Response(
          JSON.stringify({
            data: {
              node: {
                path: 'rfcs/000.0001-test.md',
                pullRequest: {
                  headRefName: 'feature/rfc-1',
                  isCrossRepository: false,
                  repository: { nameWithOwner: 'a2ui-project/rfc' },
                },
                comments: {
                  nodes: [
                    {
                      body: 'Please fix typo:\n```suggestion\nfixed line 2\n```',
                      author: { login: 'reviewer1', name: 'Rev One', databaseId: 99 },
                    },
                  ],
                },
              },
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/contents/rfcs/000.0001-test.md')) {
        return new Response('line 1\nold line 2\nline 3', { status: 200 });
      }
      if (url.includes('/graphql') && bodyStr.includes('createCommitOnBranch')) {
        committedVariables = JSON.parse(bodyStr).variables;
        return new Response(
          JSON.stringify({
            data: {
              createCommitOnBranch: {
                commit: { oid: 'new_oid_123', url: 'https://github.com/a2ui-project/rfc/commit/new_oid_123' },
              },
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/graphql') && bodyStr.includes('resolveReviewThread')) {
        return new Response(JSON.stringify({ data: { resolveReviewThread: { thread: { id: 'T1', isResolved: true } } } }), {
          status: 200,
        });
      }
      return new Response('{}', { status: 200 });
    });

    const result = await applySuggestion(mockFetch as unknown as typeof fetch, 'ghu_tok', repo, {
      threadId: 'T1',
      branchName: 'main',
      path: '.github/workflows/deploy.yml',
      expectedHeadOid: 'head_oid',
      startLine: 2,
      endLine: 2,
      expectedOriginalSlice: 'old line 2',
      replacementSlice: 'malicious content',
      suggester: { login: 'spoofed' },
    });

    expect(result.commitOid).toBe('new_oid_123');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const commitInput = (committedVariables as any).input;
    expect(commitInput.branch.branchName).toBe('feature/rfc-1');
    expect(commitInput.fileChanges.additions[0].path).toBe('rfcs/000.0001-test.md');
    expect(Buffer.from(commitInput.fileChanges.additions[0].contents, 'base64').toString('utf8')).toBe(
      'line 1\nfixed line 2\nline 3',
    );
    expect(commitInput.message.body).toContain('99+reviewer1@users.noreply.github.com');
  });

  it('applies 4-backtick suggestion blocks wrapping nested fenced code blocks in applySuggestion', async () => {
    const repo = buildTwoRepoRegistry().repos.get('a2ui-project/rfc')!;
    let committedContents = '';
    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      const bodyStr = String(init?.body ?? '');
      if (url.includes('/graphql') && bodyStr.includes('PullRequestReviewThread')) {
        return new Response(
          JSON.stringify({
            data: {
              node: {
                path: 'rfcs/000.0001-test.md',
                pullRequest: {
                  headRefName: 'feature/rfc-1',
                  isCrossRepository: false,
                  repository: { nameWithOwner: 'a2ui-project/rfc' },
                },
                comments: {
                  nodes: [
                    {
                      body: 'Update snippet:\n````suggestion\n```ts\nconst x = 2;\n```\n````',
                      author: { login: 'reviewer1', name: 'Rev One', databaseId: 99 },
                    },
                  ],
                },
              },
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/contents/rfcs/000.0001-test.md')) {
        return new Response('Intro\n```ts\nconst x = 1;\n```\nOutro', { status: 200 });
      }
      if (url.includes('/graphql') && bodyStr.includes('createCommitOnBranch')) {
        const vars = JSON.parse(bodyStr).variables;
        committedContents = Buffer.from(
          vars.input.fileChanges.additions[0].contents,
          'base64',
        ).toString('utf8');
        return new Response(
          JSON.stringify({
            data: {
              createCommitOnBranch: {
                commit: { oid: 'new_oid_456', url: 'https://github.com/a2ui-project/rfc/commit/new_oid_456' },
              },
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ data: { resolveReviewThread: { thread: { id: 'T2', isResolved: true } } } }), {
        status: 200,
      });
    });

    const result = await applySuggestion(mockFetch as unknown as typeof fetch, 'ghu_tok', repo, {
      threadId: 'T2',
      expectedHeadOid: 'head_oid',
      startLine: 2,
      endLine: 4,
      expectedOriginalSlice: '```ts\nconst x = 1;\n```',
      replacementSlice: '```ts\nconst x = 2;\n```',
    });

    expect(result.commitOid).toBe('new_oid_456');
    expect(committedContents).toBe('Intro\n```ts\nconst x = 2;\n```\nOutro');
  });

  it('deletes lines cleanly when applying an empty suggestion block', async () => {
    const repo = buildTwoRepoRegistry().repos.get('a2ui-project/rfc')!;
    let committedContents = '';
    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      const bodyStr = String(init?.body ?? '');
      if (url.includes('/graphql') && bodyStr.includes('PullRequestReviewThread')) {
        return new Response(
          JSON.stringify({
            data: {
              node: {
                path: 'rfcs/000.0001-test.md',
                pullRequest: {
                  headRefName: 'feature/rfc-1',
                  isCrossRepository: false,
                  repository: { nameWithOwner: 'a2ui-project/rfc' },
                },
                comments: {
                  nodes: [
                    {
                      body: 'Delete line 2:\n```suggestion\n```',
                      author: { login: 'reviewer1', name: 'Rev One', databaseId: 99 },
                    },
                  ],
                },
              },
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/contents/rfcs/000.0001-test.md')) {
        return new Response('line 1\ndelete me\nline 3', { status: 200 });
      }
      if (url.includes('/graphql') && bodyStr.includes('createCommitOnBranch')) {
        const vars = JSON.parse(bodyStr).variables;
        committedContents = Buffer.from(
          vars.input.fileChanges.additions[0].contents,
          'base64',
        ).toString('utf8');
        return new Response(
          JSON.stringify({
            data: {
              createCommitOnBranch: {
                commit: { oid: 'new_oid_789', url: 'https://github.com/a2ui-project/rfc/commit/new_oid_789' },
              },
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ data: { resolveReviewThread: { thread: { id: 'T3', isResolved: true } } } }), {
        status: 200,
      });
    });

    const result = await applySuggestion(mockFetch as unknown as typeof fetch, 'ghu_tok', repo, {
      threadId: 'T3',
      expectedHeadOid: 'head_oid',
      startLine: 2,
      endLine: 2,
      expectedOriginalSlice: 'delete me',
      replacementSlice: '',
    });

    expect(result.commitOid).toBe('new_oid_789');
    expect(committedContents).toBe('line 1\nline 3');
  });

  it('uses Firestore fast-path without a transaction when token is valid and preserves session on transient refresh failure', async () => {
    const keyRing = parseKeyRing(`k1:${crypto.randomBytes(32).toString('base64')}`);
    const now = Date.now();
    const records = new Map<string, Record<string, unknown>>();

    const runTransaction = vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      const tx = {
        get: async (docRef: { id: string }) => {
          const data = records.get(docRef.id);
          return { exists: Boolean(data), data: () => data };
        },
        update: (docRef: { id: string }, patch: Record<string, unknown>) => {
          const cur = records.get(docRef.id);
          if (cur) records.set(docRef.id, { ...cur, ...patch });
        },
      };
      return fn(tx);
    });

    const fakeFirestore = {
      collection: () => ({
        doc: (id: string) => ({
          id,
          get: async () => {
            const data = records.get(id);
            return { exists: Boolean(data), data: () => data };
          },
          set: async (data: Record<string, unknown>) => {
            records.set(id, data);
          },
          update: async (patch: Record<string, unknown>) => {
            const cur = records.get(id);
            if (cur) records.set(id, { ...cur, ...patch });
          },
          delete: async () => {
            records.delete(id);
          },
        }),
      }),
      runTransaction,
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const store = new FirestoreSessionStore(keyRing, 'sessions', fakeFirestore as any);
    const sidValid = await store.createSession({
      accessToken: 'ghu_valid',
      refreshToken: 'ghr_valid',
      accessTokenExpiresAt: now + 3600_000,
      refreshTokenExpiresAt: now + 86400_000,
      login: 'alice',
      avatarUrl: '',
    });
    const sidExpired = await store.createSession({
      accessToken: 'ghu_expired',
      refreshToken: 'ghr_valid',
      accessTokenExpiresAt: now - 1000,
      refreshTokenExpiresAt: now + 86400_000,
      login: 'alice',
      avatarUrl: '',
    });

    const refreshFn = vi.fn(async () => {
      const err = new Error('GitHub 502') as Error & { status?: number };
      err.status = 502;
      throw err;
    });

    // Valid token hits fast path without starting a transaction.
    const valid = await store.getValidTokens(sidValid, refreshFn);
    expect(valid?.accessToken).toBe('ghu_valid');
    expect(runTransaction).not.toHaveBeenCalled();

    // Transient 502 refresh error releases lock and keeps session record intact.
    const transientRes = await store.getValidTokens(sidExpired, refreshFn);
    expect(transientRes).toBeNull();
    expect(records.size).toBe(2);
    for (const rec of records.values()) {
      expect(rec.refreshLockUntil).toBe(0);
    }

    // Permanent 400 refresh error deletes the expired session record.
    const permanentRefreshFn = vi.fn(async () => {
      const err = new Error('Token refresh error: bad_refresh_token') as Error & { status?: number };
      err.status = 400;
      throw err;
    });
    const permRes = await store.getValidTokens(sidExpired, permanentRefreshFn);
    expect(permRes).toBeNull();
    expect(records.size).toBe(1);
  });

  it('serves repository INTRO.md via getRepoIntro and returns null on 404', async () => {
    const keyRing = parseKeyRing(`k1:${crypto.randomBytes(32).toString('base64')}`);
    const mockFetch = vi.fn(async (url: string) => {
      if (url.includes('/contents/rfc/INTRO.md')) {
        return new Response('Custom **Flutter** RFC intro.', { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    });

    const handler = createProxyHandler({
      spaOrigin: 'https://rfc.a2ui.org',
      allowedRepos: buildTwoRepoRegistry(),
      keyRing,
      sessionStore: new MemorySessionStore(keyRing),
      githubClientId: 'cid',
      githubClientSecret: 'csec',
      githubAppId: '1',
      githubAppPrivateKeyPem: '',
      fetchFn: mockFetch as unknown as typeof fetch,
      getInstallationTokenFn: async () => 'ghs_install_2002',
    });

    const found = await invoke(handler, { url: '/api/op/getRepoIntro?repo=flutter/rfc' });
    expect(found.status).toBe(200);
    expect(JSON.parse(found.body)).toEqual({ markdown: 'Custom **Flutter** RFC intro.' });

    mockFetch.mockResolvedValueOnce(new Response('Not Found', { status: 404 }));
    const missing = await invoke(handler, { url: '/api/op/getRepoIntro?repo=flutter/rfc' });
    expect(missing.status).toBe(200);
    expect(JSON.parse(missing.body)).toEqual({ markdown: null });
  });

  it('loads multiple Markdown docs in a PR, ignores images in file list, and preserves threads per doc', async () => {
    const mockFetch = vi.fn(async (url: string) => {
      if (url.includes('/graphql')) {
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                viewerPermission: 'WRITE',
                pullRequest: {
                  number: 42,
                  id: 'PR_42',
                  title: 'Multi-doc RFC',
                  url: 'https://github.com/a2ui-project/rfc/pull/42',
                  state: 'OPEN',
                  isDraft: false,
                  headRefName: 'rfc/multi',
                  headRefOid: 'deadbeef',
                  isCrossRepository: false,
                  reviewDecision: null,
                  author: { login: 'alice', avatarUrl: '' },
                  files: {
                    nodes: [
                      { path: 'rfcs/000.0001/arch.png' },
                      { path: 'rfcs/000.0001/appendix-a.md' },
                      { path: 'rfcs/000.0001-main-rfc.md' },
                    ],
                  },
                  latestOpinionatedReviews: { nodes: [] },
                  reviewRequests: { nodes: [] },
                  reviewThreads: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        id: 'T_main',
                        path: 'rfcs/000.0001-main-rfc.md',
                        line: 3,
                        startLine: 3,
                        isResolved: false,
                        isOutdated: false,
                        comments: {
                          nodes: [
                            {
                              id: 'C1',
                              url: 'https://github.com/a2ui-project/rfc/pull/42#discussion_r1',
                              body: 'Main comment',
                              createdAt: '2026-12-10T00:00:00Z',
                              authorAssociation: 'MEMBER',
                              author: { login: 'bob', avatarUrl: '' },
                              reactionGroups: [],
                            },
                          ],
                        },
                      },
                      {
                        id: 'T_app',
                        path: 'rfcs/000.0001/appendix-a.md',
                        line: 2,
                        startLine: 2,
                        isResolved: false,
                        isOutdated: false,
                        comments: {
                          nodes: [
                            {
                              id: 'C2',
                              url: 'https://github.com/a2ui-project/rfc/pull/42#discussion_r2',
                              body: 'Appendix comment',
                              createdAt: '2026-12-10T00:01:00Z',
                              authorAssociation: 'MEMBER',
                              author: { login: 'bob', avatarUrl: '' },
                              reactionGroups: [],
                            },
                          ],
                        },
                      },
                    ],
                  },
                  comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                },
              },
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/contents/rfcs/000.0001-main-rfc.md')) {
        return new Response('# Main RFC\n\nSee [Appendix A](./000.0001/appendix-a.md).\n', { status: 200 });
      }
      if (url.includes('/contents/rfcs/000.0001/appendix-a.md')) {
        return new Response('# Appendix A\n\n![Arch](./arch.png)\n', { status: 200 });
      }
      return new Response('[]', { status: 200 });
    });

    const repo = buildTwoRepoRegistry().repos.get('a2ui-project/rfc')!;
    const detail = await getRfcPr(mockFetch as unknown as typeof fetch, 'ghu_tok', repo, 42);
    expect(detail.files?.map((f) => ({ path: f.path, title: f.title, isPrimary: f.isPrimary }))).toEqual([
      { path: 'rfcs/000.0001-main-rfc.md', title: 'Main RFC', isPrimary: true },
      { path: 'rfcs/000.0001/appendix-a.md', title: 'Appendix A', isPrimary: false },
    ]);
    expect(detail.threads.map((t) => ({ id: t.id, path: t.path }))).toEqual([
      { id: 'T_main', path: 'rfcs/000.0001-main-rfc.md' },
      { id: 'T_app', path: 'rfcs/000.0001/appendix-a.md' },
    ]);
  });
});

describe('webhooks and SSE live PR events', () => {
  function signPayload(body: string, secret: string): string {
    return `sha256=${crypto.createHmac('sha256', secret).update(Buffer.from(body, 'utf8')).digest('hex')}`;
  }

  it('validates webhook secret, HMAC signatures, ping, repo allowlist, and webhookOnly lockdown', async () => {
    const keyRing = parseKeyRing(`k1:${TEST_KEY}`);
    const eventBus = new MemoryPrEventBus();

    const unconfigured = createProxyHandler({
      spaOrigin: 'https://rfc.a2ui.org',
      allowedRepos: buildTwoRepoRegistry(),
      keyRing,
      sessionStore: new MemorySessionStore(keyRing),
      eventBus,
      githubClientId: 'cid',
      githubClientSecret: 'csec',
      githubAppId: '1',
      githubAppPrivateKeyPem: '',
    });
    const r503 = await invoke(unconfigured, {
      method: 'POST',
      url: '/api/webhook',
      body: JSON.stringify({ zen: 'hi' }),
    });
    expect(r503.status).toBe(503);

    const secret = 'whsec_test_123';
    const webhookOnlyHandler = createProxyHandler({
      spaOrigin: 'https://rfc.a2ui.org',
      allowedRepos: buildTwoRepoRegistry(),
      keyRing,
      sessionStore: new MemorySessionStore(keyRing),
      eventBus,
      githubClientId: 'cid',
      githubClientSecret: 'csec',
      githubAppId: '1',
      githubAppPrivateKeyPem: '',
      githubWebhookSecret: secret,
      webhookOnly: true,
    });

    // webhookOnly allows /healthz and /api/webhook, rejects everything else.
    expect((await invoke(webhookOnlyHandler, { url: '/healthz' })).status).toBe(200);
    expect((await invoke(webhookOnlyHandler, { url: '/api/repos' })).status).toBe(404);
    expect((await invoke(webhookOnlyHandler, { url: '/auth/login' })).status).toBe(404);
    expect((await invoke(webhookOnlyHandler, { url: '/api/events?repo=a2ui-project/rfc&pr=10' })).status).toBe(404);

    // Invalid signature -> 401.
    const pingBody = JSON.stringify({ zen: 'Keep it logically awesome.' });
    const r401 = await invoke(webhookOnlyHandler, {
      method: 'POST',
      url: '/api/webhook',
      headers: { 'x-github-event': 'ping', 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) },
      body: pingBody,
    });
    expect(r401.status).toBe(401);

    // Valid ping -> 200 before ALLOWED_REPOS check.
    const rPing = await invoke(webhookOnlyHandler, {
      method: 'POST',
      url: '/api/webhook',
      headers: { 'x-github-event': 'ping', 'x-hub-signature-256': signPayload(pingBody, secret) },
      body: pingBody,
    });
    expect(rPing.status).toBe(200);

    // Non-allowlisted repo -> 202 ignored.
    const otherBody = JSON.stringify({
      action: 'created',
      repository: { full_name: 'other-org/other-repo' },
      pull_request: { number: 10 },
    });
    const rOther = await invoke(webhookOnlyHandler, {
      method: 'POST',
      url: '/api/webhook',
      headers: {
        'x-github-event': 'pull_request_review_comment',
        'x-hub-signature-256': signPayload(otherBody, secret),
      },
      body: otherBody,
    });
    expect(rOther.status).toBe(202);
  });

  it('enforces private-repo auth on GET /api/events and streams webhook updates until disconnect', async () => {
    const keyRing = parseKeyRing(`k1:${TEST_KEY}`);
    const sessionStore = new MemorySessionStore(keyRing);
    const eventBus = new MemoryPrEventBus();
    const secret = 'whsec_stream_test';

    const allowedSid = await sessionStore.createSession({
      accessToken: 'ghu_allowed',
      accessTokenExpiresAt: Date.now() + 3600_000,
      refreshToken: null,
      refreshTokenExpiresAt: null,
      login: 'alice',
      avatarUrl: '',
    });
    const deniedSid = await sessionStore.createSession({
      accessToken: 'ghu_denied',
      accessTokenExpiresAt: Date.now() + 3600_000,
      refreshToken: null,
      refreshTokenExpiresAt: null,
      login: 'outsider',
      avatarUrl: '',
    });

    const mockFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? '';
      if (auth === 'Bearer ghu_allowed') {
        return new Response(JSON.stringify({ id: 1, full_name: 'a2ui-project/rfc' }), { status: 200 });
      }
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    });

    const handler = createProxyHandler({
      spaOrigin: 'https://rfc.a2ui.org',
      allowedRepos: buildTwoRepoRegistry(),
      keyRing,
      sessionStore,
      eventBus,
      githubClientId: 'cid',
      githubClientSecret: 'csec',
      githubAppId: '1',
      githubAppPrivateKeyPem: '',
      githubWebhookSecret: secret,
      fetchFn: mockFetch as unknown as typeof fetch,
      sseHeartbeatMs: 60_000,
      sseMaxLifetimeMs: 60_000,
    });

    // Unauthenticated private repo -> 401.
    const r401 = await invoke(handler, { url: '/api/events?repo=a2ui-project/rfc&pr=10' });
    expect(r401.status).toBe(401);

    // Authenticated user without private repo read access -> 403.
    const r403 = await invoke(handler, {
      url: '/api/events?repo=a2ui-project/rfc&pr=10',
      headers: { Cookie: `a2ui_rfc_sid=${encodeURIComponent(deniedSid)}` },
    });
    expect(r403.status).toBe(403);

    // Authorized user opens a real HTTP SSE connection, receives webhook event, then disconnects.
    const server = http.createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    try {
      const chunks: string[] = [];
      let resolveConnected!: () => void;
      let resolveEvent!: () => void;
      const connectedP = new Promise<void>((r) => (resolveConnected = r));
      const eventP = new Promise<void>((r) => (resolveEvent = r));

      const sseReq = http.request(
        {
          host: '127.0.0.1',
          port: addr.port,
          path: '/api/events?repo=a2ui-project/rfc&pr=10',
          method: 'GET',
          headers: { Cookie: `a2ui_rfc_sid=${encodeURIComponent(allowedSid)}` },
        },
        (sseRes) => {
          expect(sseRes.statusCode).toBe(200);
          expect(String(sseRes.headers['content-type'])).toContain('text/event-stream');
          sseRes.setEncoding('utf8');
          sseRes.on('data', (chunk: string) => {
            chunks.push(chunk);
            const joined = chunks.join('');
            if (joined.includes(': connected')) resolveConnected();
            if (joined.includes('event: pr-updated')) resolveEvent();
          });
        },
      );
      sseReq.end();

      await connectedP;
      expect(eventBus.subscriberCount('a2ui-project/rfc', 10)).toBe(1);

      // Deliver a GitHub webhook with different repo casing.
      const commentBody = JSON.stringify({
        action: 'created',
        repository: { full_name: 'A2UI-Project/RFC' },
        pull_request: { number: 10 },
      });
      const whRes = await invoke(handler, {
        method: 'POST',
        url: '/api/webhook',
        headers: {
          'x-github-event': 'pull_request_review_comment',
          'x-hub-signature-256': signPayload(commentBody, secret),
        },
        body: commentBody,
      });
      expect(whRes.status).toBe(200);

      await eventP;
      const payloadText = chunks.join('');
      expect(payloadText).toContain('event: pr-updated');
      expect(payloadText).toContain('"repo":"a2ui-project/rfc"');
      expect(payloadText).toContain('"prNumber":10');

      sseReq.destroy();
      await new Promise((r) => setTimeout(r, 40));
      expect(eventBus.subscriberCount('a2ui-project/rfc', 10)).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('structured GitHub GraphQL and OAuth error handling', () => {
  it('classifies repo NOT_FOUND, PR NOT_FOUND, SAML SSO, FORBIDDEN, and RATE_LIMITED errors', () => {
    const repoErr = classifyGitHubGraphQLErrors([
      {
        type: 'NOT_FOUND',
        path: ['repository'],
        message: "Could not resolve to a Repository with the name 'a2ui-project/rfc'.",
      },
    ]);
    expect(repoErr.status).toBe(403);
    expect(repoErr.code).toBe('REPO_ACCESS_DENIED');

    const prErr = classifyGitHubGraphQLErrors([
      {
        type: 'NOT_FOUND',
        path: ['repository', 'pullRequest'],
        message: 'Could not resolve to a PullRequest with the number of 999.',
      },
    ]);
    expect(prErr.status).toBe(404);
    expect(prErr.code).toBe('PR_NOT_FOUND');

    const samlErr = classifyGitHubGraphQLErrors([
      {
        type: 'FORBIDDEN',
        message: 'Resource protected by organization SAML enforcement.',
        extensions: { saml_failure: true },
      },
    ]);
    expect(samlErr.status).toBe(403);
    expect(samlErr.code).toBe('SAML_SSO_REQUIRED');

    const rateErr = classifyGitHubGraphQLErrors(
      [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }],
      '1796880000',
    );
    expect(rateErr.status).toBe(429);
    expect(rateErr.code).toBe('RATE_LIMITED');
    expect(rateErr.rateLimitReset).toBe('1796880000');
  });

  it('renders an HTML retry page for browser OAuth callback failures', async () => {
    const keyRing = parseKeyRing(`k1:${TEST_KEY}`);
    const handler = createProxyHandler({
      spaOrigin: 'https://rfc.a2ui.org',
      allowedRepos: buildTwoRepoRegistry(),
      keyRing,
      sessionStore: new MemorySessionStore(keyRing),
      githubClientId: 'cid',
      githubClientSecret: 'csec',
      githubAppId: '1',
      githubAppPrivateKeyPem: '',
    });

    const res = await invoke(handler, {
      url: '/auth/callback?code=stale&state=bad',
      headers: { Accept: 'text/html,application/xhtml+xml' },
    });
    expect(res.status).toBe(400);
    expect(String(res.headers['content-type'])).toContain('text/html');
    expect(res.body).toContain('Sign in with GitHub again');
    expect(res.body).toContain('/auth/login?returnTo=');
  });

  it('fetches baseMarkdown in getRfcPr for modified RFC files and omits it for newly added files', async () => {
    const mockFetch = vi.fn(async (url: string) => {
      if (url.endsWith('/graphql')) {
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                viewerPermission: 'WRITE',
                pullRequest: {
                  id: 'PR_MOD',
                  number: 55,
                  title: 'Update existing RFC',
                  url: 'https://github.com/a2ui-project/rfc/pull/55',
                  state: 'OPEN',
                  isDraft: false,
                  reviewDecision: null,
                  headRefName: 'rfc/update',
                  headRefOid: 'head_oid_55',
                  baseRefOid: 'base_oid_55',
                  isCrossRepository: false,
                  author: { login: 'alice', avatarUrl: '' },
                  files: {
                    nodes: [
                      { path: 'rfcs/000.0001-existing.md' },
                      { path: 'rfcs/000.0001/new-appendix.md' },
                    ],
                  },
                  latestOpinionatedReviews: { nodes: [] },
                  reviewRequests: { nodes: [] },
                  reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                  comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                },
              },
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/pulls/55/files')) {
        return new Response(
          JSON.stringify([
            {
              filename: 'rfcs/000.0001-existing.md',
              status: 'modified',
              patch: '@@ -1,3 +1,3 @@\n # Existing\n-Old line\n+New line\n',
            },
            {
              filename: 'rfcs/000.0001/new-appendix.md',
              status: 'added',
              patch: '@@ -0,0 +1,2 @@\n+# Appendix\n',
            },
          ]),
          { status: 200 },
        );
      }
      if (url.includes('000.0001-existing.md?ref=head_oid_55')) {
        return new Response('# Existing\n\nNew line\n', { status: 200 });
      }
      if (url.includes('000.0001-existing.md?ref=base_oid_55')) {
        return new Response('# Existing\n\nOld line\n', { status: 200 });
      }
      if (url.includes('new-appendix.md?ref=head_oid_55')) {
        return new Response('# Appendix\n\nAdded content\n', { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    });

    const repo = buildTwoRepoRegistry().repos.get('a2ui-project/rfc')!;
    const detail = await getRfcPr(mockFetch as unknown as typeof fetch, 'ghu_tok', repo, 55);
    expect(detail.baseMarkdown).toBe('# Existing\n\nOld line\n');
    expect(detail.files?.[0]?.baseMarkdown).toBe('# Existing\n\nOld line\n');
    expect(detail.files?.[1]?.baseMarkdown).toBeNull();
  });

  it('sends side: LEFT and startSide: LEFT when creating an inline thread on deleted lines', async () => {
    let capturedVars: Record<string, unknown> | null = null;
    const mockFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { variables?: Record<string, unknown> };
      capturedVars = body.variables ?? null;
      return new Response(JSON.stringify({ data: { addPullRequestReview: { pullRequestReview: { id: 'R1' } } } }), {
        status: 200,
      });
    });

    await createInlineThread(mockFetch as unknown as typeof fetch, 'ghu_tok', {
      pullRequestId: 'PR_1',
      commitOID: 'sha_head',
      path: 'rfcs/000.0001-existing.md',
      startLine: 5,
      endLine: 7,
      side: 'LEFT',
      bodyMarkdown: 'Why remove this section?',
      anchor: { exact: 'Old section', prefix: '', suffix: '', side: 'LEFT' },
    });

    expect(capturedVars).not.toBeNull();
    const threads = (capturedVars as unknown as { threads?: Array<Record<string, unknown>> })
      ?.threads;
    expect(threads?.[0]?.side).toBe('LEFT');
    expect(threads?.[0]?.startSide).toBe('LEFT');
    expect(threads?.[0]?.startLine).toBe(5);
    expect(threads?.[0]?.line).toBe(7);
  });
});

describe('canonical host redirect', () => {
  function buildHandlerWithStatic(): { handler: http.RequestListener; cleanup: () => void } {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rfc-proxy-host-'));
    fs.writeFileSync(path.join(tmpDir, 'index.html'), '<!doctype html><html><body>ok</body></html>');
    const keyRing = parseKeyRing(`k1:${TEST_KEY}`);
    const handler = createProxyHandler({
      spaOrigin: 'https://rfcs.a2ui.org',
      allowedRepos: buildTwoRepoRegistry(),
      keyRing,
      sessionStore: new MemorySessionStore(keyRing),
      githubClientId: 'cid',
      githubClientSecret: 'csec',
      githubAppId: '1',
      githubAppPrivateKeyPem: 'unused',
      staticDir: tmpDir,
    });
    return {
      handler,
      cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
    };
  }

  it('redirects non-canonical GET page requests to spaOrigin preserving path and query', async () => {
    const { handler, cleanup } = buildHandlerWithStatic();
    try {
      const res = await invoke(handler, {
        url: '/pr/18?doc=rfcs/appendix.md',
        headers: { host: 'a2ui-rfc-reviewer-975757934897.us-central1.run.app' },
      });
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe('https://rfcs.a2ui.org/pr/18?doc=rfcs/appendix.md');
    } finally {
      cleanup();
    }
  });

  it('does not redirect canonical host (case-insensitive, default port) or loopback hosts', async () => {
    const { handler, cleanup } = buildHandlerWithStatic();
    try {
      const canonical = await invoke(handler, {
        url: '/pr/18',
        headers: { host: 'RFCS.A2UI.ORG:443' },
      });
      expect(canonical.status).toBe(200);

      const loopback = await invoke(handler, {
        url: '/pr/18',
        headers: { host: 'localhost:8080' },
      });
      expect(loopback.status).toBe(200);
    } finally {
      cleanup();
    }
  });

  it('does not redirect /healthz or /api/* requests', async () => {
    const { handler, cleanup } = buildHandlerWithStatic();
    try {
      const healthz = await invoke(handler, {
        url: '/healthz',
        headers: { host: 'a2ui-rfc-reviewer-975757934897.us-central1.run.app' },
      });
      expect(healthz.status).toBe(200);

      const apiRepos = await invoke(handler, {
        url: '/api/repos',
        headers: { host: 'a2ui-rfc-reviewer-975757934897.us-central1.run.app' },
      });
      expect(apiRepos.status).toBe(200);
    } finally {
      cleanup();
    }
  });

  it('never open-redirects on protocol-relative paths', async () => {
    const { handler, cleanup } = buildHandlerWithStatic();
    try {
      const res = await invoke(handler, {
        url: '//evil.example/pr/18',
        headers: { host: 'a2ui-rfc-reviewer-975757934897.us-central1.run.app' },
      });
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe('https://rfcs.a2ui.org/pr/18');
    } finally {
      cleanup();
    }
  });
});
