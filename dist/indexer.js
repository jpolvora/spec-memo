import * as fs from 'node:fs';
import * as path from 'node:path';
import { getVaultRoot, withVaultLock, getVaultProjects, ensureVaultStructure } from './vault.js';
import { resolveProjectIdentity } from './identity.js';
import { isPathIgnored, resolveCaptureProductRoot } from './capture-ignore.js';
import { createSqliteDatabase } from './sqlite.js';
import { parseRecord } from './schema.js';
import { compareSearchHits, occurrenceOf, lastSeenOf, hitCountOf, lastHitOf, compareHitsSearch, applyTrapClassification } from './recurrence.js';
import { helpfulCountOf, staleCountOf, salienceMultiplier, isFlaggedStale, parseRecordLinks } from './salience.js';
import { computeSearchExplain } from './ranking-explain.js';
import { applySearchExpirationFilter } from './expiration.js';
import { inferSearchIntent, intentKindBoost } from './retrieval-lens.js';
const dbPool = new Map();
/** Statuses treated as inactive for default search: resolved plus archived plus superseded (spec 00100 AC4). */
export const INACTIVE_RECORD_STATUSES = ['resolved', 'archived', 'superseded'];
/** Shared inactive predicate for every search sort mode (spec 00100 AC4). */
export function isInactiveRecordStatus(status) {
    return typeof status === 'string' && INACTIVE_RECORD_STATUSES.includes(status);
}
function searchIntentForQuery(query) {
    return inferSearchIntent(query);
}
function boostedSortRank(rank, kind, intent) {
    return rank * intentKindBoost(intent, kind);
}
function compareHitsWithIntent(a, b, intent) {
    const cmp = compareHitsSearch(a, b);
    if (cmp !== 0)
        return cmp;
    const boostA = intentKindBoost(intent, a.kind);
    const boostB = intentKindBoost(intent, b.kind);
    if (boostB !== boostA)
        return boostB > boostA ? 1 : -1;
    return String(a.id).localeCompare(String(b.id));
}
function attachSearchExplain(hit, fm, options, intent) {
    if (!options.explain)
        return;
    hit.explain = computeSearchExplain(fm, {
        ftsRank: hit.rank,
        pathFilter: options.path,
        pathPatterns: hit.pathPatterns,
        sort: options.sort,
        hit,
        query: options.query,
        intentLens: intent,
        includeLensFields: true
    });
}
/**
 * Open or initialize the SQLite FTS5 database in the vault root.
 */
export function openIndex(vaultRoot = getVaultRoot()) {
    const dbPath = path.join(vaultRoot, 'memo.sqlite');
    let db = dbPool.get(dbPath);
    if (db && db.open) {
        return db;
    }
    if (!fs.existsSync(vaultRoot)) {
        fs.mkdirSync(vaultRoot, { recursive: true });
    }
    db = createSqliteDatabase(dbPath);
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    // Virtual FTS5 table
    db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS records_fts USING fts5(
      id,
      projectId UNINDEXED,
      kind UNINDEXED,
      status UNINDEXED,
      title,
      tags,
      pathPatterns,
      body,
      filepath UNINDEXED,
      updated UNINDEXED,
      tokenize = 'porter ascii'
    );
  `);
    db.exec(`
    CREATE TABLE IF NOT EXISTS record_links (
      source_id TEXT NOT NULL,
      target_id TEXT NOT NULL,
      link_type TEXT NOT NULL,
      source_project TEXT NOT NULL,
      PRIMARY KEY (source_id, target_id, link_type)
    );
  `);
    dbPool.set(dbPath, db);
    return db;
}
/**
 * Close active database connection(s) if open.
 */
export function closeIndex(vaultRoot) {
    if (vaultRoot) {
        const dbPath = path.join(vaultRoot, 'memo.sqlite');
        const db = dbPool.get(dbPath);
        if (db && db.open) {
            db.close();
        }
        dbPool.delete(dbPath);
    }
    else {
        for (const [, db] of dbPool.entries()) {
            if (db && db.open) {
                db.close();
            }
        }
        dbPool.clear();
    }
}
/**
 * FTS document text (spec 0056 Notes): title + tags + body + AI searchTerms
 * + AI summary. Markdown stays SoT; aids only widen lexical recall.
 */
export function ftsBodyForRecord(record) {
    const parts = [record.body || ''];
    const fm = record.frontmatter;
    if (Array.isArray(fm.aiSearchTerms)) {
        const terms = fm.aiSearchTerms.filter((t) => typeof t === 'string').join(' ');
        if (terms.trim().length > 0)
            parts.push(terms);
    }
    if (typeof fm.aiSummary === 'string' && fm.aiSummary.trim().length > 0) {
        parts.push(fm.aiSummary);
    }
    return parts.join('\n');
}
/**
 * Index or update a single record in the FTS table.
 */
export function indexRecord(db, record, filepath) {
    const fm = record.frontmatter;
    const id = fm.id;
    const projectId = fm.project;
    const kind = fm.kind;
    const status = fm.status || 'active';
    const title = fm.title || '';
    const tags = (fm.tags || []).join(' ');
    const pathPatterns = (fm.pathPatterns || []).join(' ');
    const body = ftsBodyForRecord(record);
    const updated = fm.updated || new Date().toISOString();
    // Converge on one FTS row for this logical write: delete by filepath (id rename
    // at same path) OR by id (same id indexed at a new filepath / file move).
    const prevRows = db
        .prepare('SELECT id FROM records_fts WHERE projectId = ? AND (id = ? OR filepath = ?)')
        .all(projectId, id, filepath);
    db.prepare('DELETE FROM records_fts WHERE projectId = ? AND (id = ? OR filepath = ?)').run(projectId, id, filepath);
    for (const row of prevRows) {
        if (String(row.id) !== String(id)) {
            db.prepare('DELETE FROM record_links WHERE source_id = ? AND source_project = ?').run(String(row.id), projectId);
        }
    }
    const ins = db.prepare(`
    INSERT INTO records_fts (id, projectId, kind, status, title, tags, pathPatterns, body, filepath, updated)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
    ins.run(id, projectId, kind, status, title, tags, pathPatterns, body, filepath, updated);
    syncRecordLinks(db, fm);
}
function syncRecordLinks(db, fm) {
    const sourceId = String(fm.id);
    const sourceProject = String(fm.project);
    const del = db.prepare('DELETE FROM record_links WHERE source_id = ? AND source_project = ?');
    del.run(sourceId, sourceProject);
    const links = parseRecordLinks(fm);
    if (links.length === 0)
        return;
    const ins = db.prepare(`
    INSERT OR REPLACE INTO record_links (source_id, target_id, link_type, source_project)
    VALUES (?, ?, ?, ?)
  `);
    for (const link of links) {
        ins.run(sourceId, link.target, link.type, sourceProject);
    }
}
export function findActiveSemanticContradictions(vaultRoot = getVaultRoot()) {
    const db = openIndex(vaultRoot);
    const rows = db
        .prepare(`
      SELECT rl.source_id AS sourceId, rl.target_id AS targetId
      FROM record_links rl
      INNER JOIN records_fts src ON src.id = rl.source_id AND src.projectId = rl.source_project
      INNER JOIN records_fts tgt ON tgt.id = rl.target_id AND tgt.projectId = rl.source_project
      WHERE rl.link_type = 'contradicts'
        AND src.status = 'active'
        AND tgt.status = 'active'
    `)
        .all();
    const titleFor = (id) => {
        const row = db
            .prepare('SELECT title FROM records_fts WHERE id = ? LIMIT 1')
            .get(id);
        return row?.title || undefined;
    };
    return rows.map((row) => ({
        sourceId: row.sourceId,
        targetId: row.targetId,
        sourceTitle: titleFor(row.sourceId),
        targetTitle: titleFor(row.targetId)
    }));
}
export function getRecordLinkGraph(recordId, vaultRoot = getVaultRoot(), projectId) {
    const db = openIndex(vaultRoot);
    const incomingRows = db
        .prepare(`
      SELECT rl.source_id AS sourceId, rl.link_type AS type, src.title AS sourceTitle
      FROM record_links rl
      LEFT JOIN records_fts src ON src.id = rl.source_id AND src.projectId = rl.source_project
      WHERE rl.target_id = ?${projectId ? ' AND rl.source_project = ?' : ''}
    `)
        .all(...(projectId ? [recordId, projectId] : [recordId]));
    let outgoing = [];
    for (const project of getVaultProjects(vaultRoot)) {
        if (projectId && project.id !== projectId)
            continue;
        for (const record of listProjectMarkdownRecords(vaultRoot, project.id)) {
            if (String(record.frontmatter.id) === recordId) {
                outgoing = parseRecordLinks(record.frontmatter);
                break;
            }
        }
    }
    return { outgoing, incoming: incomingRows };
}
function enrichHitSalience(hit, fm) {
    hit.helpfulCount = helpfulCountOf(fm);
    hit.staleCount = staleCountOf(fm);
    if (isFlaggedStale(fm)) {
        hit.flaggedStale = true;
    }
    const mult = salienceMultiplier(fm);
    if (mult < 1 && hit.rank !== undefined) {
        hit.rank = hit.rank * mult;
    }
}
/**
 * Remove a record from the FTS index.
 */
export function removeRecord(db, id, projectId) {
    if (projectId) {
        db.prepare('DELETE FROM records_fts WHERE id = ? AND projectId = ?').run(id, projectId);
    }
    else {
        db.prepare('DELETE FROM records_fts WHERE id = ?').run(id);
    }
}
/**
 * Match a file path against a glob-style pattern (e.g. src/db/*.ts, src/**\/*.ts).
 */
export function matchesPathPattern(filePath, pattern) {
    const normPath = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
    const normPattern = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
    if (normPath === normPattern || normPattern === '*' || normPattern === '**') {
        return true;
    }
    const GLOB_GLOBSTAR_SLASH = '___GLOBSTAR_SLASH___';
    const GLOB_GLOBSTAR = '___GLOBSTAR___';
    const GLOB_STAR = '___STAR___';
    const GLOB_QUESTION = '___QUESTION___';
    const tokenized = normPattern
        .replace(/\*\*\//g, GLOB_GLOBSTAR_SLASH)
        .replace(/\*\*/g, GLOB_GLOBSTAR)
        .replace(/\*/g, GLOB_STAR)
        .replace(/\?/g, GLOB_QUESTION);
    const escaped = tokenized.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    const regexStr = escaped
        .replace(new RegExp(GLOB_GLOBSTAR_SLASH, 'g'), '(?:.+/)?')
        .replace(new RegExp(GLOB_GLOBSTAR, 'g'), '.*')
        .replace(new RegExp(GLOB_STAR, 'g'), '[^/]*')
        .replace(new RegExp(GLOB_QUESTION, 'g'), '[^/]');
    try {
        const regex = new RegExp(`^${regexStr}$`);
        return regex.test(normPath);
    }
    catch {
        return false;
    }
}
/**
 * Test if a file path matches any pattern in a list.
 */
export function matchesAnyPattern(filePath, patterns) {
    if (!patterns || patterns.length === 0) {
        return false;
    }
    return patterns.some((p) => matchesPathPattern(filePath, p));
}
/**
 * Sanitize a search query for FTS5 execution.
 */
export function sanitizeFtsQuery(rawQuery) {
    const trimmed = rawQuery.trim();
    if (!trimmed)
        return '';
    // If already wrapped in quotes as a phrase, keep quotes clean
    if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length > 2) {
        const inner = trimmed.slice(1, -1).replace(/"/g, '""');
        return `"${inner}"`;
    }
    // Split into tokens
    const tokens = trimmed.split(/\s+/).filter(Boolean);
    const formatted = [];
    for (const token of tokens) {
        const upper = token.toUpperCase();
        if (upper === 'AND' || upper === 'OR' || upper === 'NOT') {
            formatted.push(upper);
            continue;
        }
        // Strip characters that disrupt FTS5 syntax
        const cleaned = token.replace(/[*"':()^]/g, '');
        if (cleaned.length > 0) {
            formatted.push(`"${cleaned}"*`);
        }
    }
    return formatted.join(' ');
}
/**
 * AC1: Compute term-frequency vector similarity between query and record content.
 */
export function calculateVectorSimilarity(text1, text2) {
    const getTokens = (t) => t.toLowerCase().replace(/[^\w\s]/g, ' ').split(/\s+/).filter((w) => w.length > 1);
    const tokens1 = getTokens(text1);
    const tokens2 = getTokens(text2);
    if (tokens1.length === 0 || tokens2.length === 0)
        return 0;
    const freq1 = new Map();
    const freq2 = new Map();
    for (const t of tokens1)
        freq1.set(t, (freq1.get(t) || 0) + 1);
    for (const t of tokens2)
        freq2.set(t, (freq2.get(t) || 0) + 1);
    let dotProduct = 0;
    for (const [token, count1] of freq1.entries()) {
        const count2 = freq2.get(token) || 0;
        dotProduct += count1 * count2;
    }
    let mag1 = 0;
    for (const count of freq1.values())
        mag1 += count * count;
    let mag2 = 0;
    for (const count of freq2.values())
        mag2 += count * count;
    if (mag1 === 0 || mag2 === 0)
        return 0;
    return dotProduct / (Math.sqrt(mag1) * Math.sqrt(mag2));
}
function listProjectMarkdownRecords(vaultRoot, projectId) {
    const projectDir = path.join(vaultRoot, 'projects', projectId);
    if (!fs.existsSync(projectDir))
        return [];
    const results = [];
    for (const entry of fs.readdirSync(projectDir, { withFileTypes: true })) {
        if (!entry.isDirectory())
            continue;
        const subDir = path.join(projectDir, entry.name);
        for (const file of fs.readdirSync(subDir)) {
            if (!file.endsWith('.md') || file.includes('.conflict.'))
                continue;
            const filePath = path.join(subDir, file);
            try {
                results.push(parseRecord(fs.readFileSync(filePath, 'utf8'), filePath));
            }
            catch {
                // skip unreadable / invalid
            }
        }
    }
    return results;
}
/**
 * Full-set ranking for occurrences or hits (aligned with `memo rank`).
 * Avoids FTS/updated-DESC pre-caps that drop stale high-count records.
 */
function searchIndexByFullScanRank(options, vaultRoot, targetProjectId, mode) {
    const projectIds = options.crossProject
        ? getVaultProjects(vaultRoot).map((p) => p.id)
        : targetProjectId
            ? [targetProjectId]
            : [];
    const limit = options.limit && options.limit > 0 ? options.limit : 50;
    const statusFilter = options.status;
    const kinds = options.kinds;
    const query = (options.query || '').trim().toLowerCase();
    const searchIntent = searchIntentForQuery(options.query || '');
    const hits = [];
    const expCtx = resolveExpirationContext(options, vaultRoot);
    for (const projectId of projectIds) {
        for (const record of listProjectMarkdownRecords(vaultRoot, projectId)) {
            const fm = record.frontmatter;
            const exp = passesExpirationForRecord(fm, expCtx);
            if (!exp.include)
                continue;
            if (kinds && kinds.length > 0 && !kinds.includes(fm.kind))
                continue;
            if (!kinds && options.crossProject && ['scratch', 'state', 'review'].includes(fm.kind)) {
                continue;
            }
            if (!kinds && !options.crossProject && !options.includeScratch && fm.kind === 'scratch') {
                continue;
            }
            if (statusFilter) {
                if (fm.status !== statusFilter)
                    continue;
            }
            else if (options.includeInactive) {
                // Opt-in: active plus inactive; other statuses keep their prior excluded-by-default treatment.
                if (fm.status !== 'active' && !isInactiveRecordStatus(fm.status))
                    continue;
            }
            else if (fm.status !== 'active') {
                // Default occurrences/hits keep the prior active-only treatment, which also excludes inactive.
                continue;
            }
            if (options.tags && options.tags.length > 0) {
                const tags = Array.isArray(fm.tags) ? fm.tags.map(String) : [];
                if (!options.tags.every((t) => tags.includes(t)))
                    continue;
            }
            const patterns = Array.isArray(fm.pathPatterns) ? fm.pathPatterns.map(String) : [];
            if (options.path && !matchesAnyPattern(options.path, patterns))
                continue;
            if (query) {
                const haystack = `${fm.title || ''} ${fm.id || ''} ${(fm.tags || []).join(' ')} ${record.body}`.toLowerCase();
                if (!haystack.includes(query))
                    continue;
            }
            const classified = applyTrapClassification(fm, record.body);
            const hit = {
                id: String(fm.id),
                projectId: String(fm.project || projectId),
                kind: fm.kind,
                status: fm.status,
                title: typeof fm.title === 'string' ? fm.title : undefined,
                tags: Array.isArray(fm.tags) ? fm.tags.map(String) : undefined,
                pathPatterns: patterns.length > 0 ? patterns : undefined,
                filepath: record.path || '',
                updated: typeof fm.updated === 'string' ? fm.updated : undefined,
                occurrences: occurrenceOf(fm),
                lastSeen: lastSeenOf(fm) || undefined,
                hits: hitCountOf(fm),
                lastHit: lastHitOf(fm) || null,
                layer: (fm.layer || classified.layer),
                severity: fm.severity
            };
            if (exp.expired)
                hit.expired = true;
            enrichHitSalience(hit, fm);
            attachSearchExplain(hit, fm, options, searchIntent);
            hits.push(hit);
        }
    }
    if (mode === 'hits') {
        if (searchIntent !== 'none') {
            hits.sort((a, b) => compareHitsWithIntent(a, b, searchIntent));
        }
        else {
            hits.sort(compareHitsSearch);
        }
    }
    else {
        hits.sort(compareSearchHits);
    }
    return hits.slice(0, limit);
}
function resolveExpirationContext(options, vaultRoot) {
    const config = ensureVaultStructure(vaultRoot);
    return {
        includeExpired: options.includeExpired,
        asOf: options.asOf,
        scratchDays: config.ttl?.scratchDays ?? 7,
        reviewDays: config.ttl?.reviewDays ?? 14
    };
}
function passesExpirationForRecord(fm, ctx) {
    return applySearchExpirationFilter(fm, ctx);
}
/**
 * Search memory records via SQLite FTS5 index.
 */
export function searchIndex(options) {
    const vaultRoot = options.vaultRoot || getVaultRoot();
    let targetProjectId = options.projectId;
    if (!targetProjectId && !options.crossProject) {
        const identity = resolveProjectIdentity(options.cwd || process.cwd(), { vaultRoot });
        targetProjectId = identity.projectId;
    }
    if (options.path) {
        const root = resolveCaptureProductRoot({
            cwd: options.cwd,
            projectId: targetProjectId,
            vaultRoot
        });
        if (isPathIgnored(options.path, root, { projectId: targetProjectId, vaultRoot })) {
            return [];
        }
    }
    const sortMode = options.sort || 'relevance';
    // Occurrences / hits ranking must evaluate the full active set (same semantics as `memo rank`),
    // not an updated-DESC / FTS-relevance pre-cap. Skip FTS for these sort paths.
    if (sortMode === 'occurrences' || sortMode === 'hits') {
        const defaultHitsKinds = ['trap', 'decision', 'spec', 'plan'];
        return searchIndexByFullScanRank({
            ...options,
            kinds: options.kinds && options.kinds.length > 0
                ? options.kinds
                : sortMode === 'occurrences'
                    ? ['trap']
                    : defaultHitsKinds
        }, vaultRoot, targetProjectId, sortMode);
    }
    const db = openIndex(vaultRoot);
    let embeddingsConfig = undefined;
    const configPath = path.join(vaultRoot, 'config.json');
    if (fs.existsSync(configPath)) {
        try {
            const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
            if (cfg.embeddings?.enabled) {
                embeddingsConfig = cfg.embeddings;
            }
        }
        catch {
            // Ignore config read error
        }
    }
    const clauses = [];
    const params = [];
    if (targetProjectId && !options.crossProject) {
        clauses.push('projectId = ?');
        params.push(targetProjectId);
    }
    if (options.kinds && options.kinds.length > 0) {
        const placeholders = options.kinds.map(() => '?').join(', ');
        clauses.push(`kind IN (${placeholders})`);
        params.push(...options.kinds);
    }
    else if (options.crossProject) {
        clauses.push("kind NOT IN ('scratch', 'state', 'review')");
    }
    else if (!options.includeScratch) {
        clauses.push("kind != 'scratch'");
    }
    if (options.status) {
        clauses.push('status = ?');
        params.push(options.status);
    }
    else if (options.includeInactive) {
        // Opt-in: active plus inactive only, matching the full-scan path.
        const allowed = ['active', ...INACTIVE_RECORD_STATUSES];
        clauses.push(`status IN (${allowed.map(() => '?').join(', ')})`);
        params.push(...allowed);
    }
    else {
        // Default: active only, matching the full-scan path (occurrences/hits)
        // and bootstrap gathering. Paused/shipped/completed records stay
        // reachable through an explicit status filter.
        clauses.push('status = ?');
        params.push('active');
    }
    const rawQuery = (options.query || '').trim();
    const searchIntent = searchIntentForQuery(rawQuery);
    const hasFtsQuery = rawQuery.length > 0;
    let ftsQuery = '';
    if (hasFtsQuery) {
        ftsQuery = sanitizeFtsQuery(rawQuery);
        if (ftsQuery) {
            clauses.push('records_fts MATCH ?');
            params.push(ftsQuery);
        }
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = options.limit && options.limit > 0 ? options.limit : 50;
    const sort = options.sort || 'relevance';
    const batchSize = Math.max(limit * 4, 100);
    function buildQuerySql(fetchLimit, offset) {
        if (hasFtsQuery && ftsQuery) {
            return `
        SELECT
          id,
          projectId,
          kind,
          status,
          title,
          tags,
          pathPatterns,
          body,
          filepath,
          updated,
          snippet(records_fts, 7, '', '', '...', 24) AS snippet,
          rank
        FROM records_fts
        ${whereSql}
        ORDER BY rank
        LIMIT ${fetchLimit} OFFSET ${offset}
      `;
        }
        const orderSql = sort === 'updated' ? 'ORDER BY updated DESC' : 'ORDER BY updated DESC';
        return `
      SELECT
        id,
        projectId,
        kind,
        status,
        title,
        tags,
        pathPatterns,
        body,
        filepath,
        updated,
        '' AS snippet,
        0 AS rank
      FROM records_fts
      ${whereSql}
      ${orderSql}
      LIMIT ${fetchLimit} OFFSET ${offset}
    `;
    }
    function fetchRows(offset, fetchLimit) {
        try {
            return db.prepare(buildQuerySql(fetchLimit, offset)).all(...params);
        }
        catch {
            if (!hasFtsQuery || !ftsQuery)
                return [];
            try {
                const fallbackClauses = clauses.filter((c) => !c.includes('MATCH'));
                const fallbackParams = params.filter((p) => p !== ftsQuery);
                const fallbackWhere = fallbackClauses.length > 0 ? `WHERE ${fallbackClauses.join(' AND ')}` : '';
                const fallbackSql = `
          SELECT id, projectId, kind, status, title, tags, pathPatterns, body, filepath, updated, '' AS snippet, 0 AS rank
          FROM records_fts
          ${fallbackWhere}
          ORDER BY updated DESC
          LIMIT ${fetchLimit} OFFSET ${offset}
        `;
                return db.prepare(fallbackSql).all(...fallbackParams);
            }
            catch {
                return [];
            }
        }
    }
    const results = [];
    const expCtx = resolveExpirationContext(options, vaultRoot);
    let offset = 0;
    while (results.length < limit) {
        const rows = fetchRows(offset, batchSize);
        if (rows.length === 0)
            break;
        for (const row of rows) {
            const tagsArr = row.tags ? row.tags.split(/\s+/).filter(Boolean) : [];
            const patternsArr = row.pathPatterns ? row.pathPatterns.split(/\s+/).filter(Boolean) : [];
            // Filter by tags if specified
            if (options.tags && options.tags.length > 0) {
                const hasAllTags = options.tags.every((t) => tagsArr.includes(t));
                if (!hasAllTags) {
                    continue;
                }
            }
            // Filter by path if specified
            if (options.path) {
                const matchesPath = matchesAnyPattern(options.path, patternsArr);
                if (!matchesPath) {
                    continue;
                }
            }
            // Embeddings vector similarity filtering if enabled
            if (embeddingsConfig && rawQuery) {
                const targetText = `${row.title} ${row.tags} ${row.body || ''}`;
                const sim = calculateVectorSimilarity(rawQuery, targetText);
                const minSim = embeddingsConfig.minSimilarity ?? 0.3;
                if (sim < minSim) {
                    continue;
                }
            }
            let expiredBadge = false;
            if (row.filepath && fs.existsSync(row.filepath)) {
                try {
                    const record = parseRecord(fs.readFileSync(row.filepath, 'utf8'), row.filepath);
                    const exp = passesExpirationForRecord(record.frontmatter, expCtx);
                    if (!exp.include)
                        continue;
                    expiredBadge = exp.expired;
                }
                catch {
                    // fail open on unreadable records
                }
            }
            results.push({
                id: row.id,
                projectId: row.projectId,
                kind: row.kind,
                status: row.status,
                title: row.title || undefined,
                tags: tagsArr.length > 0 ? tagsArr : undefined,
                pathPatterns: patternsArr.length > 0 ? patternsArr : undefined,
                filepath: row.filepath,
                snippet: row.snippet || undefined,
                rank: row.rank,
                updated: row.updated || undefined,
                expired: expiredBadge || undefined
            });
            if (results.length >= limit) {
                break;
            }
        }
        offset += rows.length;
        if (rows.length < batchSize)
            break;
    }
    for (const hit of results) {
        try {
            if (hit.filepath && fs.existsSync(hit.filepath)) {
                const record = parseRecord(fs.readFileSync(hit.filepath, 'utf8'), hit.filepath);
                hit.hits = hitCountOf(record.frontmatter);
                hit.lastHit = lastHitOf(record.frontmatter) || null;
                hit.occurrences = occurrenceOf(record.frontmatter);
                hit.lastSeen = lastSeenOf(record.frontmatter) || undefined;
                const exp = passesExpirationForRecord(record.frontmatter, expCtx);
                if (exp.expired)
                    hit.expired = true;
                enrichHitSalience(hit, record.frontmatter);
                attachSearchExplain(hit, record.frontmatter, options, searchIntent);
            }
            else {
                hit.hits = 0;
                hit.lastHit = null;
                attachSearchExplain(hit, {}, options, searchIntent);
            }
        }
        catch {
            hit.hits = hit.hits ?? 0;
            hit.lastHit = hit.lastHit ?? null;
            attachSearchExplain(hit, {}, options, searchIntent);
        }
    }
    if (searchIntent !== 'none') {
        if (sort === 'updated') {
            results.sort((a, b) => {
                const upd = String(b.updated || '').localeCompare(String(a.updated || ''));
                if (upd !== 0)
                    return upd;
                const boostA = intentKindBoost(searchIntent, a.kind);
                const boostB = intentKindBoost(searchIntent, b.kind);
                if (boostB !== boostA)
                    return boostB > boostA ? 1 : -1;
                return String(a.id).localeCompare(String(b.id));
            });
        }
        else if (hasFtsQuery && ftsQuery) {
            results.sort((a, b) => {
                const rankA = boostedSortRank(a.rank ?? 0, a.kind, searchIntent);
                const rankB = boostedSortRank(b.rank ?? 0, b.kind, searchIntent);
                if (rankA !== rankB)
                    return rankA - rankB;
                return String(a.id).localeCompare(String(b.id));
            });
        }
    }
    else if (sort === 'updated') {
        results.sort((a, b) => String(b.updated || '').localeCompare(String(a.updated || '')));
    }
    else if (hasFtsQuery && ftsQuery) {
        results.sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0));
    }
    return results;
}
export function searchRecords(vaultRoot = getVaultRoot(), options = {}) {
    return searchIndex({
        vaultRoot,
        query: options.query,
        projectId: options.projectId,
        kinds: options.kinds,
        limit: options.limit
    });
}
/**
 * Rebuild the entire SQLite FTS index from vault Markdown files.
 */
export async function rebuildIndex(vaultRoot = getVaultRoot()) {
    return withVaultLock(vaultRoot, async () => {
        const db = openIndex(vaultRoot);
        const projectsDir = path.join(vaultRoot, 'projects');
        if (!fs.existsSync(projectsDir)) {
            db.prepare('DELETE FROM records_fts').run();
            return { indexed: 0 };
        }
        const recordsToIndex = [];
        const projectDirs = fs.readdirSync(projectsDir, { withFileTypes: true });
        for (const proj of projectDirs) {
            if (proj.isDirectory()) {
                const projectPath = path.join(projectsDir, proj.name);
                const subdirs = fs.readdirSync(projectPath, { withFileTypes: true });
                for (const subdir of subdirs) {
                    if (subdir.isDirectory()) {
                        const subPath = path.join(projectPath, subdir.name);
                        const files = fs.readdirSync(subPath);
                        for (const file of files) {
                            if (file.endsWith('.md')) {
                                const filePath = path.join(subPath, file);
                                try {
                                    const content = fs.readFileSync(filePath, 'utf8');
                                    const parsed = parseRecord(content, filePath);
                                    recordsToIndex.push({ record: parsed, filepath: filePath });
                                }
                                catch {
                                    // Ignore unparseable files
                                }
                            }
                        }
                    }
                }
            }
        }
        const rebuildTx = db.transaction(() => {
            db.prepare('DELETE FROM records_fts').run();
            db.prepare('DELETE FROM record_links').run();
            const ins = db.prepare(`
      INSERT INTO records_fts (id, projectId, kind, status, title, tags, pathPatterns, body, filepath, updated)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
            for (const item of recordsToIndex) {
                const fm = item.record.frontmatter;
                const tags = (fm.tags || []).join(' ');
                const pathPatterns = (fm.pathPatterns || []).join(' ');
                ins.run(fm.id, fm.project, fm.kind, fm.status || 'active', fm.title || '', tags, pathPatterns, ftsBodyForRecord(item.record), item.filepath, fm.updated || new Date().toISOString());
                syncRecordLinks(db, fm);
            }
        });
        rebuildTx();
        return { indexed: recordsToIndex.length };
    });
}
//# sourceMappingURL=indexer.js.map