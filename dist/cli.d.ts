#!/usr/bin/env node
/**
 * Parse an interactive reconcile source-of-truth choice (AC9).
 * l/local → 'local', r/remote → 'remote', anything else (m/merge/skip/empty)
 * keeps the non-interactive smart-merge default.
 */
export declare function parseReconcilePreference(input: string | undefined): 'local' | 'remote' | undefined;
/** True when this process is a CLI invocation (dist/cli.js, src/cli.ts, or npm bin shim named memo). */
export declare function isCliMainEntry(argv1?: string | undefined): boolean;
/** Stdio `memo serve` starts the status companion only when explicitly requested. */
export declare function stdioServeEnablesStatus(options: Record<string, unknown>): boolean;
export declare const BACKGROUND_DAEMON_PROBE_TIMEOUT_MS = 1500;
export declare function parseServicePort(raw: unknown, fallback?: number, flagName?: string): number | undefined;
export declare function runCli(argv?: string[]): Promise<number>;
//# sourceMappingURL=cli.d.ts.map