import { z } from 'zod';
import type { VaultAiConfig } from '../types.js';
export declare const VAULT_AI_DEFAULT_MODEL = "composer-2.5";
export declare const VAULT_AI_DEFAULT_API_KEY_ENV = "CURSOR_API_KEY";
export declare const VAULT_AI_DEFAULT_TIMEOUT_MS = 30000;
export declare const VAULT_AI_DEFAULT_RANK_TOP_K = 20;
export declare const VAULT_AI_DEFAULT_MAX_CONCURRENT = 1;
export declare const VAULT_AI_DEFAULT_OPS_LOG_MAX_BYTES = 8192;
export declare const VAULT_AI_DEFAULT_OPS_LOG_MAX_FILE_SIZE_MB = 10;
/**
 * Zod schema for the dedicated vault `config.json` `ai` section (AC27).
 * Unknown providers fail closed here: the parse rejects and MCP must not
 * start with a half-wired agent (AC4).
 */
export declare const VaultAiConfigSchema: z.ZodObject<{
    enabled: z.ZodDefault<z.ZodBoolean>;
    provider: z.ZodDefault<z.ZodEnum<["cursor-sdk"]>>;
    model: z.ZodDefault<z.ZodType<string, z.ZodTypeDef, string>>;
    apiKeyEnv: z.ZodDefault<z.ZodType<string, z.ZodTypeDef, string>>;
    timeoutMs: z.ZodDefault<z.ZodNumber>;
    rankTopK: z.ZodDefault<z.ZodNumber>;
    maxConcurrent: z.ZodDefault<z.ZodNumber>;
    opsLogEnabled: z.ZodOptional<z.ZodBoolean>;
    opsLogMaxBytes: z.ZodDefault<z.ZodNumber>;
    opsLogMaxFileSizeMb: z.ZodDefault<z.ZodNumber>;
}, "strip", z.ZodTypeAny, {
    model: string;
    enabled: boolean;
    provider: "cursor-sdk";
    apiKeyEnv: string;
    timeoutMs: number;
    rankTopK: number;
    maxConcurrent: number;
    opsLogMaxBytes: number;
    opsLogMaxFileSizeMb: number;
    opsLogEnabled?: boolean | undefined;
}, {
    model?: string | undefined;
    enabled?: boolean | undefined;
    provider?: "cursor-sdk" | undefined;
    apiKeyEnv?: string | undefined;
    timeoutMs?: number | undefined;
    rankTopK?: number | undefined;
    maxConcurrent?: number | undefined;
    opsLogEnabled?: boolean | undefined;
    opsLogMaxBytes?: number | undefined;
    opsLogMaxFileSizeMb?: number | undefined;
}>;
export type ValidatedAiConfig = z.infer<typeof VaultAiConfigSchema> & VaultAiConfig;
export declare function defaultAiConfig(): VaultAiConfig;
/**
 * Parse the raw `ai` value from vault `config.json`.
 * Returns `null` when the section is absent (equals disabled, AC27).
 * Throws on schema-invalid values — including unknown providers (AC4).
 */
export declare function parseAiConfig(raw: unknown): VaultAiConfig | null;
/**
 * Resolve the effective AI config for a vault config object.
 * Omitting `ai` equals disabled (AC27).
 */
export declare function resolveAiConfig(vaultConfig: {
    ai?: unknown;
}): VaultAiConfig;
//# sourceMappingURL=config.d.ts.map