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

import { lintRfcsDir, parseFrontmatter } from './rfc_lint.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rfc-lint-test-'));
}

function validDoc(rfcId, status = 'draft') {
  return `---
rfc: "${rfcId}"
title: "Sample RFC ${rfcId}"
status: "${status}"
authors:
  - "@alice"
shepherd: "@bob"
created: "2026-12-09"
tags:
  - "protocol"
tracking_issue: ""
---

# Sample RFC
`;
}

test('parseFrontmatter parses scalars and YAML lists', () => {
  const fm = parseFrontmatter(validDoc('100.0001', 'accepted'));
  assert.equal(fm.rfc, '100.0001');
  assert.equal(fm.status, 'accepted');
  assert.deepEqual(fm.authors, ['@alice']);
  assert.deepEqual(fm.tags, ['protocol']);
});

test('lintRfcsDir passes valid permanent RFCs and ignores TEMPLATE.md', () => {
  const dir = makeTempDir();
  try {
    fs.writeFileSync(path.join(dir, 'TEMPLATE.md'), '# Template\n');
    fs.writeFileSync(path.join(dir, '100.0001-streaming-tables.md'), validDoc('100.0001', 'accepted'));
    const { errors, rfcs } = lintRfcsDir(dir, { checkReadyToMerge: true });
    assert.deepEqual(errors, []);
    assert.equal(rfcs.length, 1);
    assert.equal(rfcs[0].id, '100.0001');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lintRfcsDir rejects AAA.0000 when checkReadyToMerge is true, allows it otherwise', () => {
  const dir = makeTempDir();
  try {
    fs.writeFileSync(path.join(dir, '100.0000-new-idea.md'), validDoc('100.0000', 'draft'));
    const draftRun = lintRfcsDir(dir, { checkReadyToMerge: false });
    assert.deepEqual(draftRun.errors, []);

    const mergeRun = lintRfcsDir(dir, { checkReadyToMerge: true });
    assert.equal(mergeRun.errors.length, 1);
    assert.match(mergeRun.errors[0], /draft placeholder "100\.0000"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lintRfcsDir rejects duplicate permanent RFC numbers and invalid subsystem prefixes', () => {
  const dir = makeTempDir();
  try {
    fs.writeFileSync(path.join(dir, '100.0001-first.md'), validDoc('100.0001', 'accepted'));
    fs.writeFileSync(path.join(dir, '100.0001-second.md'), validDoc('100.0001', 'accepted'));
    fs.writeFileSync(path.join(dir, '999.0001-bad-cat.md'), validDoc('999.0001', 'draft'));
    const { errors } = lintRfcsDir(dir, { checkReadyToMerge: true });
    assert.ok(errors.some((e) => e.includes('duplicate RFC number "100.0001"')));
    assert.ok(errors.some((e) => e.includes('unknown subsystem prefix "999"')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
