import type { AiRankDisposition, SearchHit, SearchOptions } from '../types.js';
import type { VaultAiAgent } from './types.js';
export interface RankedSearchAi {
    agent?: VaultAiAgent | null;
    rankTopK?: number;
    timeoutMs?: number;
    projectId?: string;
    /** Vault root for the durable AI ops journal (spec 0057). Defaults to options.vaultRoot. */
    vaultRoot?: string;
}
export interface RankedSearchResult {
    hits: SearchHit[];
    aiRank: AiRankDisposition;
}
/**
 * Lexical search first, optional post-FTS AI rerank second (AC20–AC22).
 * With AI disabled the hit id order matches the pre-AI FTS path
 * byte-for-byte. Non-relevance sorts never rerank (their ordering is the
 * contract, e.g. `memo rank` semantics).
 */
export declare function searchIndexRanked(options: SearchOptions, ai?: RankedSearchAi): Promise<RankedSearchResult>;
//# sourceMappingURL=search.d.ts.map