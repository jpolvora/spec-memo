import { RecordFrontmatter, SearchHit, SearchSort, SearchScoreExplain } from './types.js';
import { SearchIntent } from './retrieval-lens.js';
export type { SearchScoreExplain };
export declare function roundExplain(n: number): number;
export declare function safeExplainNum(value: unknown, fallback: number): number;
export declare function severityMultiplierOf(severity?: string): number;
export declare function pathPatternBoostOf(pathFilter: string | undefined, patterns?: string[]): number;
export declare function hitsBoostOf(fm: RecordFrontmatter | Record<string, unknown>): number;
export declare function occurrencesBoostOf(fm: RecordFrontmatter | Record<string, unknown>): number;
/**
 * Ephemeral scoring breakdown for search diagnostics (does not alter FTS ranking).
 */
export declare function computeSearchExplain(fm: RecordFrontmatter | Record<string, unknown>, options?: {
    ftsRank?: number;
    pathFilter?: string;
    pathPatterns?: string[];
    sort?: SearchSort;
    hit?: Pick<SearchHit, 'hits' | 'occurrences' | 'kind'>;
    query?: string;
    intentLens?: SearchIntent;
    includeLensFields?: boolean;
}): SearchScoreExplain;
export declare function formatSearchExplainTree(explain: SearchScoreExplain, indent?: string): string;
//# sourceMappingURL=ranking-explain.d.ts.map