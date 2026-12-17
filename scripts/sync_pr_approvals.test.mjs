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
import test from 'node:test';

import { renderApprovalsSection, spliceApprovalsBlock } from './sync_pr_approvals.mjs';

test('renderApprovalsSection formats approved, stale, changes requested, and pending reviewers', () => {
  const section = renderApprovalsSection({
    headRefOid: 'sha-head',
    reviews: [
      {
        state: 'APPROVED',
        submittedAt: '2026-12-09T10:00:00Z',
        commit: { oid: 'sha-head' },
        author: { login: 'alice' },
      },
      {
        state: 'APPROVED',
        submittedAt: '2026-12-08T09:00:00Z',
        commit: { oid: 'sha-old' },
        author: { login: 'bob' },
      },
      {
        state: 'CHANGES_REQUESTED',
        submittedAt: '2026-12-09T11:00:00Z',
        commit: { oid: 'sha-head' },
        author: { login: 'carol' },
      },
    ],
    reviewRequests: [
      { requestedReviewer: { __typename: 'User', login: 'dave' } },
      { requestedReviewer: { __typename: 'Team', slug: 'maintainers' } },
    ],
  });

  assert.match(section, /\| @alice \| Approved \| 2026-12-09 \|/);
  assert.match(section, /\| @bob \| Approved \(earlier revision\) \| 2026-12-08 \|/);
  assert.match(section, /\| @carol \| Changes requested \| 2026-12-09 \|/);
  assert.match(section, /\| @dave \| Review requested \| — \|/);
  assert.match(section, /\| @maintainers \(team\) \| Review requested \| — \|/);
});

test('spliceApprovalsBlock preserves author text outside markers and updates idempotently', () => {
  const first = spliceApprovalsBlock(
    'Summary of my RFC.',
    renderApprovalsSection({ headRefOid: 'a', reviews: [], reviewRequests: [] }),
  );
  assert.match(first, /^Summary of my RFC\./);
  assert.match(first, /_No approvals or review requests yet\._/);

  const second = spliceApprovalsBlock(
    first,
    renderApprovalsSection({
      headRefOid: 'a',
      reviews: [
        {
          state: 'APPROVED',
          submittedAt: '2026-12-09T12:00:00Z',
          commit: { oid: 'a' },
          author: { login: 'alice' },
        },
      ],
      reviewRequests: [],
    }),
  );
  assert.match(second, /^Summary of my RFC\./);
  assert.match(second, /\| @alice \| Approved \| 2026-12-09 \|/);
  assert.doesNotMatch(second, /No approvals/);
});
