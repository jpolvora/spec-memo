import type { VaultAiConfig } from '../types.js';
import type { VaultAiAgent, VaultAiRankInput, VaultAiRankResult, VaultAiRefineInput, VaultAiRefineResult, VaultAiWikiPolishInput } from './types.js';
/** Tags cloud agents created by spec-memo so stale slots can be reclaimed. */
export declare const SPEC_MEMO_CLOUD_AGENT_METADATA: {
    readonly source: "spec-memo";
    readonly purpose: "vault-ai-ephemeral";
};
export interface CursorPromptOptions {
    apiKey: string;
    model: {
        id: string;
    };
    cloud: {
        repos: [];
        metadata: Record<string, string>;
    };
    timeoutMs: number;
}
export interface CursorRunResult {
    status: 'finished' | 'error' | 'cancelled';
    result?: string;
    error?: {
        message?: string;
        code?: string;
    };
}
export interface CursorRunHandle {
    readonly id: string;
    readonly agentId: string;
    supports?(operation: 'cancel'): boolean;
    cancel(): Promise<void>;
    wait(): Promise<CursorRunResult>;
}
export interface CursorSdkAgentHandle {
    readonly agentId?: string;
    send(message: string): Promise<CursorRunHandle>;
    [Symbol.asyncDispose](): Promise<void>;
}
export interface CursorSdkAgentApi {
    create(options: {
        apiKey: string;
        model: {
            id: string;
        };
        cloud: {
            repos: [];
            metadata: Record<string, string>;
        };
    }): CursorSdkAgentHandle | Promise<CursorSdkAgentHandle>;
    cancelRun(runId: string, options: {
        runtime: 'cloud';
        agentId: string;
        apiKey: string;
    }): Promise<void>;
    archive(agentId: string, options: {
        apiKey: string;
    }): Promise<void>;
    delete(agentId: string, options: {
        apiKey: string;
    }): Promise<void>;
    list(options: {
        runtime: 'cloud';
        apiKey: string;
        includeArchived?: boolean;
        limit?: number;
        cursor?: string;
    }): Promise<{
        items: Array<{
            agentId: string;
            status?: 'running' | 'finished' | 'error';
            metadata?: Record<string, string>;
        }>;
        nextCursor?: string;
    }>;
}
export interface CursorPromptFn {
    (message: string, options: CursorPromptOptions): Promise<{
        result?: string;
    } | string>;
}
/**
 * Build the exact options passed to the managed Cursor SDK prompt path (AC7–AC8).
 * Pure function so tests can assert the shape without live network:
 * - model comes from `config.ai.model` (default composer-2.5)
 * - cloud no-repo runtime (`cloud.repos: []`) — never a local `cwd`
 *   pointing at the product repo or vault root, so no filesystem tools
 *   can silently mutate the vault (AC8)
 * - the API key travels in `apiKey`, never in `config.json`
 */
export declare function buildCursorSdkPromptOptions(config: VaultAiConfig, apiKey: string): CursorPromptOptions;
export declare function isCloudAgentLimitError(err: unknown): boolean;
/**
 * Archive finished/error spec-memo cloud agents that still occupy dashboard slots.
 * Running agents are left alone — callers should cancel the active run first.
 */
export declare function archiveStaleSpecMemoCloudAgents(Agent: CursorSdkAgentApi, apiKey: string, limit?: number): Promise<number>;
/**
 * Race a promise against a timeout and invoke `onTimeout` so cloud runs can
 * be cancelled instead of lingering as concurrent agents.
 */
export declare function raceWithTimeout<T>(promise: Promise<T>, ms: number, label: string, onTimeout: () => Promise<void>, displayTimeoutMs?: number): Promise<T>;
export declare function createDefaultPromptFn(resolveAgent?: () => Promise<CursorSdkAgentApi>): CursorPromptFn;
export interface CursorSdkAgentDeps {
    promptFn?: CursorPromptFn;
    /** Test-only override for the managed SDK agent API loader. */
    agentApi?: CursorSdkAgentApi;
}
/**
 * `VaultAiAgent` backed by TypeScript `@cursor/sdk` managed cloud prompts.
 * Uses `Agent.create` + `send` + `wait` with explicit cancel/archive cleanup
 * so timed-out or completed runs do not linger against cloud agent limits.
 */
export declare class CursorSdkVaultAiAgent implements VaultAiAgent {
    private readonly config;
    private readonly promptFn;
    constructor(config: VaultAiConfig, deps?: CursorSdkAgentDeps);
    private readApiKey;
    isAvailable(): boolean;
    refineForSearch(input: VaultAiRefineInput): Promise<VaultAiRefineResult>;
    rankCandidates(input: VaultAiRankInput): Promise<VaultAiRankResult>;
    polishWikiMarkdown(input: VaultAiWikiPolishInput): Promise<string>;
}
//# sourceMappingURL=cursor-sdk.d.ts.map