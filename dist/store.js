import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveProjectIdentity } from './identity.js';
import { randomBytes } from 'node:crypto';
import { ensureProjectVault, getVaultRoot, commitVaultChange, withVaultLock, withVaultLockSync, ensureVaultStructure } from './vault.js';
import { parseRecord, serializeRecord, validateFrontmatter } from './schema.js';
import { rebuildCompiledViews } from './compiler.js';
import { openIndex, indexRecord, removeRecord } from './indexer.js';
import { assertNoSecrets, assertNotInProductRoot } from './safety.js';
import { canonicalBodyForChecksum, createIoGuardError, inspectAgentIo, ioChecksumHex, logIoGuardRefusal } from './io-guard.js';
import { recordTombstone } from './sync.js';
import { applyTrapClassification, occurrenceOf, lastSeenOf } from './recurrence.js';
import { computeExpiresAt, validateTtlInput, annotateExpiredFrontmatter } from './expiration.js';
import { dropPendingRefineForRecord, enqueueRefineJob } from './ai/refine-queue.js';
import { resolveVaultAiAgent, VAULT_AI_DEFAULT_TIMEOUT_MS, VAULT_AI_DEFAULT_MAX_CONCURRENT } from './ai/index.js';
export function listProjectRecords(vaultRoot = getVaultRoot(), projectId) {
    const projectDir = path.join(vaultRoot, 'projects', projectId);
    if (!fs.existsSync(projectDir))
        return [];
    const results = [];
    const entries = fs.readdirSync(projectDir, { withFileTypes: true });
    for (const entry of entries) {
        if (entry.isDirectory()) {
            const subPath = path.join(projectDir, entry.name);
            const files = fs.readdirSync(subPath);
            for (const file of files) {
                if (file.endsWith('.md') && !file.includes('.conflict.')) {
                    const filePath = path.join(subPath, file);
                    try {
                        results.push(parseRecord(fs.readFileSync(filePath, 'utf8'), filePath));
                    }
                    catch {
                        // Ignore unparseable
                    }
                }
            }
        }
    }
    return results;
}
/**
 * Calculate Jaccard token overlap between two strings (0.0 to 1.0).
 */
export function calculateTextOverlap(text1, text2) {
    const tokens1 = new Set(text1.toLowerCase().split(/\W+/).filter(Boolean));
    const tokens2 = new Set(text2.toLowerCase().split(/\W+/).filter(Boolean));
    if (tokens1.size === 0 || tokens2.size === 0)
        return 0;
    let intersection = 0;
    for (const t of tokens1) {
        if (tokens2.has(t))
            intersection++;
    }
    const minSize = Math.min(tokens1.size, tokens2.size);
    return minSize === 0 ? 0 : intersection / minSize;
}
/**
 * Generate a slug/id from a title or string.
 */
export function slugify(text) {
    return text
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9._-]/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '');
}
/**
 * Get target subdirectory name for a record kind.
 */
export function getSubdirForKind(kind) {
    switch (kind) {
        case 'trap':
            return 'traps';
        case 'decision':
            return 'decisions';
        case 'spec':
            return 'specs';
        case 'plan':
            return 'plans';
        case 'log':
            return 'logs';
        case 'review':
            return 'reviews';
        case 'scratch':
            return 'scratch';
        case 'state':
            return 'plans'; // state records live under plans/ or state subfolder
        case 'prompt':
            return 'prompts';
        case 'session':
            return 'sessions';
        default:
            return `${kind}s`;
    }
}
/**
 * Normalize a record title for deterministic merge comparison.
 * Trims, lowercases, and collapses inner whitespace.
 */
export function normalizeTitleForMerge(title) {
    return String(title || '')
        .trim()
        .toLowerCase()
        .replace(/\s+/g, ' ');
}
/**
 * Derive the match key (slug) for a record frontmatter.
 */
export function slugKeyForRecord(frontmatter) {
    const slug = typeof frontmatter.slug === 'string' && frontmatter.slug.trim()
        ? frontmatter.slug.trim()
        : String(frontmatter.id || '').trim();
    return slug;
}
/**
 * Coerce/reject array-typed frontmatter before any `.slice` / length ops.
 * String scalars → one-element arrays. Plain objects and other non-arrays →
 * structured `Invalid record frontmatter` (never a raw TypeError).
 */
export function normalizeArrayFrontmatterFields(frontmatter) {
    if (!frontmatter)
        return;
    const keys = ['pathPatterns', 'tags', 'linkedPaths'];
    const errors = [];
    const fm = frontmatter;
    for (const key of keys) {
        const val = fm[key];
        if (val === undefined || val === null)
            continue;
        if (Array.isArray(val)) {
            const bad = val.some((el) => typeof el !== 'string');
            if (bad)
                errors.push(`${key}: Expected array of strings`);
            continue;
        }
        if (typeof val === 'string') {
            fm[key] = [val];
            continue;
        }
        const received = val === null ? 'null' : typeof val === 'object' ? 'object' : typeof val;
        errors.push(`${key}: Expected array, received ${received}`);
    }
    if (errors.length > 0) {
        throw new Error(`Invalid record frontmatter: ${errors.join(', ')}`);
    }
}
export function findMatchingTrap(projectDir, recordId, slug, pathPatterns, body, options) {
    const newPatterns = (Array.isArray(pathPatterns) ? pathPatterns : []).slice().sort();
    const trapsDir = path.join(projectDir, 'traps');
    if (!fs.existsSync(trapsDir))
        return null;
    const files = fs.readdirSync(trapsDir);
    for (const file of files) {
        if (!file.endsWith('.md') || file.includes('.conflict.'))
            continue;
        const trapPath = path.join(trapsDir, file);
        try {
            const existing = parseRecord(fs.readFileSync(trapPath, 'utf8'), trapPath);
            const status = existing.frontmatter.status;
            if ((status !== 'active' && !(options?.includeResolved && status === 'resolved')) ||
                existing.frontmatter.id === recordId ||
                existing.frontmatter.id === slug) {
                continue;
            }
            const existingRaw = existing.frontmatter.pathPatterns;
            const existingPatterns = (Array.isArray(existingRaw) ? existingRaw : []).slice().sort();
            const samePatterns = newPatterns.length === existingPatterns.length &&
                newPatterns.every((p, idx) => p === existingPatterns[idx]);
            if (samePatterns && calculateTextOverlap(body, existing.body) >= 0.7) {
                return existing;
            }
        }
        catch {
            // Ignore unparseable
        }
    }
    return null;
}
/**
 * Frontmatter for a resolved trap reactivated by an above-threshold duplicate
 * upsert: active status, active resolution fields cleared, the resolved cycle
 * appended to resolutionHistory, and verifiedAtSha retained. Mirrors the
 * history handling in reactivateRecord.
 */
function reactivatedFrontmatterForDuplicate(fm, now) {
    const history = Array.isArray(fm.resolutionHistory)
        ? [...fm.resolutionHistory]
        : [];
    if (fm.status === 'resolved' ||
        fm.resolvedAt !== undefined ||
        fm.resolutionReason !== undefined ||
        fm.resolutionPr !== undefined) {
        const entry = { reactivatedAt: now };
        if (fm.resolvedAt !== undefined)
            entry.resolvedAt = String(fm.resolvedAt);
        if (fm.resolutionReason !== undefined)
            entry.resolutionReason = String(fm.resolutionReason);
        if (fm.resolutionPr !== undefined)
            entry.resolutionPr = String(fm.resolutionPr);
        if (fm.verifiedAtSha !== undefined)
            entry.verifiedAtSha = String(fm.verifiedAtSha);
        history.push(entry);
    }
    const next = {
        ...fm,
        status: 'active',
        updated: now,
        ...(history.length > 0 ? { resolutionHistory: history } : {})
    };
    delete next.resolvedAt;
    delete next.resolutionReason;
    delete next.resolutionPr;
    return next;
}
/**
 * Find a matching non-trap record (decision/spec/plan) by slug or normalized title.
 * Scans the kind subdirectory under projectDir. Returns null when no match.
 */
export function findMatchingNonTrapRecord(projectDir, kind, slug, title) {
    const subdir = getSubdirForKind(kind);
    const dir = path.join(projectDir, subdir);
    if (!fs.existsSync(dir))
        return null;
    const normalizedTitle = title ? normalizeTitleForMerge(title) : '';
    let files = [];
    try {
        files = fs.readdirSync(dir);
    }
    catch {
        return null;
    }
    for (const file of files) {
        if (!file.endsWith('.md') || file.includes('.conflict.'))
            continue;
        const filePath = path.join(dir, file);
        try {
            const existing = parseRecord(fs.readFileSync(filePath, 'utf8'), filePath);
            if (existing.frontmatter.status === 'archived')
                continue;
            const existingSlug = slugKeyForRecord(existing.frontmatter);
            if (slug && existingSlug === slug)
                return existing;
            if (existing.frontmatter.id === slug)
                return existing;
            if (normalizedTitle && typeof existing.frontmatter.title === 'string') {
                if (normalizeTitleForMerge(existing.frontmatter.title) === normalizedTitle) {
                    return existing;
                }
            }
        }
        catch {
            // Ignore unparseable
        }
    }
    return null;
}
/**
 * Write or update a memory record in the project vault.
 */
export async function upsertRecord(options) {
    const vaultRoot = options.vaultRoot || getVaultRoot();
    let refineEnqueue;
    const result = await withVaultLock(vaultRoot, async () => {
        const identity = resolveProjectIdentity(options.cwd || process.cwd(), { vaultRoot });
        const projectId = options.projectId || identity.projectId;
        ensureProjectVault(identity, vaultRoot);
        const projectDir = path.join(vaultRoot, 'projects', projectId);
        const subdir = getSubdirForKind(options.kind);
        const targetDir = path.join(projectDir, subdir);
        if (!fs.existsSync(targetDir)) {
            fs.mkdirSync(targetDir, { recursive: true });
        }
        // Derive slug and record ID
        let slug = options.slug || (typeof options.frontmatter?.id === 'string' ? options.frontmatter.id : '');
        if (!slug && typeof options.frontmatter?.title === 'string') {
            slug = slugify(options.frontmatter.title);
        }
        if (!slug) {
            if (options.kind === 'prompt') {
                const sessId = options.frontmatter?.sessionId;
                const turnNum = options.frontmatter?.turn;
                if (sessId && turnNum != null) {
                    slug = `prompt-${sessId}-t${turnNum}`;
                }
                else {
                    slug = `prompt-${Date.now()}-${randomBytes(3).toString('hex')}`;
                }
            }
            else if (options.kind === 'session') {
                const sessId = options.frontmatter?.sessionId;
                if (sessId) {
                    slug = `session-${sessId}`;
                }
                else {
                    slug = `session-${Date.now()}-${randomBytes(3).toString('hex')}`;
                }
            }
            else {
                slug = `${options.kind}-${Date.now()}`;
            }
        }
        const recordId = (typeof options.frontmatter?.id === 'string' ? options.frontmatter.id : null) || slug;
        const fileName = `${slug}.md`;
        const filePath = path.join(targetDir, fileName);
        let existingRecord = null;
        if (fs.existsSync(filePath)) {
            try {
                existingRecord = parseRecord(fs.readFileSync(filePath, 'utf8'), filePath);
            }
            catch {
                // Overwrite if corrupt
            }
        }
        const now = new Date().toISOString();
        // Spec 0059 inbound (fail closed): IO_GUARD precedes secrets, then write.
        // Prompt-injection tokens refuse before persist; nothing is written.
        // AC6 names body + title; the scan covers the whole frontmatter JSON so
        // sibling free-text fields (summary, rationale, tags, module) cannot be
        // used as an injection bypass (PR#65 round 2).
        {
            const fmJson = options.frontmatter ? JSON.stringify(options.frontmatter) : undefined;
            const bodyHit = inspectAgentIo(options.body);
            const fmHit = inspectAgentIo(fmJson);
            if (!bodyHit.ok || !fmHit.ok) {
                logIoGuardRefusal({
                    reason: 'upsert refused: prompt-injection tokens',
                    flags: [...bodyHit.flags, ...fmHit.flags],
                    bodyChars: typeof options.body === 'string' ? options.body.length : 0,
                    projectId,
                    tool: 'upsert',
                    recordId: String(recordId)
                }, { vaultRoot });
                throw createIoGuardError('prompt-injection tokens in upsert payload');
            }
        }
        assertNoSecrets(options.body, 'record body');
        if (options.frontmatter) {
            assertNoSecrets(options.frontmatter, 'record frontmatter');
        }
        // us-85: array frontmatter must be narrowed before findMatchingTrap `.slice`
        normalizeArrayFrontmatterFields(options.frontmatter);
        if (options.kind === 'trap' &&
            !options.allowDuplicate &&
            !options.frontmatter?.supersedes &&
            !existingRecord) {
            const match = findMatchingTrap(projectDir, recordId, slug, options.frontmatter?.pathPatterns, options.body, {
                includeResolved: true
            });
            if (match && match.path) {
                const wasResolved = match.frontmatter.status === 'resolved';
                const baseFm = wasResolved
                    ? reactivatedFrontmatterForDuplicate(match.frontmatter, now)
                    : match.frontmatter;
                const bumpedFm = {
                    ...baseFm,
                    occurrences: occurrenceOf(match.frontmatter) + 1,
                    lastSeen: now,
                    updated: now
                };
                const bumpedContent = serializeRecord({ frontmatter: bumpedFm, body: match.body });
                fs.writeFileSync(match.path, bumpedContent, 'utf8');
                try {
                    const db = openIndex(vaultRoot);
                    indexRecord(db, { frontmatter: bumpedFm, body: match.body }, match.path);
                }
                catch {
                    // Non-blocking if index fails
                }
                rebuildCompiledViews(projectId, vaultRoot);
                commitVaultChange(`recurrence ${options.kind}:${match.frontmatter.id}`, vaultRoot, [
                    path.join('projects', projectId)
                ]);
                return {
                    id: match.frontmatter.id,
                    kind: options.kind,
                    slug: String(match.frontmatter.slug || match.frontmatter.id),
                    path: match.path,
                    superseded: false,
                    recurrence: true,
                    ...(wasResolved ? { reactivated: true } : {})
                };
            }
        }
        const rawFrontmatter = {
            ...(existingRecord?.frontmatter || {}),
            ...(options.frontmatter || {}),
            id: recordId,
            slug: options.slug || options.frontmatter?.slug || existingRecord?.frontmatter?.slug,
            kind: options.kind,
            project: projectId,
            status: options.frontmatter?.status || (existingRecord?.frontmatter.status ?? 'active'),
            created: existingRecord?.frontmatter.created || options.frontmatter?.created || now,
            updated: options.frontmatter?.updated || now,
            source: options.source || options.frontmatter?.source || existingRecord?.frontmatter.source || 'agent'
        };
        if (typeof rawFrontmatter.severity === 'string') {
            rawFrontmatter.severity = rawFrontmatter.severity.trim().toLowerCase();
        }
        if (typeof rawFrontmatter.status === 'string') {
            rawFrontmatter.status = rawFrontmatter.status.trim().toLowerCase();
        }
        const ttlInput = typeof options.frontmatter?.ttl === 'string'
            ? options.frontmatter.ttl
            : typeof rawFrontmatter.ttl === 'string'
                ? rawFrontmatter.ttl
                : undefined;
        const expiresAtInput = typeof options.frontmatter?.expires_at === 'string'
            ? options.frontmatter.expires_at
            : typeof rawFrontmatter.expires_at === 'string'
                ? rawFrontmatter.expires_at
                : undefined;
        if (ttlInput || expiresAtInput) {
            const ttlValidation = validateTtlInput(ttlInput);
            if (!ttlValidation.ok) {
                throw new Error(ttlValidation.error);
            }
            if (expiresAtInput) {
                const expValidation = validateTtlInput(expiresAtInput);
                if (!expValidation.ok) {
                    throw new Error(expValidation.error);
                }
            }
            const computed = computeExpiresAt(String(rawFrontmatter.created), ttlInput, expiresAtInput);
            if (!computed) {
                throw new Error(`Invalid ttl duration or date: "${expiresAtInput ?? ttlInput}"`);
            }
            rawFrontmatter.expires_at = computed;
        }
        if (rawFrontmatter.path && typeof rawFrontmatter.path === 'string') {
            const rawPath = String(rawFrontmatter.path).trim();
            if (rawPath) {
                if (!rawFrontmatter.pathPatterns) {
                    rawFrontmatter.pathPatterns = [rawPath];
                }
                if (!rawFrontmatter.linkedPaths) {
                    rawFrontmatter.linkedPaths = [rawPath];
                }
            }
            delete rawFrontmatter.path;
        }
        if (rawFrontmatter.pathPatterns && rawFrontmatter.pathPatterns.length > 0) {
            const { sanitizePathPatterns } = await import('./capture-ignore.js');
            rawFrontmatter.pathPatterns = sanitizePathPatterns(rawFrontmatter.pathPatterns, identity.rootPath, {
                projectId,
                vaultRoot
            });
        }
        if (rawFrontmatter.linkedPaths && rawFrontmatter.linkedPaths.length > 0) {
            const { sanitizePathPatterns } = await import('./capture-ignore.js');
            rawFrontmatter.linkedPaths = sanitizePathPatterns(rawFrontmatter.linkedPaths, identity.rootPath, {
                projectId,
                vaultRoot
            }, 'linkedPaths');
        }
        if (options.kind === 'trap') {
            const classified = applyTrapClassification(rawFrontmatter, options.body);
            rawFrontmatter.layer = classified.layer;
            if (classified.module) {
                rawFrontmatter.module = classified.module;
            }
            if (classified.tags) {
                rawFrontmatter.tags = classified.tags;
            }
            if (!existingRecord) {
                if (rawFrontmatter.occurrences == null) {
                    rawFrontmatter.occurrences = 1;
                }
                if (!rawFrontmatter.lastSeen) {
                    rawFrontmatter.lastSeen = rawFrontmatter.created || now;
                }
            }
            if (rawFrontmatter.supersedes && options.frontmatter?.occurrences == null && !existingRecord) {
                const older = await getRecord({
                    projectId,
                    vaultRoot,
                    id: String(rawFrontmatter.supersedes),
                    kind: 'trap'
                });
                if (older) {
                    rawFrontmatter.occurrences = occurrenceOf(older.frontmatter) + 1;
                }
            }
        }
        const validation = validateFrontmatter(rawFrontmatter);
        if (!validation.success) {
            throw new Error(`Invalid record frontmatter: ${validation.errors.join(', ')}`);
        }
        // Spec 0056: caller-supplied AI retrieval aids are never trusted. Forged
        // or stale aids could otherwise persist in markdown/FTS and suppress
        // future refine (the body hash would look current). The background refine
        // job is the only writer. Aids carry over only when the body is unchanged
        // (metadata-only upsert); any body edit clears them for regeneration.
        {
            const fm = validation.data;
            delete fm.aiSearchTerms;
            delete fm.aiSummary;
            delete fm.aiRefineHash;
            if (existingRecord && existingRecord.body === options.body.trim()) {
                const prev = existingRecord.frontmatter;
                if (Array.isArray(prev.aiSearchTerms)) {
                    fm.aiSearchTerms = prev.aiSearchTerms
                        .filter((t) => typeof t === 'string')
                        .map((t) => t.slice(0, 80))
                        .slice(0, 20);
                }
                if (typeof prev.aiSummary === 'string' && prev.aiSummary.length > 0) {
                    fm.aiSummary = prev.aiSummary.slice(0, 500);
                }
                if (typeof prev.aiRefineHash === 'string' && prev.aiRefineHash.length > 0) {
                    fm.aiRefineHash = prev.aiRefineHash;
                }
            }
        }
        // Spec 0059 checksum on persist (AC20): every successful write stores
        // frontmatter.ioChecksum = sha256 of the canonical body (after redact,
        // before fence). Recomputed unconditionally so hybrid-apply and metadata
        // merges can never persist a stale remote checksum.
        {
            const fm = validation.data;
            fm.ioChecksum = ioChecksumHex(canonicalBodyForChecksum(options.body));
        }
        // Safety checks: protect product tree (secrets already scanned above)
        assertNotInProductRoot(filePath, identity.rootPath, identity.isGit, vaultRoot);
        // If this record supersedes an existing one, update the older record
        let superseded = false;
        if (validation.data.supersedes) {
            const olderRecord = await getRecord({
                projectId,
                vaultRoot,
                id: validation.data.supersedes,
                kind: options.kind
            });
            if (olderRecord && olderRecord.path && fs.existsSync(olderRecord.path)) {
                const updatedOlderFm = {
                    ...olderRecord.frontmatter,
                    status: 'superseded',
                    updated: now
                };
                const updatedOlderContent = serializeRecord({
                    frontmatter: updatedOlderFm,
                    body: olderRecord.body
                });
                fs.writeFileSync(olderRecord.path, updatedOlderContent, 'utf8');
                // Update superseded record in FTS index
                try {
                    const db = openIndex(vaultRoot);
                    indexRecord(db, { frontmatter: updatedOlderFm, body: olderRecord.body }, olderRecord.path);
                }
                catch {
                    // Non-blocking if index fails
                }
                superseded = true;
            }
        }
        const fileContent = serializeRecord({
            frontmatter: validation.data,
            body: options.body
        });
        fs.writeFileSync(filePath, fileContent, 'utf8');
        // Index record into SQLite FTS
        try {
            const db = openIndex(vaultRoot);
            indexRecord(db, { frontmatter: validation.data, body: options.body }, filePath);
        }
        catch {
            // Non-blocking if index fails
        }
        // Automatically update compiled views (TRAPS.md, DECISIONS.md, INDEX.md)
        rebuildCompiledViews(projectId, vaultRoot);
        commitVaultChange(`upsert ${options.kind}:${recordId}`, vaultRoot, [
            path.join('projects', projectId)
        ]);
        // Captured for the post-lock background refine enqueue below (AC13).
        refineEnqueue = {
            vaultRoot,
            projectId,
            filePath,
            id: recordId,
            kind: options.kind,
            title: typeof validation.data.title === 'string' && validation.data.title.trim().length > 0
                ? validation.data.title
                : recordId,
            body: options.body,
            tags: Array.isArray(validation.data.tags) ? validation.data.tags.map(String) : [],
            pathPatterns: Array.isArray(validation.data.pathPatterns)
                ? validation.data.pathPatterns.map(String)
                : []
        };
        return {
            id: recordId,
            kind: options.kind,
            slug,
            path: filePath,
            superseded
        };
    });
    // Background refine-on-write (spec 0056, AC13): the MCP/CLI response already
    // resolved above; the agent job never blocks it and never throws here.
    try {
        if (refineEnqueue) {
            const agent = resolveUpsertAiAgent(vaultRoot, options.aiAgent);
            if (agent) {
                const { timeoutMs, maxConcurrent } = resolveUpsertAiLimits(vaultRoot);
                enqueueRefineJob({ ...refineEnqueue, agent, timeoutMs, maxConcurrent });
            }
        }
    }
    catch {
        // Fail-open: refine must never break upsert.
    }
    return result;
}
function resolveUpsertAiAgent(vaultRoot, explicit) {
    try {
        if (explicit !== undefined)
            return explicit;
        return resolveVaultAiAgent(vaultRoot).agent;
    }
    catch {
        return null;
    }
}
function resolveUpsertAiLimits(vaultRoot) {
    try {
        const config = resolveVaultAiAgent(vaultRoot).config;
        return { timeoutMs: config.timeoutMs, maxConcurrent: config.maxConcurrent };
    }
    catch {
        return { timeoutMs: VAULT_AI_DEFAULT_TIMEOUT_MS, maxConcurrent: VAULT_AI_DEFAULT_MAX_CONCURRENT };
    }
}
/**
 * Retrieve a memory record by ID or by kind+slug.
 */
function annotateRetrievedRecord(record, vaultRoot) {
    const config = ensureVaultStructure(vaultRoot);
    return {
        ...record,
        frontmatter: annotateExpiredFrontmatter(record.frontmatter, config.ttl?.scratchDays ?? 7, config.ttl?.reviewDays ?? 14)
    };
}
export async function getRecord(options) {
    const vaultRoot = options.vaultRoot || getVaultRoot();
    const identity = resolveProjectIdentity(options.cwd || process.cwd(), { vaultRoot });
    const projectId = options.projectId || identity.projectId;
    const projectDir = path.join(vaultRoot, 'projects', projectId);
    const directLookup = options.slug || options.id;
    const lookupId = options.id || options.slug;
    if (!lookupId && !directLookup) {
        return null;
    }
    if (fs.existsSync(projectDir)) {
        // If kind and slug or id provided, check direct path
        if (options.kind && directLookup) {
            const subdir = getSubdirForKind(options.kind);
            const directPath = path.join(projectDir, subdir, `${directLookup}.md`);
            if (fs.existsSync(directPath)) {
                try {
                    const record = parseRecord(fs.readFileSync(directPath, 'utf8'), directPath);
                    return annotateRetrievedRecord(record, vaultRoot);
                }
                catch {
                    return null;
                }
            }
        }
        // Otherwise search across subdirectories
        if (lookupId) {
            const subdirs = fs.readdirSync(projectDir, { withFileTypes: true });
            for (const d of subdirs) {
                if (d.isDirectory()) {
                    const dirPath = path.join(projectDir, d.name);
                    // Check exact slug filename first
                    const directFile = path.join(dirPath, `${lookupId}.md`);
                    if (fs.existsSync(directFile)) {
                        try {
                            return annotateRetrievedRecord(parseRecord(fs.readFileSync(directFile, 'utf8'), directFile), vaultRoot);
                        }
                        catch {
                            // Continue scanning
                        }
                    }
                    // Check all files in directory for matching frontmatter id
                    const files = fs.readdirSync(dirPath);
                    for (const file of files) {
                        if (file.endsWith('.md')) {
                            const filePath = path.join(dirPath, file);
                            try {
                                const parsed = parseRecord(fs.readFileSync(filePath, 'utf8'), filePath);
                                if (parsed.frontmatter.id === lookupId) {
                                    return annotateRetrievedRecord(parsed, vaultRoot);
                                }
                            }
                            catch {
                                // Ignore unparseable
                            }
                        }
                    }
                }
            }
        }
    }
    const CROSS_PROJECT_GET_EXCLUDED = ['scratch', 'state', 'review'];
    // Fallback: search across other projects in vault if projectId was not explicitly specified
    if (!options.projectId && lookupId) {
        const projectsDir = path.join(vaultRoot, 'projects');
        if (fs.existsSync(projectsDir)) {
            const crossProjectMatches = [];
            const otherProjects = fs.readdirSync(projectsDir).filter((p) => p !== projectId);
            for (const otherProj of otherProjects) {
                const otherProjectDir = path.join(projectsDir, otherProj);
                try {
                    if (!fs.statSync(otherProjectDir).isDirectory())
                        continue;
                }
                catch {
                    continue;
                }
                if (options.kind && directLookup) {
                    if (CROSS_PROJECT_GET_EXCLUDED.includes(options.kind)) {
                        continue;
                    }
                    const subdir = getSubdirForKind(options.kind);
                    const directPath = path.join(otherProjectDir, subdir, `${directLookup}.md`);
                    if (fs.existsSync(directPath)) {
                        try {
                            const parsed = parseRecord(fs.readFileSync(directPath, 'utf8'), directPath);
                            if (!CROSS_PROJECT_GET_EXCLUDED.includes(parsed.frontmatter.kind) &&
                                (options.slug
                                    ? parsed.frontmatter.id === directLookup || parsed.frontmatter.slug === options.slug
                                    : parsed.frontmatter.id === lookupId)) {
                                crossProjectMatches.push(parsed);
                            }
                        }
                        catch {
                            // continue scanning
                        }
                    }
                }
                try {
                    const otherSubdirs = fs.readdirSync(otherProjectDir, { withFileTypes: true });
                    for (const d of otherSubdirs) {
                        if (d.isDirectory()) {
                            const kindFromDir = d.name.replace(/s$/, '');
                            if (CROSS_PROJECT_GET_EXCLUDED.includes(kindFromDir) || d.name === 'scratch' || d.name === 'state' || d.name === 'reviews' || d.name === 'scratches' || d.name === 'states') {
                                continue;
                            }
                            const dirPath = path.join(otherProjectDir, d.name);
                            const directFile = path.join(dirPath, `${lookupId}.md`);
                            if (fs.existsSync(directFile)) {
                                try {
                                    const parsed = parseRecord(fs.readFileSync(directFile, 'utf8'), directFile);
                                    if (!CROSS_PROJECT_GET_EXCLUDED.includes(parsed.frontmatter.kind) &&
                                        parsed.frontmatter.id === lookupId) {
                                        crossProjectMatches.push(parsed);
                                    }
                                }
                                catch {
                                    // continue scanning
                                }
                            }
                            const files = fs.readdirSync(dirPath);
                            for (const file of files) {
                                if (file.endsWith('.md')) {
                                    const filePath = path.join(dirPath, file);
                                    try {
                                        const parsed = parseRecord(fs.readFileSync(filePath, 'utf8'), filePath);
                                        if (!CROSS_PROJECT_GET_EXCLUDED.includes(parsed.frontmatter.kind) && parsed.frontmatter.id === lookupId) {
                                            crossProjectMatches.push(parsed);
                                        }
                                    }
                                    catch {
                                        // ignore
                                    }
                                }
                            }
                        }
                    }
                }
                catch {
                    // ignore
                }
            }
            const uniqueMatches = [
                ...new Map(crossProjectMatches.map((r) => [
                    r.path ?? `${r.frontmatter.project}:${r.frontmatter.id}`,
                    r
                ])).values()
            ];
            if (uniqueMatches.length === 1) {
                return annotateRetrievedRecord(uniqueMatches[0], vaultRoot);
            }
            if (uniqueMatches.length > 1) {
                // Ambiguous match across multiple sibling projects — fail closed
                return null;
            }
        }
    }
    return null;
}
/**
 * Append a write-only log or audit event record without overwriting previous events.
 */
export async function appendEvent(options) {
    const vaultRoot = options.vaultRoot || getVaultRoot();
    return withVaultLock(vaultRoot, async () => {
        const identity = resolveProjectIdentity(options.cwd || process.cwd(), { vaultRoot });
        const projectId = options.projectId || identity.projectId;
        ensureProjectVault(identity, vaultRoot);
        const projectDir = path.join(vaultRoot, 'projects', projectId);
        const kind = options.kind || 'log';
        const subdir = getSubdirForKind(kind);
        const targetDir = path.join(projectDir, subdir);
        if (!fs.existsSync(targetDir)) {
            fs.mkdirSync(targetDir, { recursive: true });
        }
        const now = new Date();
        const dateStr = now.toISOString().replace(/[:.]/g, '-');
        const logId = `log-${dateStr}-${process.pid}-${randomBytes(4).toString('hex')}`;
        const fileName = `${logId}.md`;
        const filePath = path.join(targetDir, fileName);
        const frontmatter = {
            id: logId,
            kind,
            project: projectId,
            status: 'active',
            created: now.toISOString(),
            updated: now.toISOString(),
            source: options.source || 'agent',
            ...(options.details || {})
        };
        // Spec 0059 checksum on persist (AC20): append stores the hex on
        // frontmatter when a body exists (the event string is the body).
        frontmatter.ioChecksum = ioChecksumHex(canonicalBodyForChecksum(options.event));
        const validation = validateFrontmatter(frontmatter);
        if (!validation.success) {
            throw new Error(`Invalid log frontmatter: ${validation.errors.join(', ')}`);
        }
        // Spec 0059 inbound (fail closed): scan event + stringified details
        // before any log file is written (AC7).
        {
            const detailsText = options.details !== undefined ? JSON.stringify(options.details) : undefined;
            const eventHit = inspectAgentIo(options.event);
            const detailsHit = inspectAgentIo(detailsText);
            if (!eventHit.ok || !detailsHit.ok) {
                logIoGuardRefusal({
                    reason: 'append refused: prompt-injection tokens',
                    flags: [...eventHit.flags, ...detailsHit.flags],
                    bodyChars: options.event.length,
                    projectId,
                    tool: 'append',
                    recordId: logId
                }, { vaultRoot });
                throw createIoGuardError('prompt-injection tokens in append payload');
            }
        }
        // Safety checks: assert no secrets and protect product tree
        assertNoSecrets(options.event, 'event log body');
        if (options.details) {
            assertNoSecrets(options.details, 'event log details');
        }
        assertNotInProductRoot(filePath, identity.rootPath, identity.isGit, vaultRoot);
        const fileContent = serializeRecord({
            frontmatter: validation.data,
            body: options.event
        });
        fs.writeFileSync(filePath, fileContent, 'utf8');
        // Index into SQLite FTS
        try {
            const db = openIndex(vaultRoot);
            indexRecord(db, { frontmatter: validation.data, body: options.event }, filePath);
        }
        catch {
            // Non-blocking
        }
        // Update compiled views
        rebuildCompiledViews(projectId, vaultRoot);
        commitVaultChange(`append ${kind}:${logId}`, vaultRoot, [path.join('projects', projectId)]);
        return {
            id: logId,
            kind,
            path: filePath,
            event: options.event
        };
    });
}
/**
 * Archive or permanently purge a memory record.
 */
export async function forgetRecord(options) {
    const vaultRoot = options.vaultRoot || getVaultRoot();
    return withVaultLock(vaultRoot, async () => {
        const identity = resolveProjectIdentity(options.cwd || process.cwd(), { vaultRoot });
        const projectId = options.projectId || identity.projectId;
        const record = await getRecord({
            cwd: options.cwd,
            projectId,
            vaultRoot,
            id: options.id,
            kind: options.kind,
            slug: options.slug
        });
        if (!record || !record.path) {
            const lookup = options.id || `${options.kind || ''}/${options.slug || ''}`;
            throw new Error(`Record not found: ${lookup}`);
        }
        assertNotInProductRoot(record.path, identity.rootPath, identity.isGit, vaultRoot);
        const id = record.frontmatter.id;
        const kind = record.frontmatter.kind;
        // Spec 0056 AC19: forgetting a record drops its pending refine job so a
        // late background write can never resurrect retrieval aids for it.
        // Purging also deletes the file, which carries the frontmatter sidecar.
        dropPendingRefineForRecord(String(id));
        if (options.purge) {
            // Permanent physical delete
            if (fs.existsSync(record.path)) {
                fs.unlinkSync(record.path);
            }
            recordTombstone(vaultRoot, projectId, kind, id, record.frontmatter.slug || id);
            try {
                const db = openIndex(vaultRoot);
                removeRecord(db, id, projectId);
            }
            catch {
                // Non-blocking
            }
            rebuildCompiledViews(projectId, vaultRoot);
            commitVaultChange(`forget purge ${kind}:${id}`, vaultRoot, [
                path.join('projects', projectId)
            ]);
            return {
                id,
                kind,
                status: 'purged',
                purged: true,
                path: record.path
            };
        }
        // Soft archive (default)
        const now = new Date().toISOString();
        const updatedFrontmatter = {
            ...record.frontmatter,
            status: 'archived',
            updated: now
        };
        const fileContent = serializeRecord({
            frontmatter: updatedFrontmatter,
            body: record.body
        });
        fs.writeFileSync(record.path, fileContent, 'utf8');
        try {
            const db = openIndex(vaultRoot);
            indexRecord(db, { frontmatter: updatedFrontmatter, body: record.body }, record.path);
        }
        catch {
            // Non-blocking
        }
        rebuildCompiledViews(projectId, vaultRoot);
        commitVaultChange(`forget archive ${kind}:${id}`, vaultRoot, [
            path.join('projects', projectId)
        ]);
        return {
            id,
            kind,
            status: 'archived',
            purged: false,
            path: record.path
        };
    });
}
export const RESOLVE_ELIGIBLE_KINDS = ['trap', 'decision', 'spec', 'plan'];
// Commit subjects use the kind-prefixed record id (`trap-<slug>` convention).
function lifecycleCommitRef(kind, id) {
    return id.startsWith(`${kind}-`) ? id : `${kind}-${id}`;
}
async function scheduleHybridPushForLifecycle(vaultRoot, projectId) {
    try {
        const { scheduleHybridPush } = await import('./hybrid-sync.js');
        scheduleHybridPush(vaultRoot, projectId);
    }
    catch {
        // Non-blocking: hybrid scheduling must never fail the local transition.
    }
}
/**
 * Mark an eligible record resolved (issue fixed), retaining its file and
 * resolution proof in frontmatter. Mirrors forgetRecord addressing/locking;
 * never deletes the file or writes a tombstone.
 */
export async function resolveRecord(options) {
    const vaultRoot = options.vaultRoot || getVaultRoot();
    return withVaultLock(vaultRoot, async () => {
        const identity = resolveProjectIdentity(options.cwd || process.cwd(), { vaultRoot });
        const projectId = options.projectId || identity.projectId;
        const record = await getRecord({
            cwd: options.cwd,
            projectId,
            vaultRoot,
            id: options.id,
            kind: options.kind,
            slug: options.slug
        });
        if (!record || !record.path) {
            const lookup = options.id || `${options.kind || ''}/${options.slug || ''}`;
            throw new Error(`Record not found: ${lookup}`);
        }
        const id = record.frontmatter.id;
        const kind = record.frontmatter.kind;
        const recordProjectId = String(record.frontmatter.project || projectId);
        if (!RESOLVE_ELIGIBLE_KINDS.includes(kind)) {
            throw new Error(`Record kind '${kind}' cannot be resolved: only trap, decision, spec, and plan records can be resolved`);
        }
        const reason = options.reason ?? options.resolutionReason;
        const pr = options.pr ?? options.resolutionPr;
        const commit = options.commit ?? options.verifiedAtSha;
        if (reason !== undefined)
            assertNoSecrets(reason, 'resolution reason');
        if (pr !== undefined)
            assertNoSecrets(pr, 'resolution pr');
        if (commit !== undefined)
            assertNoSecrets(commit, 'resolution commit');
        if (record.frontmatter.status !== 'active') {
            if (record.frontmatter.status === 'resolved') {
                return {
                    id,
                    kind,
                    status: 'resolved',
                    path: record.path,
                    alreadyResolved: true,
                    message: `Record ${id} is already resolved`
                };
            }
            throw new Error(`Record ${id} cannot be resolved from status '${record.frontmatter.status}': only active records can be resolved`);
        }
        assertNotInProductRoot(record.path, identity.rootPath, identity.isGit, vaultRoot);
        dropPendingRefineForRecord(String(id));
        const now = new Date().toISOString();
        const updatedFrontmatter = {
            ...record.frontmatter,
            status: 'resolved',
            updated: now,
            resolvedAt: now,
            ...(reason !== undefined ? { resolutionReason: reason } : {}),
            ...(pr !== undefined ? { resolutionPr: pr } : {}),
            ...(commit !== undefined ? { verifiedAtSha: commit } : {})
        };
        fs.writeFileSync(record.path, serializeRecord({ frontmatter: updatedFrontmatter, body: record.body }), 'utf8');
        try {
            const db = openIndex(vaultRoot);
            indexRecord(db, { frontmatter: updatedFrontmatter, body: record.body }, record.path);
        }
        catch {
            // Non-blocking
        }
        rebuildCompiledViews(recordProjectId, vaultRoot);
        commitVaultChange(`resolve ${kind}:${lifecycleCommitRef(kind, id)}`, vaultRoot, [path.join('projects', recordProjectId)], {
            force: true
        });
        await scheduleHybridPushForLifecycle(vaultRoot, recordProjectId);
        return {
            id,
            kind,
            status: 'resolved',
            path: record.path
        };
    });
}
/**
 * Return a resolved record to active, clearing the active resolution fields
 * and appending the cycle to resolutionHistory (verifiedAtSha is retained).
 */
export async function reactivateRecord(options) {
    const vaultRoot = options.vaultRoot || getVaultRoot();
    return withVaultLock(vaultRoot, async () => {
        const identity = resolveProjectIdentity(options.cwd || process.cwd(), { vaultRoot });
        const projectId = options.projectId || identity.projectId;
        const record = await getRecord({
            cwd: options.cwd,
            projectId,
            vaultRoot,
            id: options.id,
            kind: options.kind,
            slug: options.slug
        });
        if (!record || !record.path) {
            const lookup = options.id || `${options.kind || ''}/${options.slug || ''}`;
            throw new Error(`Record not found: ${lookup}`);
        }
        const id = record.frontmatter.id;
        const kind = record.frontmatter.kind;
        const recordProjectId = String(record.frontmatter.project || projectId);
        if (!RESOLVE_ELIGIBLE_KINDS.includes(kind)) {
            throw new Error(`Record kind '${kind}' cannot be reactivated: only trap, decision, spec, and plan records can be reactivated`);
        }
        if (record.frontmatter.status !== 'resolved') {
            if (record.frontmatter.status === 'active') {
                return {
                    id,
                    kind,
                    status: 'active',
                    path: record.path,
                    alreadyActive: true,
                    message: `Record ${id} is already active`
                };
            }
            throw new Error(`Record ${id} cannot be reactivated from status '${record.frontmatter.status}': only resolved records can be reactivated`);
        }
        assertNotInProductRoot(record.path, identity.rootPath, identity.isGit, vaultRoot);
        dropPendingRefineForRecord(String(id));
        const now = new Date().toISOString();
        const fm = record.frontmatter;
        const history = Array.isArray(fm.resolutionHistory)
            ? [...fm.resolutionHistory]
            : [];
        if (fm.status === 'resolved' ||
            fm.resolvedAt !== undefined ||
            fm.resolutionReason !== undefined ||
            fm.resolutionPr !== undefined) {
            const entry = { reactivatedAt: now };
            if (fm.resolvedAt !== undefined)
                entry.resolvedAt = String(fm.resolvedAt);
            if (fm.resolutionReason !== undefined)
                entry.resolutionReason = String(fm.resolutionReason);
            if (fm.resolutionPr !== undefined)
                entry.resolutionPr = String(fm.resolutionPr);
            if (fm.verifiedAtSha !== undefined)
                entry.verifiedAtSha = String(fm.verifiedAtSha);
            history.push(entry);
        }
        const updatedFrontmatter = {
            ...fm,
            status: 'active',
            updated: now,
            ...(history.length > 0 ? { resolutionHistory: history } : {})
        };
        delete updatedFrontmatter.resolvedAt;
        delete updatedFrontmatter.resolutionReason;
        delete updatedFrontmatter.resolutionPr;
        fs.writeFileSync(record.path, serializeRecord({ frontmatter: updatedFrontmatter, body: record.body }), 'utf8');
        try {
            const db = openIndex(vaultRoot);
            indexRecord(db, { frontmatter: updatedFrontmatter, body: record.body }, record.path);
        }
        catch {
            // Non-blocking
        }
        rebuildCompiledViews(recordProjectId, vaultRoot);
        commitVaultChange(`reactivate ${kind}:${lifecycleCommitRef(kind, id)}`, vaultRoot, [path.join('projects', recordProjectId)], {
            force: true
        });
        await scheduleHybridPushForLifecycle(vaultRoot, recordProjectId);
        return {
            id,
            kind,
            status: 'active',
            path: record.path
        };
    });
}
export function backfillTrapRecurrence(options) {
    const vaultRoot = options.vaultRoot || getVaultRoot();
    return withVaultLockSync(vaultRoot, () => {
        const identity = resolveProjectIdentity(options.cwd || process.cwd(), { vaultRoot });
        const projectId = options.projectId || identity.projectId;
        const records = listProjectRecords(vaultRoot, projectId);
        let updated = 0;
        const db = openIndex(vaultRoot);
        for (const record of records) {
            if (record.frontmatter.kind !== 'trap' || !record.path)
                continue;
            const classified = applyTrapClassification(record.frontmatter, record.body);
            const next = {
                ...record.frontmatter,
                layer: record.frontmatter.layer || classified.layer,
                occurrences: occurrenceOf(record.frontmatter),
                lastSeen: lastSeenOf(record.frontmatter)
            };
            if (!next.module && classified.module) {
                next.module = classified.module;
            }
            if (classified.tags) {
                next.tags = classified.tags;
            }
            for (const key of Object.keys(next)) {
                if (next[key] === undefined) {
                    delete next[key];
                }
            }
            const changed = next.layer !== record.frontmatter.layer ||
                next.module !== record.frontmatter.module ||
                next.occurrences !== record.frontmatter.occurrences ||
                next.lastSeen !== record.frontmatter.lastSeen ||
                JSON.stringify(next.tags || []) !== JSON.stringify(record.frontmatter.tags || []);
            if (!changed)
                continue;
            fs.writeFileSync(record.path, serializeRecord({ frontmatter: next, body: record.body }), 'utf8');
            try {
                indexRecord(db, { frontmatter: next, body: record.body }, record.path);
            }
            catch {
                // Non-blocking if index fails; doctor --rebuild can repair FTS
            }
            updated += 1;
        }
        if (updated > 0) {
            rebuildCompiledViews(projectId, vaultRoot);
            commitVaultChange(`backfill trap recurrence ${projectId}`, vaultRoot, [
                path.join('projects', projectId)
            ]);
        }
        return { updated, projectId };
    });
}
//# sourceMappingURL=store.js.map