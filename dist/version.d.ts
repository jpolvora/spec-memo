import { CheckVersionOptions, CheckVersionResult } from './types.js';
/** Clear the in-memory package version cache (primarily for tests). */
export declare function clearPackageVersionCache(): void;
/** Resolve the installed package root (parent of `dist/` when running compiled code). */
export declare function getPackageRoot(): string;
export declare function getPackageVersion(packageRoot?: string, options?: {
    reload?: boolean;
}): string;
/** Compare semver core (major.minor.patch); returns true when `a` is strictly newer than `b`. */
export declare function isSemverNewer(a: string, b: string): boolean;
/**
 * Report running package version and optionally compare to npm `latest`.
 * Network/registry failures soft-fail with updateAvailable `"unknown"`.
 */
export declare function checkVersion(options?: CheckVersionOptions): Promise<CheckVersionResult>;
//# sourceMappingURL=version.d.ts.map