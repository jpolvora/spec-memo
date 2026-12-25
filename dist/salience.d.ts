import { MemoRecord, RecordFrontmatter } from './types.js';
export type RecordLinkType = 'fixes' | 'contradicts' | 'causes';
export interface RecordLink {
    target: string;
    type: RecordLinkType;
}
export declare const RECORD_LINK_TYPES: readonly RecordLinkType[];
export declare const STALE_BADGE = "\u26A0\uFE0F [POSSIBLY STALE]";
export declare function helpfulCountOf(fm: RecordFrontmatter | Record<string, unknown>): number;
export declare function staleCountOf(fm: RecordFrontmatter | Record<string, unknown>): number;
export declare function parseRecordLinks(fm: RecordFrontmatter | Record<string, unknown>): RecordLink[];
export declare function isFlaggedStale(fm: RecordFrontmatter | Record<string, unknown>): boolean;
/** Returns 1 when not demoted; otherwise 1 / (1 + staleCount - helpfulCount). */
export declare function salienceMultiplier(fm: RecordFrontmatter | Record<string, unknown>): number;
export declare function applyStaleBadgeToTitle(title: string | undefined, fm: RecordFrontmatter): string;
export declare function cloneRecordWithStaleBadge(record: MemoRecord): MemoRecord;
//# sourceMappingURL=salience.d.ts.map