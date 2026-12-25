import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { getVaultRoot, withVaultLockSync } from './vault.js';
import { sanitizeToolOutput } from './safety.js';
export const DEFAULT_TELEMETRY_CONFIG = {
    maxFileSizeMb: 10,
    flushIntervalMs: 500,
    maxQueueSize: 50
};
function configMtime(root) {
    try {
        return fs.statSync(path.join(root, 'config.json')).mtimeMs;
    }
    catch {
        return 0;
    }
}
const enabledCache = new Map();
/**
 * Checks whether telemetry is enabled for the vault.
 * Precedence: SPEC_MEMO_ENABLE_TELEMETRY env var > config.json enableTelemetry > true (default).
 * Caches config.json read per vaultRoot with mtime-based invalidation to eliminate repeated synchronous disk I/O on the hot path while supporting hot config edits.
 */
export function isTelemetryEnabled(vaultRoot) {
    if (process.env.SPEC_MEMO_ENABLE_TELEMETRY !== undefined) {
        const envVal = process.env.SPEC_MEMO_ENABLE_TELEMETRY.trim().toLowerCase();
        if (envVal === '0' || envVal === 'false' || envVal === 'off' || envVal === 'no') {
            return false;
        }
        if (envVal === '1' || envVal === 'true' || envVal === 'on' || envVal === 'yes') {
            return true;
        }
    }
    const root = getVaultRoot(vaultRoot);
    const mtime = configMtime(root);
    const cached = enabledCache.get(root);
    if (cached && cached.mtime === mtime) {
        return cached.enabled;
    }
    const configPath = path.join(root, 'config.json');
    let enabled = true;
    if (fs.existsSync(configPath)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
            if (parsed.enableTelemetry !== undefined) {
                enabled = Boolean(parsed.enableTelemetry);
            }
        }
        catch {
            // ignore parse errors and fallback to true
        }
    }
    enabledCache.set(root, { enabled, mtime });
    return enabled;
}
function loadTelemetryConfig(vaultRoot) {
    const configPath = path.join(vaultRoot, 'config.json');
    if (fs.existsSync(configPath)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
            return parsed.telemetry ?? {};
        }
        catch {
            // ignore
        }
    }
    return {};
}
/**
 * Returns the resolved directory path for telemetry log files ($SPEC_MEMO_ROOT/telemetry).
 */
export function getTelemetryDir(vaultRoot) {
    const root = getVaultRoot(vaultRoot);
    return path.join(root, 'telemetry');
}
/**
 * Sanitizes metadata payloads to strip sensitive secrets, absolute host paths, and internal vault paths.
 */
function sanitizeMetadata(payload) {
    if (!payload || typeof payload !== 'object') {
        return undefined;
    }
    return sanitizeToolOutput(payload);
}
/**
 * TelemetryRecorder buffers, rotates, and safely flushes structured telemetry logs.
 */
export class TelemetryRecorder {
    vaultRoot;
    maxFileSizeBytes;
    flushIntervalMs;
    maxQueueSize;
    queue = [];
    flushTimer = null;
    isFlushing = false;
    currentDate = null;
    currentPart = 1;
    currentFileBytes = 0;
    closed = false;
    lastError = null;
    constructor(options = {}) {
        this.vaultRoot = getVaultRoot(options.vaultRoot);
        const maxMb = options.maxFileSizeMb ?? DEFAULT_TELEMETRY_CONFIG.maxFileSizeMb;
        this.maxFileSizeBytes = Math.max(1, maxMb) * 1024 * 1024;
        this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_TELEMETRY_CONFIG.flushIntervalMs;
        this.maxQueueSize = options.maxQueueSize ?? DEFAULT_TELEMETRY_CONFIG.maxQueueSize;
    }
    getQueueLength() {
        return this.queue.length;
    }
    getLastError() {
        return this.lastError;
    }
    /**
     * Enqueues a telemetry event. Discards immediately if telemetry is disabled.
     */
    record(input) {
        if (this.closed)
            return;
        if (!isTelemetryEnabled(input.vaultRoot || this.vaultRoot)) {
            return;
        }
        try {
            const meta = sanitizeMetadata(input.metadata) || {};
            // AC21: harness/test-originated writes are tagged so operators can
            // discount them. Explicit input.origin wins; the env opt-in covers suites.
            const origin = input.origin || (process.env.SPEC_MEMO_TELEMETRY_TEST === '1' ? 'test' : undefined);
            if (origin && meta.origin === undefined)
                meta.origin = origin;
            const event = {
                timestamp: input.timestamp || new Date().toISOString(),
                eventId: input.eventId || `tel-${crypto.randomUUID()}`,
                category: input.category,
                operation: input.operation,
                durationMs: Math.max(0, Math.round(input.durationMs * 10) / 10),
                success: Boolean(input.success),
                errorCode: input.errorCode,
                projectId: input.projectId,
                metadata: Object.keys(meta).length > 0 ? meta : sanitizeMetadata(input.metadata)
            };
            this.queue.push(event);
            if (this.queue.length >= this.maxQueueSize) {
                void this.flush();
            }
            else if (!this.flushTimer && !this.isFlushing) {
                this.flushTimer = setTimeout(() => {
                    this.flushTimer = null;
                    void this.flush();
                }, this.flushIntervalMs);
                if (typeof this.flushTimer.unref === 'function') {
                    this.flushTimer.unref();
                }
            }
        }
        catch (err) {
            this.lastError = err instanceof Error ? err : new Error(String(err));
        }
    }
    /**
     * Resolves the rolling part file path for the given date, advancing part numbers when size limit is exceeded.
     */
    resolveCurrentPartFile(dateStr, incomingBytes) {
        const telemetryDir = getTelemetryDir(this.vaultRoot);
        if (!fs.existsSync(telemetryDir)) {
            fs.mkdirSync(telemetryDir, { recursive: true });
        }
        if (this.currentDate !== dateStr) {
            this.currentDate = dateStr;
            // Scan existing files for this date to locate the highest part number
            const prefix = `telemetry-${dateStr}.part-`;
            const suffix = `.jsonl`;
            let highestPart = 1;
            let existingBytes = 0;
            try {
                const files = fs.readdirSync(telemetryDir);
                for (const file of files) {
                    if (file.startsWith(prefix) && file.endsWith(suffix)) {
                        const partStr = file.slice(prefix.length, file.length - suffix.length);
                        const partNum = parseInt(partStr, 10);
                        if (!isNaN(partNum) && partNum >= highestPart) {
                            highestPart = partNum;
                        }
                    }
                }
                const candidateFile = path.join(telemetryDir, `telemetry-${dateStr}.part-${highestPart}.jsonl`);
                if (fs.existsSync(candidateFile)) {
                    existingBytes = fs.statSync(candidateFile).size;
                    if (existingBytes + incomingBytes > this.maxFileSizeBytes) {
                        highestPart += 1;
                        existingBytes = 0;
                    }
                }
            }
            catch {
                // fallback to part 1
            }
            this.currentPart = highestPart;
            this.currentFileBytes = existingBytes;
        }
        else {
            if (this.currentFileBytes + incomingBytes > this.maxFileSizeBytes) {
                this.currentPart += 1;
                this.currentFileBytes = 0;
            }
        }
        const fileName = `telemetry-${dateStr}.part-${this.currentPart}.jsonl`;
        const filePath = path.join(telemetryDir, fileName);
        return { filePath, part: this.currentPart };
    }
    /**
     * Asynchronously flushes all buffered telemetry events to disk.
     */
    async flush() {
        if (this.queue.length === 0 || this.isFlushing) {
            return;
        }
        if (this.flushTimer) {
            clearTimeout(this.flushTimer);
            this.flushTimer = null;
        }
        this.isFlushing = true;
        const batch = this.queue.splice(0, this.queue.length);
        try {
            this.writeBatch(batch);
        }
        catch (err) {
            this.lastError = err instanceof Error ? err : new Error(String(err));
        }
        finally {
            this.isFlushing = false;
            if (this.queue.length > 0 && !this.closed) {
                void this.flush();
            }
        }
    }
    /**
     * Synchronously flushes all remaining buffered events. Safe for exit handlers.
     */
    flushSync() {
        if (this.flushTimer) {
            clearTimeout(this.flushTimer);
            this.flushTimer = null;
        }
        if (this.queue.length === 0) {
            return;
        }
        const batch = this.queue.splice(0, this.queue.length);
        try {
            this.writeBatch(batch);
        }
        catch (err) {
            this.lastError = err instanceof Error ? err : new Error(String(err));
        }
    }
    writeBatch(batch) {
        if (batch.length === 0)
            return;
        withVaultLockSync(this.vaultRoot, () => {
            // Group events by UTC date (YYYY-MM-DD)
            const byDate = new Map();
            for (const ev of batch) {
                const d = (ev.timestamp && ev.timestamp.length >= 10) ? ev.timestamp.slice(0, 10) : new Date().toISOString().slice(0, 10);
                const list = byDate.get(d) || [];
                list.push(ev);
                byDate.set(d, list);
            }
            for (const [dateStr, events] of byDate.entries()) {
                const payloadLines = events.map((e) => JSON.stringify(e)).join('\n') + '\n';
                const buf = Buffer.from(payloadLines, 'utf8');
                const { filePath } = this.resolveCurrentPartFile(dateStr, buf.length);
                fs.appendFileSync(filePath, buf);
                this.currentFileBytes += buf.length;
            }
        });
    }
    /**
     * Updates runtime configuration for the recorder if config changed on disk.
     */
    applyConfig(cfg) {
        if (cfg.maxFileSizeMb != null) {
            this.maxFileSizeBytes = Math.max(1, cfg.maxFileSizeMb) * 1024 * 1024;
        }
        if (cfg.maxQueueSize != null) {
            this.maxQueueSize = Math.max(1, cfg.maxQueueSize);
        }
        if (cfg.flushIntervalMs != null && cfg.flushIntervalMs !== this.flushIntervalMs) {
            this.flushIntervalMs = Math.max(100, cfg.flushIntervalMs);
            if (this.flushTimer) {
                clearTimeout(this.flushTimer);
                this.flushTimer = null;
            }
        }
    }
    /**
     * Closes the recorder, clearing any active timer and draining pending records.
     */
    async close() {
        this.closed = true;
        if (this.flushTimer) {
            clearTimeout(this.flushTimer);
            this.flushTimer = null;
        }
        await this.flush();
        this.flushSync();
    }
}
const recorders = new Map();
function recorderKey(vaultRoot) {
    return getVaultRoot(vaultRoot);
}
export function getTelemetryRecorder(vaultRoot, options) {
    const root = recorderKey(vaultRoot);
    const fileCfg = loadTelemetryConfig(root);
    let recorder = recorders.get(root);
    if (!recorder) {
        recorder = new TelemetryRecorder({
            vaultRoot: root,
            maxFileSizeMb: options?.maxFileSizeMb ?? fileCfg.maxFileSizeMb,
            flushIntervalMs: options?.flushIntervalMs ?? fileCfg.flushIntervalMs,
            maxQueueSize: options?.maxQueueSize ?? fileCfg.maxQueueSize,
            ...options
        });
        recorders.set(root, recorder);
    }
    else {
        recorder.applyConfig({
            maxFileSizeMb: options?.maxFileSizeMb ?? fileCfg.maxFileSizeMb,
            flushIntervalMs: options?.flushIntervalMs ?? fileCfg.flushIntervalMs,
            maxQueueSize: options?.maxQueueSize ?? fileCfg.maxQueueSize,
            ...options
        });
    }
    return recorder;
}
export function recordTelemetry(input) {
    try {
        const recorder = getTelemetryRecorder(input.vaultRoot);
        recorder.record(input);
    }
    catch {
        // Zero-crash guarantee: telemetry never fails caller
    }
}
export async function flushTelemetry(vaultRoot) {
    if (vaultRoot !== undefined) {
        const recorder = recorders.get(recorderKey(vaultRoot));
        if (recorder) {
            await recorder.flush();
        }
        return;
    }
    await Promise.all([...recorders.values()].map((r) => r.flush()));
}
export function flushTelemetrySync(vaultRoot) {
    if (vaultRoot !== undefined) {
        const recorder = recorders.get(recorderKey(vaultRoot));
        if (recorder) {
            recorder.flushSync();
        }
        return;
    }
    for (const recorder of recorders.values()) {
        recorder.flushSync();
    }
}
export async function closeTelemetry(vaultRoot) {
    if (vaultRoot !== undefined) {
        const key = recorderKey(vaultRoot);
        const recorder = recorders.get(key);
        if (recorder) {
            await recorder.close();
            recorders.delete(key);
        }
        enabledCache.delete(key);
        return;
    }
    await Promise.all([...recorders.values()].map((r) => r.close()));
    recorders.clear();
    enabledCache.clear();
}
export function resetTelemetryRecorderForTest(vaultRoot) {
    if (vaultRoot !== undefined) {
        const key = recorderKey(vaultRoot);
        const recorder = recorders.get(key);
        if (recorder) {
            recorder.flushSync();
            recorders.delete(key);
        }
        enabledCache.delete(key);
        return;
    }
    for (const recorder of recorders.values()) {
        recorder.flushSync();
    }
    recorders.clear();
    enabledCache.clear();
}
/**
 * Lists all rolling telemetry files in the vault.
 */
export function listTelemetryFiles(vaultRoot) {
    const dir = getTelemetryDir(vaultRoot);
    if (!fs.existsSync(dir))
        return [];
    return fs
        .readdirSync(dir)
        .filter((f) => f.startsWith('telemetry-') && f.endsWith('.jsonl'))
        .sort();
}
/**
 * Reads and parses telemetry events from vault telemetry files.
 */
export function readTelemetryEvents(vaultRoot, options) {
    const dir = getTelemetryDir(vaultRoot);
    if (!fs.existsSync(dir))
        return [];
    const files = listTelemetryFiles(vaultRoot);
    const events = [];
    for (const file of files) {
        if (options?.date && !file.includes(`telemetry-${options.date}.`)) {
            continue;
        }
        if (options?.part !== undefined && !file.includes(`.part-${options.part}.jsonl`)) {
            continue;
        }
        const fullPath = path.join(dir, file);
        try {
            const content = fs.readFileSync(fullPath, 'utf8');
            const lines = content.split('\n').filter((l) => l.trim().length > 0);
            for (const line of lines) {
                try {
                    events.push(JSON.parse(line));
                }
                catch {
                    // ignore corrupted lines
                }
            }
        }
        catch {
            // ignore file read errors
        }
    }
    return events;
}
const EXPECTED_FAULT_CODES = new Set([
    'EXIT_1',
    'HTTP_401',
    '401',
    'INSTALL_PERMISSION',
    'PERMISSION_DENIED',
    'EACCES'
]);
function classifyFault(code) {
    if (!code)
        return 'none';
    const upper = code.toUpperCase();
    if (EXPECTED_FAULT_CODES.has(upper) || upper.includes('401') || upper.includes('PERMISSION')) {
        return 'expected';
    }
    return 'product';
}
function percentile(sorted, p) {
    if (sorted.length === 0)
        return undefined;
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[idx];
}
export function latestTelemetryFile(vaultRoot) {
    const files = listTelemetryFiles(vaultRoot);
    if (files.length === 0)
        return undefined;
    return path.join(getTelemetryDir(vaultRoot), files[files.length - 1]);
}
/**
 * Bounded telemetry summary. Reads at most maxEvents newest parsed lines without loading unbounded history into callers.
 */
export function summarizeTelemetry(vaultRoot, options) {
    const maxEvents = options?.maxEvents && options.maxEvents > 0 ? options.maxEvents : 5000;
    const files = listTelemetryFiles(vaultRoot).reverse();
    const dir = getTelemetryDir(vaultRoot);
    const events = [];
    for (const file of files) {
        if (events.length >= maxEvents)
            break;
        const fullPath = path.join(dir, file);
        try {
            const content = fs.readFileSync(fullPath, 'utf8');
            const lines = content.split('\n').filter((l) => l.trim().length > 0);
            for (let i = lines.length - 1; i >= 0 && events.length < maxEvents; i--) {
                try {
                    events.push(JSON.parse(lines[i]));
                }
                catch {
                    // skip
                }
            }
        }
        catch {
            // skip
        }
    }
    const durations = events.map((e) => e.durationMs).filter((n) => typeof n === 'number' && n >= 0).sort((a, b) => a - b);
    const failures = events.filter((e) => !e.success);
    let expectedFaults = 0;
    let productFaults = 0;
    const codes = new Map();
    for (const e of failures) {
        const kind = classifyFault(e.errorCode);
        if (kind === 'expected')
            expectedFaults++;
        else
            productFaults++;
        const code = e.errorCode || 'UNKNOWN';
        codes.set(code, (codes.get(code) || 0) + 1);
    }
    const topErrorCodes = [...codes.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([code, count]) => ({ code, count }));
    // AC19/AC21: per-project health plus observable counters, all derived from
    // stored event fields (no full-history load beyond the bounded window above).
    const byProject = new Map();
    const counters = {
        probeNoise: 0,
        testOriginated: 0,
        syncConflicts: 0,
        skippedRecords: 0,
        rebuildSkips: 0,
        dirtyTransitions: 0
    };
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
    for (const e of events) {
        const pid = e.projectId || 'unscoped';
        const slot = byProject.get(pid) || { eventCount: 0, failureCount: 0 };
        slot.eventCount++;
        if (!e.success)
            slot.failureCount++;
        byProject.set(pid, slot);
        const meta = (e.metadata || {});
        if (/probe|health_check/i.test(e.operation || ''))
            counters.probeNoise++;
        if (meta.origin === 'test')
            counters.testOriginated++;
        const isSync = e.category === 'sync_operation' || /^sync/.test(e.operation || '');
        if (isSync) {
            counters.syncConflicts += num(meta.pulledConflicts) + num(meta.pushedConflicts) + num(meta.conflicts);
            counters.skippedRecords += num(meta.pulledSkipped) + num(meta.pushedSkipped) + num(meta.skipped);
            if (meta.hybridDirtyBefore !== undefined || meta.vaultGitDirtyBefore !== undefined) {
                if (meta.hybridDirtyBefore !== meta.hybridDirtyAfter || meta.vaultGitDirtyBefore !== meta.vaultGitDirtyAfter) {
                    counters.dirtyTransitions++;
                }
            }
        }
        if (e.operation === 'view_rebuild')
            counters.rebuildSkips += num(meta.skipped) || (e.success ? 1 : 0);
        else
            counters.rebuildSkips += num(meta.rebuildSkipped);
    }
    const perProject = [...byProject.entries()]
        .map(([projectId, v]) => ({ projectId, eventCount: v.eventCount, failureCount: v.failureCount }))
        .sort((a, b) => b.eventCount - a.eventCount)
        .slice(0, 10);
    return {
        enabled: isTelemetryEnabled(vaultRoot),
        logFile: latestTelemetryFile(vaultRoot),
        eventCount: events.length,
        failureCount: failures.length,
        // Product failure rate excludes expected faults (e.g. HTTP_401 probe noise).
        // HTTP_401 remains in failureCount / topErrorCodes for queryability (us-87).
        failureRate: events.length > 0 ? productFaults / events.length : 0,
        productFaults,
        expectedFaults,
        p50Ms: percentile(durations, 50),
        p95Ms: percentile(durations, 95),
        p99Ms: percentile(durations, 99),
        topErrorCodes,
        perProject,
        counters
    };
}
// Global exit handler to drain pending telemetry
process.on('beforeExit', () => {
    try {
        flushTelemetrySync();
    }
    catch {
        // ignore
    }
});
//# sourceMappingURL=telemetry.js.map