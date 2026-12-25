export type IgnoreRuleSource = 'builtin' | '.spec-memo-ignore' | 'config.json';
export interface IgnoreRule {
    pattern: string;
    negated: boolean;
    source: IgnoreRuleSource;
    line?: number;
}
export interface IgnoreMatchResult {
    ignored: boolean;
    rule?: IgnoreRule;
}
export interface IgnoreBoundaryDiagnostics {
    activeRuleCount: number;
    invalidLines: Array<{
        line: number;
        text: string;
        reason: string;
    }>;
    rules: IgnoreRule[];
}
export interface CheckCaptureResult {
    status: 'CAPTURED' | 'IGNORED';
    path: string;
    relativePath: string;
    match?: {
        pattern: string;
        line?: number;
        source: IgnoreRuleSource;
    };
}
/** Built-in baseline patterns active even without a project marker file (AC2). */
export declare const DEFAULT_IGNORE_PATTERNS: string[];
/**
 * Load merged ignore rules for a product repository (cached per marker mtime).
 */
export declare function loadIgnoreRules(productRoot: string, options?: {
    projectId?: string;
    vaultRoot?: string;
}): IgnoreBoundaryDiagnostics;
/**
 * Evaluate whether a file path is excluded from capture/indexing (AC5).
 */
export declare function isPathIgnored(filePath: string, productRoot: string, options?: {
    projectId?: string;
    vaultRoot?: string;
}): boolean;
export declare function evaluatePathIgnore(filePath: string, productRoot: string, options?: {
    projectId?: string;
    vaultRoot?: string;
}): IgnoreMatchResult;
/**
 * Stable machine-readable code for the AC6 strictness throw, so sync-apply can
 * distinguish a pathPatterns offender (skip-and-log) from a linkedPaths
 * offender (strict abort) instead of matching on the message substring.
 */
export declare const CAPTURE_IGNORE_AC6_CODE = "CAPTURE_IGNORE_AC6";
export interface CaptureIgnoreAc6ErrorDetails {
    code: typeof CAPTURE_IGNORE_AC6_CODE;
    field: 'pathPatterns' | 'linkedPaths';
}
/**
 * Strip pathPatterns that target ignored paths; throw if all patterns removed (AC6).
 * `field` names which frontmatter field is being sanitized; it is stamped on the
 * thrown error so callers can tell pathPatterns offenders from linkedPaths ones.
 */
export declare function sanitizePathPatterns(pathPatterns: string[] | undefined, productRoot: string, options?: {
    projectId?: string;
    vaultRoot?: string;
}, field?: 'pathPatterns' | 'linkedPaths'): string[];
/**
 * Redact file path references in prompt text that match ignore rules (AC7).
 */
export declare function redactIgnoredPathsInText(text: string, productRoot: string, options?: {
    projectId?: string;
    vaultRoot?: string;
}): string;
export declare function checkCapturePath(targetPath: string, productRoot: string, options?: {
    projectId?: string;
    vaultRoot?: string;
}): CheckCaptureResult;
export declare function formatCheckCaptureResult(result: CheckCaptureResult): string;
export declare function clearIgnoreCacheForTests(): void;
/**
 * Resolve the consumer product repository root for capture-boundary checks.
 */
export declare function resolveCaptureProductRoot(options: {
    cwd?: string;
    projectId?: string;
    vaultRoot: string;
}): string;
//# sourceMappingURL=capture-ignore.d.ts.map