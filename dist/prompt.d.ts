import { ActivityReportResult, DeriveRulesResult, ExportStoryResult, MemoRecord, PaginatedResult, PromptOptions, PromptRecordResult, SessionResult } from './types.js';
export declare function generatePromptId(sessionId?: string, turn?: number): string;
export declare function slugify(text: string): string;
export declare function generateSessionId(): string;
export declare function recordPromptTurn(options: PromptOptions): Promise<PromptRecordResult>;
export declare function startSessionRecord(options: PromptOptions): Promise<SessionResult>;
export declare function endSessionRecord(options: PromptOptions): Promise<SessionResult>;
export declare function getSessionTurns(options: {
    sessionId: string;
    cwd?: string;
    projectId?: string;
    vaultRoot?: string;
}): MemoRecord[];
export declare function exportSessionStory(options: {
    sessionId: string;
    cwd?: string;
    projectId?: string;
    vaultRoot?: string;
    outputPath?: string;
}): Promise<ExportStoryResult>;
/** Metadata-filter list (no FTS). Prefer searchPrompts when a query is present. */
export declare function listPrompts(options: PromptOptions): PaginatedResult<MemoRecord>;
/**
 * FTS5 search over prompt records (AC21/AC22/AC28).
 * FTS-only for the search path — no substring fallback (interview Q2).
 */
export declare function searchPrompts(options: PromptOptions): PaginatedResult<MemoRecord>;
export declare function listSessions(options: PromptOptions): PaginatedResult<MemoRecord>;
export declare function deriveRulesFromPrompts(options: {
    cwd?: string;
    projectId?: string;
    vaultRoot?: string;
    sessionId?: string;
    saveTraps?: boolean;
    promote?: string;
    format?: 'cursor' | 'copilot' | 'claude' | 'gemini' | 'markdown';
}): Promise<DeriveRulesResult>;
export declare function generateActivityReport(options: {
    cwd?: string;
    projectId?: string;
    vaultRoot?: string;
    since?: string;
    until?: string;
    client?: string;
    crossProject?: boolean;
}): ActivityReportResult;
export declare function cancelHandoffRecord(options: PromptOptions): {
    cancelled: boolean;
};
export declare function showHandoffRecord(options: PromptOptions): {
    handoff: import('./types.js').HandoffRecord | null;
    handoffs?: import('./types.js').HandoffRecord[];
};
//# sourceMappingURL=prompt.d.ts.map