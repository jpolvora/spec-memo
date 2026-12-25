import { MemoRecord, RecordFrontmatter, TrapLayer } from './types.js';
export declare const TRAP_LAYERS: readonly TrapLayer[];
export declare function parseBodyField(body: string, field: string): string | undefined;
export declare function isSecurityLabel(raw: string): boolean;
export declare function aliasLayer(raw: string): TrapLayer | undefined;
export declare function occurrenceOf(fm: RecordFrontmatter | Record<string, unknown>): number;
export declare function lastSeenOf(fm: RecordFrontmatter | Record<string, unknown>): string;
/** Retrieval hit count; missing ranks as 0 (orthogonal to occurrences). */
export declare function hitCountOf(fm: RecordFrontmatter | Record<string, unknown>): number;
export declare function lastHitOf(fm: RecordFrontmatter | Record<string, unknown>): string | undefined;
export declare function compareHitsSearch(a: {
    hits?: number;
    lastHit?: string | null;
    updated?: string;
    id: string;
}, b: {
    hits?: number;
    lastHit?: string | null;
    updated?: string;
    id: string;
}): number;
export declare function compareTrapRank(a: MemoRecord, b: MemoRecord): number;
export declare function applyTrapClassification(frontmatter: Partial<RecordFrontmatter>, body: string): {
    layer?: string;
    module?: string;
    tags?: string[];
};
export declare function extractRule(body: string, label: string): string;
export declare function formatAsSkill(records: MemoRecord[]): string;
export declare function rankActiveTraps(records: MemoRecord[], options?: {
    layer?: string;
    limit?: number;
}): MemoRecord[];
export declare function enrichHitFromFile(filepath: string): {
    occurrences: number;
    lastSeen?: string;
    layer?: string;
    severity?: 'low' | 'medium' | 'high' | 'critical';
};
export declare function compareSearchHits(a: {
    occurrences?: number;
    lastSeen?: string;
    severity?: string;
    updated?: string;
    id: string;
}, b: {
    occurrences?: number;
    lastSeen?: string;
    severity?: string;
    updated?: string;
    id: string;
}): number;
//# sourceMappingURL=recurrence.d.ts.map