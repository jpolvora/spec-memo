import * as fs from 'node:fs';
import { MemoRecord, MemoryRecordListItem, RecordKind } from './types.js';
/** Test helper — inject write failures for AC22 fail-open coverage. */
export declare function setMemoryHitWriteFileForTests(fn: typeof fs.writeFileSync | null): void;
export { hitCountOf, lastHitOf, compareHitsSearch } from './recurrence.js';
export declare const HIT_ELIGIBLE_KINDS: readonly RecordKind[];
export type MemoryHitSource = 'bootstrap' | 'get' | 'search';
export interface RecordMemoryHitsOptions {
    ids: string[];
    sessionId?: string;
    source: MemoryHitSource;
    projectId?: string;
    /** Optional per-record projectId hints (e.g. from SearchHit.projectId). */
    idProjectHints?: Record<string, string>;
    vaultRoot?: string;
    cwd?: string;
}
/** Test helper — clears in-memory session de-dupe state (disk untouched). */
export declare function resetMemoryHitSessionsForTests(): void;
/**
 * Bump retrieval hits on eligible records. Fail-open: never throws to callers.
 * Markdown remains source of truth; follows vault-git atomic/batched via commitVaultChange.
 * Resolves ids across vault projects when needed (crossProject search hits).
 */
export declare function recordMemoryHits(options: RecordMemoryHitsOptions): Promise<{
    bumped: string[];
}>;
/**
 * Collect hit-eligible record ids present in a bootstrap brief payload.
 */
export declare function collectBootstrapHitIds(brief: {
    traps?: MemoRecord[];
    decisions?: MemoRecord[];
    activeSlice?: {
        spec?: MemoRecord;
        plan?: MemoRecord;
        state?: MemoRecord;
    };
}): string[];
export interface ListMemoryRecordsOptions {
    vaultRoot?: string;
    projectId?: string;
    kind?: RecordKind | string;
    sort?: 'hits' | 'occurrences' | 'updated';
    limit?: number;
    /** When true, include prompt/session/log/scratch. Default excludes them. */
    includeEphemeral?: boolean;
    /** When false, omit expired records (default true = hide expired). */
    hideExpired?: boolean;
    /** Point-in-time ISO date for historical listing. */
    asOf?: string;
}
/**
 * Read-only listing for status monitor Memory tab. Never increments hits.
 */
export declare function listMemoryRecords(options?: ListMemoryRecordsOptions): MemoryRecordListItem[];
export declare function isHitEligibleKind(kind: unknown): kind is RecordKind;
//# sourceMappingURL=hits.d.ts.map