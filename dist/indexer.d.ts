import type Database from 'better-sqlite3';
import { RecordFrontmatter, RecordStatus, SearchHit, SearchOptions } from './types.js';
import { parseRecordLinks } from './salience.js';
/** Statuses treated as inactive for default search: resolved plus archived plus superseded (spec 00100 AC4). */
export declare const INACTIVE_RECORD_STATUSES: readonly RecordStatus[];
/** Shared inactive predicate for every search sort mode (spec 00100 AC4). */
export declare function isInactiveRecordStatus(status: unknown): boolean;
/**
 * Open or initialize the SQLite FTS5 database in the vault root.
 */
export declare function openIndex(vaultRoot?: string): Database.Database;
/**
 * Close active database connection(s) if open.
 */
export declare function closeIndex(vaultRoot?: string): void;
/**
 * FTS document text (spec 0056 Notes): title + tags + body + AI searchTerms
 * + AI summary. Markdown stays SoT; aids only widen lexical recall.
 */
export declare function ftsBodyForRecord(record: {
    frontmatter: RecordFrontmatter;
    body: string;
}): string;
/**
 * Index or update a single record in the FTS table.
 */
export declare function indexRecord(db: Database.Database, record: {
    frontmatter: RecordFrontmatter;
    body: string;
}, filepath: string): void;
export declare function findActiveSemanticContradictions(vaultRoot?: string): Array<{
    sourceId: string;
    targetId: string;
    sourceTitle?: string;
    targetTitle?: string;
}>;
export declare function getRecordLinkGraph(recordId: string, vaultRoot?: string, projectId?: string): {
    outgoing: ReturnType<typeof parseRecordLinks>;
    incoming: Array<{
        sourceId: string;
        type: string;
        sourceTitle?: string;
    }>;
};
/**
 * Remove a record from the FTS index.
 */
export declare function removeRecord(db: Database.Database, id: string, projectId?: string): void;
/**
 * Match a file path against a glob-style pattern (e.g. src/db/*.ts, src/**\/*.ts).
 */
export declare function matchesPathPattern(filePath: string, pattern: string): boolean;
/**
 * Test if a file path matches any pattern in a list.
 */
export declare function matchesAnyPattern(filePath: string, patterns?: string[]): boolean;
/**
 * Sanitize a search query for FTS5 execution.
 */
export declare function sanitizeFtsQuery(rawQuery: string): string;
/**
 * AC1: Compute term-frequency vector similarity between query and record content.
 */
export declare function calculateVectorSimilarity(text1: string, text2: string): number;
/**
 * Search memory records via SQLite FTS5 index.
 */
export declare function searchIndex(options: SearchOptions): SearchHit[];
export declare function searchRecords(vaultRoot?: string, options?: {
    query?: string;
    projectId?: string;
    kinds?: string[];
    limit?: number;
}): SearchHit[];
/**
 * Rebuild the entire SQLite FTS index from vault Markdown files.
 */
export declare function rebuildIndex(vaultRoot?: string): Promise<{
    indexed: number;
}>;
//# sourceMappingURL=indexer.d.ts.map