import { RecordFrontmatter, RecordKind } from './types.js';
/** Parse duration strings like `7d`, `48h`, `30m`. */
export declare function parseDurationMs(ttl: string): number | null;
/** Parse RFC3339 timestamps or `YYYY-MM-DD` (end of that UTC day). */
export declare function parseExpiresAt(value: string): number | null;
export declare function validateTtlInput(ttl?: string): {
    ok: true;
} | {
    ok: false;
    error: string;
};
export declare function computeExpiresAt(created: string, ttl?: string, expiresAt?: string): string | undefined;
export declare function defaultTtlDaysForKind(kind: RecordKind, scratchDays: number, reviewDays: number): number | undefined;
export declare function resolveExpiresAtMs(fm: RecordFrontmatter, defaultTtlDays?: number): number | null;
export declare function isRecordExpiredAt(fm: RecordFrontmatter, now?: number, defaultTtlDays?: number): boolean;
export declare function isRecordActiveAt(fm: RecordFrontmatter, asOfMs: number, defaultTtlDays?: number): boolean;
export declare function annotateExpiredFrontmatter(fm: RecordFrontmatter, scratchDays?: number, reviewDays?: number, now?: number): RecordFrontmatter;
export interface SearchExpirationContext {
    includeExpired?: boolean;
    asOf?: string;
    now?: number;
    scratchDays?: number;
    reviewDays?: number;
}
export declare function applySearchExpirationFilter(fm: RecordFrontmatter, ctx: SearchExpirationContext): {
    include: boolean;
    expired: boolean;
};
//# sourceMappingURL=expiration.d.ts.map