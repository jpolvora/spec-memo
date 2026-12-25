export type ResidueVerdict = 'active' | 'completed' | 'stale';
export interface ResidueInput {
    rel: string;
    mtimeMs: number;
    workflowStatus?: string | null;
    nowMs?: number;
}
export interface ResidueResult {
    rel: string;
    verdict: ResidueVerdict;
    evidence: string;
}
/**
 * Read-only classifier for gitignored workflow-plan residue (AC2).
 * Never deletes or rewrites plan artifacts; returns verdict + evidence only.
 */
export declare function classifyWorkflowResidue(inputs: ResidueInput[]): ResidueResult[];
export interface DestructiveGate {
    backupFresh: boolean;
    manifestsReviewed: boolean;
    explicitConfirm: boolean;
}
/**
 * Backup-gated destructive-work guard (AC4). Throws naming every missing
 * precondition; returns true only when backup + review + confirm all hold.
 */
export declare function requireDestructiveGate(gate: DestructiveGate): true;
export interface BaselineSnapshot {
    files: number;
    idsHash: string;
}
/**
 * Read-only baseline snapshot (AC1): walks canonical record dirs, hashes
 * sorted record ids. Performs zero writes.
 */
export declare function snapshotBaseline(vaultRoot: string): BaselineSnapshot;
//# sourceMappingURL=vault-stability.d.ts.map