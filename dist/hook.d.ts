export declare const BLOCKED_WORKFLOW_PATTERNS: RegExp[];
export declare const ALLOWED_PRODUCT_DOCS: string[];
/**
 * AC1 & AC3: Test if a staged path is a blocked workflow artifact vs allowed product file.
 */
export declare function isBlockedWorkflowPath(filePath: string): boolean;
/**
 * AC2 & AC4: Shell script content for git pre-commit hook with bypass check.
 */
export declare function generatePreCommitHookScript(): string;
/**
 * Install pre-commit hook into target git repository.
 */
export declare function installPreCommitHook(targetRepoPath?: string): {
    installed: boolean;
    path: string;
};
//# sourceMappingURL=hook.d.ts.map