import { ExportVaultOptions, ExportVaultResult, ImportVaultOptions, ImportVaultResult, ResetVaultOptions, ResetVaultResult, BackupFileInfo, BackupListFilters, PersistBackupOptions, PersistBackupResult, InspectBackupResult } from './types.js';
/**
 * Resolve a backup filename to an absolute path under backups/, rejecting traversal.
 */
export declare function resolveBackupPath(vaultRoot: string, filename: string): string;
/**
 * Format timestamped backup filename adhering to pattern YYYY-MM-DD-HH-mm-ss-backup.zip
 */
export declare function formatBackupFilename(date?: Date): string;
/**
 * Export vault projects and records into a portable archive bundle (optionally encrypted).
 */
export declare function exportVault(options?: ExportVaultOptions): Promise<ExportVaultResult>;
/**
 * Import a vault archive bundle (plaintext or encrypted, ZIP or JSON) into the local vault.
 */
export declare function importVault(options?: ImportVaultOptions): Promise<ImportVaultResult>;
/**
 * Alias for importVault for semantic restoration operations.
 */
export declare const restoreVault: typeof importVault;
/**
 * Complete database reset and file clear with mandatory pre-wipe timestamped backup.
 */
export declare function resetVault(options?: ResetVaultOptions): Promise<ResetVaultResult>;
/**
 * List all backup archives available in the vault's backups/ directory.
 * Enriches each entry with manifest metadata when the archive is readable without a password.
 */
export declare function listBackups(vaultRoot?: string, filters?: BackupListFilters): BackupFileInfo[];
/**
 * Apply inventory filters to a backup list (server-side GET query support).
 */
export declare function filterBackupList(items: BackupFileInfo[], filters?: BackupListFilters): BackupFileInfo[];
/**
 * Persist an export as a timestamped zip under $SPEC_MEMO_ROOT/backups/.
 */
export declare function persistVaultBackup(options?: PersistBackupOptions): Promise<PersistBackupResult>;
/**
 * Delete a backup archive under backups/ only (never live vault records).
 */
export declare function deleteBackup(filename: string, vaultRoot?: string): Promise<{
    ok: true;
    filename: string;
}>;
/**
 * Inspect a backup archive for the details drawer (no vault mutation).
 */
export declare function inspectBackup(filename: string, options?: {
    vaultRoot?: string;
    password?: string;
}): InspectBackupResult;
//# sourceMappingURL=backup.d.ts.map