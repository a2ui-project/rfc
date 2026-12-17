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

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildArchivedDiscussion,
  buildRfcIndex,
  normalizeThreadPath,
  parseAnchorFooter,
} from './archive_comments.mjs';

test('parseAnchorFooter extracts valid anchor and strips footer from display body', () => {
  const raw =
    'Consider tightening this timeout.\n\n<!-- a2ui-anchor:v1 {"exact":"20 seconds","prefix":"cached for ","suffix":" in Cloud CDN"} -->';
  const { bodyMarkdown, anchor } = parseAnchorFooter(raw);
  assert.equal(bodyMarkdown, 'Consider tightening this timeout.');
  assert.deepEqual(anchor, {
    exact: '20 seconds',
    prefix: 'cached for ',
    suffix: ' in Cloud CDN',
  });
});

test('normalizeThreadPath rewrites AAA.0000 draft paths to final AAA.NNNN path', () => {
  assert.equal(
    normalizeThreadPath('rfcs/100.0000-streaming-tables.md', 'rfcs/100.0007-streaming-tables.md'),
    'rfcs/100.0007-streaming-tables.md',
  );
  assert.equal(
    normalizeThreadPath('rfcs/200.0001-other.md', 'rfcs/100.0007-streaming-tables.md'),
    'rfcs/200.0001-other.md',
  );
});

test('buildArchivedDiscussion normalizes pre-rename paths, classifies tiers, and includes anchored issue comments', () => {
  const prPayload = {
    number: 42,
    url: 'https://github.com/a2ui-project/rfc/pull/42',
    mergedAt: '2026-12-09T12:00:00Z',
    mergeCommit: { oid: 'deadbeef' },
    reviews: {
      nodes: [
        { state: 'APPROVED', submittedAt: '2026-12-09T11:00:00Z', author: { login: 'gspencer' } },
      ],
    },
    reviewThreads: {
      nodes: [
        {
          id: 'PRRT_1',
          path: 'rfcs/100.0000-streaming.md',
          line: 14,
          startLine: 14,
          isResolved: true,
          isOutdated: true,
          comments: {
            nodes: [
              {
                id: 'PRRC_1',
                body: 'Community question\n<!-- a2ui-anchor:v1 {"exact":"streaming","prefix":"","suffix":""} -->',
                createdAt: '2026-12-09T10:00:00Z',
                authorAssociation: 'NONE',
                author: { login: 'external_user', avatarUrl: 'https://example.com/a.png' },
                reactionGroups: [{ content: 'THUMBS_UP', reactors: { totalCount: 2 } }],
              },
              {
                id: 'PRRC_2',
                body: 'Good catch, updated.',
                createdAt: '2026-12-09T10:05:00Z',
                authorAssociation: 'MEMBER',
                author: { login: 'gspencer', avatarUrl: 'https://example.com/g.png' },
                reactionGroups: [],
              },
            ],
          },
        },
      ],
    },
    comments: {
      nodes: [
        {
          id: 'IC_1',
          body: 'Anchored fallback comment\n<!-- a2ui-anchor:v1 {"exact":"unchanged","prefix":"","suffix":"","path":"rfcs/100.0000-streaming.md","line":5} -->',
          createdAt: '2026-12-09T10:10:00Z',
          authorAssociation: 'MEMBER',
          author: { login: 'gspencer', avatarUrl: 'https://example.com/g.png' },
          reactionGroups: [],
        },
      ],
    },
  };

  const archive = buildArchivedDiscussion(prPayload, 'rfcs/100.0007-streaming.md');
  assert.equal(archive.schemaVersion, 1);
  assert.equal(archive.approvals.length, 1);
  assert.equal(archive.threads.length, 2);

  const [t1, t2] = archive.threads;
  assert.equal(t1.path, 'rfcs/100.0007-streaming.md');
  assert.equal(t1.originalPath, 'rfcs/100.0000-streaming.md');
  assert.equal(t1.tier, 'community');
  assert.equal(t1.promotedByMemberReply, true);
  assert.deepEqual(t1.comments[0].reactions, [{ content: 'THUMBS_UP', count: 2 }]);

  assert.equal(t2.id, 'IC_1');
  assert.equal(t2.path, 'rfcs/100.0007-streaming.md');
  assert.equal(t2.tier, 'member');
  assert.equal(t2.startLine, 5);
});

test('buildRfcIndex indexes permanent RFCs and counts adjacent archived threads', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rfc-index-test-'));
  try {
    fs.writeFileSync(
      path.join(dir, '100.0001-demo.md'),
      `---\nrfc: "100.0001"\ntitle: "Demo"\nstatus: "accepted"\nauthors:\n  - "@a"\nshepherd: "@b"\ncreated: "2026-12-09"\ntags: []\n---\n# Demo\n`,
    );
    fs.writeFileSync(
      path.join(dir, '100.0001-demo.comments.json'),
      JSON.stringify({ schemaVersion: 1, threads: [{ id: 't1' }, { id: 't2' }] }),
    );
    const index = buildRfcIndex(dir);
    assert.equal(index.rfcs.length, 1);
    assert.equal(index.rfcs[0].archivedThreadCount, 2);
    assert.equal(index.rfcs[0].archivePath, 'rfcs/100.0001-demo.comments.json');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
