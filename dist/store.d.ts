import { MemoRecord, RecordFrontmatter, RecordKind, RecordSource, AppendOptions, AppendResult, ForgetOptions, ForgetResult, ResolveOptions, ResolveResult, ReactivateOptions } from './types.js';
import type { VaultAiAgent } from './ai/types.js';
export interface UpsertOptions {
    cwd?: string;
    projectId?: string;
    vaultRoot?: string;
    kind: RecordKind;
    slug?: string;
    frontmatter?: Partial<RecordFrontmatter>;
    body: string;
    source?: RecordSource;
    allowDuplicate?: boolean;
    /**
     * Explicit agent injection (spec 0056, AC5). When provided it overrides
     * config construction for this call; `null` forces the Noop path.
     * When omitted, the agent is constructed from vault `config.json` `ai`.
     */
    aiAgent?: VaultAiAgent | null;
}
export interface UpsertResult {
    id: string;
    kind: RecordKind;
    slug: string;
    path: string;
    superseded: boolean;
    recurrence?: boolean;
    reactivated?: boolean;
}
export interface GetOptions {
    cwd?: string;
    projectId?: string;
    vaultRoot?: string;
    id?: string;
    kind?: RecordKind;
    slug?: string;
    /** When set, at most one hit bump per (sessionId, record id) on eligible gets. */
    sessionId?: string;
}
export declare function listProjectRecords(vaultRoot: string | undefined, projectId: string): MemoRecord[];
/**
 * Calculate Jaccard token overlap between two strings (0.0 to 1.0).
 */
export declare function calculateTextOverlap(text1: string, text2: string): number;
/**
 * Generate a slug/id from a title or string.
 */
export declare function slugify(text: string): string;
/**
 * Get target subdirectory name for a record kind.
 */
export declare function getSubdirForKind(kind: RecordKind): string;
/**
 * Normalize a record title for deterministic merge comparison.
 * Trims, lowercases, and collapses inner whitespace.
 */
export declare function normalizeTitleForMerge(title: string): string;
/**
 * Derive the match key (slug) for a record frontmatter.
 */
export declare function slugKeyForRecord(frontmatter: {
    id?: unknown;
    slug?: unknown;
}): string;
/**
 * Coerce/reject array-typed frontmatter before any `.slice` / length ops.
 * String scalars → one-element arrays. Plain objects and other non-arrays →
 * structured `Invalid record frontmatter` (never a raw TypeError).
 */
export declare function normalizeArrayFrontmatterFields(frontmatter: Record<string, unknown> | Partial<RecordFrontmatter> | undefined): void;
export declare function findMatchingTrap(projectDir: string, recordId: string, slug: string, pathPatterns: string[] | undefined, body: string, options?: {
    includeResolved?: boolean;
}): MemoRecord | null;
/**
 * Find a matching non-trap record (decision/spec/plan) by slug or normalized title.
 * Scans the kind subdirectory under projectDir. Returns null when no match.
 */
export declare function findMatchingNonTrapRecord(projectDir: string, kind: string, slug: string, title?: string): MemoRecord | null;
/**
 * Write or update a memory record in the project vault.
 */
export declare function upsertRecord(options: UpsertOptions): Promise<UpsertResult>;
export declare function getRecord(options: GetOptions): Promise<MemoRecord | null>;
/**
 * Append a write-only log or audit event record without overwriting previous events.
 */
export declare function appendEvent(options: AppendOptions): Promise<AppendResult>;
/**
 * Archive or permanently purge a memory record.
 */
export declare function forgetRecord(options: ForgetOptions): Promise<ForgetResult>;
export declare const RESOLVE_ELIGIBLE_KINDS: RecordKind[];
/**
 * Mark an eligible record resolved (issue fixed), retaining its file and
 * resolution proof in frontmatter. Mirrors forgetRecord addressing/locking;
 * never deletes the file or writes a tombstone.
 */
export declare function resolveRecord(options: ResolveOptions): Promise<ResolveResult>;
/**
 * Return a resolved record to active, clearing the active resolution fields
 * and appending the cycle to resolutionHistory (verifiedAtSha is retained).
 */
export declare function reactivateRecord(options: ReactivateOptions): Promise<ResolveResult>;
export declare function backfillTrapRecurrence(options: {
    cwd?: string;
    vaultRoot?: string;
    projectId?: string;
}): {
    updated: number;
    projectId: string;
};
//# sourceMappingURL=store.d.ts.map