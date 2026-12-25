import { z } from 'zod';
import type { VaultAiConfig } from '../types.js';
import type { VaultAiAgent, VaultAiRankInput, VaultAiRankResult, VaultAiRefineInput, VaultAiRefineResult, VaultAiWikiPolishInput } from './types.js';
export declare const AI_OPS_DIR_NAME = "ai-ops";
export declare const AI_OPS_FILE_PREFIX = "ai-ops-";
export declare const AI_OPS_ERROR_SNIPPET_MAX = 200;
export type AiOpsOperation = 'refine' | 'rank' | 'wiki' | 'test';
export interface AiOpsEntry {
    id: string;
    timestamp: string;
    operation: AiOpsOperation;
    ok: boolean;
    durationMs: number;
    recordId?: string;
    projectId?: string;
    provider?: string;
    model?: string;
    error?: string;
    input?: Record<string, unknown>;
    output?: Record<string, unknown>;
    metadata?: Record<string, unknown>;
}
export interface AiOpsListItem {
    id: string;
    timestamp: string;
    operation: AiOpsOperation;
    ok: boolean;
    durationMs: number;
    recordId?: string;
    projectId?: string;
    error?: string;
}
export interface AiOpsListQuery {
    limit?: number;
    offset?: number;
    operation?: AiOpsOperation;
    ok?: boolean;
    projectId?: string;
}
export interface AiOpsListResult {
    items: AiOpsListItem[];
    total: number;
}
export declare const AiOpsListQuerySchema: z.ZodObject<{
    limit: z.ZodDefault<z.ZodNumber>;
    offset: z.ZodDefault<z.ZodNumber>;
    operation: z.ZodOptional<z.ZodEnum<["refine", "rank", "wiki", "test"]>>;
    ok: z.ZodOptional<z.ZodEffects<z.ZodEnum<["true", "false"]>, boolean, "true" | "false">>;
    projectId: z.ZodOptional<z.ZodString>;
}, "strip", z.ZodTypeAny, {
    limit: number;
    offset: number;
    projectId?: string | undefined;
    ok?: boolean | undefined;
    operation?: "test" | "rank" | "wiki" | "refine" | undefined;
}, {
    projectId?: string | undefined;
    ok?: "true" | "false" | undefined;
    limit?: number | undefined;
    offset?: number | undefined;
    operation?: "test" | "rank" | "wiki" | "refine" | undefined;
}>;
export declare function getAiOpsDir(vaultRoot?: string): string;
/**
 * Effective journal switch (AC4): explicit `opsLogEnabled` wins; when
 * omitted, journaling follows `ai.enabled`. Noop/disabled AI writes zero rows.
 */
export declare function isAiOpsLogEnabled(config: VaultAiConfig): boolean;
export declare function resolveAiOpsLogLimits(config: VaultAiConfig): {
    maxBytes: number;
    maxFileSizeBytes: number;
};
/** Cached vault AI config read for the journal hot path (fail-open to defaults). */
export declare function readAiOpsConfig(vaultRoot?: string): VaultAiConfig;
export declare function resetAiOpsConfigCacheForTests(vaultRoot?: string): void;
/**
 * Enforce the per-row input+output byte cap (AC3). Every pass truncates all
 * over-long string fields (longest first); overflow always sets
 * `metadata.truncated: true`. A hard fallback drops the larger side (then
 * both) to a marker, so the cap holds even for pathological many-field or
 * non-string payloads where per-field truncation cannot converge.
 */
export declare function truncateOpsPayloadToBudget(input: Record<string, unknown> | undefined, output: Record<string, unknown> | undefined, metadata: Record<string, unknown> | undefined, maxBytes: number): {
    input?: Record<string, unknown>;
    output?: Record<string, unknown>;
    metadata?: Record<string, unknown>;
};
export interface RecordAiOpsArgs {
    vaultRoot?: string;
    config?: VaultAiConfig;
    operation: AiOpsOperation;
    ok: boolean;
    durationMs: number;
    recordId?: string;
    projectId?: string;
    provider?: string;
    model?: string;
    error?: string;
    input?: unknown;
    output?: unknown;
    metadata?: Record<string, unknown>;
}
/**
 * Append one journal row (AC5: fail-open, never throws, no floating promises).
 * Sync write under the vault lock = single-writer queue semantics without
 * unhandled async. Failures are reported to `error.logs` subsystem `ai`.
 */
export declare function recordAiOpsEvent(args: RecordAiOpsArgs): string | null;
/**
 * List journal rows newest-first with filters + pagination (REST backing).
 * Exact filtered `total` requires scanning all parts (same tradeoff as the
 * telemetry readers), but only the requested page window is materialized,
 * so memory stays O(page) instead of O(history) as the journal grows.
 */
export declare function listAiOpsEntries(vaultRoot: string | undefined, query: AiOpsListQuery): AiOpsListResult;
/**
 * Fetch one journal row by id (sanitized at the REST layer). Scans
 * newest-first and returns on the first id hit instead of loading history.
 */
export declare function getAiOpsEntry(vaultRoot: string | undefined, id: string): AiOpsEntry | null;
export declare function sanitizeAiOpsEntry(entry: AiOpsEntry): AiOpsEntry;
/** Parse + validate the list query; throws a 400-flavoured Error on invalid input. */
export declare function parseAiOpsListQuery(raw: Record<string, string | string[] | null>): AiOpsListQuery;
export interface JournaledAgentOptions {
    vaultRoot?: string;
    config?: VaultAiConfig;
    projectId?: string;
}
/**
 * Agent-boundary decorator (AC7–AC10): one journal row per refine/rank
 * settlement (success and failure), redacted + byte-capped. The Noop agent
 * writes zero rows (AC9); activity events stay body-free (AC10).
 */
export declare class AiOpsJournaledAgent implements VaultAiAgent {
    private readonly inner;
    private readonly options;
    constructor(inner: VaultAiAgent, options?: JournaledAgentOptions);
    isAvailable(): boolean;
    private resolveConfig;
    refineForSearch(input: VaultAiRefineInput): Promise<VaultAiRefineResult>;
    rankCandidates(input: VaultAiRankInput): Promise<VaultAiRankResult>;
    polishWikiMarkdown(input: VaultAiWikiPolishInput): Promise<string>;
}
/** Wrap any agent with journal capture; Noop passes through untouched. */
export declare function withAiOpsJournal(agent: VaultAiAgent, options?: JournaledAgentOptions): VaultAiAgent;
//# sourceMappingURL=ops-log.d.ts.map