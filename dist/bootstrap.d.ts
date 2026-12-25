import { BootstrapBrief, BootstrapOptions, BootstrapTaskLens, MemoRecord, BootstrapBudgetReport } from './types.js';
import type { VaultAiAgent } from './ai/types.js';
/**
 * AC1-AC4: Detect code-specification drift by comparing verifiedAtSha with current git SHA of linkedPaths.
 */
export declare function checkSpecDrift(spec: MemoRecord, productRoot: string, isGit: boolean): {
    specSlug: string;
    modifiedPaths: string[];
} | null;
/**
 * Compute byte length of JSON-serialized payload in UTF-8.
 */
export declare function calculatePayloadSize(payload: unknown): number;
/**
 * Score a trap based on severity, path relevance, and query matching.
 */
export declare function scoreTrap(trap: MemoRecord, query?: string, pathFilter?: string, taskLens?: BootstrapTaskLens): number;
export declare function formatBootstrapBudgetTable(report: BootstrapBudgetReport): string;
/**
 * Optional AI rerank inputs for bootstrap (spec 0056, AC5/AC23).
 * When `agent` is provided it overrides config construction for this call.
 */
export interface BootstrapAi {
    agent?: VaultAiAgent | null;
    rankTopK?: number;
    timeoutMs?: number;
}
/**
 * Compile a token-budgeted session brief for AI agents at session bootstrap.
 */
export declare function compileBootstrapBrief(options?: BootstrapOptions, ai?: BootstrapAi): Promise<BootstrapBrief>;
//# sourceMappingURL=bootstrap.d.ts.map