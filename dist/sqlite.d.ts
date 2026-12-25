import type Database from 'better-sqlite3';
export declare const MIN_NODE_MAJOR = 22;
export declare const SQLITE_ABI_REBUILD_HINT = "better-sqlite3 native module ABI mismatch for this Node.js version. Install compile tools if needed (Debian/Ubuntu: apt install build-essential), then run npm rebuild better-sqlite3 and memo doctor --rebuild.";
export declare function assertSupportedNodeRuntime(nodeVersion?: string): void;
export declare function isSqliteAbiMismatch(err: unknown): boolean;
export declare function wrapSqliteOpenError(err: unknown): Error;
export declare function sqlitePrebuildFileName(): string;
/**
 * Resolve better-sqlite3.node from the installed package directory.
 * Do not use the `bindings` stack-trace walker: ESM + a client-injected cwd
 * (MCP SSE from another machine) makes it search the product tree, not node_modules.
 */
export declare function resolveSqliteNativeBinding(): string;
export declare function createSqliteDatabase(filename: string, options?: Database.Options): Database.Database;
//# sourceMappingURL=sqlite.d.ts.map