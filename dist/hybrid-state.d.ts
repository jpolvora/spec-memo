import { HybridState } from './types.js';
export declare const DEFAULT_HYBRID_STATE: HybridState;
export declare function getHybridStatePath(vaultRootInput?: string): string;
export declare function readHybridState(vaultRootInput?: string): HybridState;
export declare function writeHybridState(vaultRootInput: string | undefined, updates: Partial<HybridState>): HybridState;
/**
 * Migrate per-project sync state across rename/merge (AC18): moves hybrid
 * cursors (max-wins when the target already has one) and OR-combines
 * per-project dirty flags from each source id to its target id, deleting the
 * source keys so no split cursors, split dirty flags, or split ownership can
 * survive the operation. Top-level dirty is never cleared here.
 */
export declare function migrateProjectSyncState(vaultRootInput: string | undefined, moves: Record<string, string>): {
    movedCursors: number;
    movedDirty: number;
};
//# sourceMappingURL=hybrid-state.d.ts.map