#!/usr/bin/env node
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

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const VALID_SUBSYSTEMS = new Set(['000', '100', '200', '300', '400', '500']);
export const VALID_STATUSES = new Set([
  'draft',
  'in-review',
  'accepted',
  'stable',
  'superseded',
  'withdrawn',
]);

const RFC_FILENAME_RE = /^(\d{3})\.(\d{4})-([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Parses a flat YAML frontmatter block supporting string scalars and simple string lists.
 */
export function parseFrontmatter(markdown) {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!match) {
    return null;
  }
  const fields = {};
  let currentListKey = null;

  for (const rawLine of match[1].split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    if (line.startsWith('- ') && currentListKey) {
      fields[currentListKey].push(stripQuotes(line.slice(2).trim()));
      continue;
    }
    const kv = line.match(/^([a-z_]+):\s*(.*)$/);
    if (!kv) {
      continue;
    }
    const [, key, rawVal] = kv;
    if (rawVal === '') {
      fields[key] = [];
      currentListKey = key;
    } else if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
      const inner = rawVal.slice(1, -1).trim();
      fields[key] = inner ? inner.split(',').map((s) => stripQuotes(s.trim())) : [];
      currentListKey = null;
    } else {
      fields[key] = stripQuotes(rawVal);
      currentListKey = null;
    }
  }
  return fields;
}

function stripQuotes(value) {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

/**
 * Validates all RFC Markdown files in `rfcsDir`.
 * Returns `{ errors: string[], rfcs: Array<object> }`.
 */
export function lintRfcsDir(rfcsDir, { checkReadyToMerge = false } = {}) {
  const errors = [];
  const rfcs = [];
  const seenIds = new Map();

  if (!fs.existsSync(rfcsDir)) {
    return { errors: [`RFC directory not found: ${rfcsDir}`], rfcs };
  }

  const entries = fs.readdirSync(rfcsDir).sort();
  for (const name of entries) {
    if (!name.endsWith('.md') || name === 'TEMPLATE.md' || name === 'INTRO.md') {
      continue;
    }
    const fullPath = path.join(rfcsDir, name);
    const nameMatch = name.match(RFC_FILENAME_RE);
    if (!nameMatch) {
      errors.push(
        `${name}: filename must match AAA.NNNN-kebab-case-title.md (got "${name}")`,
      );
      continue;
    }

    const [, subsystem, seq, slug] = nameMatch;
    const expectedId = `${subsystem}.${seq}`;

    if (!VALID_SUBSYSTEMS.has(subsystem)) {
      errors.push(
        `${name}: unknown subsystem prefix "${subsystem}" (allowed: ${[...VALID_SUBSYSTEMS].join(', ')})`,
      );
    }

    if (checkReadyToMerge && seq === '0000') {
      errors.push(
        `${name}: draft placeholder "${expectedId}" must be renamed to a permanent AAA.NNNN number before merge`,
      );
    }

    if (seq !== '0000') {
      if (seenIds.has(expectedId)) {
        errors.push(
          `${name}: duplicate RFC number "${expectedId}" (already used by ${seenIds.get(expectedId)})`,
        );
      } else {
        seenIds.set(expectedId, name);
      }
    }

    const content = fs.readFileSync(fullPath, 'utf8');
    const fm = parseFrontmatter(content);
    if (!fm) {
      errors.push(`${name}: missing YAML frontmatter block delimited by ---`);
      continue;
    }

    if (fm.rfc !== expectedId) {
      errors.push(
        `${name}: frontmatter rfc ("${fm.rfc ?? ''}") must match filename prefix "${expectedId}"`,
      );
    }
    if (!fm.title || typeof fm.title !== 'string') {
      errors.push(`${name}: frontmatter "title" is required`);
    }
    if (!VALID_STATUSES.has(fm.status)) {
      errors.push(
        `${name}: invalid status "${fm.status ?? ''}" (allowed: ${[...VALID_STATUSES].join(', ')})`,
      );
    }
    if (!Array.isArray(fm.authors) || fm.authors.length === 0) {
      errors.push(`${name}: frontmatter "authors" must be a non-empty list`);
    }
    if (!fm.shepherd || typeof fm.shepherd !== 'string') {
      errors.push(`${name}: frontmatter "shepherd" is required`);
    }
    if (!fm.created || !DATE_RE.test(fm.created)) {
      errors.push(`${name}: frontmatter "created" must be YYYY-MM-DD`);
    }

    rfcs.push({
      id: expectedId,
      subsystem,
      slug,
      path: `rfcs/${name}`,
      title: fm.title ?? '',
      status: fm.status ?? 'draft',
      authors: Array.isArray(fm.authors) ? fm.authors : [],
      shepherd: fm.shepherd ?? '',
      created: fm.created ?? '',
      tags: Array.isArray(fm.tags) ? fm.tags : [],
      trackingIssue: fm.tracking_issue ?? '',
    });
  }

  return { errors, rfcs };
}

function main() {
  const args = process.argv.slice(2);
  const checkReadyToMerge = args.includes('--check-ready-to-merge');
  const dirArgIndex = args.indexOf('--dir');
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const rfcsDir =
    dirArgIndex >= 0 && args[dirArgIndex + 1]
      ? path.resolve(args[dirArgIndex + 1])
      : path.join(repoRoot, 'rfcs');

  const { errors, rfcs } = lintRfcsDir(rfcsDir, { checkReadyToMerge });
  if (errors.length > 0) {
    console.error(`RFC lint failed (${errors.length} error(s)):`);
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exitCode = 1;
    return;
  }
  console.log(`OK: validated ${rfcs.length} RFC(s) in ${rfcsDir}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
