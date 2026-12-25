import { HandoffPayload, HandoffRecord, SessionObjective } from './types.js';
export declare function resolveGitBranch(cwd: string): string;
export declare function resolveOwner(cwd: string): string;
export declare function createHandoff(options: {
    projectDir: string;
    cwd: string;
    payload: HandoffPayload;
    sessionId?: string;
    harness?: string;
    vaultRoot?: string;
    projectId?: string;
}): HandoffRecord;
export declare function listPendingHandoffs(projectDir: string): HandoffRecord[];
export declare function matchEligibleHandoff(handoffs: HandoffRecord[], owner: string, branch: string): HandoffRecord | null;
export declare function peekEligibleHandoff(options: {
    projectDir: string;
    cwd: string;
    owner?: string;
    branch?: string;
}): HandoffRecord | null;
export declare function findHandoffFile(projectDir: string, record: HandoffRecord): string | null;
export declare function claimHandoff(options: {
    projectDir: string;
    record: HandoffRecord;
    claimedBySession?: string;
    vaultRoot?: string;
    projectId?: string;
}): HandoffRecord;
/**
 * Roll a handoff claim back to pending (spec 0059, PR#65 round 2).
 * Used when an over-budget shed must drop already-claimed handoff content
 * from a brief: without the rollback the handoff would be marked consumed
 * but never delivered (lost to future sessions). Best-effort: returns false
 * when the file is missing, foreign, or unwritable — callers still shed.
 *
 * Runs under the vault lock (PR#65 round 3): claim and rollback are
 * read-modify-write cycles, and SSE serve plus CLI run as separate
 * processes, so an unlocked rollback could clobber a concurrent claim.
 */
export declare function rollbackHandoffClaim(projectDir: string, recordId: string): boolean;
export declare function cancelHandoffForContext(options: {
    projectDir: string;
    cwd: string;
    owner?: string;
    branch?: string;
}): boolean;
export declare function dismissHandoffById(projectDir: string, handoffId: string): boolean;
export declare function getActiveHandoffForContext(options: {
    projectDir: string;
    cwd: string;
    owner?: string;
    branch?: string;
}): HandoffRecord | null;
export declare function renderHandoffMarkdown(record: HandoffRecord): string;
export declare function setSessionObjective(options: {
    projectDir: string;
    cwd: string;
    objective: string;
    owner?: string;
    branch?: string;
    sessionId?: string;
    vaultRoot?: string;
    projectId?: string;
}): SessionObjective;
export declare function getSessionObjective(options: {
    projectDir: string;
    cwd: string;
    owner?: string;
    branch?: string;
    requireActiveSession?: boolean;
}): SessionObjective | null;
export declare function clearSessionObjective(options: {
    projectDir: string;
    cwd: string;
    owner?: string;
    branch?: string;
}): void;
export declare function deliverAndClaimHandoff(options: {
    projectDir: string;
    cwd: string;
    vaultRoot: string;
    sessionId?: string;
    projectId?: string;
    owner?: string;
    branch?: string;
}): HandoffRecord | null;
export declare function writeHandoffOnSessionEnd(options: {
    projectDir: string;
    cwd: string;
    vaultRoot: string;
    payload: HandoffPayload;
    sessionId?: string;
    harness?: string;
    projectId?: string;
}): HandoffRecord | undefined;
//# sourceMappingURL=handoff.d.ts.map