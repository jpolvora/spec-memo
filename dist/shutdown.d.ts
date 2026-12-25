export interface MemoProcessInfo {
    pid: number;
    command: string;
}
export type ShutdownScope = 'serve' | 'canvas' | 'monitor';
export interface ShutdownTarget extends MemoProcessInfo {
    scope: ShutdownScope;
}
export type ShutdownTargetResultValue = 'stopped-graceful' | 'stopped-forced' | 'already-exited' | 'skipped-self' | 'skipped' | 'failed';
export interface ShutdownTargetResult {
    pid: number;
    command: string;
    scope: ShutdownScope;
    result: ShutdownTargetResultValue;
    reason?: string;
}
export interface ShutdownSummary {
    total: number;
    stoppedGraceful: number;
    stoppedForced: number;
    alreadyExited: number;
    skipped: number;
    failed: number;
}
export interface ShutdownReport {
    ok: boolean;
    dryRun: boolean;
    timeoutMs: number;
    targets: ShutdownTargetResult[];
    summary: ShutdownSummary;
}
export interface ShutdownFilterOptions {
    currentPid?: number;
    /** Narrow to instances serving this vault root (slash-normalized substring). */
    vaultRoot?: string;
    /** Include `memo canvas` processes (excluded by default when scope is not specified). */
    includeCanvas?: boolean;
    /** Include `memo monitor` processes (excluded by default when scope is not specified). */
    includeMonitor?: boolean;
    /** Explicit scope filter ('serve', 'canvas', or 'monitor'). */
    scope?: ShutdownScope;
    /** Explicit port filter. */
    port?: number;
}
export interface ShutdownSignalOps {
    kill(pid: number, signal: NodeJS.Signals): void;
    isAlive(pid: number): boolean;
    sleep(ms: number): Promise<void>;
}
export interface ShutdownRunOptions extends ShutdownFilterOptions {
    timeoutMs?: number;
    force?: boolean;
    dryRun?: boolean;
    listProcesses?: () => Promise<MemoProcessInfo[]>;
    signalOps?: ShutdownSignalOps;
    /**
     * Revalidate that a pid is still the same shutdown target before a lethal
     * signal (guards against PID reuse between discovery and kill). Defaults to
     * re-listing processes and matching pid + scope + command.
     */
    verifyTarget?: (target: ShutdownTarget) => Promise<boolean> | boolean;
}
/**
 * Redact bearer material before a discovered command line is reported
 * (stdout or --json). A serve instance started with `--auth-token` on the
 * command line must never have the secret echoed into terminal scrollback,
 * CI logs, or JSON artifacts (#58 review).
 */
export declare function redactCommandForDisplay(command: string): string;
/**
 * True when a command line belongs to the memo serve family: it must contain
 * a spec-memo server marker (`spec-memo` plus `dist/cli.js` or `dist/mcp.js`)
 * AND the standalone `serve` token. Plain `node` work (`ng serve`,
 * `yarn dev`, `yarn test`) never qualifies.
 */
export declare function isMemoServeCommand(command: string): boolean;
/** True for `memo canvas` graph UI processes (spec-memo marker required). */
export declare function isCanvasCommand(command: string): boolean;
/** True for `memo monitor` / `memo start monitor` dashboard processes (spec-memo marker required). */
export declare function isMonitorCommand(command: string): boolean;
export declare function classifyMemoCommand(command: string): ShutdownScope | null;
/**
 * True when a command line serves the scoped vault root. Requires a
 * path-segment boundary after the root so a sibling prefix
 * (`.../.spec-memo-backup`) never matches a scope of `.../.spec-memo` (#58).
 */
export declare function matchesScopeRoot(command: string, scopeRoot: string): boolean;
/**
 * Check whether a command line matches an explicit port filter, either
 * via an explicit `--port <n>` / `--status-port <n>` argument or falling back
 * to the default port of that service scope.
 */
export declare function matchesScopePort(command: string, scope: ShutdownScope, port: number): boolean;
/**
 * Filter a raw process list down to shutdown targets. Never returns PID 0/1.
 * The invoking PID is reported as `skipped-self` when it would otherwise
 * match, so the invoker can never kill itself.
 */
export declare function filterShutdownTargets(processes: MemoProcessInfo[], options?: ShutdownFilterOptions): {
    targets: ShutdownTarget[];
    skippedSelf: ShutdownTargetResult[];
};
/** Effective wait: explicit `--timeout-ms`, else `SPEC_MEMO_SYNC_TIMEOUT_MS`, else 8000 ms. */
export declare function resolveShutdownTimeoutMs(explicitMs?: number): number;
export declare const defaultSignalOps: ShutdownSignalOps;
/** Cross-platform process enumeration (pid + full command line). Fail-open: []. */
export declare function listMemoProcesses(): Promise<MemoProcessInfo[]>;
/**
 * Discover memo serve targets and stop them. Never throws for discovery or
 * per-target failures — they are reported in the result array instead.
 * Exit code: 0 when nothing matched or every target settled; 1 otherwise.
 */
export declare function runShutdown(options?: ShutdownRunOptions): Promise<{
    report: ShutdownReport;
    exitCode: number;
}>;
//# sourceMappingURL=shutdown.d.ts.map