import { SyncResult } from './sync.js';
export interface HybridSyncOptions {
    vaultRoot?: string;
    projectId?: string;
    all?: boolean;
    dryRun?: boolean;
    remoteUrl?: string;
    authToken?: string;
    force?: boolean;
    prefer?: 'local' | 'remote';
    strategy?: import('./types.js').ConflictStrategy;
    cleanSidecars?: boolean;
}
export interface HybridSyncReport {
    projectId?: string;
    all: boolean;
    pulled: SyncResult;
    pushed: SyncResult;
    timestamp: string;
}
export declare const DEFAULT_SYNC_TIMEOUT_MS = 30000;
/**
 * True when a hybrid sync failure means the remote daemon is simply
 * unreachable (daemon down, stale URL, timeout). Unreachable is fail-open by
 * design and logs at WARN with structured `lastError` in hybrid-state;
 * every other outcome (live-daemon HTTP failures, apply/journal failures)
 * keeps ERROR severity.
 */
export declare function isHybridUnreachable(err: unknown): boolean;
export declare function getSyncTimeoutMs(): number;
/**
 * Pull remote changes for a given projectId or all projects.
 */
export declare function pullHybridProject(vaultRootInput?: string, projectId?: string, remoteUrlInput?: string, authToken?: string, dryRun?: boolean, prefer?: 'local' | 'remote', strategy?: import('./types.js').ConflictStrategy, cleanSidecars?: boolean): Promise<SyncResult>;
/**
 * Push local changes for a given projectId or all projects to remote daemon.
 */
export declare function pushHybridProject(vaultRootInput?: string, projectId?: string, remoteUrlInput?: string, authToken?: string, dryRun?: boolean, force?: boolean, sinceOverride?: string, prefer?: 'local' | 'remote', strategy?: import('./types.js').ConflictStrategy, cleanSidecars?: boolean): Promise<SyncResult>;
/**
 * Execute bidirectional hybrid synchronization (pull then push).
 */
export declare function syncHybrid(options?: HybridSyncOptions): Promise<HybridSyncReport>;
/**
 * Schedules debounced push for a projectId in hybrid mode (coalescing rapid bursts).
 */
export declare function scheduleHybridPush(vaultRootInput?: string, projectId?: string, delayMs?: number): void;
/**
 * Clears all pending debounced push timers (useful for test teardown).
 */
export declare function clearDebouncedPushes(): void;
/**
 * Fire pending debounce timers and wait for in-flight (and trailing) pushes.
 */
export declare function flushDebouncedPushes(): Promise<void>;
//# sourceMappingURL=hybrid-sync.d.ts.map