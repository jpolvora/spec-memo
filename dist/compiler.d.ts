import { MemoRecord, ProjectMetadata } from './types.js';
/**
 * Write `content` to `targetPath` atomically: content lands in a sibling temp
 * file in the same directory, then `renameSync` swaps it over the target, so
 * a crash or lock mid-write never leaves a truncated compiled view behind.
 *
 * Transient lock failures are retried (bounded); the final error propagates
 * with the target path in scope so `isViewRebuildSkip` (sync.ts) can degrade
 * persistent view failures to skip-and-log instead of aborting the batch.
 * `ops` is a test seam for fault injection; callers omit it.
 */
export declare function writeFileAtomicSync(targetPath: string, content: string, ops?: {
    writeFileSync?: (p: string, c: string, enc: BufferEncoding) => void;
    renameSync?: (src: string, dst: string) => void;
    existsSync?: (p: string) => boolean;
    unlinkSync?: (p: string) => void;
}): void;
/**
 * Scan all records inside a project vault directory.
 */
export declare function scanProjectRecords(projectVaultPath: string): MemoRecord[];
/**
 * Compile TRAPS.md view from trap records.
 */
export declare function generateTrapsView(metadata: ProjectMetadata | null, traps: MemoRecord[]): string;
/**
 * Compile DECISIONS.md view from decision records.
 */
export declare function generateDecisionsView(metadata: ProjectMetadata | null, decisions: MemoRecord[]): string;
/**
 * Compile INDEX.md view from all project records.
 */
export declare function generateIndexView(metadata: ProjectMetadata | null, records: MemoRecord[]): string;
/**
 * Compile PROMPTS.md view from prompt records.
 */
export declare function generatePromptsView(metadata: ProjectMetadata | null, prompts: MemoRecord[]): string;
/**
 * Compile SESSIONS.md view from session records.
 */
export declare function generateSessionsView(metadata: ProjectMetadata | null, sessions: MemoRecord[]): string;
/**
 * Rebuild TRAPS.md, DECISIONS.md, PROMPTS.md, SESSIONS.md, and INDEX.md in the project vault.
 */
export declare function rebuildCompiledViews(projectId: string, vaultRoot?: string): {
    trapsCount: number;
    decisionsCount: number;
    promptsCount: number;
    sessionsCount: number;
    totalRecords: number;
};
//# sourceMappingURL=compiler.d.ts.map