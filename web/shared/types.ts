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

export type DiffSide = 'LEFT' | 'RIGHT';

export interface AnchorDiffSpan {
  readonly exact: string;
  readonly prefix: string;
  readonly suffix: string;
}

/** Embedded as `<!-- a2ui-anchor:v1 {...} -->` at the end of a PR review or issue comment body. */
export interface AnchorSelectorV1 {
  readonly exact: string;
  readonly prefix: string;
  readonly suffix: string;
  readonly path?: string;
  readonly line?: number;
  readonly side?: DiffSide;
  readonly diffSpan?: AnchorDiffSpan;
}

export type CommentTier = 'member' | 'community';

export interface ReactionCount {
  readonly content: string;
  readonly count: number;
}

export interface ReviewCommentView {
  readonly id: string;
  readonly authorLogin: string;
  readonly authorAvatarUrl: string;
  readonly authorAssociation: string;
  readonly bodyMarkdown: string;
  readonly createdAt: string;
  readonly url?: string;
  readonly reactions: readonly ReactionCount[];
}

export interface ReviewThreadView {
  readonly id: string;
  readonly source: 'review_thread' | 'issue_comment';
  readonly path: string;
  readonly originalPath?: string;
  readonly startLine: number | null;
  readonly endLine: number | null;
  readonly side?: DiffSide;
  readonly isResolved: boolean;
  readonly isOutdated: boolean;
  readonly tier: CommentTier;
  readonly promotedByMemberReply: boolean;
  readonly anchor: AnchorSelectorV1 | null;
  readonly comments: readonly ReviewCommentView[];
}

export interface ApprovalRecord {
  readonly login: string;
  readonly submittedAt: string;
  readonly state?: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED';
  readonly commitOid?: string | null;
  readonly avatarUrl?: string;
  readonly body?: string;
}

export interface ReviewRequestRecord {
  readonly kind: 'user' | 'team';
  readonly id: string;
  readonly login: string;
  readonly name?: string;
  readonly avatarUrl?: string;
}

export interface ReviewCandidate {
  readonly kind: 'user' | 'team';
  readonly id: string;
  readonly login: string;
  readonly name?: string;
  readonly avatarUrl?: string;
}

export interface ArchivedDiscussionV1 {
  readonly schemaVersion: 1;
  readonly prNumber: number;
  readonly prUrl: string;
  readonly mergedAt: string;
  readonly mergedCommitSha: string;
  readonly approvals: readonly ApprovalRecord[];
  readonly reviewRequests: readonly ReviewRequestRecord[];
  readonly reviewDecision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null;
  readonly shepherd: string | null;
  readonly viewerCanApprove: boolean;
  readonly viewerCanRequestReviews: boolean;
  readonly viewerCanMarkReady: boolean;
  readonly threads: readonly ReviewThreadView[];
}

export interface RfcIndexEntry {
  readonly id: string;
  readonly subsystem: string;
  readonly slug: string;
  readonly path: string;
  readonly title: string;
  readonly status: string;
  readonly authors: readonly string[];
  readonly shepherd: string;
  readonly created: string;
  readonly tags: readonly string[];
  readonly trackingIssue: string;
  readonly archivePath: string | null;
  readonly archivedThreadCount: number;
}

export interface OpenRfcSummary {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly isDraft: boolean;
  readonly authorLogin: string;
  readonly authorAvatarUrl: string;
  readonly updatedAt: string;
  readonly rfcPath: string | null;
  readonly rfcId: string | null;
  readonly approvalCount: number;
  readonly openMemberThreadCount: number;
  readonly openCommunityThreadCount: number;
}

export interface RfcDocumentFile {
  readonly path: string;
  readonly previousPath?: string | null;
  readonly status?: 'added' | 'modified' | 'removed' | 'renamed';
  readonly title: string;
  readonly isPrimary: boolean;
  readonly markdown: string;
  readonly baseMarkdown?: string | null;
  readonly patch: string;
}

export interface CompanionDocSummary {
  readonly path: string;
  readonly title: string;
  readonly isPrimary: boolean;
}

export interface RfcPrDetail {
  readonly number: number;
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly state: 'OPEN' | 'CLOSED' | 'MERGED';
  readonly isDraft: boolean;
  readonly authorLogin: string;
  readonly authorAvatarUrl: string;
  readonly headRefName: string;
  readonly headRefOid: string;
  readonly isCrossRepository: boolean;
  readonly rfcPath: string;
  readonly markdown: string;
  readonly baseMarkdown: string | null;
  readonly patch: string;
  readonly files?: readonly RfcDocumentFile[];
  readonly approvals: readonly ApprovalRecord[];
  readonly reviewRequests: readonly ReviewRequestRecord[];
  readonly reviewDecision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null;
  readonly shepherd: string | null;
  readonly viewerCanApprove: boolean;
  readonly viewerCanRequestReviews: boolean;
  readonly viewerCanMarkReady: boolean;
  readonly threads: readonly ReviewThreadView[];
}

export interface RepoConfig {
  readonly owner: string;
  readonly name: string;
  readonly displayName?: string;
  readonly rfcDir: string;
  readonly publicReads: boolean;
  readonly installationId: number | null;
  readonly indexPath: string | null;
  readonly reviewersPath: string | null;
  readonly introPath?: string | null;
  readonly isDefault?: boolean;
}

export interface PublicRepoInfo {
  readonly key: string;
  readonly owner: string;
  readonly name: string;
  readonly displayName?: string;
  readonly rfcDir: string;
  readonly publicReads: boolean;
  readonly isDefault: boolean;
}

export type ApiErrorCode =
  | 'REPO_ACCESS_DENIED'
  | 'SAML_SSO_REQUIRED'
  | 'PR_NOT_FOUND'
  | 'FORBIDDEN'
  | 'RATE_LIMITED'
  | 'AUTH_REQUIRED';

export interface ViewerInfo {
  readonly authenticated: boolean;
  readonly login: string | null;
  readonly avatarUrl: string | null;
  readonly canPush: boolean;
}

export type PrEventKind = 'comment' | 'review' | 'thread' | 'pr';

export interface PrEventNotice {
  readonly repo: string;
  readonly prNumber: number;
  readonly kind: PrEventKind;
  readonly action: string;
  readonly updatedAt: number;
  readonly nonce: string;
}

export type ReadOpName =
  | 'listOpenRfcs'
  | 'listMergedRfcs'
  | 'getRfcPr'
  | 'getMergedRfc'
  | 'listReviewCandidates';
export type MutationOpName =
  | 'createInlineThread'
  | 'createAnchoredComment'
  | 'replyToThread'
  | 'editComment'
  | 'deleteComment'
  | 'resolveThread'
  | 'toggleReaction'
  | 'submitReview'
  | 'requestReviews'
  | 'markReadyForReview'
  | 'applySuggestion';
export type PersistedOpName = ReadOpName | MutationOpName;

const ANCHOR_RE = /<!--\s*a2ui-anchor:v1\s+(\{[\s\S]*?\})\s*-->\s*$/;
const MAX_EXACT_CHARS = 280;
const MAX_CONTEXT_CHARS = 32;

/**
 * Formats a compact hidden `<!-- a2ui-anchor:v1 {...} -->` comment footer.
 */
export function formatAnchorFooter(anchor: AnchorSelectorV1): string {
  const payload: Record<string, unknown> = {
    exact: anchor.exact.slice(0, MAX_EXACT_CHARS),
    prefix: anchor.prefix.slice(-MAX_CONTEXT_CHARS),
    suffix: anchor.suffix.slice(0, MAX_CONTEXT_CHARS),
  };
  if (anchor.path !== undefined) {
    payload.path = anchor.path;
  }
  if (anchor.line !== undefined) {
    payload.line = anchor.line;
  }
  if (anchor.side === 'LEFT') {
    payload.side = 'LEFT';
  }
  if (anchor.diffSpan) {
    payload.diffSpan = {
      exact: anchor.diffSpan.exact.slice(0, MAX_EXACT_CHARS),
      prefix: anchor.diffSpan.prefix.slice(-MAX_CONTEXT_CHARS),
      suffix: anchor.diffSpan.suffix.slice(0, MAX_CONTEXT_CHARS),
    };
  }
  return `<!-- a2ui-anchor:v1 ${JSON.stringify(payload)} -->`;
}

/**
 * Parses and strips the optional `<!-- a2ui-anchor:v1 {...} -->` footer from a comment body.
 */
export function parseAnchorFooter(rawBody: string): {
  bodyMarkdown: string;
  anchor: AnchorSelectorV1 | null;
} {
  const match = rawBody.match(ANCHOR_RE);
  if (!match || match.index === undefined) {
    return { bodyMarkdown: rawBody.trimEnd(), anchor: null };
  }
  const bodyMarkdown = rawBody.slice(0, match.index).trimEnd();
  try {
    const parsed = JSON.parse(match[1] ?? '') as Record<string, unknown>;
    if (typeof parsed.exact === 'string') {
      const rawDiffSpan =
        parsed.diffSpan && typeof parsed.diffSpan === 'object'
          ? (parsed.diffSpan as Record<string, unknown>)
          : null;
      const diffSpan: AnchorDiffSpan | undefined =
        rawDiffSpan && typeof rawDiffSpan.exact === 'string'
          ? {
              exact: rawDiffSpan.exact.slice(0, MAX_EXACT_CHARS),
              prefix:
                typeof rawDiffSpan.prefix === 'string'
                  ? rawDiffSpan.prefix.slice(-MAX_CONTEXT_CHARS)
                  : '',
              suffix:
                typeof rawDiffSpan.suffix === 'string'
                  ? rawDiffSpan.suffix.slice(0, MAX_CONTEXT_CHARS)
                  : '',
            }
          : undefined;
      return {
        bodyMarkdown,
        anchor: {
          exact: parsed.exact.slice(0, MAX_EXACT_CHARS),
          prefix: typeof parsed.prefix === 'string' ? parsed.prefix.slice(-MAX_CONTEXT_CHARS) : '',
          suffix: typeof parsed.suffix === 'string' ? parsed.suffix.slice(0, MAX_CONTEXT_CHARS) : '',
          ...(typeof parsed.path === 'string' ? { path: parsed.path } : {}),
          ...(typeof parsed.line === 'number' ? { line: parsed.line } : {}),
          ...(parsed.side === 'LEFT' ? { side: 'LEFT' as const } : {}),
          ...(diffSpan ? { diffSpan } : {}),
        },
      };
    }
  } catch {
    // Gracefully degrade on malformed JSON footers.
  }
  return { bodyMarkdown, anchor: null };
}

const MEMBER_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

/**
 * Classifies a review thread as `member` or `community` and tracks member-reply promotion.
 */
export function classifyThreadTier(
  rootAssociation: string,
  rootLogin: string,
  extraReviewers: ReadonlySet<string>,
  hasMemberReply: boolean,
): { tier: CommentTier; promotedByMemberReply: boolean } {
  const isMember = MEMBER_ASSOCIATIONS.has(rootAssociation) || extraReviewers.has(rootLogin);
  return {
    tier: isMember ? 'member' : 'community',
    promotedByMemberReply: !isMember && hasMemberReply,
  };
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Normalizes pre-rename `<rfcDir>/AAA.0000-slug.md` and companion-doc `previousPath` thread paths
 * to the PR's current file path.
 */
export function normalizeThreadPath(
  threadPath: string,
  canonicalRfcPath: string,
  rfcDir = 'rfcs',
  renamedPathMap?: ReadonlyMap<string, string>,
): string {
  if (!threadPath || threadPath === canonicalRfcPath) {
    return canonicalRfcPath;
  }
  const renamed = renamedPathMap?.get(threadPath);
  if (renamed) {
    return renamed;
  }
  const cleanDir = rfcDir.replace(/^\/+|\/+$/g, '');
  const prefix = cleanDir ? `${escapeRegex(cleanDir)}/` : '';
  const draftRe = new RegExp(`^${prefix}(\\d{3})\\.0000-([a-z0-9-]+)\\.md$`);
  const permRe = new RegExp(`^${prefix}(\\d{3})\\.(\\d{4})-([a-z0-9-]+)\\.md$`);
  const draftMatch = threadPath.match(draftRe);
  const permMatch = canonicalRfcPath.match(permRe);
  if (draftMatch && permMatch && draftMatch[1] === permMatch[1]) {
    return canonicalRfcPath;
  }
  return threadPath;
}

const SUGGESTION_FENCE_RE =
  /^(`{3,})suggestion[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?\1(?=[ \t]*(?:\r?\n|$))/m;

/**
 * Extracts a GitHub suggestion block (supporting 3+ backtick fences for nested code blocks
 * and empty suggestions for line deletion) from a comment body.
 */
export function extractSuggestionBlock(bodyMarkdown: string): {
  prose: string;
  suggestedText: string;
} | null {
  const match = bodyMarkdown.match(SUGGESTION_FENCE_RE);
  if (!match || match.index === undefined) return null;
  const prose = (
    bodyMarkdown.slice(0, match.index) + bodyMarkdown.slice(match.index + match[0].length)
  ).trim();
  const suggestedText = (match[2] ?? '').replace(/\r$/, '');
  return { prose, suggestedText };
}
