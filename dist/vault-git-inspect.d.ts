export interface VaultGitAuthorStatus {
    configured: boolean;
    name?: string;
    email?: string;
    source?: 'local' | 'global' | 'none';
}
export interface VaultGitLiveStatus {
    enabled: boolean;
    gitRepo: boolean;
    author: VaultGitAuthorStatus;
    liveDirty: boolean;
    porcelainPaths: string[];
    persistedDirty: boolean;
    persistedStale: boolean;
    lastError?: string | null;
    lastSyncAt?: string | null;
}
export declare function inspectVaultGitAuthor(vaultRoot: string): VaultGitAuthorStatus;
export declare function inspectVaultGitPorcelain(vaultRoot: string): string[];
export declare function inspectVaultGitLive(vaultRoot: string, persisted: {
    dirty?: boolean;
    lastError?: string | null;
    lastSyncAt?: string | null;
}, enabled: boolean): VaultGitLiveStatus;
//# sourceMappingURL=vault-git-inspect.d.ts.map