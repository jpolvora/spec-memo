import { RecordFrontmatter, RecordKind, ConflictStrategy, ConflictRecordDetail } from "./types.js";
export interface ChangesetRecord {
    frontmatter: RecordFrontmatter;
    body: string;
    project: string;
}
export interface ChangesetDeletion {
    project: string;
    kind: RecordKind;
    id: string;
    slug: string;
}
export interface Changeset {
    schemaVersion: 1;
    generatedAt: string;
    sourceVaultRoot?: string;
    records: ChangesetRecord[];
    deletions?: ChangesetDeletion[];
}
export interface SyncResult {
    applied: number;
    skipped: number;
    conflicts: number;
    dryRun: boolean;
    recordsApplied: string[];
    autoMerged?: number;
    sidecarsCleaned?: number;
    conflictDetails?: ConflictRecordDetail[];
}
export interface ExportChangesetOptions {
    since?: string;
    projectId?: string;
}
export interface ApplyChangesetOptions {
    dryRun?: boolean;
    force?: boolean;
    prefer?: 'local' | 'remote';
    strategy?: ConflictStrategy;
    cleanSidecars?: boolean;
}
export declare function areBodiesSemanticallyEqual(bodyA: string, bodyB: string): boolean;
export declare function mergeRecordMetadata(localFm: RecordFrontmatter, incomingFm: RecordFrontmatter): RecordFrontmatter;
/**
 * Spec 0059 inbound for hybrid apply (AC9, AC24): per-record IO_GUARD /
 * checksum verdict for one incoming changeset record. A non-null result
 * means skip-and-log this record (same spirit as capture-ignore AC6),
 * never a full changeset rollback.
 */
export declare function checkIncomingIoGuard(item: ChangesetRecord): {
    code: string;
    reason: string;
} | null;
/**
 * True when `err` is the capture-ignore AC6 strictness throw for the
 * **pathPatterns** field (`sanitizePathPatterns`: all pathPatterns match
 * ignored paths, code `CAPTURE_IGNORE_AC6`).
 * Sync-apply context must skip-and-log these offenders instead of
 * aborting the whole transactional changeset; direct `upsert` stays strict.
 * A linkedPaths offender is NOT a skip: it propagates (strict abort) so a
 * record with valid pathPatterns is never silently dropped as "ignored-path".
 */
export declare function isCaptureIgnoreSkip(err: unknown): boolean;
/**
 * True for transient compiled-view rebuild failures (Windows file locks,
 * EISDIR when a view path is blocked). The record markdown is already written
 * before `rebuildCompiledViews` runs, so sync-apply must count the record as
 * applied and let the end-of-apply resilient rebuild retry — not abort the
 * whole changeset (#55 follow-up).
 *
 * Narrow by origin: the error message must reference a compiled-view file
 * (TRAPS/DECISIONS/PROMPTS/SESSIONS/INDEX.md). A bare errno on the record
 * path itself (read-only dir, disk failure) stays strict and aborts, so a
 * missing record is never reported as applied.
 */
export declare function isViewRebuildSkip(err: unknown): boolean;
export interface CleanSidecarsOptions {
    prefer?: 'local' | 'remote';
    dryRun?: boolean;
    projectId?: string;
    journal?: Array<{
        filePath: string;
        originalContent: string | null;
    }>;
}
export interface CleanSidecarsResult {
    cleaned: number;
    retained: number;
    filesCleaned: string[];
    filesRetained: string[];
}
export declare function cleanConflictSidecars(vaultRootInput?: string, options?: CleanSidecarsOptions): CleanSidecarsResult;
export declare function readSyncCursor(vaultRoot: string, peerVault: string): string | undefined;
export declare function writeSyncCursor(vaultRoot: string, peerVault: string, cursor: string): void;
export declare function recordTombstone(vaultRoot: string, project: string, kind: RecordKind, id: string, slug: string): void;
export declare function collectTombstones(vaultRoot: string, since?: string, projectId?: string): ChangesetDeletion[];
export declare function exportChangeset(vaultRootInput?: string, options?: ExportChangesetOptions): Changeset;
export declare function applyChangeset(vaultRootInput: string | undefined, changeset: Changeset, options?: ApplyChangesetOptions): Promise<SyncResult>;
export declare function syncVaults(sourceVaultInput: string, targetVaultInput: string, options?: {
    twoWay?: boolean;
    since?: string;
    dryRun?: boolean;
    prefer?: 'local' | 'remote';
    strategy?: ConflictStrategy;
    cleanSidecars?: boolean;
}): Promise<{
    forward: SyncResult;
    backward?: SyncResult;
}>;
//# sourceMappingURL=sync.d.ts.map