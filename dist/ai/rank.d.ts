import type { SearchHit, AiRankDisposition } from '../types.js';
import type { VaultAiAgent } from './types.js';
export interface RankRecordsArgs<T> {
    agent: VaultAiAgent | null | undefined;
    query: string | undefined;
    items: T[];
    toCandidate: (item: T) => {
        id: string;
        kind: string;
        title: string;
        snippet: string;
    };
    rankTopK: number;
    timeoutMs?: number;
    projectId?: string;
    /** Vault root for the durable AI ops journal (spec 0057). Omitted skips journaling. */
    vaultRoot?: string;
}
export interface RankRecordsResult<T> {
    items: T[];
    aiRank: AiRankDisposition;
}
/**
 * Generic post-lexical rerank: reorder at most the first `rankTopK` items
 * via the agent; unreturned ids keep their relative lexical tail order
 * after the ranked prefix. Fail-open on any error.
 */
export declare function rankRecordsWithAgent<T>(args: RankRecordsArgs<T>): Promise<RankRecordsResult<T>>;
export interface RankSearchHitsArgs {
    agent: VaultAiAgent | null | undefined;
    query: string | undefined;
    hits: SearchHit[];
    rankTopK: number;
    timeoutMs?: number;
    projectId?: string;
    /** Vault root for the durable AI ops journal (spec 0057). Omitted skips journaling. */
    vaultRoot?: string;
}
export interface RankSearchHitsResult {
    hits: SearchHit[];
    aiRank: AiRankDisposition;
}
/**
 * Post-FTS rerank (AC21–AC22). Candidates still come from FTS (plus the
 * existing embeddings filter); only then may `rankCandidates` reorder the
 * first `rankTopK` hits. Ids not returned by the agent keep their relative
 * lexical tail order after the ranked prefix. Any timeout or throw keeps
 * the lexical order (fail-open).
 */
export declare function rankSearchHitsWithAgent(args: RankSearchHitsArgs): Promise<RankSearchHitsResult>;
//# sourceMappingURL=rank.d.ts.map