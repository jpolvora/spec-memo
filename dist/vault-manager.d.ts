export declare class VaultManagerError extends Error {
    readonly httpStatus: number;
    constructor(message: string, httpStatus?: number);
}
export interface VaultProjectListEntry {
    id: string;
    displayName?: string;
    aliasOf: string | null;
    recordCount: number;
}
export declare function isFilesystemSafeProjectId(id: string): boolean;
export declare function normalizeProjectId(id: string): string;
export declare function readProjectAliases(vaultRoot?: string): Record<string, string>;
/**
 * Follow projectAliases to the terminal canonical id. Rejects cycles.
 */
export declare function resolveCanonicalProjectId(projectId: string, vaultRoot?: string): string;
export declare function countProjectRecords(vaultRoot: string, projectId: string): number;
export declare function getVaultProjectListEnriched(vaultRoot: string): VaultProjectListEntry[];
export interface VaultProjectAuditEntry extends VaultProjectListEntry {
    isFallback: boolean;
    lastSeenRoot?: string | null;
    missingProjectJson: boolean;
    leftoverRecordsOnAlias: boolean;
    quarantine: boolean;
    notes: string[];
}
export declare function auditVaultProjects(vaultRoot?: string): VaultProjectAuditEntry[];
export declare function listIncomingAliases(vaultRoot: string, canonicalId: string): string[];
export declare function setProjectAlias(from: string, to: string, vaultRoot?: string): Promise<{
    from: string;
    to: string;
}>;
export declare function removeProjectAlias(from: string, vaultRoot?: string): Promise<{
    from: string;
}>;
export declare function createVaultProject(id: string, displayName: string, vaultRoot?: string): Promise<{
    id: string;
}>;
export declare function updateVaultProject(id: string, displayName: string, vaultRoot?: string): Promise<{
    id: string;
    displayName: string;
}>;
export declare function renameVaultProject(from: string, to: string, vaultRoot?: string): Promise<{
    ok: true;
    from: string;
    to: string;
}>;
export declare function mergeVaultProjects(options: {
    sources: string[];
    target: string;
    copyRecords?: boolean;
    dedup?: boolean;
    deleteSources?: boolean;
    vaultRoot?: string;
    /** Existing backup filename in vault inventory (required with deleteSources). */
    backupId?: string;
    /** Operator-reviewed record-count/content comparison manifest (required with deleteSources). */
    manifestReviewed?: boolean;
    /** Explicit destructive-operation confirmation (always required). */
    confirm?: boolean;
}): Promise<{
    ok: true;
    target: string;
    sources: string[];
    copied: number;
    deduplicated: number;
    skipped: number;
}>;
export declare function deleteVaultProject(options: {
    id: string;
    confirm?: boolean;
    force?: boolean;
    vaultRoot?: string;
}): Promise<{
    ok: true;
    id: string;
}>;
//# sourceMappingURL=vault-manager.d.ts.map