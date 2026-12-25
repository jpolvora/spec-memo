import * as fs from 'node:fs';
import * as path from 'node:path';
import { commitVaultChange, ensureProjectVault, ensureVaultStructure, getProjectMetadata, getVaultRoot, initVault, readVaultConfig, withVaultLock } from './vault.js';
import { findMatchingNonTrapRecord, findMatchingTrap, getSubdirForKind, listProjectRecords, normalizeTitleForMerge, slugKeyForRecord } from './store.js';
import { indexRecord, openIndex, rebuildIndex } from './indexer.js';
import { rebuildCompiledViews } from './compiler.js';
import { migrateProjectSyncState } from './hybrid-state.js';
import { listBackups } from './backup.js';
import { serializeRecord } from './schema.js';
import { hitCountOf, occurrenceOf } from './recurrence.js';
export class VaultManagerError extends Error {
    httpStatus;
    constructor(message, httpStatus = 400) {
        super(message);
        this.httpStatus = httpStatus;
        this.name = 'VaultManagerError';
    }
}
const PROJECT_ID_RE = /^[a-z0-9._-]+$/;
export function isFilesystemSafeProjectId(id) {
    const trimmed = id.trim().toLowerCase();
    if (!trimmed || trimmed === 'all')
        return false;
    return PROJECT_ID_RE.test(trimmed);
}
export function normalizeProjectId(id) {
    return id.trim();
}
export function readProjectAliases(vaultRoot = getVaultRoot()) {
    const { config } = readVaultConfig(vaultRoot);
    const raw = config.projectAliases;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return {};
    }
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
        if (typeof k === 'string' && typeof v === 'string' && k.length > 0 && v.length > 0) {
            out[k] = v;
        }
    }
    return out;
}
/**
 * Follow projectAliases to the terminal canonical id. Rejects cycles.
 */
export function resolveCanonicalProjectId(projectId, vaultRoot = getVaultRoot()) {
    const aliases = readProjectAliases(vaultRoot);
    const visited = new Set();
    let current = normalizeProjectId(projectId);
    while (aliases[current]) {
        if (visited.has(current)) {
            throw new VaultManagerError(`Alias cycle detected at project id "${current}"`);
        }
        visited.add(current);
        current = aliases[current];
    }
    return current;
}
function projectDirExists(vaultRoot, projectId) {
    const dir = path.join(vaultRoot, 'projects', projectId);
    return fs.existsSync(dir) && fs.statSync(dir).isDirectory();
}
function isAliasKey(vaultRoot, projectId) {
    return Object.prototype.hasOwnProperty.call(readProjectAliases(vaultRoot), projectId);
}
function wouldCreateCycle(aliases, from, to) {
    const visited = new Set();
    let current = to;
    while (aliases[current]) {
        if (current === from)
            return true;
        if (visited.has(current))
            return true;
        visited.add(current);
        current = aliases[current];
    }
    return current === from;
}
function writeProjectAliases(vaultRoot, aliases, message) {
    const configPath = path.join(vaultRoot, 'config.json');
    ensureVaultStructure(vaultRoot);
    let parsed = {};
    if (fs.existsSync(configPath)) {
        parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    }
    if (Object.keys(aliases).length === 0) {
        delete parsed.projectAliases;
    }
    else {
        parsed.projectAliases = aliases;
    }
    fs.writeFileSync(configPath, JSON.stringify(parsed, null, 2), 'utf8');
    commitVaultChange(message, vaultRoot, []);
}
function targetIdentity(projectId, vaultRoot) {
    return {
        projectId,
        normalizedRemote: null,
        rootPath: path.join(vaultRoot, 'projects', projectId),
        isGit: false,
        isFallback: true,
        vaultProjectPath: path.join(vaultRoot, 'projects', projectId),
        identitySource: 'path',
        configFilePath: null
    };
}
export function countProjectRecords(vaultRoot, projectId) {
    return listProjectRecords(vaultRoot, projectId).filter((r) => r.frontmatter.status !== 'archived').length;
}
export function getVaultProjectListEnriched(vaultRoot) {
    const projectsDir = path.join(vaultRoot, 'projects');
    const aliases = readProjectAliases(vaultRoot);
    const list = [];
    if (!fs.existsSync(projectsDir))
        return list;
    for (const entry of fs.readdirSync(projectsDir)) {
        const projPath = path.join(projectsDir, entry);
        if (!fs.statSync(projPath).isDirectory())
            continue;
        const meta = getProjectMetadata(entry, vaultRoot);
        list.push({
            id: entry,
            displayName: meta?.displayName || entry,
            aliasOf: aliases[entry] ?? null,
            recordCount: countProjectRecords(vaultRoot, entry)
        });
    }
    return list;
}
const TRANSIENT_ROOT_HINTS = [
    'appdata',
    'tmp',
    'temp',
    '.cursor',
    'node_modules',
    'agent-tools',
    'terminals'
];
export function auditVaultProjects(vaultRoot = getVaultRoot()) {
    const aliases = readProjectAliases(vaultRoot);
    const list = getVaultProjectListEnriched(vaultRoot);
    return list.map((entry) => {
        const meta = getProjectMetadata(entry.id, vaultRoot);
        const projectJsonPath = path.join(vaultRoot, 'projects', entry.id, 'project.json');
        const missingProjectJson = !fs.existsSync(projectJsonPath);
        const lastSeenRoot = meta?.lastSeenRoot || null;
        const lastSeenLower = (lastSeenRoot || '').toLowerCase();
        const isFallback = !meta?.gitRemote && !aliases[entry.id];
        const leftoverRecordsOnAlias = Boolean(entry.aliasOf) && entry.recordCount > 0;
        const transientRoot = TRANSIENT_ROOT_HINTS.some((h) => lastSeenLower.includes(h));
        const notes = [];
        if (leftoverRecordsOnAlias) {
            notes.push(`Alias ${entry.id} still has ${entry.recordCount} record(s); merge only after backup.`);
        }
        if (missingProjectJson)
            notes.push('Missing project.json');
        if (transientRoot)
            notes.push('lastSeenRoot looks like a tool/runtime path');
        const quarantine = /marchanteerp/i.test(entry.id) && !entry.aliasOf;
        if (quarantine)
            notes.push('Quarantined until records are proven duplicate or intentionally distinct');
        return {
            ...entry,
            isFallback: Boolean(isFallback || transientRoot),
            lastSeenRoot,
            missingProjectJson,
            leftoverRecordsOnAlias,
            quarantine,
            notes
        };
    });
}
export function listIncomingAliases(vaultRoot, canonicalId) {
    const aliases = readProjectAliases(vaultRoot);
    return Object.entries(aliases)
        .filter(([, to]) => to === canonicalId)
        .map(([from]) => from);
}
export async function setProjectAlias(from, to, vaultRoot = getVaultRoot()) {
    const source = normalizeProjectId(from);
    const target = normalizeProjectId(to);
    if (!source || !target) {
        throw new VaultManagerError('Both "from" and "to" project ids are required');
    }
    if (source === target) {
        throw new VaultManagerError('Alias source and target must differ');
    }
    if (!isFilesystemSafeProjectId(target)) {
        throw new VaultManagerError(`Invalid target project id "${target}"`);
    }
    if (!projectDirExists(vaultRoot, source) && !isAliasKey(vaultRoot, source)) {
        throw new VaultManagerError(`Unknown source project id "${source}"`);
    }
    if (!projectDirExists(vaultRoot, target) && !isAliasKey(vaultRoot, target)) {
        throw new VaultManagerError(`Unknown target project id "${target}"`);
    }
    return withVaultLock(vaultRoot, async () => {
        const aliases = { ...readProjectAliases(vaultRoot) };
        if (wouldCreateCycle(aliases, source, target)) {
            throw new VaultManagerError(`Alias would create a cycle between "${source}" and "${target}"`);
        }
        aliases[source] = target;
        writeProjectAliases(vaultRoot, aliases, `alias ${source} -> ${target}`);
        const sourceDir = path.join(vaultRoot, 'projects', source);
        if (projectDirExists(vaultRoot, source)) {
            const projectJsonPath = path.join(sourceDir, 'project.json');
            let meta = {};
            if (fs.existsSync(projectJsonPath)) {
                try {
                    meta = JSON.parse(fs.readFileSync(projectJsonPath, 'utf8'));
                }
                catch {
                    meta = {};
                }
            }
            meta.canonicalOf = target;
            fs.writeFileSync(projectJsonPath, JSON.stringify(meta, null, 2), 'utf8');
        }
        return { from: source, to: target };
    });
}
export async function removeProjectAlias(from, vaultRoot = getVaultRoot()) {
    const source = normalizeProjectId(from);
    if (!source) {
        throw new VaultManagerError('"from" project id is required');
    }
    return withVaultLock(vaultRoot, async () => {
        const aliases = { ...readProjectAliases(vaultRoot) };
        if (!aliases[source]) {
            throw new VaultManagerError(`No alias defined for "${source}"`, 404);
        }
        delete aliases[source];
        writeProjectAliases(vaultRoot, aliases, `remove alias ${source}`);
        const projectJsonPath = path.join(vaultRoot, 'projects', source, 'project.json');
        if (fs.existsSync(projectJsonPath)) {
            try {
                const meta = JSON.parse(fs.readFileSync(projectJsonPath, 'utf8'));
                delete meta.canonicalOf;
                fs.writeFileSync(projectJsonPath, JSON.stringify(meta, null, 2), 'utf8');
            }
            catch {
                // ignore corrupt project.json
            }
        }
        return { from: source };
    });
}
export async function createVaultProject(id, displayName, vaultRoot = getVaultRoot()) {
    const projectId = normalizeProjectId(id).toLowerCase();
    if (!isFilesystemSafeProjectId(projectId)) {
        throw new VaultManagerError(`Invalid project id "${id}"`);
    }
    if (projectDirExists(vaultRoot, projectId)) {
        throw new VaultManagerError(`Project "${projectId}" already exists`, 409);
    }
    return withVaultLock(vaultRoot, async () => {
        if (projectDirExists(vaultRoot, projectId)) {
            throw new VaultManagerError(`Project "${projectId}" already exists`, 409);
        }
        initVault({ vaultRoot, projectId });
        const identity = targetIdentity(projectId, vaultRoot);
        ensureProjectVault(identity, vaultRoot);
        const projectJsonPath = path.join(vaultRoot, 'projects', projectId, 'project.json');
        const meta = {
            ...(getProjectMetadata(projectId, vaultRoot) || {}),
            displayName: displayName || projectId,
            updated: new Date().toISOString()
        };
        fs.writeFileSync(projectJsonPath, JSON.stringify(meta, null, 2), 'utf8');
        commitVaultChange(`create project ${projectId}`, vaultRoot, [path.join('projects', projectId)]);
        return { id: projectId };
    });
}
export async function updateVaultProject(id, displayName, vaultRoot = getVaultRoot()) {
    const projectId = normalizeProjectId(id);
    if (!projectDirExists(vaultRoot, projectId)) {
        throw new VaultManagerError(`Unknown project id "${projectId}"`, 404);
    }
    return withVaultLock(vaultRoot, async () => {
        const projectJsonPath = path.join(vaultRoot, 'projects', projectId, 'project.json');
        let meta = {};
        if (fs.existsSync(projectJsonPath)) {
            meta = JSON.parse(fs.readFileSync(projectJsonPath, 'utf8'));
        }
        meta.displayName = displayName;
        meta.updated = new Date().toISOString();
        fs.writeFileSync(projectJsonPath, JSON.stringify(meta, null, 2), 'utf8');
        commitVaultChange(`update project ${projectId}`, vaultRoot, [path.join('projects', projectId)]);
        return { id: projectId, displayName };
    });
}
function maxIsoTimestamp(...candidates) {
    const now = new Date().toISOString();
    let best = now;
    for (const c of [...candidates, now]) {
        if (typeof c === 'string' && c.length > 0 && c > best) {
            best = c;
        }
    }
    return best;
}
function unionTags(a, b) {
    const list = [...(Array.isArray(a) ? a.map(String) : []), ...(Array.isArray(b) ? b.map(String) : [])];
    if (list.length === 0)
        return undefined;
    return Array.from(new Set(list));
}
/**
 * Lock-free inner write path for merge (called under outer withVaultLock).
 * Uses direct fs writes + indexRecord on a shared DB handle instead of
 * upsertRecord (which would re-resolve cwd identity and commit per record).
 * withVaultLock is re-entrant in-process (vaultLockDepth), so nested calls
 * would not deadlock, but direct writes keep batching and identity correct.
 * Trap: session-end-vault-lock-merge.
 */
async function copyRecordsToTarget(sources, target, vaultRoot, opts = {}) {
    const dedup = opts.dedup !== false;
    let copied = 0;
    let deduplicated = 0;
    let skipped = 0;
    ensureProjectVault(targetIdentity(target, vaultRoot), vaultRoot);
    const targetDir = path.join(vaultRoot, 'projects', target);
    const db = openIndex(vaultRoot);
    // Load target index once for deterministic dedup lookups.
    const byId = new Map();
    const bySlug = new Map();
    const titleMap = new Map();
    const refreshTargetMaps = (rec) => {
        const id = String(rec.frontmatter.id);
        byId.set(id, rec);
        const slug = slugKeyForRecord(rec.frontmatter);
        if (slug)
            bySlug.set(slug, rec);
        if (typeof rec.frontmatter.title === 'string' && rec.frontmatter.title.trim()) {
            titleMap.set(`${rec.frontmatter.kind}:${normalizeTitleForMerge(rec.frontmatter.title)}`, rec);
        }
    };
    for (const existing of listProjectRecords(vaultRoot, target)) {
        if (existing.frontmatter.status === 'archived')
            continue;
        refreshTargetMaps(existing);
    }
    const writeCopiedRecord = (rec) => {
        const kind = rec.frontmatter.kind;
        const subdir = getSubdirForKind(kind);
        const targetSubdir = path.join(targetDir, subdir);
        if (!fs.existsSync(targetSubdir)) {
            fs.mkdirSync(targetSubdir, { recursive: true });
        }
        const slug = slugKeyForRecord(rec.frontmatter) || String(rec.frontmatter.id);
        let filename;
        if (rec.path) {
            filename = path.basename(rec.path);
        }
        else {
            filename = `${slug}.md`;
        }
        if (!filename.endsWith('.md'))
            filename = `${filename}.md`;
        const destPath = path.join(targetSubdir, filename);
        const nextFm = { ...rec.frontmatter, project: target };
        const content = serializeRecord({ frontmatter: nextFm, body: rec.body });
        fs.writeFileSync(destPath, content, 'utf8');
        try {
            indexRecord(db, { frontmatter: nextFm, body: rec.body }, destPath);
        }
        catch {
            // Non-blocking if index fails; final rebuildIndex repairs FTS.
        }
        refreshTargetMaps({ frontmatter: nextFm, body: rec.body, path: destPath });
    };
    const mergeTrapRecords = (targetRec, sourceRec) => {
        const now = new Date().toISOString();
        const mergedFm = {
            ...targetRec.frontmatter,
            occurrences: occurrenceOf(targetRec.frontmatter) + occurrenceOf(sourceRec.frontmatter),
            hits: hitCountOf(targetRec.frontmatter) + hitCountOf(sourceRec.frontmatter),
            lastSeen: maxIsoTimestamp(typeof targetRec.frontmatter.lastSeen === 'string' ? targetRec.frontmatter.lastSeen : undefined, typeof sourceRec.frontmatter.lastSeen === 'string' ? sourceRec.frontmatter.lastSeen : undefined, now),
            updated: maxIsoTimestamp(typeof targetRec.frontmatter.updated === 'string' ? targetRec.frontmatter.updated : undefined, typeof sourceRec.frontmatter.updated === 'string' ? sourceRec.frontmatter.updated : undefined, now),
            tags: unionTags(targetRec.frontmatter.tags, sourceRec.frontmatter.tags)
        };
        // Keep target canonical pathPatterns/body/layer/severity/module.
        if (mergedFm.tags === undefined) {
            delete mergedFm.tags;
        }
        const destPath = targetRec.path || path.join(targetDir, getSubdirForKind('trap'), `${slugKeyForRecord(targetRec.frontmatter)}.md`);
        const content = serializeRecord({ frontmatter: mergedFm, body: targetRec.body });
        fs.writeFileSync(destPath, content, 'utf8');
        try {
            indexRecord(db, { frontmatter: mergedFm, body: targetRec.body }, destPath);
        }
        catch {
            // Non-blocking; final rebuild repairs.
        }
        refreshTargetMaps({ frontmatter: mergedFm, body: targetRec.body, path: destPath });
    };
    const mergeNonTrapRecords = (targetRec, sourceRec) => {
        const targetUpdated = typeof targetRec.frontmatter.updated === 'string' ? targetRec.frontmatter.updated : '';
        const sourceUpdated = typeof sourceRec.frontmatter.updated === 'string' ? sourceRec.frontmatter.updated : '';
        const keepSourceBody = sourceUpdated > targetUpdated;
        const mergedFm = {
            ...targetRec.frontmatter,
            hits: hitCountOf(targetRec.frontmatter) + hitCountOf(sourceRec.frontmatter),
            updated: maxIsoTimestamp(targetUpdated || undefined, sourceUpdated || undefined, new Date().toISOString()),
            tags: unionTags(targetRec.frontmatter.tags, sourceRec.frontmatter.tags)
        };
        if (mergedFm.tags === undefined) {
            delete mergedFm.tags;
        }
        const mergedBody = keepSourceBody ? sourceRec.body : targetRec.body;
        const destPath = targetRec.path || path.join(targetDir, getSubdirForKind(targetRec.frontmatter.kind), `${slugKeyForRecord(targetRec.frontmatter)}.md`);
        const content = serializeRecord({ frontmatter: mergedFm, body: mergedBody });
        fs.writeFileSync(destPath, content, 'utf8');
        try {
            indexRecord(db, { frontmatter: mergedFm, body: mergedBody }, destPath);
        }
        catch {
            // Non-blocking; final rebuild repairs.
        }
        refreshTargetMaps({ frontmatter: mergedFm, body: mergedBody, path: destPath });
    };
    for (const source of sources) {
        const records = listProjectRecords(vaultRoot, source).filter((r) => r.frontmatter.status !== 'archived');
        for (const rec of records) {
            const recordId = String(rec.frontmatter.id);
            // Exact ID match in target: skipped (no write, no dedup).
            if (byId.has(recordId)) {
                skipped++;
                continue;
            }
            if (!dedup) {
                writeCopiedRecord(rec);
                copied++;
                continue;
            }
            const kind = rec.frontmatter.kind;
            const slug = slugKeyForRecord(rec.frontmatter);
            const title = typeof rec.frontmatter.title === 'string' ? rec.frontmatter.title : '';
            let match = null;
            if (kind === 'trap') {
                // Decision table: slug -> title -> semantic (same pathPatterns + overlap>=0.7).
                if (slug && bySlug.has(slug)) {
                    match = bySlug.get(slug) || null;
                }
                if (!match && rec.frontmatter.id && bySlug.has(String(rec.frontmatter.id))) {
                    match = bySlug.get(String(rec.frontmatter.id)) || null;
                }
                if (!match && title.trim()) {
                    const key = `${kind}:${normalizeTitleForMerge(title)}`;
                    if (titleMap.has(key))
                        match = titleMap.get(key) || null;
                }
                if (!match) {
                    try {
                        const semantic = findMatchingTrap(targetDir, recordId, slug, Array.isArray(rec.frontmatter.pathPatterns) ? [...rec.frontmatter.pathPatterns] : undefined, rec.body);
                        if (semantic) {
                            // Re-resolve via byId to get the freshest merged copy.
                            match = byId.get(String(semantic.frontmatter.id)) || semantic;
                        }
                    }
                    catch {
                        match = null;
                    }
                }
                if (match) {
                    mergeTrapRecords(match, rec);
                    deduplicated++;
                }
                else {
                    writeCopiedRecord(rec);
                    copied++;
                }
            }
            else {
                // Decisions/specs/plans (and other non-trap kinds): slug or normalized title.
                if (slug && bySlug.has(slug)) {
                    match = bySlug.get(slug) || null;
                }
                if (!match && title.trim()) {
                    const key = `${kind}:${normalizeTitleForMerge(title)}`;
                    if (titleMap.has(key))
                        match = titleMap.get(key) || null;
                }
                if (!match) {
                    try {
                        const nonTrap = findMatchingNonTrapRecord(targetDir, kind, slug, title);
                        if (nonTrap) {
                            match = byId.get(String(nonTrap.frontmatter.id)) || nonTrap;
                        }
                    }
                    catch {
                        match = null;
                    }
                }
                if (match) {
                    mergeNonTrapRecords(match, rec);
                    deduplicated++;
                }
                else {
                    writeCopiedRecord(rec);
                    copied++;
                }
            }
        }
    }
    return { copied, deduplicated, skipped };
}
export async function renameVaultProject(from, to, vaultRoot = getVaultRoot()) {
    const source = normalizeProjectId(from).toLowerCase();
    const dest = normalizeProjectId(to).toLowerCase();
    if (!source || !dest) {
        throw new VaultManagerError('Both "from" and "to" project ids are required');
    }
    if (source === dest) {
        throw new VaultManagerError('Rename source and target must differ');
    }
    if (!isFilesystemSafeProjectId(dest)) {
        throw new VaultManagerError(`Invalid target project id "${to}"`);
    }
    if (!isFilesystemSafeProjectId(source)) {
        throw new VaultManagerError(`Invalid source project id "${from}"`);
    }
    if (!projectDirExists(vaultRoot, source)) {
        throw new VaultManagerError(`Unknown source project id "${source}"`, 404);
    }
    if (projectDirExists(vaultRoot, dest) || isAliasKey(vaultRoot, dest)) {
        throw new VaultManagerError(`Target project id "${dest}" already exists`, 409);
    }
    return withVaultLock(vaultRoot, async () => {
        // Re-check races under lock.
        if (!projectDirExists(vaultRoot, source)) {
            throw new VaultManagerError(`Unknown source project id "${source}"`, 404);
        }
        if (projectDirExists(vaultRoot, dest) || isAliasKey(vaultRoot, dest)) {
            throw new VaultManagerError(`Target project id "${dest}" already exists`, 409);
        }
        const fromDir = path.join(vaultRoot, 'projects', source);
        const toDir = path.join(vaultRoot, 'projects', dest);
        fs.renameSync(fromDir, toDir);
        const projectJsonPath = path.join(toDir, 'project.json');
        try {
            let meta = {};
            if (fs.existsSync(projectJsonPath)) {
                meta = JSON.parse(fs.readFileSync(projectJsonPath, 'utf8'));
            }
            meta.projectId = dest;
            meta.updated = new Date().toISOString();
            delete meta.canonicalOf;
            fs.writeFileSync(projectJsonPath, JSON.stringify(meta, null, 2), 'utf8');
        }
        catch {
            // Ignore corrupt project.json; directory rename already succeeded.
        }
        const aliases = { ...readProjectAliases(vaultRoot) };
        const next = {};
        for (const [k, v] of Object.entries(aliases)) {
            let nk = k;
            let nv = v;
            if (v === source)
                nv = dest;
            if (k === source)
                nk = dest;
            next[nk] = nv;
        }
        // Drop self-loop if created.
        if (next[dest] === dest) {
            delete next[dest];
        }
        // Cycle guard before write: verify no cycle in final map.
        const visitedCheck = (start) => {
            const seen = new Set();
            let cur = start;
            while (cur && next[cur]) {
                if (seen.has(cur))
                    return true;
                seen.add(cur);
                cur = next[cur];
            }
            return false;
        };
        for (const k of Object.keys(next)) {
            if (visitedCheck(k)) {
                try {
                    if (!projectDirExists(vaultRoot, source) && projectDirExists(vaultRoot, dest)) {
                        fs.renameSync(toDir, fromDir);
                    }
                }
                catch {
                    // Best effort.
                }
                throw new VaultManagerError(`Rename would create an alias cycle involving "${k}"`);
            }
        }
        writeProjectAliases(vaultRoot, next, `rename ${source} -> ${dest}`);
        // AC18: move source cursors/dirty flags to the new id; no split state survives.
        migrateProjectSyncState(vaultRoot, { [source]: dest });
        await rebuildIndex(vaultRoot);
        try {
            rebuildCompiledViews(dest, vaultRoot);
        }
        catch {
            // Non-blocking if views fail; index already rebuilt.
        }
        commitVaultChange(`rename ${source} -> ${dest}`, vaultRoot, [path.join('projects', dest)]);
        return { ok: true, from: source, to: dest };
    });
}
export async function mergeVaultProjects(options) {
    const vaultRoot = options.vaultRoot || getVaultRoot();
    const target = normalizeProjectId(options.target);
    const sources = (options.sources || []).map(normalizeProjectId).filter(Boolean);
    const copyRecords = options.copyRecords === true;
    // dedup defaults to true when copyRecords is true, otherwise ignored.
    const dedup = options.dedup === undefined ? true : options.dedup === true;
    const deleteSources = options.deleteSources === true;
    if (!target) {
        throw new VaultManagerError('"target" project id is required');
    }
    if (!isFilesystemSafeProjectId(target)) {
        throw new VaultManagerError(`Invalid target project id "${target}"`);
    }
    if (sources.length === 0) {
        throw new VaultManagerError('At least one source project id is required');
    }
    if (sources.includes(target)) {
        throw new VaultManagerError('Target cannot appear in sources');
    }
    if (deleteSources && !copyRecords) {
        throw new VaultManagerError('"deleteSources" requires "copyRecords" to preserve records');
    }
    for (const src of sources) {
        if (!isFilesystemSafeProjectId(src)) {
            throw new VaultManagerError(`Invalid source project id "${src}"`);
        }
        if (!projectDirExists(vaultRoot, src) && !isAliasKey(vaultRoot, src)) {
            throw new VaultManagerError(`Unknown source project id "${src}"`, 404);
        }
    }
    // AC17: backup-gated alias reconciliation. Quarantined projects are never
    // merged in-function; every merge needs explicit confirmation; destroying
    // sources additionally needs a fresh inventoried backup plus a reviewed
    // comparison manifest. Non-equivalent content must not reach this call.
    const involved = [target, ...sources];
    const audit = auditVaultProjects(vaultRoot);
    for (const id of involved) {
        const entry = audit.find((e) => e.id.toLowerCase() === id.toLowerCase());
        if (entry?.quarantine) {
            throw new VaultManagerError(`"${id}" is quarantined until proven duplicate or intentionally distinct; merge refused`);
        }
    }
    if (options.confirm !== true) {
        throw new VaultManagerError('Merge requires explicit confirmation (confirm: true)');
    }
    if (deleteSources) {
        if (!options.backupId) {
            throw new VaultManagerError('deleteSources requires a fresh backup (backupId)');
        }
        const known = listBackups(vaultRoot).find((b) => b.filename === options.backupId);
        if (!known) {
            throw new VaultManagerError(`backup "${options.backupId}" not found in vault backup inventory`);
        }
        const ageMs = Date.now() - Date.parse(known.createdAt);
        if (!(ageMs >= 0) || ageMs > 7 * 24 * 60 * 60 * 1000) {
            throw new VaultManagerError(`backup "${options.backupId}" is stale (>7d); take a fresh backup before deleteSources`);
        }
        if (options.manifestReviewed !== true) {
            throw new VaultManagerError('deleteSources requires an operator-reviewed manifest (manifestReviewed: true)');
        }
    }
    return withVaultLock(vaultRoot, async () => {
        if (!projectDirExists(vaultRoot, target)) {
            initVault({ vaultRoot, projectId: target });
            ensureProjectVault(targetIdentity(target, vaultRoot), vaultRoot);
        }
        const aliases = { ...readProjectAliases(vaultRoot) };
        if (aliases[target]) {
            delete aliases[target];
        }
        for (const src of sources) {
            if (wouldCreateCycle(aliases, src, target)) {
                throw new VaultManagerError(`Merge would create an alias cycle involving "${src}"`);
            }
            aliases[src] = target;
        }
        let copied = 0;
        let deduplicated = 0;
        let skipped = 0;
        if (copyRecords) {
            const copyResult = await copyRecordsToTarget(sources, target, vaultRoot, { dedup });
            copied = copyResult.copied;
            deduplicated = copyResult.deduplicated;
            skipped = copyResult.skipped;
        }
        const targetProjectJsonPath = path.join(vaultRoot, 'projects', target, 'project.json');
        if (fs.existsSync(targetProjectJsonPath)) {
            try {
                const meta = JSON.parse(fs.readFileSync(targetProjectJsonPath, 'utf8'));
                if (meta.canonicalOf) {
                    delete meta.canonicalOf;
                    fs.writeFileSync(targetProjectJsonPath, JSON.stringify(meta, null, 2), 'utf8');
                }
            }
            catch {
                // ignore
            }
        }
        for (const src of sources) {
            const projectJsonPath = path.join(vaultRoot, 'projects', src, 'project.json');
            if (fs.existsSync(projectJsonPath)) {
                try {
                    const meta = JSON.parse(fs.readFileSync(projectJsonPath, 'utf8'));
                    meta.canonicalOf = target;
                    fs.writeFileSync(projectJsonPath, JSON.stringify(meta, null, 2), 'utf8');
                }
                catch {
                    // ignore
                }
            }
        }
        writeProjectAliases(vaultRoot, aliases, `merge -> ${target}`);
        // AC18: fold source cursors/dirty flags into the target; no split state survives.
        migrateProjectSyncState(vaultRoot, Object.fromEntries(sources.map((s) => [s, target])));
        if (deleteSources) {
            for (const src of sources) {
                if (src === target)
                    continue;
                const srcDir = path.join(vaultRoot, 'projects', src);
                try {
                    if (fs.existsSync(srcDir) && fs.statSync(srcDir).isDirectory()) {
                        fs.rmSync(srcDir, { recursive: true, force: true });
                    }
                }
                catch {
                    // Best effort; alias redirect already retained.
                }
            }
        }
        if (copyRecords || deleteSources) {
            await rebuildIndex(vaultRoot);
            try {
                rebuildCompiledViews(target, vaultRoot);
            }
            catch {
                // Non-blocking if views fail; index already rebuilt.
            }
        }
        commitVaultChange(`merge projects -> ${target}`, vaultRoot, [
            path.join('projects', target),
            ...sources.map((s) => path.join('projects', s))
        ]);
        return { ok: true, target, sources, copied, deduplicated, skipped };
    });
}
export async function deleteVaultProject(options) {
    const vaultRoot = options.vaultRoot || getVaultRoot();
    const projectId = normalizeProjectId(options.id);
    if (!projectId) {
        throw new VaultManagerError('"id" is required');
    }
    if (options.confirm !== true) {
        throw new VaultManagerError('Delete confirmation required (confirm: true)');
    }
    if (!projectDirExists(vaultRoot, projectId)) {
        throw new VaultManagerError(`Unknown project id "${projectId}"`, 404);
    }
    const incoming = listIncomingAliases(vaultRoot, projectId);
    if (incoming.length > 0 && !options.force) {
        throw new VaultManagerError(`Cannot delete "${projectId}": aliases still point here (${incoming.join(', ')})`, 409);
    }
    return withVaultLock(vaultRoot, async () => {
        const aliases = { ...readProjectAliases(vaultRoot) };
        if (aliases[projectId] && !options.force) {
            throw new VaultManagerError(`Cannot delete aliased project "${projectId}" without force (alias of ${aliases[projectId]})`, 409);
        }
        const projectDir = path.join(vaultRoot, 'projects', projectId);
        fs.rmSync(projectDir, { recursive: true, force: true });
        delete aliases[projectId];
        for (const [from, to] of Object.entries(aliases)) {
            if (to === projectId) {
                delete aliases[from];
            }
        }
        writeProjectAliases(vaultRoot, aliases, `delete project ${projectId}`);
        await rebuildIndex(vaultRoot);
        return { ok: true, id: projectId };
    });
}
//# sourceMappingURL=vault-manager.js.map