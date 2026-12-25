export declare const INSTALL_SCOPES: readonly ["local", "global"];
export type InstallScope = (typeof INSTALL_SCOPES)[number];
export declare const CONFLICT_POLICIES: readonly ["skip", "update", "force"];
export type ConflictPolicy = (typeof CONFLICT_POLICIES)[number];
export declare const INSTALL_HOSTS: readonly ["cursor", "antigravity", "codex", "opencode", "claude"];
export type InstallHost = (typeof INSTALL_HOSTS)[number];
export declare const HOST_ALIASES: Record<string, InstallHost>;
export interface InstallPreflight {
    ok: boolean;
    platform: 'win32' | 'linux' | 'darwin';
    memoCommand: string | null;
    memoExecutable?: string;
    memoArgs?: string[];
    memoShell?: boolean;
    shellHookPrefix: 'bash' | '';
    chmodAttempted: boolean;
    warning?: string;
}
export interface InstallWizardSelection {
    scope: InstallScope;
    conflictPolicy: ConflictPolicy;
    hosts: InstallHost[];
    confirmed: boolean;
    preflight: InstallPreflight;
}
export declare function canonicalInstallHost(value: string): InstallHost;
export declare function normalizeInstallHosts(value: string | string[] | undefined, options?: {
    allowAll?: boolean;
}): InstallHost[];
export declare function normalizeConflictPolicy(value: string | undefined, options?: {
    force?: boolean;
    skipExisting?: boolean;
    update?: boolean;
}): ConflictPolicy | undefined;
export declare function resolveMemoCommand(options?: {
    platform?: NodeJS.Platform;
    pathEnv?: string;
    cliPath?: string;
}): string | null;
export declare function getInstallPreflight(options?: {
    platform?: NodeJS.Platform;
    pathEnv?: string;
    cliPath?: string;
}): InstallPreflight;
export declare function runInstallWizard(options: {
    productRoot: string;
    homeDir?: string;
    commandName: 'install-hooks' | 'install-skills';
    defaultScope?: InstallScope;
    defaultPolicy?: ConflictPolicy;
    preflight?: InstallPreflight;
    previewPaths?: (selection: {
        scope: InstallScope;
        conflictPolicy: ConflictPolicy;
        hosts: InstallHost[];
    }) => string[];
    input?: NodeJS.ReadableStream;
    output?: NodeJS.WritableStream;
}): Promise<InstallWizardSelection | null>;
//# sourceMappingURL=install-wizard.d.ts.map