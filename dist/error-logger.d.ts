export type ErrorLogLevel = 'ERROR' | 'FATAL' | 'WARN';
export type ErrorLogSubsystem = 'sse-server' | 'status-server' | 'mcp-server' | 'mcp-tool' | 'remote-proxy' | 'hybrid-sync' | 'sync-reconcile' | 'vault-git' | 'vault' | 'io-guard' | 'canvas' | 'cli' | 'ai' | 'system';
export interface ErrorReport {
    timestamp?: string;
    level?: ErrorLogLevel;
    subsystem: ErrorLogSubsystem | string;
    port?: number;
    host?: string;
    mode?: 'local' | 'hybrid' | 'remote' | string;
    endpoint?: string;
    method?: string;
    tool?: string;
    projectId?: string;
    clientIp?: string;
    error: Error | string | unknown;
    context?: Record<string, unknown>;
    stack?: string;
}
export interface ErrorLogOptions {
    vaultRoot?: string;
    logPath?: string;
}
/**
 * Resolves the destination file path for error.logs.
 * Priority: customPath argument > SPEC_MEMO_ERROR_LOG env var > <vaultRoot>/error.logs
 */
export declare function resolveErrorLogPath(vaultRoot?: string, customPath?: string): string;
export declare const SENSITIVE_CONTEXT_KEYS: Set<string>;
/**
 * Sanitizes context metadata by explicitly scrubbing known credential keys in
 * headers, query, params, body, or args objects regardless of secret length,
 * then applying regex-based redaction across all remaining payload fields.
 */
export declare function sanitizeLogContext(value: unknown): unknown;
/**
 * Formats a structured ErrorReport into a detailed, human-readable, machine-parseable log block.
 */
export declare function formatErrorReport(report: ErrorReport): string;
/**
 * Appends a detailed error report to the resolved error.logs file.
 * Fail-safe: catches write errors to ensure calling servers never crash due to logging.
 */
export declare const ERROR_LOG_MAX_BYTES: number;
export declare const ERROR_LOG_BACKUP_KEEP = 8;
export declare function logErrorReport(report: ErrorReport, options?: ErrorLogOptions): string;
/**
 * Read contents of error.logs.
 */
export declare function readErrorLogs(vaultRoot?: string, customPath?: string): string;
/**
 * Clear/delete error.logs (useful for testing and maintenance).
 */
export declare function clearErrorLogs(vaultRoot?: string, customPath?: string): void;
/** Max bytes scanned from the end of error.logs (newest blocks first). */
export declare const ERROR_LOG_SCAN_MAX_BYTES: number;
/** Max chars for the list-view error snippet (AC14). */
export declare const ERROR_LOG_LIST_ERROR_MAX = 300;
/** Max chars for detail-view stack/context (AC15). */
export declare const ERROR_LOG_DETAIL_STACK_MAX = 4000;
/** Max chars for the detail-view error message (AC15 truncated contract). */
export declare const ERROR_LOG_DETAIL_ERROR_MAX = 4000;
export interface ErrorLogListItem {
    id: string;
    timestamp: string;
    level: ErrorLogLevel;
    subsystem: string;
    error: string;
    endpoint?: string;
    tool?: string;
    projectId?: string;
}
export interface ErrorLogDetail extends ErrorLogListItem {
    stack?: string;
    context?: unknown;
}
export interface ErrorLogListQuery {
    limit?: number;
    offset?: number;
    level?: ErrorLogLevel;
    subsystem?: string;
}
export interface ErrorLogListResult {
    items: ErrorLogListItem[];
    total: number;
    truncated: boolean;
}
interface ParsedErrorBlock {
    timestamp: string;
    level: ErrorLogLevel;
    subsystem: string;
    endpoint?: string;
    tool?: string;
    projectId?: string;
    error: string;
    stack?: string;
    context?: unknown;
}
/**
 * Content-stable list id (`elog-` + 12 hex chars) so a detail fetch resolves
 * the same block even when new entries are appended between list and detail
 * (positional indexes would shift under concurrent writers).
 */
export declare function errorLogStableId(e: Pick<ParsedErrorBlock, 'timestamp' | 'level' | 'subsystem' | 'error' | 'stack'>): string;
/**
 * Validate list query; throws a 400-flavoured Error on invalid input.
 */
export declare function parseErrorLogListQuery(raw: Record<string, string | null>): ErrorLogListQuery;
/**
 * List parsed error.logs blocks newest-first with a 2MiB tail cap.
 * Missing file yields an empty 200-style result (never throws).
 */
export declare function listErrorLogEntries(vaultRoot?: string, query?: ErrorLogListQuery, customPath?: string): ErrorLogListResult;
/**
 * Fetch one parsed block by list id over the same 2MiB tail window.
 * List-issued content-stable ids resolve by hash; legacy positional `elog-N`
 * ids still resolve positionally (subject to append shift). Returns null when unknown.
 */
export declare function getErrorLogEntry(vaultRoot?: string, id?: string, customPath?: string): ErrorLogDetail | null;
export interface ErrorLogDeleteResult {
    ok: true;
    deleted: number;
    missing: number;
}
/**
 * Validate POST /api/error-logs/delete JSON. Throws statusCode 400 on invalid input.
 */
export declare function parseErrorLogDeleteBody(raw: unknown): {
    ids: string[];
};
/**
 * Remove matching error.logs blocks in the 2 MiB tail window.
 * Preserves unread prefix bytes when the file is larger than the scan cap.
 * Caller should hold withVaultLock around this write.
 */
export declare function deleteErrorLogEntries(vaultRoot: string | undefined, ids: string[], customPath?: string): ErrorLogDeleteResult;
export {};
//# sourceMappingURL=error-logger.d.ts.map