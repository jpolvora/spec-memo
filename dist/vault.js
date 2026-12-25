import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveProjectIdentity } from './identity.js';
import { getPackageVersion } from './version.js';
import { logErrorReport } from './error-logger.js';
import { inspectVaultGitAuthor } from './vault-git-inspect.js';
import { writeVaultGitState } from './vault-git-state.js';
import { safeVaultGitError } from './vault-git-redact.js';
import { defaultAiConfig, parseAiConfig } from './ai/config.js';
const execFileAsync = promisify(execFile);
export const DEFAULT_VAULT_CONFIG = {
    get version() {
        return getPackageVersion();
    },
    defaultRemote: 'origin',
    enableTelemetry: true,
    telemetry: {
        maxFileSizeMb: 10,
        flushIntervalMs: 500,
        maxQueueSize: 50
    },
    ttl: {
        scratchDays: 7,
        reviewDays: 14
    },
    bootstrap: {
        maxBytes: 8192,
        maxTraps: 10
    },
    // Optional vault AI assistance (spec 0056). Default off: the vault works
    // fully offline. Operators opt in with enabled:true + CURSOR_API_KEY env.
    ai: {
        enabled: false,
        provider: 'cursor-sdk',
        model: 'composer-2.5',
        apiKeyEnv: 'CURSOR_API_KEY',
        timeoutMs: 30000,
        rankTopK: 20,
        maxConcurrent: 1,
        opsLogMaxBytes: 8192,
        opsLogMaxFileSizeMb: 10
    },
    ports: {
        sse: 3123,
        status: 3124,
        canvas: 3125
    }
};
export function resolveConfiguredPorts(vaultRoot, config) {
    const cfg = config || ensureVaultStructure(vaultRoot);
    const sse = cfg.ports?.sse ?? cfg.ports?.mcp ?? DEFAULT_VAULT_CONFIG.ports?.sse ?? 3123;
    const status = cfg.ports?.status ?? cfg.ports?.ui ?? DEFAULT_VAULT_CONFIG.ports?.status ?? 3124;
    const canvas = cfg.ports?.canvas ?? DEFAULT_VAULT_CONFIG.ports?.canvas ?? 3125;
    return { sse, status, canvas };
}
export function resolveVaultRoot(overridePath) {
    return getVaultRoot(overridePath);
}
export function getVaultProjects(vaultRoot = getVaultRoot()) {
    const projectsDir = path.join(vaultRoot, 'projects');
    if (!fs.existsSync(projectsDir))
        return [];
    const entries = fs.readdirSync(projectsDir, { withFileTypes: true });
    return entries
        .filter((e) => e.isDirectory())
        .map((e) => ({ id: e.name, name: e.name }));
}
export function initVault(options = {}) {
    const root = getVaultRoot(options.vaultRoot);
    ensureVaultStructure(root);
    if (options.projectId) {
        const projDir = path.join(root, 'projects', options.projectId);
        if (!fs.existsSync(projDir)) {
            fs.mkdirSync(projDir, { recursive: true });
        }
    }
    return { root };
}
export const RECORD_SUBDIRS = [
    'traps',
    'decisions',
    'specs',
    'plans',
    'logs',
    'reviews',
    'scratch',
    'prompts',
    'sessions'
];
const vaultLockDepth = new Map();
const vaultLockFds = new Map();
function waitMs(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function acquireVaultLockSync(vaultRoot) {
    const key = path.resolve(vaultRoot);
    const depth = vaultLockDepth.get(key) || 0;
    if (depth > 0) {
        vaultLockDepth.set(key, depth + 1);
        return;
    }
    if (!fs.existsSync(key)) {
        fs.mkdirSync(key, { recursive: true });
    }
    const lockPath = path.join(key, '.memo.lock');
    const deadline = Date.now() + 8000;
    let fd;
    while (fd === undefined) {
        try {
            fd = fs.openSync(lockPath, 'wx');
        }
        catch (err) {
            const code = err.code;
            if (code === 'EEXIST') {
                try {
                    const st = fs.statSync(lockPath);
                    if (Date.now() - st.mtimeMs > 10000) {
                        fs.unlinkSync(lockPath);
                        continue;
                    }
                }
                catch {
                    // lock disappeared or unreadable
                }
            }
            if (code !== 'EEXIST' || Date.now() >= deadline) {
                throw err;
            }
            waitMs(50);
        }
    }
    fs.writeSync(fd, String(process.pid));
    vaultLockFds.set(key, fd);
    vaultLockDepth.set(key, 1);
}
export function releaseVaultLockSync(vaultRoot) {
    const key = path.resolve(vaultRoot);
    const depth = (vaultLockDepth.get(key) || 1) - 1;
    if (depth > 0) {
        vaultLockDepth.set(key, depth);
        return;
    }
    vaultLockDepth.delete(key);
    const fd = vaultLockFds.get(key);
    vaultLockFds.delete(key);
    if (fd !== undefined) {
        try {
            fs.closeSync(fd);
        }
        catch {
            // ignore
        }
    }
    try {
        fs.unlinkSync(path.join(key, '.memo.lock'));
    }
    catch {
        // ignore
    }
}
/**
 * Non-blocking vault lock attempt for background workers (AC24).
 * Returns true when the lock is held (re-entrant in-process), false when
 * another process holds a fresh lock — the caller must skip and retry later
 * instead of stalling foreground traffic behind the 8s acquire deadline.
 */
export function tryAcquireVaultLockSync(vaultRoot) {
    const key = path.resolve(vaultRoot);
    const depth = vaultLockDepth.get(key) || 0;
    if (depth > 0) {
        vaultLockDepth.set(key, depth + 1);
        return true;
    }
    try {
        if (!fs.existsSync(key)) {
            fs.mkdirSync(key, { recursive: true });
        }
    }
    catch {
        return false;
    }
    const lockPath = path.join(key, '.memo.lock');
    let fd;
    try {
        fd = fs.openSync(lockPath, 'wx');
    }
    catch (err) {
        if (err.code !== 'EEXIST')
            return false;
        // Single stale-steal attempt mirroring acquireVaultLockSync; a fresh
        // foreign lock means busy — return false without waiting.
        try {
            const st = fs.statSync(lockPath);
            if (Date.now() - st.mtimeMs <= 10000)
                return false;
            fs.unlinkSync(lockPath);
        }
        catch {
            return false;
        }
        try {
            fd = fs.openSync(lockPath, 'wx');
        }
        catch {
            return false;
        }
    }
    try {
        fs.writeSync(fd, String(process.pid));
    }
    catch {
        try {
            fs.closeSync(fd);
        }
        catch {
            // ignore
        }
        return false;
    }
    vaultLockFds.set(key, fd);
    vaultLockDepth.set(key, 1);
    return true;
}
/**
 * Exclusive vault lock (re-entrant in-process; file lock across processes).
 */
export async function withVaultLock(vaultRoot, fn) {
    acquireVaultLockSync(vaultRoot);
    try {
        return await fn();
    }
    finally {
        releaseVaultLockSync(vaultRoot);
    }
}
export function withVaultLockSync(vaultRoot, fn) {
    acquireVaultLockSync(vaultRoot);
    try {
        return fn();
    }
    finally {
        releaseVaultLockSync(vaultRoot);
    }
}
function resolveVaultGitBranch(config, vaultRoot) {
    if (config.vaultGit?.branch && config.vaultGit.branch.trim().length > 0) {
        return config.vaultGit.branch.trim();
    }
    try {
        const current = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
            cwd: vaultRoot,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore']
        }).trim();
        if (current && current !== 'HEAD') {
            return current;
        }
    }
    catch {
        // uninitialized or detached
    }
    return 'master';
}
/**
 * Default vault location when no override, env, or bootstrap pointer is usable.
 */
export function getDefaultVaultRoot() {
    return path.join(os.homedir(), '.spec-memo');
}
/**
 * True when `target` exists as a writable directory, or can be created (writable ancestor).
 */
export function isUsableVaultRoot(target) {
    if (!target || target.trim().length === 0) {
        return false;
    }
    const resolved = path.resolve(target.trim());
    try {
        if (fs.existsSync(resolved)) {
            const st = fs.statSync(resolved);
            if (!st.isDirectory()) {
                return false;
            }
            fs.accessSync(resolved, fs.constants.R_OK | fs.constants.W_OK);
            return true;
        }
        let current = resolved;
        while (true) {
            const parent = path.dirname(current);
            if (parent === current) {
                try {
                    fs.accessSync(current, fs.constants.W_OK);
                    return true;
                }
                catch {
                    return false;
                }
            }
            if (fs.existsSync(parent)) {
                const st = fs.statSync(parent);
                if (!st.isDirectory()) {
                    return false;
                }
                fs.accessSync(parent, fs.constants.W_OK);
                return true;
            }
            current = parent;
        }
    }
    catch {
        return false;
    }
}
function firstUsableVaultRoot(candidates) {
    for (const candidate of candidates) {
        if (!candidate || candidate.trim().length === 0) {
            continue;
        }
        const resolved = path.resolve(candidate.trim());
        if (isUsableVaultRoot(resolved)) {
            return resolved;
        }
    }
    return undefined;
}
/**
 * Path to bootstrap config.json in the user home (may point at a non-home vault via vaultRoot).
 */
export function getBootstrapConfigPath() {
    return path.join(os.homedir(), '.spec-memo', 'config.json');
}
/**
 * Read vaultRoot pointer from bootstrap config without resolving getVaultRoot (avoids recursion).
 */
export function readBootstrapVaultRootPointer(bootstrapConfigPath = getBootstrapConfigPath()) {
    if (!fs.existsSync(bootstrapConfigPath)) {
        return undefined;
    }
    try {
        const parsed = JSON.parse(fs.readFileSync(bootstrapConfigPath, 'utf8'));
        const root = parsed.vaultRoot;
        if (typeof root === 'string' && root.trim().length > 0) {
            return path.resolve(root.trim());
        }
    }
    catch {
        // Ignore malformed bootstrap config; fall through to defaults.
    }
    return undefined;
}
/**
 * When cwd looks like a vault root (config.json + projects/), use it as an implicit vault root.
 */
export function probeVaultRootFromCwd(cwd = process.cwd()) {
    const configPath = path.join(cwd, 'config.json');
    const projectsDir = path.join(cwd, 'projects');
    if (fs.existsSync(configPath) && fs.existsSync(projectsDir)) {
        return path.resolve(cwd);
    }
    return undefined;
}
/**
 * Persist default vault root in bootstrap ~/.spec-memo/config.json.
 */
export function writeBootstrapVaultRoot(vaultRoot, bootstrapConfigPath = getBootstrapConfigPath()) {
    const resolved = path.resolve(vaultRoot);
    const bootstrapDir = path.dirname(bootstrapConfigPath);
    if (!fs.existsSync(bootstrapDir)) {
        fs.mkdirSync(bootstrapDir, { recursive: true });
    }
    let existing = {};
    if (fs.existsSync(bootstrapConfigPath)) {
        try {
            existing = JSON.parse(fs.readFileSync(bootstrapConfigPath, 'utf8'));
        }
        catch {
            existing = {};
        }
    }
    existing.vaultRoot = resolved;
    fs.writeFileSync(bootstrapConfigPath, JSON.stringify(existing, null, 2), 'utf8');
    return bootstrapConfigPath;
}
/**
 * Resolves the root directory of the spec-memo vault.
 * Priority: override argument > SPEC_MEMO_ROOT env > bootstrap config vaultRoot >
 *           cwd vault probe > ~/.spec-memo
 * Unusable candidates (missing permissions, not a directory, not creatable) are skipped.
 * Always returns a path; last resort is getDefaultVaultRoot() even if currently inaccessible.
 */
export function getVaultRoot(overridePath) {
    const resolved = firstUsableVaultRoot([
        overridePath,
        process.env.SPEC_MEMO_ROOT,
        readBootstrapVaultRootPointer(),
        probeVaultRootFromCwd()
    ]);
    return resolved ?? getDefaultVaultRoot();
}
function mergeParsedVaultConfig(parsed) {
    const rawPorts = parsed.ports && typeof parsed.ports === 'object' ? parsed.ports : {};
    const parsedSse = rawPorts.sse ?? rawPorts.mcp;
    const parsedStatus = rawPorts.status ?? rawPorts.ui;
    const parsedCanvas = rawPorts.canvas;
    // Dedicated `ai` section (spec 0056, AC27/AC32): invalid values fall back
    // to defaults here; readVaultConfig reports the parse error separately
    // so unknown providers still fail closed at startup (AC4).
    let parsedAi;
    if (parsed.ai !== undefined) {
        try {
            parsedAi = parseAiConfig(parsed.ai) || undefined;
        }
        catch {
            parsedAi = undefined;
        }
        if (parsedAi === undefined) {
            parsedAi = { ...defaultAiConfig() };
        }
    }
    return {
        ...DEFAULT_VAULT_CONFIG,
        ...parsed,
        enableTelemetry: parsed.enableTelemetry !== undefined ? Boolean(parsed.enableTelemetry) : DEFAULT_VAULT_CONFIG.enableTelemetry,
        telemetry: { ...DEFAULT_VAULT_CONFIG.telemetry, ...(parsed.telemetry || {}) },
        ttl: { ...DEFAULT_VAULT_CONFIG.ttl, ...(parsed.ttl || {}) },
        bootstrap: { ...DEFAULT_VAULT_CONFIG.bootstrap, ...(parsed.bootstrap || {}) },
        projects: parsed.projects && typeof parsed.projects === 'object' && !Array.isArray(parsed.projects)
            ? { ...parsed.projects }
            : DEFAULT_VAULT_CONFIG.projects,
        wiki: parsed.wiki && typeof parsed.wiki === 'object' && !Array.isArray(parsed.wiki)
            ? { ...parsed.wiki }
            : DEFAULT_VAULT_CONFIG.wiki,
        ai: parsedAi ? { ...parsedAi } : { ...defaultAiConfig() },
        ports: {
            sse: parsedSse ?? DEFAULT_VAULT_CONFIG.ports?.sse ?? 3123,
            status: parsedStatus ?? DEFAULT_VAULT_CONFIG.ports?.status ?? 3124,
            canvas: parsedCanvas ?? DEFAULT_VAULT_CONFIG.ports?.canvas ?? 3125,
            ...(rawPorts.mcp !== undefined ? { mcp: rawPorts.mcp } : {}),
            ...(rawPorts.ui !== undefined ? { ui: rawPorts.ui } : {})
        }
    };
}
function validateParsedVaultConfig(parsed) {
    if (parsed.mode !== undefined) {
        const modes = ['local', 'hybrid', 'remote'];
        if (typeof parsed.mode !== 'string' || !modes.includes(parsed.mode)) {
            return `Invalid config.json: mode must be local|hybrid|remote (got ${JSON.stringify(parsed.mode)})`;
        }
    }
    if (parsed.ports !== undefined) {
        if (typeof parsed.ports !== 'object' || parsed.ports === null || Array.isArray(parsed.ports)) {
            return 'Invalid config.json: ports must be an object';
        }
        for (const [key, value] of Object.entries(parsed.ports)) {
            if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
                return `Invalid config.json: ports.${key} must be a positive integer`;
            }
        }
    }
    if (parsed.vaultRoot !== undefined) {
        if (typeof parsed.vaultRoot !== 'string' || parsed.vaultRoot.trim().length === 0) {
            return 'Invalid config.json: vaultRoot must be a non-empty string path';
        }
    }
    if (parsed.ai !== undefined) {
        try {
            parseAiConfig(parsed.ai);
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return msg;
        }
    }
    return null;
}
/**
 * Read-only vault config loader. Never creates directories or writes files.
 */
export function readVaultConfig(vaultRoot = getVaultRoot()) {
    const root = path.resolve(vaultRoot);
    const configPath = path.join(root, 'config.json');
    const issues = [];
    let configValid = true;
    // Clone: DEFAULT_VAULT_CONFIG.ai is a shared template, never hand it out.
    let config = { ...DEFAULT_VAULT_CONFIG, ai: { ...defaultAiConfig() } };
    if (fs.existsSync(configPath)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
            const typeError = validateParsedVaultConfig(parsed);
            if (typeError) {
                configValid = false;
                issues.push(typeError);
            }
            else {
                config = mergeParsedVaultConfig(parsed);
            }
        }
        catch (err) {
            configValid = false;
            issues.push(`Malformed config.json: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    return { config, configValid, issues };
}
/**
 * Initializes the global vault structure (~/.spec-memo/) and returns active config.
 */
export function ensureVaultStructure(vaultRoot = getVaultRoot()) {
    const root = path.resolve(vaultRoot);
    const projectsDir = path.join(root, 'projects');
    const configPath = path.join(root, 'config.json');
    if (!fs.existsSync(root)) {
        fs.mkdirSync(root, { recursive: true });
    }
    if (!fs.existsSync(projectsDir)) {
        fs.mkdirSync(projectsDir, { recursive: true });
    }
    let config = { ...DEFAULT_VAULT_CONFIG, ai: { ...defaultAiConfig() } };
    if (fs.existsSync(configPath)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
            config = mergeParsedVaultConfig(parsed);
        }
        catch {
            // If config corrupted, keep defaults
        }
    }
    else {
        fs.writeFileSync(configPath, JSON.stringify(DEFAULT_VAULT_CONFIG, null, 2), 'utf8');
    }
    const telemetryDir = path.join(root, 'telemetry');
    if (!fs.existsSync(telemetryDir)) {
        fs.mkdirSync(telemetryDir, { recursive: true });
    }
    return config;
}
/**
 * Atomic JSON write for vault config (tmp + fsync + rename).
 * Falls back to direct write+fsync when tmp rename is unavailable.
 */
export function writeVaultConfigAtomic(vaultRoot, config) {
    const root = path.resolve(vaultRoot);
    if (!fs.existsSync(root)) {
        fs.mkdirSync(root, { recursive: true });
    }
    const configPath = path.join(root, 'config.json');
    const payload = JSON.stringify(config, null, 2);
    const tmpPath = `${configPath}.tmp.${process.pid}.${Date.now()}`;
    try {
        fs.writeFileSync(tmpPath, payload, 'utf8');
        try {
            const fd = fs.openSync(tmpPath, 'r');
            try {
                fs.fsyncSync(fd);
            }
            finally {
                fs.closeSync(fd);
            }
        }
        catch {
            // fsync best-effort (Windows / virtual FS)
        }
        fs.renameSync(tmpPath, configPath);
    }
    catch {
        // Fallback: direct write + fsync equivalent.
        try {
            fs.unlinkSync(tmpPath);
        }
        catch {
            // ignore
        }
        fs.writeFileSync(configPath, payload, 'utf8');
        try {
            const fd = fs.openSync(configPath, 'r');
            try {
                fs.fsyncSync(fd);
            }
            finally {
                fs.closeSync(fd);
            }
        }
        catch {
            // ignore
        }
    }
}
/**
 * Scoped `config.ai` merge under the vault lock (spec 0058, AC25).
 * Preserves all other top-level sections (ttl, vaultGit, embeddings,
 * bootstrap, wiki, ports, ...) and unknown future `ai` fields such as
 * `opsLogEnabled`. Returns the merged in-memory config (no restart needed).
 */
export async function updateVaultAiConfig(vaultRoot, patch) {
    const root = path.resolve(vaultRoot);
    return withVaultLock(root, () => {
        const configPath = path.join(root, 'config.json');
        let raw = {};
        if (fs.existsSync(configPath)) {
            try {
                raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
            }
            catch {
                raw = {};
            }
        }
        const existingAi = raw.ai && typeof raw.ai === 'object' && !Array.isArray(raw.ai)
            ? { ...raw.ai }
            : {};
        const nextAi = { ...existingAi };
        if (patch.enabled !== undefined)
            nextAi.enabled = patch.enabled;
        if (patch.provider !== undefined)
            nextAi.provider = patch.provider;
        if (patch.model !== undefined)
            nextAi.model = patch.model;
        if (patch.timeoutMs !== undefined)
            nextAi.timeoutMs = patch.timeoutMs;
        raw.ai = nextAi;
        // Validate the merged ai section before persisting.
        const parsedAi = parseAiConfig(nextAi);
        if (!parsedAi) {
            throw new Error('Invalid config.json: ai section is invalid (empty merge)');
        }
        const merged = mergeParsedVaultConfig(raw);
        writeVaultConfigAtomic(root, merged);
        return merged;
    });
}
/**
 * Scaffolds project-specific directories inside the vault and updates project.json.
 */
export function ensureProjectVault(identity, vaultRoot = getVaultRoot()) {
    ensureVaultStructure(vaultRoot);
    const projectDir = identity.vaultProjectPath;
    if (!fs.existsSync(projectDir)) {
        fs.mkdirSync(projectDir, { recursive: true });
    }
    // Create record subdirectories
    for (const subdir of RECORD_SUBDIRS) {
        const dirPath = path.join(projectDir, subdir);
        if (!fs.existsSync(dirPath)) {
            fs.mkdirSync(dirPath, { recursive: true });
        }
    }
    const projectJsonPath = path.join(projectDir, 'project.json');
    const now = new Date().toISOString();
    let metadata;
    const normalizedCurrentRoot = path.resolve(identity.rootPath);
    if (fs.existsSync(projectJsonPath)) {
        try {
            const existing = JSON.parse(fs.readFileSync(projectJsonPath, 'utf8'));
            const existingRoots = Array.isArray(existing.knownRoots)
                ? existing.knownRoots
                : existing.lastSeenRoot
                    ? [existing.lastSeenRoot]
                    : [];
            const knownRoots = Array.from(new Set([...existingRoots, normalizedCurrentRoot]));
            metadata = {
                projectId: identity.projectId,
                gitRemote: identity.normalizedRemote || existing.gitRemote || null,
                displayName: existing.displayName || path.basename(identity.rootPath),
                lastSeenRoot: normalizedCurrentRoot,
                knownRoots,
                createdAt: existing.createdAt || now,
                updatedAt: now
            };
        }
        catch {
            metadata = {
                projectId: identity.projectId,
                gitRemote: identity.normalizedRemote,
                displayName: path.basename(identity.rootPath),
                lastSeenRoot: normalizedCurrentRoot,
                knownRoots: [normalizedCurrentRoot],
                createdAt: now,
                updatedAt: now
            };
        }
    }
    else {
        metadata = {
            projectId: identity.projectId,
            gitRemote: identity.normalizedRemote,
            displayName: path.basename(identity.rootPath),
            lastSeenRoot: normalizedCurrentRoot,
            knownRoots: [normalizedCurrentRoot],
            createdAt: now,
            updatedAt: now
        };
    }
    fs.writeFileSync(projectJsonPath, JSON.stringify(metadata, null, 2), 'utf8');
    return metadata;
}
/**
 * Get project metadata if already initialized in vault, or null.
 */
export function getProjectMetadata(projectId, vaultRoot = getVaultRoot()) {
    const projectJsonPath = path.join(vaultRoot, 'projects', projectId, 'project.json');
    if (!fs.existsSync(projectJsonPath)) {
        return null;
    }
    try {
        return JSON.parse(fs.readFileSync(projectJsonPath, 'utf8'));
    }
    catch {
        return null;
    }
}
/**
 * Resolves the relocatable consumer hub storage directory.
 * Priority: memoRootOverride > $SPEC_MEMO_ROOT/projects/<projectId>
 */
export function resolveHubPath(cwd, memoRootOverride, vaultRoot = getVaultRoot()) {
    if (memoRootOverride && memoRootOverride.trim().length > 0) {
        return path.resolve(memoRootOverride);
    }
    const identity = resolveProjectIdentity(cwd, { vaultRoot });
    ensureProjectVault(identity, vaultRoot);
    return identity.vaultProjectPath;
}
export const REQUIRED_VAULT_GITIGNORE = [
    'memo.sqlite',
    'memo.sqlite-wal',
    'memo.sqlite-shm',
    '.sync/',
    'error.logs',
    'telemetry/',
    'ai-ops/',
    'backups/'
];
/**
 * Stable machine-readable error code for a vault-git channel failure (AC11/AC13).
 * Names the failing phase plus known failure classes (identity, lock, timeout,
 * rebase conflict); falls back to phase-scoped codes.
 */
export function vaultGitErrorCode(phase, message) {
    const m = String(phase + ' ' + (message || '')).toLowerCase();
    if (/author identity unknown|user\.email|identity/.test(m) && /identity|author|user\.email/.test(m))
        return 'GIT_IDENTITY_MISSING';
    if (/timeout|timed out|etimedout|econnaborted/.test(m))
        return 'GIT_TIMEOUT';
    if (/eperm|ebusy|lock|locked|access denied/.test(m))
        return 'FILE_LOCK';
    if (/conflict|rebase|stash/.test(m))
        return 'REBASE_CONFLICT';
    if (phase === 'pull')
        return 'PULL_FAILED';
    if (phase === 'push')
        return 'PUSH_FAILED';
    if (phase === 'commit')
        return 'COMMIT_FAILED';
    if (phase === 'status')
        return 'STATUS_FAILED';
    return 'VAULT_GIT_FAILED';
}
export function getGitTimeoutMs() {
    const envVal = Number(process.env.SPEC_MEMO_SYNC_TIMEOUT_MS);
    return envVal > 0 ? envVal : 30000;
}
/** AC24: graceful shutdown flush cap (default 8000 ms, override SPEC_MEMO_SYNC_TIMEOUT_MS). */
export function getShutdownFlushMs() {
    const envVal = Number(process.env.SPEC_MEMO_SYNC_TIMEOUT_MS);
    return envVal > 0 ? envVal : 8000;
}
export function resolveVaultGitAtomic(config) {
    const vg = config.vaultGit;
    if (!vg || vg.enabled !== true)
        return false;
    if (typeof vg.atomic === 'boolean')
        return vg.atomic;
    if (typeof vg.autoCommit === 'boolean')
        return vg.autoCommit;
    return false;
}
export function redactVaultGitRemoteUrl(url) {
    if (!url)
        return undefined;
    return url.replace(/\/\/([^/@:\s]+):([^@/]+)@/g, '//***:***@');
}
function readVaultConfigLoose(vaultRoot) {
    const configPath = path.join(vaultRoot, 'config.json');
    if (!fs.existsSync(configPath))
        return null;
    try {
        return JSON.parse(fs.readFileSync(configPath, 'utf8'));
    }
    catch {
        return null;
    }
}
function gitExec(vaultRoot, args, phase) {
    const timeout = getGitTimeoutMs();
    try {
        const stdout = execFileSync('git', args, {
            cwd: vaultRoot,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout
        });
        return { ok: true, stdout: stdout || '' };
    }
    catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const config = readVaultConfigLoose(vaultRoot);
        logErrorReport({
            subsystem: 'vault-git',
            mode: config?.mode,
            error: err,
            context: { phase, gitArgs: args.slice(0, 4) }
        }, { vaultRoot });
        return { ok: false, stdout: '', error: msg };
    }
}
async function gitExecAsync(vaultRoot, args, phase) {
    const timeout = getGitTimeoutMs();
    try {
        const { stdout } = await execFileAsync('git', args, {
            cwd: vaultRoot,
            encoding: 'utf8',
            timeout,
            windowsHide: true,
            killSignal: 'SIGKILL'
        });
        return { ok: true, stdout: stdout || '' };
    }
    catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const config = readVaultConfigLoose(vaultRoot);
        logErrorReport({
            subsystem: 'vault-git',
            mode: config?.mode,
            error: err,
            context: { phase, gitArgs: args.slice(0, 4) }
        }, { vaultRoot });
        return { ok: false, stdout: '', error: msg };
    }
}
function ensureVaultGitignore(vaultRoot) {
    const gitignorePath = path.join(vaultRoot, '.gitignore');
    let existing = '';
    if (fs.existsSync(gitignorePath)) {
        existing = fs.readFileSync(gitignorePath, 'utf8');
    }
    const lines = existing.split(/\r?\n/);
    const have = new Set(lines.map((l) => l.trim()).filter(Boolean));
    const missing = REQUIRED_VAULT_GITIGNORE.filter((entry) => !have.has(entry));
    if (missing.length === 0 && existing.length > 0)
        return;
    const prefix = existing.endsWith('\n') || existing.length === 0 ? existing : `${existing}\n`;
    fs.writeFileSync(gitignorePath, `${prefix}${missing.join('\n')}\n`, 'utf8');
}
/**
 * AC1: Initializes git repository in vault if vaultGit.enabled is true.
 */
export function initVaultGit(vaultRoot = getVaultRoot()) {
    const config = readVaultConfigLoose(vaultRoot);
    if (!config)
        return false;
    try {
        if (!config.vaultGit?.enabled)
            return false;
        if (config.mode === 'remote')
            return false;
        const gitDir = path.join(vaultRoot, '.git');
        if (!fs.existsSync(gitDir)) {
            const init = gitExec(vaultRoot, ['init'], 'init');
            if (!init.ok)
                return false;
        }
        ensureVaultGitignore(vaultRoot);
        if (config.vaultGit.remoteUrl) {
            const remotes = gitExec(vaultRoot, ['remote'], 'init');
            const originExists = remotes.ok && remotes.stdout.split(/\r?\n/).some((r) => r.trim() === 'origin');
            if (originExists) {
                gitExec(vaultRoot, ['remote', 'set-url', 'origin', config.vaultGit.remoteUrl], 'init');
            }
            else {
                gitExec(vaultRoot, ['remote', 'add', 'origin', config.vaultGit.remoteUrl], 'init');
            }
        }
        return true;
    }
    catch (err) {
        logErrorReport({
            subsystem: 'vault-git',
            mode: config.mode,
            error: err,
            context: { phase: 'init' }
        }, { vaultRoot });
        return false;
    }
}
async function initVaultGitAsync(vaultRoot) {
    const config = readVaultConfigLoose(vaultRoot);
    if (!config)
        return false;
    try {
        if (!config.vaultGit?.enabled)
            return false;
        if (config.mode === 'remote')
            return false;
        const gitDir = path.join(vaultRoot, '.git');
        if (!fs.existsSync(gitDir)) {
            const init = await gitExecAsync(vaultRoot, ['init'], 'init');
            if (!init.ok)
                return false;
        }
        ensureVaultGitignore(vaultRoot);
        if (config.vaultGit.remoteUrl) {
            const remotes = await gitExecAsync(vaultRoot, ['remote'], 'init');
            const originExists = remotes.ok && remotes.stdout.split(/\r?\n/).some((r) => r.trim() === 'origin');
            if (originExists) {
                await gitExecAsync(vaultRoot, ['remote', 'set-url', 'origin', config.vaultGit.remoteUrl], 'init');
            }
            else {
                await gitExecAsync(vaultRoot, ['remote', 'add', 'origin', config.vaultGit.remoteUrl], 'init');
            }
        }
        return true;
    }
    catch (err) {
        logErrorReport({
            subsystem: 'vault-git',
            mode: config.mode,
            error: err,
            context: { phase: 'init' }
        }, { vaultRoot });
        return false;
    }
}
/**
 * Paths to `git add` for a vault auto-commit. Never `.` — that sweeps unrelated dirty files.
 */
function resolveVaultCommitAddPaths(vaultRoot, paths) {
    const raw = paths.length > 0 ? paths : ['projects', 'config.json'];
    const normalized = [];
    for (const p of raw) {
        const rel = path.isAbsolute(p) ? path.relative(vaultRoot, p) : p;
        const posix = rel.replace(/\\/g, '/');
        if (!posix || posix === '.' || posix.startsWith('../') || posix === '..')
            continue;
        if (!normalized.includes(posix))
            normalized.push(posix);
    }
    if (fs.existsSync(path.join(vaultRoot, '.gitignore')) && !normalized.includes('.gitignore')) {
        normalized.push('.gitignore');
    }
    return normalized;
}
/**
 * AC2: Auto-commits record mutations when vaultGit is enabled and atomic (or force).
 * Stages only `paths` (or projects + config.json), never the entire vault tree.
 */
export function commitVaultChange(message, vaultRoot = getVaultRoot(), paths = [], options = {}) {
    const config = readVaultConfigLoose(vaultRoot);
    if (!config)
        return false;
    try {
        acquireVaultLockSync(vaultRoot);
        try {
            if (!config.vaultGit?.enabled)
                return false;
            if (config.mode === 'remote')
                return false;
            if (!options.force && !resolveVaultGitAtomic(config))
                return false;
            initVaultGit(vaultRoot);
            const author = inspectVaultGitAuthor(vaultRoot);
            if (!author.configured) {
                const identityErr = 'Author identity unknown: set git user.email (and user.name) for the vault repository';
                writeVaultGitState(vaultRoot, { dirty: true, lastError: identityErr });
                return false;
            }
            const toAdd = resolveVaultCommitAddPaths(vaultRoot, paths);
            if (toAdd.length === 0)
                return false;
            const addRes = gitExec(vaultRoot, ['add', '-A', '--', ...toAdd], 'commit');
            if (!addRes.ok) {
                writeVaultGitState(vaultRoot, { dirty: true, lastError: addRes.error || 'git add failed' });
                return false;
            }
            const commitRes = gitExec(vaultRoot, ['commit', '-m', message], 'commit');
            if (!commitRes.ok) {
                writeVaultGitState(vaultRoot, { dirty: true, lastError: commitRes.error || 'git commit failed' });
                return false;
            }
            return true;
        }
        finally {
            releaseVaultLockSync(vaultRoot);
        }
    }
    catch (err) {
        logErrorReport({
            subsystem: 'vault-git',
            mode: config.mode,
            error: err,
            context: { phase: 'commit' }
        }, { vaultRoot });
        try {
            writeVaultGitState(vaultRoot, {
                dirty: true,
                lastError: err instanceof Error ? err.message : String(err)
            });
        }
        catch {
            // state write must never throw into callers
        }
        return false;
    }
    finally {
        if (!options.skipRemote && resolveVaultGitAtomic(config) && config.vaultGit?.remoteUrl) {
            scheduleVaultGitRemoteSync(vaultRoot);
        }
    }
}
const gitRemoteInFlight = new Map();
const gitRemotePending = new Set();
export function scheduleVaultGitRemoteSync(vaultRoot) {
    const key = path.resolve(vaultRoot);
    if (gitRemoteInFlight.has(key)) {
        gitRemotePending.add(key);
        return;
    }
    const job = syncVaultRemote(vaultRoot)
        .catch(() => undefined)
        .finally(() => {
        gitRemoteInFlight.delete(key);
        if (gitRemotePending.delete(key)) {
            scheduleVaultGitRemoteSync(vaultRoot);
        }
    });
    gitRemoteInFlight.set(key, job);
}
export async function flushScheduledVaultGit() {
    while (gitRemoteInFlight.size > 0) {
        await Promise.all([...gitRemoteInFlight.values()]);
    }
}
function vaultGitPorcelain(vaultRoot) {
    const res = gitExec(vaultRoot, ['status', '--porcelain', '--untracked-files=normal', '--', 'projects', 'config.json', '.gitignore'], 'flush');
    if (!res.ok) {
        return { ok: false, error: res.error || 'git status failed' };
    }
    return { ok: true, porcelain: (res.stdout || '').trim() };
}
async function vaultGitPorcelainAsync(vaultRoot) {
    const res = await gitExecAsync(vaultRoot, ['status', '--porcelain', '--untracked-files=normal', '--', 'projects', 'config.json', '.gitignore'], 'flush');
    if (!res.ok) {
        return { ok: false, error: res.error || 'git status failed' };
    }
    return { ok: true, porcelain: (res.stdout || '').trim() };
}
async function syncVaultRemote(vaultRoot) {
    await flushVaultGit(vaultRoot, { dryRun: false, trigger: 'remote-follow' });
}
/**
 * Parse `git stash list` output into refs of autostash entries (newest first).
 * Only lines whose message mentions autostash qualify — user stashes are
 * never selected, so recovery pops cannot restore the wrong entry (#58).
 */
export function parseAutostashRefs(stashListStdout) {
    const refs = [];
    for (const line of stashListStdout.split('\n')) {
        const match = line.match(/^(stash@\{\d+\}):/);
        if (match && line.toLowerCase().includes('autostash')) {
            refs.push(match[1]);
        }
    }
    return refs;
}
async function withVaultGitRemoteExclusive(vaultRoot, trigger, fn) {
    if (trigger === 'remote-follow') {
        return fn();
    }
    const key = path.resolve(vaultRoot);
    await flushScheduledVaultGit();
    while (gitRemoteInFlight.has(key)) {
        await gitRemoteInFlight.get(key);
    }
    const job = fn();
    const tracked = job.then(() => undefined, () => undefined);
    gitRemoteInFlight.set(key, tracked);
    try {
        return await job;
    }
    finally {
        gitRemoteInFlight.delete(key);
        if (gitRemotePending.delete(key)) {
            scheduleVaultGitRemoteSync(vaultRoot);
        }
    }
}
/**
 * Commit dirty vault-git paths (force) then pull/push without holding the vault lock during network.
 */
export async function flushVaultGit(vaultRoot = getVaultRoot(), options = {}) {
    const config = readVaultConfigLoose(vaultRoot);
    if (!config) {
        return {
            ok: false,
            committed: false,
            pulled: false,
            pushed: false,
            message: 'Vault config.json not found.',
            error: 'Vault config.json not found.',
            errorCode: 'CONFIG_MISSING',
            cursorImpact: { advanced: [], preserved: [] }
        };
    }
    const started = performance.now();
    const phases = {};
    const mark = (phase, from) => {
        phases[phase] = Math.max(0, Math.round((performance.now() - from) * 10) / 10);
    };
    const scopeLabel = (() => {
        try {
            const b = resolveVaultGitBranch(config, vaultRoot);
            return typeof b === 'string' && b ? b : 'vault-tree';
        }
        catch {
            return 'vault-tree';
        }
    })();
    if (!config.vaultGit?.enabled || config.mode === 'remote') {
        return {
            ok: true,
            committed: false,
            pulled: false,
            pushed: false,
            skipped: true,
            message: 'Vault git sync is disabled in config.json.',
            durationMs: Math.max(0, Math.round((performance.now() - started) * 10) / 10),
            lastPhase: 'skip',
            phases,
            cursorImpact: { advanced: [], preserved: [] }
        };
    }
    try {
        const tInit = performance.now();
        await initVaultGitAsync(vaultRoot);
        mark('init', tInit);
        const author = inspectVaultGitAuthor(vaultRoot);
        if (!author.configured) {
            const identityErr = 'Author identity unknown: set git user.email (and user.name) for the vault repository';
            writeVaultGitState(vaultRoot, { dirty: true, lastError: identityErr });
            return {
                ok: false,
                committed: false,
                pulled: false,
                pushed: false,
                message: `Sync failed: ${identityErr}`,
                error: identityErr,
                errorCode: vaultGitErrorCode('identity', identityErr),
                durationMs: Math.max(0, Math.round((performance.now() - started) * 10) / 10),
                lastPhase: 'identity',
                phases,
                cursorImpact: { advanced: [], preserved: [scopeLabel] }
            };
        }
        const tStatus = performance.now();
        const statusRes = await vaultGitPorcelainAsync(vaultRoot);
        mark('status', tStatus);
        if (!statusRes.ok) {
            const err = safeVaultGitError(statusRes.error);
            writeVaultGitState(vaultRoot, { dirty: true, lastError: statusRes.error });
            return {
                ok: false,
                committed: false,
                pulled: false,
                pushed: false,
                message: `Sync failed: ${err}`,
                error: err,
                errorCode: vaultGitErrorCode('status', err),
                durationMs: Math.max(0, Math.round((performance.now() - started) * 10) / 10),
                lastPhase: 'status',
                phases,
                cursorImpact: { advanced: [], preserved: [scopeLabel] }
            };
        }
        const porcelain = statusRes.porcelain;
        const wouldCommit = porcelain
            ? porcelain
                .split('\n')
                .map((l) => l.slice(3).trim())
                .filter(Boolean)
            : [];
        if (options.dryRun) {
            return {
                ok: true,
                committed: false,
                pulled: false,
                pushed: false,
                wouldCommit,
                message: `Dry-run: ${wouldCommit.length} path(s) would commit`,
                durationMs: Math.max(0, Math.round((performance.now() - started) * 10) / 10),
                lastPhase: 'dry-run',
                phases,
                dirtyTransition: { before: wouldCommit.length > 0, after: wouldCommit.length > 0 },
                cursorImpact: { advanced: [], preserved: wouldCommit.length > 0 ? [scopeLabel] : [] }
            };
        }
        let committed = false;
        if (porcelain.length > 0) {
            const trigger = options.trigger || 'sync';
            const iso = new Date().toISOString();
            const sessionBit = options.sessionId ? ` session ${options.sessionId}` : '';
            const message = trigger === 'session_end' || trigger === 'shutdown' || trigger === 'sync' || trigger === 'remote-follow'
                ? `vault-git flush ${iso}${sessionBit}`
                : `vault-git flush ${iso}${sessionBit}`;
            const tCommit = performance.now();
            committed = commitVaultChange(message, vaultRoot, [], { force: true, skipRemote: true });
            mark('commit', tCommit);
            if (!committed) {
                const localErr = 'Local vault-git commit failed';
                writeVaultGitState(vaultRoot, { dirty: true, lastError: localErr });
                return {
                    ok: false,
                    committed: false,
                    pulled: false,
                    pushed: false,
                    message: `Sync failed: ${localErr}`,
                    error: localErr,
                    errorCode: vaultGitErrorCode('commit', localErr),
                    durationMs: Math.max(0, Math.round((performance.now() - started) * 10) / 10),
                    lastPhase: 'commit',
                    phases,
                    dirtyTransition: { before: true, after: true },
                    cursorImpact: { advanced: [], preserved: [scopeLabel] }
                };
            }
        }
        let pulled = false;
        let pushed = false;
        let remoteError;
        if (config.vaultGit.remoteUrl) {
            await withVaultGitRemoteExclusive(vaultRoot, options.trigger, async () => {
                const branch = resolveVaultGitBranch(config, vaultRoot);
                const tPull = performance.now();
                const pullRes = await gitExecAsync(vaultRoot, ['pull', '--rebase', '--autostash', 'origin', branch], 'pull');
                mark('pull', tPull);
                pulled = pullRes.ok;
                if (!pullRes.ok) {
                    remoteError = pullRes.error;
                    try {
                        await gitExecAsync(vaultRoot, ['rebase', '--abort'], 'pull');
                        for (let i = 0; i < 10; i++) {
                            const stashList = await gitExecAsync(vaultRoot, ['stash', 'list'], 'pull');
                            const refs = stashList.ok ? parseAutostashRefs(stashList.stdout) : [];
                            if (refs.length === 0)
                                break;
                            const popRes = await gitExecAsync(vaultRoot, ['stash', 'pop', refs[0]], 'pull');
                            if (!popRes.ok) {
                                logErrorReport({
                                    subsystem: 'vault-git',
                                    mode: config.mode,
                                    error: `autostash pop failed for ${refs[0]}: ${popRes.error || 'unknown'}`,
                                    context: { phase: 'flush', branch }
                                }, { vaultRoot });
                                break;
                            }
                        }
                    }
                    catch {
                        // Best-effort recovery must never mask the original pull error.
                    }
                }
                else {
                    const tPush = performance.now();
                    const pushRes = await gitExecAsync(vaultRoot, ['push', '-u', 'origin', branch], 'push');
                    mark('push', tPush);
                    pushed = pushRes.ok;
                    if (!pushRes.ok)
                        remoteError = pushRes.error;
                }
            });
        }
        const hasRemote = Boolean(config.vaultGit.remoteUrl);
        const localOk = !hasRemote ? porcelain.length === 0 || committed : true;
        const channelOk = hasRemote ? pulled && pushed && !remoteError : localOk;
        const liveAfter = await vaultGitPorcelainAsync(vaultRoot);
        const stillDirty = Boolean(remoteError) ||
            (hasRemote && committed && !pushed) ||
            (liveAfter.ok && liveAfter.porcelain.trim().length > 0);
        writeVaultGitState(vaultRoot, {
            dirty: stillDirty,
            lastError: remoteError || (stillDirty && !channelOk ? 'vault-git tree still dirty after flush' : null),
            lastSyncAt: new Date().toISOString()
        });
        return {
            ok: channelOk && !stillDirty,
            committed,
            pulled,
            pushed,
            message: `Sync complete (pulled: ${pulled}, pushed: ${pushed})`,
            error: safeVaultGitError(remoteError),
            errorCode: remoteError ? vaultGitErrorCode(pulled ? 'push' : 'pull', remoteError) : undefined,
            durationMs: Math.max(0, Math.round((performance.now() - started) * 10) / 10),
            lastPhase: remoteError ? (pulled ? 'push' : 'pull') : 'flush',
            phases,
            dirtyTransition: { before: porcelain.length > 0, after: stillDirty },
            cursorImpact: {
                advanced: !stillDirty && (pushed || (committed && !hasRemote)) ? [scopeLabel] : [],
                preserved: stillDirty ? [scopeLabel] : []
            }
        };
    }
    catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logErrorReport({
            subsystem: 'vault-git',
            mode: config.mode,
            error: err,
            context: { phase: 'flush' }
        }, { vaultRoot });
        try {
            writeVaultGitState(vaultRoot, { dirty: true, lastError: msg });
        }
        catch {
            // ignore
        }
        const safeMsg = safeVaultGitError(msg);
        return {
            ok: false, committed: false, pulled: false, pushed: false,
            message: `Sync failed: ${safeMsg}`, error: safeMsg,
            errorCode: vaultGitErrorCode('flush', safeMsg),
            durationMs: Math.max(0, Math.round((performance.now() - started) * 10) / 10),
            lastPhase: 'flush',
            phases,
            cursorImpact: { advanced: [], preserved: ['vault-tree'] }
        };
    }
}
/**
 * AC3: Sync local vault with private git remote (pull/push).
 */
export async function syncVault(vaultRoot = getVaultRoot()) {
    return flushVaultGit(vaultRoot, { trigger: 'sync' });
}
//# sourceMappingURL=vault.js.map