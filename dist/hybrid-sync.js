import { exportChangeset, applyChangeset } from './sync.js';
import { ensureVaultStructure, getVaultRoot, withVaultLockSync } from './vault.js';
import { readHybridState, writeHybridState } from './hybrid-state.js';
import { getResolvedAuthToken, normalizeRemoteUrl } from './setup.js';
import { logErrorReport } from './error-logger.js';
import { recordTelemetry } from './telemetry.js';
export const DEFAULT_SYNC_TIMEOUT_MS = 30000;
const HYBRID_UNREACHABLE_PATTERNS = [
    'fetch failed',
    'timed out after',
    'ECONNREFUSED',
    'ENOTFOUND',
    'EHOSTUNREACH',
    'EAI_AGAIN',
    'AbortError'
];
/**
 * True when a hybrid sync failure means the remote daemon is simply
 * unreachable (daemon down, stale URL, timeout). Unreachable is fail-open by
 * design and logs at WARN with structured `lastError` in hybrid-state;
 * every other outcome (live-daemon HTTP failures, apply/journal failures)
 * keeps ERROR severity.
 */
export function isHybridUnreachable(err) {
    const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    return HYBRID_UNREACHABLE_PATTERNS.some((p) => msg.includes(p));
}
export function getSyncTimeoutMs() {
    const envVal = Number(process.env.SPEC_MEMO_SYNC_TIMEOUT_MS);
    return envVal > 0 ? envVal : DEFAULT_SYNC_TIMEOUT_MS;
}
function buildHeaders(authToken) {
    const headers = {
        'Content-Type': 'application/json'
    };
    const token = getResolvedAuthToken(authToken);
    if (token) {
        headers['Authorization'] = `Bearer ${token}`;
    }
    return headers;
}
/**
 * Pull remote changes for a given projectId or all projects.
 */
export async function pullHybridProject(vaultRootInput, projectId, remoteUrlInput, authToken, dryRun = false, prefer, strategy, cleanSidecars) {
    const vaultRoot = getVaultRoot(vaultRootInput);
    const config = ensureVaultStructure(vaultRoot);
    const rawUrl = remoteUrlInput || config.remote?.url;
    if (!rawUrl) {
        throw new Error('Remote URL is not configured for hybrid sync.');
    }
    const remoteOrigin = normalizeRemoteUrl(rawUrl);
    const state = readHybridState(vaultRoot);
    const since = projectId && state.cursors ? state.cursors[projectId] : undefined;
    const timeoutMs = getSyncTimeoutMs();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(`${remoteOrigin}/api/sync/pull`, {
            method: 'POST',
            headers: buildHeaders(authToken),
            body: JSON.stringify({ projectId, since }),
            signal: controller.signal
        });
        if (!res.ok) {
            const errorText = await res.text().catch(() => '');
            throw new Error(`Remote sync pull failed with HTTP ${res.status}: ${res.statusText || errorText || 'Unknown error'}`);
        }
        const changeset = (await res.json());
        const applyResult = await applyChangeset(vaultRoot, changeset, {
            dryRun,
            prefer,
            strategy,
            cleanSidecars
        });
        if (!dryRun) {
            const now = new Date().toISOString();
            let cursorsUpdate;
            if (applyResult.applied > 0 && applyResult.skipped === 0 && applyResult.conflicts === 0) {
                const cursorVal = changeset.generatedAt || now;
                if (projectId) {
                    cursorsUpdate = { [projectId]: cursorVal };
                }
                else {
                    const projects = new Set();
                    for (const r of changeset.records) {
                        if (r.project)
                            projects.add(r.project);
                    }
                    if (projects.size > 0) {
                        cursorsUpdate = {};
                        for (const p of projects) {
                            cursorsUpdate[p] = cursorVal;
                        }
                    }
                }
            }
            if (applyResult.conflicts > 0 || applyResult.skipped > 0) {
                writeHybridState(vaultRoot, {
                    dirty: true,
                    dirtyProjects: projectId ? { [projectId]: true } : undefined,
                    lastError: applyResult.conflicts > 0
                        ? `Hybrid sync pull wrote ${applyResult.conflicts} conflict sidecar(s); review and run memo sync`
                        : `Hybrid sync pull skipped ${applyResult.skipped} record(s); cursor not advanced`,
                    lastSyncAt: now,
                    cursors: cursorsUpdate
                });
            }
            else {
                writeHybridState(vaultRoot, {
                    lastSyncAt: now,
                    cursors: cursorsUpdate
                });
            }
        }
        return applyResult;
    }
    catch (err) {
        const isAbort = (err instanceof Error && err.name === 'AbortError') || controller.signal.aborted;
        const msg = isAbort
            ? `Hybrid sync pull timed out after ${timeoutMs}ms connecting to ${remoteOrigin}`
            : (err instanceof Error ? err.message : String(err));
        const effectiveErr = isAbort ? new Error(msg) : err;
        logErrorReport({
            subsystem: 'hybrid-sync',
            mode: 'hybrid',
            projectId,
            error: effectiveErr,
            level: isHybridUnreachable(effectiveErr) ? 'WARN' : 'ERROR',
            context: { phase: 'pull', remoteOrigin }
        }, { vaultRoot });
        if (projectId) {
            writeHybridState(vaultRoot, {
                dirty: true,
                dirtyProjects: { [projectId]: true },
                lastError: msg
            });
        }
        else {
            writeHybridState(vaultRoot, {
                dirty: true,
                lastError: msg
            });
        }
        throw effectiveErr;
    }
    finally {
        clearTimeout(timer);
    }
}
/**
 * Push local changes for a given projectId or all projects to remote daemon.
 */
export async function pushHybridProject(vaultRootInput, projectId, remoteUrlInput, authToken, dryRun = false, force = false, sinceOverride, prefer, strategy, cleanSidecars) {
    const vaultRoot = getVaultRoot(vaultRootInput);
    const config = ensureVaultStructure(vaultRoot);
    const rawUrl = remoteUrlInput || config.remote?.url;
    if (!rawUrl) {
        throw new Error('Remote URL is not configured for hybrid sync.');
    }
    const remoteOrigin = normalizeRemoteUrl(rawUrl);
    const state = readHybridState(vaultRoot);
    const isProjectDirty = Boolean(state.dirty && (!projectId || state.dirtyProjects?.[projectId] !== false));
    const since = sinceOverride !== undefined
        ? sinceOverride
        : isProjectDirty
            ? undefined
            : projectId && state.cursors
                ? state.cursors[projectId]
                : undefined;
    const changeset = withVaultLockSync(vaultRoot, () => exportChangeset(vaultRoot, { projectId, since }));
    const timeoutMs = getSyncTimeoutMs();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const pushPrefer = prefer === 'local' ? 'remote' :
            prefer === 'remote' ? 'local' : undefined;
        const pushStrategy = strategy === 'local-wins' ? 'remote-wins' :
            strategy === 'remote-wins' ? 'local-wins' : strategy;
        const effectiveForce = force || pushPrefer === 'remote' || pushStrategy === 'remote-wins';
        const res = await fetch(`${remoteOrigin}/api/sync/push`, {
            method: 'POST',
            headers: buildHeaders(authToken),
            body: JSON.stringify({
                changeset,
                force: effectiveForce,
                dryRun,
                prefer: pushPrefer,
                strategy: pushStrategy,
                cleanSidecars
            }),
            signal: controller.signal
        });
        if (!res.ok) {
            const errorText = await res.text().catch(() => '');
            throw new Error(`Remote sync push failed with HTTP ${res.status}: ${res.statusText || errorText || 'Unknown error'}`);
        }
        const pushResult = (await res.json());
        if (!dryRun) {
            const now = new Date().toISOString();
            let cursorsUpdate;
            const recordCount = changeset.records.length;
            const exportedCount = recordCount + (changeset.deletions?.length ?? 0);
            const totalProcessed = pushResult.applied + (pushResult.autoMerged || 0) + pushResult.skipped + pushResult.conflicts;
            const fullyAcknowledged = exportedCount > 0 && totalProcessed >= exportedCount && pushResult.conflicts === 0;
            if (fullyAcknowledged) {
                // Use export snapshot time — not push-completion wall clock — so records
                // updated during an in-flight push remain visible to the next since-filter.
                const cursorVal = changeset.generatedAt || now;
                if (projectId) {
                    cursorsUpdate = { [projectId]: cursorVal };
                }
                else {
                    const projectIds = new Set();
                    for (const r of changeset.records) {
                        if (r.project)
                            projectIds.add(r.project);
                    }
                    if (projectIds.size > 0) {
                        cursorsUpdate = {};
                        for (const p of projectIds) {
                            cursorsUpdate[p] = cursorVal;
                        }
                    }
                }
            }
            const pushHadConflicts = pushResult.conflicts > 0;
            const pushIncomplete = exportedCount > 0 &&
                !fullyAcknowledged &&
                (totalProcessed < exportedCount ||
                    (pushResult.applied === 0 &&
                        (pushResult.skipped || 0) > 0 &&
                        (prefer === 'local' || strategy === 'local-wins')));
            if (pushHadConflicts || pushIncomplete) {
                const errorMsg = pushHadConflicts
                    ? `Remote sync push reported ${pushResult.conflicts} conflict(s)`
                    : `Remote sync push processed only ${totalProcessed} of ${exportedCount} exported item(s) (applied: ${pushResult.applied}, auto-merged: ${pushResult.autoMerged || 0}, skipped: ${pushResult.skipped})`;
                writeHybridState(vaultRoot, {
                    dirty: true,
                    dirtyProjects: projectId ? { [projectId]: true } : undefined,
                    lastError: errorMsg,
                    lastSyncAt: now,
                    cursors: cursorsUpdate
                });
                return pushResult;
            }
            if (projectId) {
                const current = readHybridState(vaultRoot);
                const updatedDirtyProjects = { ...(current.dirtyProjects || {}), [projectId]: false };
                const remainingDirty = Object.entries(updatedDirtyProjects).some(([k, v]) => k !== projectId && Boolean(v));
                writeHybridState(vaultRoot, {
                    dirty: remainingDirty,
                    dirtyProjects: updatedDirtyProjects,
                    lastSyncAt: now,
                    lastError: remainingDirty ? current.lastError : null,
                    cursors: cursorsUpdate
                });
            }
            else {
                writeHybridState(vaultRoot, {
                    dirty: false,
                    dirtyProjects: {},
                    lastSyncAt: now,
                    lastError: null,
                    cursors: cursorsUpdate
                });
            }
        }
        return pushResult;
    }
    catch (err) {
        const isAbort = (err instanceof Error && err.name === 'AbortError') || controller.signal.aborted;
        const msg = isAbort
            ? `Hybrid sync push timed out after ${timeoutMs}ms connecting to ${remoteOrigin}`
            : (err instanceof Error ? err.message : String(err));
        const effectiveErr = isAbort ? new Error(msg) : err;
        logErrorReport({
            subsystem: 'hybrid-sync',
            mode: 'hybrid',
            projectId,
            error: effectiveErr,
            level: isHybridUnreachable(effectiveErr) ? 'WARN' : 'ERROR',
            context: { phase: 'push', remoteOrigin }
        }, { vaultRoot });
        if (projectId) {
            writeHybridState(vaultRoot, {
                dirty: true,
                dirtyProjects: { [projectId]: true },
                lastError: msg
            });
        }
        else {
            writeHybridState(vaultRoot, {
                dirty: true,
                lastError: msg
            });
        }
        throw effectiveErr;
    }
    finally {
        clearTimeout(timer);
    }
}
/**
 * Execute bidirectional hybrid synchronization (pull then push).
 */
export async function syncHybrid(options = {}) {
    const started = performance.now();
    const vaultRoot = getVaultRoot(options.vaultRoot);
    const config = ensureVaultStructure(vaultRoot);
    if (config.mode !== 'hybrid') {
        throw new Error(`memo sync is only available in hybrid mode (current mode: ${config.mode || 'local'}).`);
    }
    const isAll = options.all === true;
    const targetProjectId = isAll ? undefined : options.projectId;
    let report;
    try {
        const stateBefore = readHybridState(vaultRoot);
        const isTargetDirty = Boolean(stateBefore.dirty && (!targetProjectId || stateBefore.dirtyProjects?.[targetProjectId] !== false));
        const sinceForPush = isTargetDirty
            ? undefined
            : targetProjectId && stateBefore.cursors
                ? stateBefore.cursors[targetProjectId]
                : undefined;
        const pullResult = await pullHybridProject(vaultRoot, targetProjectId, options.remoteUrl, options.authToken, options.dryRun, options.prefer, options.strategy, options.cleanSidecars);
        const pushResult = await pushHybridProject(vaultRoot, targetProjectId, options.remoteUrl, options.authToken, options.dryRun, options.force, sinceForPush, options.prefer, options.strategy, options.cleanSidecars);
        report = {
            projectId: targetProjectId,
            all: isAll,
            pulled: pullResult,
            pushed: pushResult,
            timestamp: new Date().toISOString()
        };
        return report;
    }
    catch (err) {
        const durationMs = Math.max(0, Math.round((performance.now() - started) * 10) / 10);
        recordTelemetry({
            category: 'sync_operation',
            operation: 'sync_hybrid',
            durationMs,
            success: false,
            errorCode: err instanceof Error ? err.name : 'SYNC_FAILED',
            projectId: targetProjectId,
            vaultRoot,
            metadata: { all: isAll, dryRun: Boolean(options.dryRun) }
        });
        throw err;
    }
    finally {
        if (report) {
            const durationMs = Math.max(0, Math.round((performance.now() - started) * 10) / 10);
            recordTelemetry({
                category: 'sync_operation',
                operation: 'sync_hybrid',
                durationMs,
                success: true,
                projectId: targetProjectId,
                vaultRoot,
                metadata: {
                    all: isAll,
                    dryRun: Boolean(options.dryRun),
                    pulledApplied: report.pulled.applied,
                    pushedApplied: report.pushed.applied,
                    pulledSkipped: report.pulled.skipped,
                    pushedSkipped: report.pushed.skipped,
                    pulledConflicts: report.pulled.conflicts,
                    pushedConflicts: report.pushed.conflicts
                }
            });
        }
    }
}
// Debounced push state (timers coalesce bursts; in-flight + pending single-flight per project)
const debounceTimers = new Map();
const pushInFlight = new Map();
const pushPending = new Set();
function startDebouncedPush(vaultRoot, projectId, key) {
    if (pushInFlight.has(key)) {
        pushPending.add(key);
        return;
    }
    const job = pushHybridProject(vaultRoot, projectId)
        .catch(() => {
        // Fail open: push error is already recorded in hybrid-state.json
    })
        .finally(() => {
        pushInFlight.delete(key);
        if (pushPending.delete(key)) {
            startDebouncedPush(vaultRoot, projectId, key);
        }
    });
    pushInFlight.set(key, job);
}
/**
 * Schedules debounced push for a projectId in hybrid mode (coalescing rapid bursts).
 */
export function scheduleHybridPush(vaultRootInput, projectId, delayMs = 2000) {
    const vaultRoot = getVaultRoot(vaultRootInput);
    const config = ensureVaultStructure(vaultRoot);
    if (config.mode !== 'hybrid') {
        return;
    }
    const key = `${vaultRoot}::${projectId || '*'}`;
    const existing = debounceTimers.get(key);
    if (existing) {
        clearTimeout(existing.timer);
    }
    const fire = () => {
        debounceTimers.delete(key);
        startDebouncedPush(vaultRoot, projectId, key);
    };
    const timer = setTimeout(fire, delayMs);
    if (typeof timer.unref === 'function') {
        timer.unref();
    }
    debounceTimers.set(key, { timer, fire });
}
/**
 * Clears all pending debounced push timers (useful for test teardown).
 */
export function clearDebouncedPushes() {
    for (const entry of debounceTimers.values()) {
        clearTimeout(entry.timer);
    }
    debounceTimers.clear();
    pushPending.clear();
}
/**
 * Fire pending debounce timers and wait for in-flight (and trailing) pushes.
 */
export async function flushDebouncedPushes() {
    const drainTimers = () => {
        const entries = [...debounceTimers.values()];
        debounceTimers.clear();
        for (const entry of entries) {
            clearTimeout(entry.timer);
            entry.fire();
        }
    };
    drainTimers();
    while (pushInFlight.size > 0 || debounceTimers.size > 0) {
        drainTimers();
        await Promise.all([...pushInFlight.values()]);
    }
}
//# sourceMappingURL=hybrid-sync.js.map