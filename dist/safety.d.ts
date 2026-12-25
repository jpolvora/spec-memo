export { isPathIgnored } from './capture-ignore.js';
/**
 * Common regex signatures for sensitive credentials and keys.
 */
export declare const SECRET_PATTERNS: Array<{
    name: string;
    regex: RegExp;
}>;
export interface SecretCheckResult {
    hasSecret: boolean;
    matches: string[];
}
/**
 * Scan text content against known secret signatures.
 */
export declare function detectSecrets(text: string): SecretCheckResult;
/**
 * Scan an object or text payload recursively for secrets.
 */
export declare function scanPayloadForSecrets(payload: unknown): SecretCheckResult;
/**
 * Assert that payload contains no secrets; throw safety error if any detected.
 */
export declare function assertNoSecrets(payload: unknown, contextDesc?: string): void;
/**
 * Keys whose string values are consumer-repo or product-relative paths, not
 * vault absolute paths. They must survive sanitizeToolOutput (AC13 vs AC31):
 * `configFilePath` points at the consumer `<projectRoot>/.spec-memo.json`,
 * `destination` is already documented as product-relative in stripVaultPaths.
 */
export declare const SANITIZE_PATH_ALLOWLIST: Set<string>;
/**
 * Redact credential-like strings in a JSON-serializable payload (read-path fail-closed).
 */
export declare function redactSecretsInPayload(payload: unknown): unknown;
/**
 * Strip absolute vault filesystem paths from caller-facing MCP/CLI payloads.
 * Keeps product-relative fields such as pathPatterns and destination.
 */
export declare function stripVaultPaths(payload: unknown): unknown;
/**
 * Prepare a tool result for MCP/CLI callers: redact secrets then omit vault paths.
 */
export declare function redactAbsolutePathsInText(text: string): string;
export declare function sanitizeToolOutput(payload: unknown): unknown;
/**
 * Check whether a target path is located inside a product repository.
 */
export declare function isPathInside(targetPath: string, rootPath: string): boolean;
/**
 * Assert that target file write is outside consumer product repository.
 */
export declare function assertNotInProductRoot(targetPath: string, productRoot: string | null, _isGit?: boolean, vaultRoot?: string): void;
/**
 * Allow writes of derived IDE rules into known product-tree destinations.
 * Arbitrary in-repo paths (e.g. src/) remain refused.
 */
export declare function assertAllowedIdeRulePromote(targetPath: string, productRoot: string | null, vaultRoot?: string): void;
/**
 * Validate that a projectId string is non-empty, not . or .., and strictly inside projects directory.
 */
export declare function assertValidProjectId(projectId: string, projectsRoot: string): string;
//# sourceMappingURL=safety.d.ts.map