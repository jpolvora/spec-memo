import { GcOptions, GcResult, MemoRecord, RecordFrontmatter } from './types.js';
/**
 * Check if a record has expired given its date, default TTL days, optional custom TTL, or explicit expires_at.
 */
export declare function isRecordExpired(dateStr: string, defaultTtlDays: number, customTtl?: string, now?: number, expiresAt?: string): boolean;
/**
 * Compact a shipped plan into a concise summary record.
 */
export declare function compactPlanRecord(record: MemoRecord): {
    frontmatter: RecordFrontmatter;
    body: string;
};
/**
 * Compact individual historical log event files into monthly roll-up archives.
 */
export declare function compactMonthlyLogs(projectDir: string, projectId: string, vaultRoot: string, options?: {
    dryRun?: boolean;
    minAgeDays?: number;
    now?: number;
}): {
    compactedCount: number;
    rollupFiles: string[];
    unlinkedFiles: string[];
};
/**
 * Execute curator garbage collection:
 * 1. Purge expired scratch records (TTL default 7 days).
 * 2. Purge stale review artifacts (TTL default 14 days).
 * 3. Compact shipped plan records into summary artifacts.
 * 4. Compact historical log event records into monthly roll-up archives.
 * 5. Update SQLite FTS index and rebuild compiled views.
 */
export declare function runGc(options?: GcOptions): Promise<GcResult>;
//# sourceMappingURL=curator.d.ts.map