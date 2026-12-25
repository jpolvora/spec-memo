import type { VaultAiAgent, VaultAiRankInput, VaultAiRankResult, VaultAiRefineInput, VaultAiRefineResult } from './types.js';
/**
 * Default agent: identity / passthrough (AC2 slice).
 * `isAvailable()` is always false so upsert/search behave exactly as
 * the pre-AI lexical path. Unit tests never touch the network.
 */
export declare class NoopVaultAiAgent implements VaultAiAgent {
    isAvailable(): boolean;
    refineForSearch(_input: VaultAiRefineInput): Promise<VaultAiRefineResult>;
    rankCandidates(input: VaultAiRankInput): Promise<VaultAiRankResult>;
}
//# sourceMappingURL=noop.d.ts.map