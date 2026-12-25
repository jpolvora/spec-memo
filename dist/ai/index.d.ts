import type { VaultAiConfig, VaultAiStatus } from '../types.js';
import type { VaultAiAgent } from './types.js';
export * from './types.js';
export * from './config.js';
export { NoopVaultAiAgent } from './noop.js';
export { CursorSdkVaultAiAgent, buildCursorSdkPromptOptions } from './cursor-sdk.js';
export { enqueueRefineJob, dropPendingRefineForRecord, getAiQueueDepth, getAiLastError, recordAiLastError, clearAiStateForTests, setAiActivityBus, getAiActivityBus, emitAiRankActivity, emitAiWikiActivity, withAiTimeout, isAiRefineEligibleKind, hashRecordBody, AI_REFINE_ELIGIBLE_KINDS } from './refine-queue.js';
export { rankRecordsWithAgent, rankSearchHitsWithAgent } from './rank.js';
export type { RankRecordsArgs, RankRecordsResult } from './rank.js';
export { searchIndexRanked } from './search.js';
export type { RankedSearchAi, RankedSearchResult } from './search.js';
export { recordAiOpsEvent, listAiOpsEntries, getAiOpsEntry, sanitizeAiOpsEntry, parseAiOpsListQuery, isAiOpsLogEnabled, resolveAiOpsLogLimits, readAiOpsConfig, resetAiOpsConfigCacheForTests, truncateOpsPayloadToBudget, getAiOpsDir, withAiOpsJournal, AiOpsJournaledAgent, AiOpsListQuerySchema, AI_OPS_ERROR_SNIPPET_MAX } from './ops-log.js';
export type { AiOpsEntry, AiOpsListItem, AiOpsListQuery, AiOpsListResult, AiOpsOperation, RecordAiOpsArgs, JournaledAgentOptions } from './ops-log.js';
/**
 * Process-startup agent construction from `readVaultConfig` (AC4):
 * - missing `ai`, `ai.enabled` omitted, or `ai.enabled === false`
 *   yields `NoopVaultAiAgent` (no SDK import on that path)
 * - `ai.enabled === true` with `provider === "cursor-sdk"` yields
 *   `CursorSdkVaultAiAgent`
 * - unknown provider throws at config parse (Zod): callers at process
 *   startup must fail closed instead of running a half-wired agent
 */
export declare function resolveVaultAiAgent(vaultRoot: string, aiConfig?: VaultAiConfig): {
    agent: VaultAiAgent;
    config: VaultAiConfig;
};
/**
 * Validate the `ai` section at process startup (MCP stdio, SSE, CLI serve).
 * Throws on unknown providers so the daemon never starts half-wired (AC4).
 *
 * Reads the raw `config.json` file: the merged vault config already falls
 * back to defaults on parse errors (fail-open reads), so validating the
 * merged object could never observe an unknown provider.
 */
export declare function assertAiConfigValid(vaultRoot: string): VaultAiConfig;
/**
 * Read-only AI status snapshot for doctor `--json` and `/api/status`
 * (AC28–AC29). Never throws, never leaks secrets.
 */
export declare function getVaultAiStatus(vaultRoot: string): VaultAiStatus;
//# sourceMappingURL=index.d.ts.map