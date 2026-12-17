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

import { extractSuggestionBlock, type ReviewThreadView } from '../../shared/types.js';

export { extractSuggestionBlock };

export type AppRoute =
  | { readonly kind: 'directory'; readonly repoKey: string }
  | { readonly kind: 'pr'; readonly repoKey: string; readonly prNumber: number }
  | { readonly kind: 'rfc'; readonly repoKey: string; readonly rfcPath: string };

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Parses `/`, `/pr/:n`, `/rfc/:id`, and `/<owner>/<repo>/(pr/:n|rfc/:id)` routes,
 * aliasing bare routes to `defaultRepoKey`.
 */
export function parseAppRoute(
  pathname: string,
  defaultRepoKey: string,
  rfcDirByRepo: ReadonlyMap<string, string>,
): AppRoute {
  const clean = pathname.replace(/\/+$/, '') || '/';
  const parts = clean.split('/').filter(Boolean);

  if (parts.length === 0) {
    return { kind: 'directory', repoKey: defaultRepoKey };
  }
  if (parts[0] === 'pr' && parts[1] && /^\d+$/.test(parts[1])) {
    return { kind: 'pr', repoKey: defaultRepoKey, prNumber: Number(parts[1]) };
  }
  if (parts[0] === 'rfc' && parts[1]) {
    const dir = (rfcDirByRepo.get(defaultRepoKey) ?? 'rfcs').replace(/^\/+|\/+$/g, '');
    const file = parts.slice(1).map(decodeSegment).join('/');
    return {
      kind: 'rfc',
      repoKey: defaultRepoKey,
      rfcPath: !dir || file.startsWith(`${dir}/`) ? file : `${dir}/${file}`,
    };
  }
  if (parts.length >= 2) {
    const candidateRepo = `${parts[0]}/${parts[1]}`;
    const rest = parts.slice(2);
    if (rest.length === 0) {
      return { kind: 'directory', repoKey: candidateRepo };
    }
    if (rest[0] === 'pr' && rest[1] && /^\d+$/.test(rest[1])) {
      return { kind: 'pr', repoKey: candidateRepo, prNumber: Number(rest[1]) };
    }
    if (rest[0] === 'rfc' && rest[1]) {
      const dir = (rfcDirByRepo.get(candidateRepo) ?? 'rfcs').replace(/^\/+|\/+$/g, '');
      const file = rest.slice(1).map(decodeSegment).join('/');
      return {
        kind: 'rfc',
        repoKey: candidateRepo,
        rfcPath: !dir || file.startsWith(`${dir}/`) ? file : `${dir}/${file}`,
      };
    }
  }
  return { kind: 'directory', repoKey: defaultRepoKey };
}

/** Returns whether a thread should render expanded by default under D3 member-tiering rules. */
export function shouldExpandThreadByDefault(
  thread: ReviewThreadView,
  showAllCommunity: boolean,
): boolean {
  if (thread.tier === 'member') return true;
  if (thread.promotedByMemberReply) return true;
  return showAllCommunity;
}
