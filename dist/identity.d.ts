import { ProjectIdentity, VaultConfig } from './types.js';
export declare const LOCAL_SPEC_MEMO_FILENAME = ".spec-memo.json";
export interface LocalSpecMemoDiscovery {
    configFilePath: string;
    projectId?: string;
    overrides: Record<string, unknown>;
}
/**
 * Walk usableCwd upward to git root (inclusive) or filesystem root, checking
 * `.spec-memo.json` at each level. Tolerates missing/malformed files and never throws.
 * Returns the closest config found, or null when none exists.
 */
export declare function findLocalSpecMemoConfig(startCwd?: string, opts?: {
    vaultRoot?: string;
}): LocalSpecMemoDiscovery | null;
/**
 * Load local `.spec-memo.json` for a cwd (pure fs, no vault writes).
 */
export declare function loadLocalSpecMemoConfig(cwd?: string, opts?: {
    vaultRoot?: string;
}): LocalSpecMemoDiscovery | null;
/**
 * List active local override top-level keys for a cwd (sorted).
 */
export declare function getLocalConfigOverrides(cwd?: string, opts?: {
    vaultRoot?: string;
}): Record<string, unknown>;
export declare function getLocalConfigOverrideKeys(cwd?: string, opts?: {
    vaultRoot?: string;
}): string[];
/**
 * Effective vault config for a cwd: global config.json with local
 * `.spec-memo.json` overrides merged one level deep (objects) or replaced (scalars).
 * Scope for this slice: identity binding + status reporting honor overrides.
 */
export declare function getEffectiveVaultConfig(cwd?: string, vaultRoot?: string): VaultConfig;
/**
 * Thin wrapper returning the bound project id for a cwd.
 */
export declare function resolveVaultId(cwd?: string, options?: {
    remoteName?: string;
    vaultRoot?: string;
}): string;
/**
 * Normalize any Git remote URL into a canonical hostname/path identifier.
 * Examples:
 *   - git@github.com:jpolvora/spec-memo.git -> github.com/jpolvora/spec-memo
 *   - https://user:token@github.com/jpolvora/spec-memo.git -> github.com/jpolvora/spec-memo
 *   - ssh://git@gitlab.com/org/repo.git -> gitlab.com/org/repo
 *   - https://dev.azure.com/org/proj/_git/repo -> dev.azure.com/org/proj/repo
 */
export declare function normalizeGitRemote(rawUrl: string): string;
/**
 * Generate a filesystem-safe project ID from a normalized git remote.
 */
export declare function generateProjectIdFromRemote(normalizedRemote: string): string;
/**
 * Generate a deterministic fallback project ID from a canonical local directory path.
 */
export declare function generateProjectIdFromPath(canonicalPath: string): string;
/**
 * True when `input` is an absolute path for a different OS than this process
 * (Windows drive/UNC on POSIX).
 */
export declare function isForeignHostPath(input: string): boolean;
/**
 * Map a client-supplied cwd onto a directory that exists on this host.
 * MCP SSE clients inject laptop paths; a remote daemon must not treat those as
 * relative children of process.cwd() or walk them into the daemon git repo.
 */
export declare function resolveUsableCwd(cwd?: string): string;
/**
 * Find the closest enclosing Git repository root from a start path.
 * Ignores the spec-memo vault root to avoid confusing vaultGit with a consumer product repo.
 */
export declare function findGitRoot(startPath: string, vaultRoot?: string): string | null;
/**
 * If candidateUrl points to a local directory or file:// URI that is a git repository,
 * resolve its upstream remote URL recursively (up to 3 hops) so clones of local clones
 * share the upstream remote identity.
 */
export declare function resolveLocalRepoRemote(candidateUrl: string, currentGitRoot?: string, depth?: number): string | null;
/**
 * Read the URL of a named remote from git config or git CLI.
 * If remoteName is 'origin' and not found, falls back to 'upstream' or first available remote.
 * If the resulting URL is a local repository clone, resolves upstream remote identity recursively.
 */
export declare function getGitRemoteUrl(gitRoot: string, remoteName?: string, depth?: number): string | null;
/**
 * When cwd is under `<vaultRoot>/projects/<projectId>/...`, reuse that partition id.
 */
export declare function projectIdFromVaultPath(usableCwd: string, vaultRoot: string): string | null;
/**
 * Resolve project identity for a directory.
 * File-first: `.spec-memo.json` discovery takes precedence over git remote
 * normalization and path fallback. Discovery is pure fs and never throws.
 * Alias resolution (resolveCanonicalProjectId) applies after the base id.
 */
export declare function resolveProjectIdentity(cwd?: string, options?: {
    remoteName?: string;
    vaultRoot?: string;
}): ProjectIdentity;
//# sourceMappingURL=identity.d.ts.map