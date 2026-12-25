import { type VaultGitChannelResult, type ChannelDirtyTransition, type ChannelCursorImpact } from './vault.js';
import { type HybridSyncReport } from './hybrid-sync.js';
export type DualSyncTrigger = 'sync' | 'session_end' | 'shutdown';
export interface DualSyncOptions {
    vaultRoot?: string;
    projectId?: string;
    all?: boolean;
    dryRun?: boolean;
    trigger: DualSyncTrigger;
    sessionId?: string;
    force?: boolean;
    prefer?: 'local' | 'remote';
    strategy?: import('./types.js').ConflictStrategy;
    cleanSidecars?: boolean;
}
export interface DualSyncHybridChannel {
    ok: boolean;
    error?: string;
    errorCode?: string;
    durationMs?: number;
    dirtyTransition?: ChannelDirtyTransition;
    cursorImpact?: ChannelCursorImpact;
    report?: HybridSyncReport;
}
/**
 * Diff hybrid sync cursors into acknowledged vs preserved scopes (AC14/NS8).
 * A project whose cursor is unchanged (skipped/conflicted records stay
 * unacknowledged) lands in preserved, never advanced.
 */
export declare function diffHybridCursors(before: Record<string, string>, after: Record<string, string>): ChannelCursorImpact;
export interface DualSyncReport {
    trigger: DualSyncTrigger;
    ok: boolean;
    hybrid?: DualSyncHybridChannel;
    vaultGit?: VaultGitChannelResult;
    timestamp: string;
}
/**
 * Dual-mode orchestrator: hybrid HTTP runs first, then vault-git commits the
 * hybrid-rewritten views in the same run. Sequential execution avoids the
 * dirty-tree race where a concurrent hybrid pull dirties compiled views
 * between the vault-git flush commit and `pull --rebase --autostash`
 * (issue #55 follow-up: autostash pile-up).
 */
export declare function syncDual(options: DualSyncOptions): Promise<DualSyncReport>;
/**
 * Best-effort flush on process shutdown. Never throws. Caps wait at 8s (override SPEC_MEMO_SYNC_TIMEOUT_MS).
 */
export declare function flushOnShutdown(vaultRoot?: string): Promise<void>;
//# sourceMappingURL=dual-sync.d.ts.map