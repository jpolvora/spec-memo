import { DshTransport, HostName, SetupOptions, SetupResult } from './types.js';
export declare const SUPPORTED_HOSTS: HostName[];
export declare const DSH_MCP_CLIENT_NAME = "@deepseek-ai/dsh-mcp-client";
export declare const DSH_PATCH_FILENAME = "cordis.patch.yml";
export declare const DSH_DEFAULT_HTTP_URL = "http://127.0.0.1:3123/sse";
export declare const DSH_PROFILE_PATTERN: RegExp;
export declare const DSH_SERVER_NAME_PATTERN: RegExp;
export declare const DSH_AUTH_ENV_VAR = "SPEC_MEMO_AUTH_TOKEN";
export declare function getDshHome(override?: string): string;
export declare function validateDshProfile(profile: string): void;
export declare function validateDshServerName(name: string): void;
export declare function validateDshTransport(value: string): asserts value is DshTransport;
export declare function resolveDshPatchPath(profile: string, dshHome?: string): string;
export declare function getDshServerName(override?: string): string;
export interface DshPatchConfigStdio {
    serverName: string;
    transport: 'stdio';
    command: string;
    args: string[];
    /**
     * Explicit env layer. DSH scrubs credential-shaped names
     * (/KEY|PASSWORD|SECRET|TOKEN/i) from every child environment before the
     * explicit layer merges, so a hybrid `memo serve` child would otherwise lose
     * its bearer token and degrade remote sync to HTTP 401. `!!js` expressions
     * are resolved by the DSH loader at load time, in the harness process.
     */
    env: Record<string, string>;
    cwd: string;
}
/**
 * Env entries every generated DSH stdio entry carries so the spawned
 * `memo serve` keeps its bearer token despite the harness credential scrub.
 */
export declare function dshStdioEnv(): Record<string, string>;
export interface DshPatchConfigHttp {
    serverName: string;
    transport: 'streamable-http';
    url: string;
    headers: {
        Authorization: string;
    };
}
export interface DshPatchEntry {
    id: string;
    name: string;
    config: DshPatchConfigStdio | DshPatchConfigHttp;
}
export type DshPatch = Array<{
    insert: DshPatchEntry[];
}>;
export interface DshSnippetOptions {
    vaultRoot?: string;
    cwd?: string;
    projectRoot?: string;
    transport?: string;
    url?: string;
    serverName?: string;
}
export declare function resolveDshCwd(opts: {
    projectRoot?: string;
    cwd?: string;
    vaultRoot?: string;
}): {
    cwd: string;
    warnings: string[];
    projectId: string;
    isFallback: boolean;
};
export declare function generateDshPatchObject(params: {
    serverName: string;
    transport: DshTransport;
    cwd?: string;
    command?: string;
    args?: string[];
    url?: string;
}): DshPatch;
export declare function serializeDshPatch(patch: DshPatch): string;
export declare function generateDshPatch(params: {
    serverName: string;
    transport: DshTransport;
    cwd?: string;
    command?: string;
    args?: string[];
    url?: string;
}): string;
/**
 * Normalizes remote daemon URL to origin only (scheme + host + port).
 * Strips /sse, /message, trailing slashes, queries.
 */
export declare function normalizeRemoteUrl(rawUrl: string): string;
export declare function isTokenConfigured(tokenOverride?: string): boolean;
export declare function getResolvedAuthToken(tokenOverride?: string): string | undefined;
export declare function resolveHostConfigPath(host: HostName, profile?: string, dshHome?: string): string;
/**
 * Stdio host MCP config MUST NOT auto-start the :3124 status monitor.
 * Every editor window spawns its own `memo serve`, so a fixed status port
 * collides (EADDRINUSE) once more than one window is open. The companion is
 * opt-in via `memo serve --sse`, never via per-window host MCP args.
 */
export declare function stripStatusAutostartArgs(args: string[]): string[];
/**
 * Generate host-specific MCP configuration snippet.
 * OpenCode uses `type: "local"` + `command: string[]` (McpLocalConfig);
 * all other stdio hosts use `command: string` + `args: string[]`.
 */
export declare function generateHostMcpSnippet(host: HostName, command?: string, args?: string[], options?: DshSnippetOptions): Record<string, unknown> | string;
export interface WriteDshOptions {
    profile?: string;
    dshHome?: string;
    patchPath?: string;
    serverName?: string;
}
export declare function writeDshPatchConfig(snippet: Record<string, unknown> | string | unknown[], dshOptions?: WriteDshOptions): {
    configPath: string;
    written: boolean;
    alreadyConfigured?: boolean;
};
export type DshSpawnSyncFn = (cmd: string, args: string[], opts: {
    encoding: string;
    timeout: number;
}) => {
    status: number | null;
    stdout: unknown;
    stderr: unknown;
    error?: {
        code?: string;
        message?: string;
    };
};
export interface DshVerifyOutcome {
    verified: boolean;
    skipped?: boolean;
    warning?: string;
}
export declare function verifyDshPatch(profile: string, patchPath: string, serverId: string, spawnFn?: DshSpawnSyncFn): DshVerifyOutcome;
/**
 * Merges host snippet into existing host configuration file.
 */
export declare function writeHostMcpConfig(host: HostName, snippet: Record<string, unknown> | string, dshOptions?: WriteDshOptions): {
    configPath: string;
    written: boolean;
    alreadyConfigured?: boolean;
};
/**
 * Configure spec-memo deployment mode and remote daemon wiring.
 */
export declare function runSetup(options?: SetupOptions): SetupResult;
//# sourceMappingURL=setup.d.ts.map