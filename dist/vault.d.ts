import { ProjectIdentity, ProjectMetadata, VaultConfig } from './types.js';
export declare const DEFAULT_VAULT_CONFIG: VaultConfig;
export declare function resolveConfiguredPorts(vaultRoot?: string, config?: VaultConfig): {
    sse: number;
    status: number;
    canvas: number;
};
export declare function resolveVaultRoot(overridePath?: string): string;
export declare function getVaultProjects(vaultRoot?: string): Array<{
    id: string;
    name: string;
}>;
export declare function initVault(options?: {
    vaultRoot?: string;
    projectId?: string;
    displayName?: string;
}): {
    root: string;
};
export declare const RECORD_SUBDIRS: readonly ["traps", "decisions", "specs", "plans", "logs", "reviews", "scratch", "prompts", "sessions"];
export declare function releaseVaultLockSync(vaultRoot: string): void;
/**
 * Non-blocking vault lock attempt for background workers (AC24).
 * Returns true when the lock is held (re-entrant in-process), false when
 * another process holds a fresh lock — the caller must skip and retry later
 * instead of stalling foreground traffic behind the 8s acquire deadline.
 */
export declare function tryAcquireVaultLockSync(vaultRoot: string): boolean;
/**
 * Exclusive vault lock (re-entrant in-process; file lock across processes).
 */
export declare function withVaultLock<T>(vaultRoot: string, fn: () => T | Promise<T>): Promise<T>;
export declare function withVaultLockSync<T>(vaultRoot: string, fn: () => T): T;
/**
 * Default vault location when no override, env, or bootstrap pointer is usable.
 */
export declare function getDefaultVaultRoot(): string;
/**
 * True when `target` exists as a writable directory, or can be created (writable ancestor).
 */
export declare function isUsableVaultRoot(target: string): boolean;
/**
 * Path to bootstrap config.json in the user home (may point at a non-home vault via vaultRoot).
 */
export declare function getBootstrapConfigPath(): string;
/**
 * Read vaultRoot pointer from bootstrap config without resolving getVaultRoot (avoids recursion).
 */
export declare function readBootstrapVaultRootPointer(bootstrapConfigPath?: string): string | undefined;
/**
 * When cwd looks like a vault root (config.json + projects/), use it as an implicit vault root.
 */
export declare function probeVaultRootFromCwd(cwd?: string): string | undefined;
/**
 * Persist default vault root in bootstrap ~/.spec-memo/config.json.
 */
export declare function writeBootstrapVaultRoot(vaultRoot: string, bootstrapConfigPath?: string): string;
/**
 * Resolves the root directory of the spec-memo vault.
 * Priority: override argument > SPEC_MEMO_ROOT env > bootstrap config vaultRoot >
 *           cwd vault probe > ~/.spec-memo
 * Unusable candidates (missing permissions, not a directory, not creatable) are skipped.
 * Always returns a path; last resort is getDefaultVaultRoot() even if currently inaccessible.
 */
export declare function getVaultRoot(overridePath?: string): string;
/**
 * Read-only vault config loader. Never creates directories or writes files.
 */
export declare function readVaultConfig(vaultRoot?: string): {
    config: VaultConfig;
    configValid: boolean;
    issues: string[];
};
/**
 * Initializes the global vault structure (~/.spec-memo/) and returns active config.
 */
export declare function ensureVaultStructure(vaultRoot?: string): VaultConfig;
/**
 * Atomic JSON write for vault config (tmp + fsync + rename).
 * Falls back to direct write+fsync when tmp rename is unavailable.
 */
export declare function writeVaultConfigAtomic(vaultRoot: string, config: VaultConfig): void;
export interface VaultAiConfigPatch {
    enabled?: boolean;
    provider?: string;
    model?: string;
    timeoutMs?: number;
}
/**
 * Scoped `config.ai` merge under the vault lock (spec 0058, AC25).
 * Preserves all other top-level sections (ttl, vaultGit, embeddings,
 * bootstrap, wiki, ports, ...) and unknown future `ai` fields such as
 * `opsLogEnabled`. Returns the merged in-memory config (no restart needed).
 */
export declare function updateVaultAiConfig(vaultRoot: string, patch: VaultAiConfigPatch): Promise<VaultConfig>;
/**
 * Scaffolds project-specific directories inside the vault and updates project.json.
 */
export declare function ensureProjectVault(identity: ProjectIdentity, vaultRoot?: string): ProjectMetadata;
/**
 * Get project metadata if already initialized in vault, or null.
 */
export declare function getProjectMetadata(projectId: string, vaultRoot?: string): ProjectMetadata | null;
/**
 * Resolves the relocatable consumer hub storage directory.
 * Priority: memoRootOverride > $SPEC_MEMO_ROOT/projects/<projectId>
 */
export declare function resolveHubPath(cwd: string, memoRootOverride?: string, vaultRoot?: string): string;
export declare const REQUIRED_VAULT_GITIGNORE: string[];
export interface CommitVaultChangeOptions {
    force?: boolean;
    skipRemote?: boolean;
}
/** Per-channel dirty-state transition (AC11): tree state before vs after the channel ran. */
export interface ChannelDirtyTransition {
    before: boolean;
    after: boolean;
}
/** Per-channel cursor impact (AC11): scopes acknowledged vs left for a later run. */
export interface ChannelCursorImpact {
    advanced: string[];
    preserved: string[];
}
/**
 * Stable machine-readable error code for a vault-git channel failure (AC11/AC13).
 * Names the failing phase plus known failure classes (identity, lock, timeout,
 * rebase conflict); falls back to phase-scoped codes.
 */
export declare function vaultGitErrorCode(phase: string, message?: string): string;
export interface VaultGitChannelResult {
    ok: boolean;
    committed: boolean;
    pulled: boolean;
    pushed: boolean;
    message: string;
    error?: string;
    skipped?: boolean;
    wouldCommit?: string[];
    durationMs?: number;
    lastPhase?: string;
    phases?: Record<string, number>;
    errorCode?: string;
    dirtyTransition?: ChannelDirtyTransition;
    cursorImpact?: ChannelCursorImpact;
}
export interface FlushVaultGitOptions {
    dryRun?: boolean;
    trigger?: string;
    sessionId?: string;
}
export declare function getGitTimeoutMs(): number;
/** AC24: graceful shutdown flush cap (default 8000 ms, override SPEC_MEMO_SYNC_TIMEOUT_MS). */
export declare function getShutdownFlushMs(): number;
export declare function resolveVaultGitAtomic(config: VaultConfig): boolean;
export declare function redactVaultGitRemoteUrl(url?: string): string | undefined;
/**
 * AC1: Initializes git repository in vault if vaultGit.enabled is true.
 */
export declare function initVaultGit(vaultRoot?: string): boolean;
/**
 * AC2: Auto-commits record mutations when vaultGit is enabled and atomic (or force).
 * Stages only `paths` (or projects + config.json), never the entire vault tree.
 */
export declare function commitVaultChange(message: string, vaultRoot?: string, paths?: string[], options?: CommitVaultChangeOptions): boolean;
export declare function scheduleVaultGitRemoteSync(vaultRoot: string): void;
export declare function flushScheduledVaultGit(): Promise<void>;
/**
 * Parse `git stash list` output into refs of autostash entries (newest first).
 * Only lines whose message mentions autostash qualify — user stashes are
 * never selected, so recovery pops cannot restore the wrong entry (#58).
 */
export declare function parseAutostashRefs(stashListStdout: string): string[];
/**
 * Commit dirty vault-git paths (force) then pull/push without holding the vault lock during network.
 */
export declare function flushVaultGit(vaultRoot?: string, options?: FlushVaultGitOptions): Promise<VaultGitChannelResult>;
/**
 * AC3: Sync local vault with private git remote (pull/push).
 */
export declare function syncVault(vaultRoot?: string): Promise<VaultGitChannelResult>;
//# sourceMappingURL=vault.d.ts.map