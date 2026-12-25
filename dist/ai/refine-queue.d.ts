import type { ActivityBus } from '../activity.js';
import type { RecordKind } from '../types.js';
import type { VaultAiAgent } from './types.js';
/**
 * Kinds eligible for background refine by default (spec § Eligible kinds).
 * `log`, `scratch`, `review`, `state`, `session` (and `prompt`) never enqueue.
 */
export declare const AI_REFINE_ELIGIBLE_KINDS: ReadonlySet<RecordKind>;
export declare function isAiRefineEligibleKind(kind: RecordKind): boolean;
export declare function hashRecordBody(body: string): string;
export interface EnqueueRefineArgs {
    vaultRoot: string;
    projectId: string;
    filePath: string;
    id: string;
    kind: RecordKind;
    title: string;
    body: string;
    tags: string[];
    pathPatterns: string[];
    agent: VaultAiAgent;
    timeoutMs?: number;
    /** Global background parallelism cap (`config.ai.maxConcurrent`, default 1). */
    maxConcurrent?: number;
}
/**
 * Clearable timeout race shared by refine and rank. The timer is always
 * cleared on settle so a successful call never holds the event loop open
 * past its own completion.
 *
 * The timer is intentionally NOT unref'd: rank (search/bootstrap) and the
 * adapter are awaited on foreground paths, and an unref'd timer lets the
 * event loop drain while a hanging agent is still awaited (demonstrated by
 * test: "Promise resolution is still pending but the event loop has already
 * resolved"). A hanging provider therefore bounds CLI linger to
 * timeoutMs+1000 instead of exiting silently with no tool result.
 */
export declare function withAiTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T>;
export declare function setAiActivityBus(bus: ActivityBus | null): void;
export declare function getAiActivityBus(): ActivityBus | null;
/** Current refine queue depth for doctor/status (AC28–AC29). */
export declare function getAiQueueDepth(): number;
/** Last redacted refine/rank error for doctor/status (AC28). Secrets stripped. */
export declare function getAiLastError(): string | null;
export declare function recordAiLastError(err: unknown): void;
export declare function clearAiStateForTests(): void;
/** Adapter failure report to `error.logs` (spec 0057, AC24). Redacted, no bodies. */
export declare function reportAiFailure(args: {
    vaultRoot: string;
    operation: 'refine' | 'rank';
    recordId?: string;
    projectId?: string;
    durationMs: number;
    error: unknown;
}): void;
export declare function emitAiRankActivity(ok: boolean, durationMs: number, projectId?: string): void;
/** Spec 0062: wiki polish activity distinct from per-record refine/rank. */
export declare function emitAiWikiActivity(ok: boolean, durationMs: number, projectId?: string): void;
/**
 * Drop a pending refine job and its retrieval aids when a record is
 * forgotten/purged (AC19). In-flight jobs observe the drop and abort
 * before writing. Also evicts not-yet-started FIFO entries for the id so a
 * forgotten record never refines after forget. Only the matching generation
 * is cancelled, so a re-upserted record keeps its fresh job.
 */
export declare function dropPendingRefineForRecord(id: string): void;
/**
 * Enqueue at most one background refine job per record id (AC13).
 * Global parallelism is capped by `maxConcurrent` (default 1) so bursts of
 * upserts cannot stampede the agent or the vault lock. Overflow waits in a
 * FIFO and still counts toward queue depth.
 * The caller never awaits the agent. Floating promises are forbidden:
 * every path is handled via `void job.catch(...)` (AC14).
 * Returns true when a job is (or already is) queued.
 */
export declare function enqueueRefineJob(args: EnqueueRefineArgs): boolean;
//# sourceMappingURL=refine-queue.d.ts.map