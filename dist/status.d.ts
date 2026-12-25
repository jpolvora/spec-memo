import http from "node:http";
import { ActivityBus } from "./activity.js";
/** Zero-dep markdown → safe HTML for prompt drawer (interview Q4). */
export declare function renderPromptMarkdownHtml(body: string): string;
/** Collapse wiki h2 sections into details/summary for the status Wiki tab. */
export declare function wrapWikiH2Html(html: string): string;
/** Allowlisted ?tab= values → panel ids (spec 0058, AC7–AC8). Unknown → tab-home. */
export declare function statusTabIdForParam(raw: string | null | undefined): string;
export interface StatusDashboardPayload {
    projectsCount: number;
    eventsBuffered: number;
    activeClientsCount: number;
    uptimeMs: number;
    mcpAvailable: boolean;
    memoryRecords: number;
    promptRecords: number;
    backupCount: number;
    errorLogCount: number;
    aiEnabled: boolean;
    wikiPresent: number;
    aiOpsCount: number;
}
/**
 * Build the Home dashboard payload (spec 0058, AC33–AC34, AC38).
 * Reuses existing list/count helpers; no second SQLite schema.
 * projectId scopes memory/prompts/wiki only; vault/backup/error counts stay global.
 */
export declare function buildStatusDashboard(vaultRoot: string, opts?: {
    projectId?: string;
    eventsBuffered?: number;
    activeClientsCount?: number;
    uptimeMs?: number;
    mcpAvailable?: boolean;
}): StatusDashboardPayload;
/** Read-only AI config snapshot for GET /api/config/ai (no secrets, AC21–AC22, AC30). */
export declare function buildAiConfigSnapshot(vaultRoot: string): {
    enabled: boolean;
    provider: string;
    model: string;
    apiKeyEnv: string;
    hasApiKey: boolean;
    available: boolean;
};
/**
 * Validate PUT /api/config/ai body (AC23–AC24, AC26).
 * Returns a normalized patch or throws a 400-flavoured Error (no write on throw).
 * An omitted model stays undefined so the handler preserves the stored value
 * (a fresh vault already defaults to composer-2.5, matching AC24).
 */
export declare function parseAiConfigPutBody(raw: unknown): {
    enabled: boolean;
    provider: "noop" | "cursor-sdk";
    model?: string;
};
export interface McpStatusSummary {
    host: string;
    port: number;
    activeTransports: number;
    available: boolean;
}
export interface StatusServerOptions {
    port?: number;
    host?: string;
    vaultRoot?: string;
    authToken?: string;
    activityBus: ActivityBus;
    errorLogPath?: string;
    getMcp?: () => McpStatusSummary;
    isProxy?: boolean;
    isDaemon?: boolean;
}
export interface StatusServerInstance {
    server: http.Server;
    port: number;
    host: string;
    url: string;
    close: () => Promise<void>;
}
/** Same-origin path only. Rejects protocol-relative `//host` and backslash tricks. */
export declare function safeStatusNextPath(raw: string | null | undefined): string;
export declare function generateLoginHtml(version?: string): string;
export declare function generateStatusHtml(version?: string): string;
export declare function startStatusServer(options: StatusServerOptions): Promise<StatusServerInstance>;
//# sourceMappingURL=status.d.ts.map