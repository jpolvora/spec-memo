import { InstallPreflight, ConflictPolicy } from './install-wizard.js';
export declare const SUPPORTED_HOOK_HOSTS: readonly ["antigravity", "opencode", "cursor", "claude", "codex", "all"];
export type HookHostName = (typeof SUPPORTED_HOOK_HOSTS)[number];
export declare const HOOK_TIMEOUT_MS = 1500;
export declare const GENERATED_BY_PREFIX = "// generated-by: spec-memo@";
export declare const ACTIVE_SESSION_FILE = ".spec-memo/.active-session-id";
export interface InstallHooksOptions {
    host?: HookHostName | string;
    hosts?: string[];
    global?: boolean;
    scope?: 'local' | 'global';
    apply?: boolean;
    dryRun?: boolean;
    force?: boolean;
    skipExisting?: boolean;
    update?: boolean;
    conflictPolicy?: ConflictPolicy;
    confirm?: boolean;
    preflight?: InstallPreflight;
    remove?: boolean;
    cwd?: string;
    productRoot?: string;
    homeDir?: string;
    /** Test hook: override package version stamp. */
    packageVersion?: string;
}
export interface InstallHooksRow {
    host: string;
    path: string;
    status: 'installed' | 'removed' | 'unchanged' | 'preview' | 'skipped' | 'refused';
    diff?: string;
}
export interface InstallHooksResult {
    mode: 'local' | 'global';
    productRoot: string;
    scope?: 'local' | 'global';
    hosts?: string[];
    conflictPolicy?: ConflictPolicy;
    status?: 'applied' | 'preview';
    preflight: InstallPreflight;
    results: InstallHooksRow[];
}
export interface HookPathTarget {
    host: Exclude<HookHostName, 'all'>;
    path: string;
    kind: 'json' | 'js' | 'mdc' | 'md' | 'shell' | 'dir';
}
export interface AgentHookHostStatus {
    host: string;
    paths: string[];
    version?: string;
    outdated?: boolean;
    active: boolean;
}
export interface AgentHooksInspection {
    installed: boolean;
    hosts: AgentHookHostStatus[];
    summary: string;
}
/**
 * Resolve canonical hook destination paths for a host.
 */
export declare function resolveHostHookPaths(host: Exclude<HookHostName, 'all'>, options: {
    global?: boolean;
    productRoot: string;
    homeDir?: string;
}): HookPathTarget[];
export declare function deepMergeJson(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown>;
export declare function stripSpecMemoFromHookConfig(parsed: Record<string, unknown>): Record<string, unknown>;
export declare function generateFailOpenShellBody(memoArgs: string[], version?: string, memoCommand?: string): string;
export declare function generateAntigravityHooksJson(version: string, options?: {
    global?: boolean;
    shellHookPrefix?: 'bash' | '';
}): Record<string, unknown>;
export declare function generateCursorHooksJson(version: string, options?: {
    global?: boolean;
    shellHookPrefix?: 'bash' | '';
}): Record<string, unknown>;
export declare function generateClaudeHooksConfig(version: string, options?: {
    global?: boolean;
    shellHookPrefix?: 'bash' | '';
}): Record<string, unknown>;
export declare function generateCodexAgents(version: string, memoCommand?: string): string;
export declare function generateOpenCodePlugin(version: string, memoExecutable?: string, memoArgs?: string[], memoShell?: boolean): string;
export declare function generateCursorRule(version: string): string;
export declare function installHooks(options?: InstallHooksOptions): Promise<InstallHooksResult>;
/**
 * Inspect installed agent hooks for doctor diagnostics (AC18).
 */
export declare function inspectAgentHooks(options?: {
    productRoot?: string;
    cwd?: string;
    homeDir?: string;
    runningVersion?: string;
}): AgentHooksInspection;
//# sourceMappingURL=hooks-install.d.ts.map