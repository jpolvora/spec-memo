import { TelemetryConfig, TelemetryCounters, TelemetryEvent, TelemetryEventInput } from './types.js';
export interface TelemetryOptions {
    vaultRoot?: string;
    maxFileSizeMb?: number;
    flushIntervalMs?: number;
    maxQueueSize?: number;
    enabled?: boolean;
}
export declare const DEFAULT_TELEMETRY_CONFIG: Required<TelemetryConfig>;
/**
 * Checks whether telemetry is enabled for the vault.
 * Precedence: SPEC_MEMO_ENABLE_TELEMETRY env var > config.json enableTelemetry > true (default).
 * Caches config.json read per vaultRoot with mtime-based invalidation to eliminate repeated synchronous disk I/O on the hot path while supporting hot config edits.
 */
export declare function isTelemetryEnabled(vaultRoot?: string): boolean;
/**
 * Returns the resolved directory path for telemetry log files ($SPEC_MEMO_ROOT/telemetry).
 */
export declare function getTelemetryDir(vaultRoot?: string): string;
/**
 * TelemetryRecorder buffers, rotates, and safely flushes structured telemetry logs.
 */
export declare class TelemetryRecorder {
    private vaultRoot;
    private maxFileSizeBytes;
    private flushIntervalMs;
    private maxQueueSize;
    private queue;
    private flushTimer;
    private isFlushing;
    private currentDate;
    private currentPart;
    private currentFileBytes;
    private closed;
    private lastError;
    constructor(options?: TelemetryOptions);
    getQueueLength(): number;
    getLastError(): Error | null;
    /**
     * Enqueues a telemetry event. Discards immediately if telemetry is disabled.
     */
    record(input: TelemetryEventInput): void;
    /**
     * Resolves the rolling part file path for the given date, advancing part numbers when size limit is exceeded.
     */
    resolveCurrentPartFile(dateStr: string, incomingBytes: number): {
        filePath: string;
        part: number;
    };
    /**
     * Asynchronously flushes all buffered telemetry events to disk.
     */
    flush(): Promise<void>;
    /**
     * Synchronously flushes all remaining buffered events. Safe for exit handlers.
     */
    flushSync(): void;
    private writeBatch;
    /**
     * Updates runtime configuration for the recorder if config changed on disk.
     */
    applyConfig(cfg: Partial<TelemetryOptions>): void;
    /**
     * Closes the recorder, clearing any active timer and draining pending records.
     */
    close(): Promise<void>;
}
export declare function getTelemetryRecorder(vaultRoot?: string, options?: Partial<TelemetryOptions>): TelemetryRecorder;
export declare function recordTelemetry(input: TelemetryEventInput): void;
export declare function flushTelemetry(vaultRoot?: string): Promise<void>;
export declare function flushTelemetrySync(vaultRoot?: string): void;
export declare function closeTelemetry(vaultRoot?: string): Promise<void>;
export declare function resetTelemetryRecorderForTest(vaultRoot?: string): void;
/**
 * Lists all rolling telemetry files in the vault.
 */
export declare function listTelemetryFiles(vaultRoot?: string): string[];
/**
 * Reads and parses telemetry events from vault telemetry files.
 */
export declare function readTelemetryEvents(vaultRoot?: string, options?: {
    date?: string;
    part?: number;
}): TelemetryEvent[];
export interface TelemetrySummary {
    enabled: boolean;
    logFile?: string;
    eventCount: number;
    failureCount: number;
    failureRate: number;
    productFaults: number;
    expectedFaults: number;
    p50Ms?: number;
    p95Ms?: number;
    p99Ms?: number;
    topErrorCodes: Array<{
        code: string;
        count: number;
    }>;
    perProject: Array<{
        projectId: string;
        eventCount: number;
        failureCount: number;
    }>;
    counters: TelemetryCounters;
}
export declare function latestTelemetryFile(vaultRoot?: string): string | undefined;
/**
 * Bounded telemetry summary. Reads at most maxEvents newest parsed lines without loading unbounded history into callers.
 */
export declare function summarizeTelemetry(vaultRoot?: string, options?: {
    maxEvents?: number;
}): TelemetrySummary;
//# sourceMappingURL=telemetry.d.ts.map