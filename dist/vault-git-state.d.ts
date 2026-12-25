export { redactVaultGitError } from './vault-git-redact.js';
export interface VaultGitState {
    dirty: boolean;
    lastError: string | null;
    lastSyncAt: string | null;
}
export declare const DEFAULT_VAULT_GIT_STATE: VaultGitState;
export declare function getVaultGitStatePath(vaultRootInput?: string): string;
export declare function readVaultGitState(vaultRootInput?: string): VaultGitState;
export declare function writeVaultGitState(vaultRootInput: string | undefined, updates: Partial<VaultGitState>): VaultGitState;
//# sourceMappingURL=vault-git-state.d.ts.map