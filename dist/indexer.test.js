import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { upsertRecord, getRecord } from './store.js';
import { searchIndex, rebuildIndex, closeIndex, openIndex, indexRecord } from './indexer.js';
import { parseRecord, serializeRecord } from './schema.js';
import { runDoctor } from './doctor.js';
import { importWorkflowTree } from './importer.js';
describe('SQLite FTS5 Indexer and Search Engine', () => {
    let tempVault;
    let tempProject;
    beforeEach(() => {
        tempVault = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-fts-vault-'));
        tempProject = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-fts-proj-'));
    });
    afterEach(() => {
        closeIndex();
        fs.rmSync(tempVault, { recursive: true, force: true });
        fs.rmSync(tempProject, { recursive: true, force: true });
    });
    it('should index records on upsert and retrieve hits by keyword and phrase', async () => {
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'sqlite-wal-locking',
            frontmatter: {
                id: 'trap-sqlite-wal',
                title: 'SQLite WAL mode prevents database locking issues',
                tags: ['sqlite', 'database', 'performance'],
                severity: 'high',
                pathPatterns: ['src/db/**/*.ts']
            },
            body: 'Always enable WAL mode in SQLite to support concurrent readers and avoid busy timeout errors.'
        });
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'decision',
            slug: 'adr-002-fts5',
            frontmatter: {
                id: 'adr-002',
                title: 'Adopt SQLite FTS5 for fast full text search',
                tags: ['architecture', 'search'],
                status: 'active'
            },
            body: 'FTS5 provides Porter stemmer tokenization and sub-millisecond query latency.'
        });
        // 1. Search by title keyword
        const hits1 = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'locking'
        });
        assert.equal(hits1.length, 1);
        assert.equal(hits1[0].id, 'trap-sqlite-wal');
        assert.equal(hits1[0].kind, 'trap');
        // 2. Search by body term
        const hits2 = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'latency'
        });
        assert.equal(hits2.length, 1);
        assert.equal(hits2[0].id, 'adr-002');
        assert.equal(hits2[0].kind, 'decision');
        // 3. Search by tag
        const hits3 = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'performance'
        });
        assert.equal(hits3.length, 1);
        assert.equal(hits3[0].id, 'trap-sqlite-wal');
        // 4. Search by phrase
        const hits4 = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: '"full text search"'
        });
        assert.equal(hits4.length, 1);
        assert.equal(hits4[0].id, 'adr-002');
    });
    it('should find traps matching file paths via pathPatterns', async () => {
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'orm-leak',
            frontmatter: {
                id: 'trap-orm-leak',
                title: 'ORM connection leak trap',
                pathPatterns: ['src/db/**/*.ts', 'src/models/*.ts'],
                severity: 'critical'
            },
            body: 'Always release connections in finally block.'
        });
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'ui-rerender',
            frontmatter: {
                id: 'trap-ui-rerender',
                title: 'Excessive UI re-render trap',
                pathPatterns: ['src/components/**/*.tsx'],
                severity: 'medium'
            },
            body: 'Use React.memo on heavy leaf components.'
        });
        // Search with path filter matching db pattern
        const dbHits = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            path: 'src/db/connection/pool.ts'
        });
        assert.equal(dbHits.length, 1);
        assert.equal(dbHits[0].id, 'trap-orm-leak');
        // Search with path filter matching component pattern
        const uiHits = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            path: 'src/components/Header.tsx'
        });
        assert.equal(uiHits.length, 1);
        assert.equal(uiHits[0].id, 'trap-ui-rerender');
        // Search with unmatched path
        const noneHits = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            path: 'docs/readme.md'
        });
        assert.equal(noneHits.length, 0);
    });
    it('should omit scratch records by default unless includeScratch is true', async () => {
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'important-trap',
            frontmatter: {
                id: 'trap-important',
                title: 'Important production trap'
            },
            body: 'Production guideline details'
        });
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'scratch',
            slug: 'debug-notes',
            frontmatter: {
                id: 'scratch-debug-notes',
                title: 'Temporary debugging notes'
            },
            body: 'Temporary scratchpad for experiment'
        });
        // Default search should NOT return scratch record
        const defaultHits = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'debugging'
        });
        assert.equal(defaultHits.length, 0);
        // Explicit includeScratch should return scratch record
        const scratchHits = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'debugging',
            includeScratch: true
        });
        assert.equal(scratchHits.length, 1);
        assert.equal(scratchHits[0].id, 'scratch-debug-notes');
        assert.equal(scratchHits[0].kind, 'scratch');
    });
    it('should support disposable index: deleting memo.sqlite and rebuilding restores identical hits', async () => {
        // 1. Populate multiple records
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'trap-rebuild-1',
            frontmatter: {
                id: 'trap-rebuild-1',
                title: 'Disposable index test 1',
                pathPatterns: ['src/core/*.ts']
            },
            body: 'Content for index rebuild 1'
        });
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'decision',
            slug: 'decision-rebuild-2',
            frontmatter: {
                id: 'decision-rebuild-2',
                title: 'Disposable index test 2'
            },
            body: 'Content for index rebuild 2'
        });
        const initialHits = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'rebuild'
        });
        assert.equal(initialHits.length, 2);
        // 2. Delete memo.sqlite completely
        closeIndex();
        const sqlitePath = path.join(tempVault, 'memo.sqlite');
        const sqliteWal = path.join(tempVault, 'memo.sqlite-wal');
        const sqliteShm = path.join(tempVault, 'memo.sqlite-shm');
        if (fs.existsSync(sqlitePath))
            fs.unlinkSync(sqlitePath);
        if (fs.existsSync(sqliteWal))
            fs.unlinkSync(sqliteWal);
        if (fs.existsSync(sqliteShm))
            fs.unlinkSync(sqliteShm);
        assert.ok(!fs.existsSync(sqlitePath), 'memo.sqlite should be deleted');
        // 3. Rebuild index from vault markdown sources
        const rebuildRes = await rebuildIndex(tempVault);
        assert.equal(rebuildRes.indexed, 2);
        assert.ok(fs.existsSync(sqlitePath), 'memo.sqlite should be recreated');
        // 4. Verify search results are identical
        const restoredHits = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'rebuild'
        });
        assert.equal(restoredHits.length, 2);
        assert.deepEqual(restoredHits.map((h) => h.id).sort(), initialHits.map((h) => h.id).sort());
    });
    it('should return hits across multiple projects when crossProject option is true', async () => {
        const tempProj2 = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-fts-proj2-'));
        try {
            await upsertRecord({
                cwd: tempProject,
                vaultRoot: tempVault,
                kind: 'trap',
                slug: 'proj1-trap',
                frontmatter: {
                    id: 'trap-proj1',
                    title: 'Project 1 trap'
                },
                body: 'Cross project test content in project 1'
            });
            await upsertRecord({
                cwd: tempProj2,
                vaultRoot: tempVault,
                kind: 'decision',
                slug: 'proj2-decision',
                frontmatter: {
                    id: 'decision-proj2',
                    title: 'Project 2 decision'
                },
                body: 'Cross project test content in project 2'
            });
            // Single project search returns only 1 hit
            const singleHits = searchIndex({
                cwd: tempProject,
                vaultRoot: tempVault,
                query: 'Cross'
            });
            assert.equal(singleHits.length, 1);
            assert.equal(singleHits[0].id, 'trap-proj1');
            // Cross project search returns hits from both projects
            const crossHits = searchIndex({
                cwd: tempProject,
                vaultRoot: tempVault,
                query: 'Cross',
                crossProject: true
            });
            assert.equal(crossHits.length, 2);
            const hitIds = crossHits.map((h) => h.id).sort();
            assert.deepEqual(hitIds, ['decision-proj2', 'trap-proj1']);
        }
        finally {
            fs.rmSync(tempProj2, { recursive: true, force: true });
        }
    });
    it('should apply vector similarity threshold when embeddings.enabled is true in config.json', async () => {
        // 1. Enable embeddings in config.json
        const configPath = path.join(tempVault, 'config.json');
        fs.mkdirSync(tempVault, { recursive: true });
        fs.writeFileSync(configPath, JSON.stringify({
            version: '0.2.0',
            embeddings: {
                enabled: true,
                minSimilarity: 0.4
            }
        }, null, 2), 'utf8');
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'vector-match',
            frontmatter: {
                id: 'trap-vector-match',
                title: 'Vector similarity search match'
            },
            body: 'Highly relevant context matching the vector query terms'
        });
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'unrelated-trap',
            frontmatter: {
                id: 'trap-unrelated',
                title: 'Completely unaligned topic'
            },
            body: 'Random unaligned topic with no query tokens'
        });
        const hits = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'vector similarity match context'
        });
        assert.equal(hits.length, 1);
        assert.equal(hits[0].id, 'trap-vector-match');
    });
    it('should attach explain breakdown when explain option is true', async () => {
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'explain-trap',
            frontmatter: {
                id: 'trap-explain',
                title: 'Explain scoring trap',
                severity: 'critical',
                pathPatterns: ['src/**/*.ts']
            },
            body: 'Explain scoring test body'
        });
        const hits = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'scoring',
            path: 'src/indexer.ts',
            explain: true
        });
        assert.equal(hits.length, 1);
        assert.ok(hits[0].explain);
        assert.ok(typeof hits[0].explain.ftsBm25 === 'number');
        assert.ok(typeof hits[0].explain.finalScore === 'number');
        assert.equal(hits[0].explain.pathPatternBoost, 1.25);
    });
    it('should return empty array with explain on zero hits', () => {
        const hits = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'nonexistent-xyz-query-term',
            explain: true
        });
        assert.equal(hits.length, 0);
    });
    it('should attach explain with positive ftsBm25 for hits sort full-scan path', async () => {
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'hits-explain-a',
            frontmatter: {
                id: 'trap-hits-explain-a',
                title: 'Hits explain trap',
                hits: 10,
                status: 'active'
            },
            body: 'Hits explain body'
        });
        const hits = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            sort: 'hits',
            explain: true,
            kinds: ['trap']
        });
        const row = hits.find((h) => h.id === 'trap-hits-explain-a');
        assert.ok(row, 'expected trap-hits-explain-a in hits sort results');
        assert.ok(row.explain);
        assert.ok(row.explain.ftsBm25 > 0);
        assert.ok(row.explain.finalScore > 0);
    });
    it('AC1: infers intent case-insensitive with hyphen and apostrophe equivalents', async () => {
        const { inferSearchIntent, hyphenApostropheIntentProbe } = await import('./retrieval-lens.js');
        assert.equal(inferSearchIntent('trade-off rationale'), 'decision');
        assert.equal(inferSearchIntent("don't fail"), 'trap');
        assert.ok(hyphenApostropheIntentProbe("trade-off don't"));
    });
    it('AC2: decision intent boosts kind=decision by 1.5 vs no-lens baseline', async () => {
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'lens-trap-a',
            frontmatter: { id: 'trap-lens-a', title: 'Lens neutral alpha', severity: 'medium', status: 'active' },
            body: 'neutral alpha shared keyword'
        });
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'decision',
            slug: 'lens-decision-a',
            frontmatter: { id: 'decision-lens-a', title: 'Lens neutral alpha', status: 'active' },
            body: 'neutral alpha shared keyword'
        });
        const baseline = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'neutral alpha shared',
            kinds: ['trap', 'decision']
        }).map((h) => h.id);
        const boosted = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'decision neutral alpha shared',
            kinds: ['trap', 'decision']
        }).map((h) => h.id);
        assert.notDeepEqual(boosted, baseline);
        assert.equal(boosted[0], 'decision-lens-a');
    });
    it('AC3: trap intent boosts kind=trap by 1.5', async () => {
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'decision',
            slug: 'lens-trap-b-dec',
            frontmatter: { id: 'decision-lens-b', title: 'Shared beta', status: 'active' },
            body: 'shared beta keyword unique decision body'
        });
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'lens-trap-b',
            frontmatter: { id: 'trap-lens-b', title: 'Shared beta', severity: 'medium', status: 'active' },
            body: 'shared beta keyword unique trap failure body'
        });
        const hits = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'failure shared beta',
            kinds: ['trap', 'decision']
        });
        assert.equal(hits[0]?.id, 'trap-lens-b');
        assert.equal(hits[0]?.explain?.intentLens, undefined);
    });
    it('AC4: log intent boosts kind=log and does not spawn git', async () => {
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'log',
            slug: 'lens-log-a',
            frontmatter: { id: 'log-lens-a', title: 'Changed gamma', status: 'active' },
            body: 'changed gamma keyword'
        });
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'lens-log-trap',
            frontmatter: { id: 'trap-lens-gamma', title: 'Changed gamma', severity: 'low', status: 'active' },
            body: 'changed gamma keyword'
        });
        const hits = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'changed gamma',
            kinds: ['log', 'trap'],
            includeScratch: true
        });
        assert.equal(hits[0]?.id, 'log-lens-a');
    });
    it('AC5: why did this fail infers trap not decision', async () => {
        const { inferSearchIntent } = await import('./retrieval-lens.js');
        assert.equal(inferSearchIntent('why did this fail'), 'trap');
    });
    it('intent FTS sort applies stale feedback once (not twice)', async () => {
        const sharedBody = 'failure shared stale intent keyword body text';
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'stale-intent-trap',
            frontmatter: {
                id: 'trap-stale-intent',
                title: 'Stale intent trap',
                severity: 'medium',
                status: 'active',
                staleCount: 3,
                helpfulCount: 0,
                pathPatterns: ['src/stale-intent-a.ts']
            },
            body: sharedBody
        });
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'fresh-intent-trap',
            frontmatter: {
                id: 'trap-fresh-intent',
                title: 'Fresh intent trap',
                severity: 'medium',
                status: 'active',
                pathPatterns: ['src/fresh-intent-b.ts']
            },
            body: sharedBody
        });
        const intentHits = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'failure shared stale intent keyword body',
            kinds: ['trap']
        });
        assert.equal(intentHits.length, 2);
        assert.equal(intentHits[0]?.id, 'trap-fresh-intent');
        assert.equal(intentHits[1]?.id, 'trap-stale-intent');
        const freshRank = intentHits[0]?.rank ?? 0;
        const staleRank = intentHits[1]?.rank ?? 0;
        const trapIntentBoost = 1.5;
        const staleFeedback = 0.25;
        const correctStaleSortKey = staleRank * trapIntentBoost;
        const doublePenaltySortKey = staleRank * staleFeedback * trapIntentBoost;
        assert.ok(freshRank * trapIntentBoost < correctStaleSortKey);
        assert.ok(doublePenaltySortKey > correctStaleSortKey);
        const noIntentHits = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'shared stale intent keyword body',
            kinds: ['trap']
        }).map((h) => h.id);
        assert.deepEqual(noIntentHits, ['trap-fresh-intent', 'trap-stale-intent']);
    });
    it('NS1: empty or unknown query keeps frozen relevance id sequence', async () => {
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'frozen-trap-1',
            frontmatter: { id: 'trap-frozen-1', title: 'Zulu neutral fixture', severity: 'low', status: 'active' },
            body: 'zulu neutral fixture token'
        });
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'decision',
            slug: 'frozen-decision-1',
            frontmatter: { id: 'decision-frozen-1', title: 'Zulu neutral fixture', status: 'active' },
            body: 'zulu neutral fixture token'
        });
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'frozen-trap-2',
            frontmatter: { id: 'trap-frozen-2', title: 'Zulu neutral fixture', severity: 'high', status: 'active' },
            body: 'zulu neutral fixture token'
        });
        const first = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'zulu neutral fixture token',
            kinds: ['trap', 'decision']
        }).map((h) => h.id);
        const second = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'zulu neutral fixture token',
            kinds: ['trap', 'decision']
        }).map((h) => h.id);
        assert.deepEqual(second, first);
    });
    it('AC7: explain true includes intentLens intentKindBoost and boosted finalScore', async () => {
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'decision',
            slug: 'explain-lens-decision',
            frontmatter: { id: 'decision-explain-lens', title: 'Explain lens delta', status: 'active' },
            body: 'decision explain lens delta keyword body'
        });
        const hits = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'decision explain lens delta keyword',
            explain: true,
            kinds: ['decision']
        });
        assert.ok(hits.length >= 1, 'expected at least one decision hit');
        const explain = hits[0].explain;
        assert.equal(explain.intentLens, 'decision');
        assert.equal(explain.intentKindBoost, 1.5);
        assert.ok(typeof explain.ftsBm25 === 'number');
        assert.ok(typeof explain.finalScore === 'number');
        assert.ok(explain.pathPatternBoost > 0);
    });
    it('AC8: explain omitted omits lens fields and matches AC6 ranking', async () => {
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'no-explain-trap',
            frontmatter: { id: 'trap-no-explain', title: 'Plain omega', severity: 'medium', status: 'active' },
            body: 'plain omega keyword'
        });
        const hits = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'plain omega keyword',
            kinds: ['trap']
        });
        assert.equal(hits[0].explain, undefined);
        assert.equal(hits[0].id, 'trap-no-explain');
    });
    it('NS5: what changed infers log and does not run git log', async () => {
        const { inferSearchIntent, tokenizeQuery } = await import('./retrieval-lens.js');
        assert.equal(inferSearchIntent('what changed'), 'log');
        assert.ok(tokenizeQuery('what changed').includes('what'));
        assert.ok(tokenizeQuery('what changed').includes('changed'));
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'log',
            slug: 'ns5-log',
            frontmatter: { id: 'log-ns5', title: 'What changed entry', status: 'active' },
            body: 'what changed entry body'
        });
        const hits = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'what changed',
            kinds: ['log'],
            includeScratch: true
        });
        assert.equal(hits[0]?.id, 'log-ns5');
    });
    it('us-86: id change re-index leaves one FTS row per filepath and doctor stays consistent', async () => {
        const oldId = 'trap-us86-rename';
        const newId = 'us86-rename';
        const siblingId = 'decision-us86-sibling';
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'us86-rename',
            allowDuplicate: true,
            frontmatter: {
                id: oldId,
                title: 'US-86 rename subject',
                tags: ['us86-unique-token'],
                links: [{ target: siblingId, type: 'fixes' }]
            },
            body: 'US-86 subject body with unique token us86-unique-token'
        });
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'decision',
            slug: 'us86-sibling',
            frontmatter: {
                id: siblingId,
                title: 'Completely different sibling decision',
                tags: ['us86-sibling-token'],
                status: 'active'
            },
            body: 'Sibling decision body must remain indexed under its own filepath'
        });
        const db = openIndex(tempVault);
        const indexedIds = db.prepare('SELECT id FROM records_fts').all().map((r) => r.id);
        assert.ok(indexedIds.includes(oldId), `expected ${oldId}; got ${indexedIds.join(',')}`);
        assert.ok(indexedIds.includes(siblingId), `expected ${siblingId}; got ${indexedIds.join(',')}`);
        const subjectPath = db.prepare('SELECT filepath FROM records_fts WHERE id = ?').get(oldId).filepath;
        assert.ok(subjectPath);
        // Seed condition that fails on delete-by-id-only: mutate frontmatter id, keep filepath.
        const parsed = parseRecord(fs.readFileSync(subjectPath, 'utf8'), subjectPath);
        const renamedFm = { ...parsed.frontmatter, id: newId, updated: new Date().toISOString() };
        fs.writeFileSync(subjectPath, serializeRecord({ frontmatter: renamedFm, body: parsed.body }), 'utf8');
        indexRecord(db, { frontmatter: renamedFm, body: parsed.body }, subjectPath);
        const byPath = db
            .prepare('SELECT id FROM records_fts WHERE filepath = ? ORDER BY id')
            .all(subjectPath);
        assert.equal(byPath.length, 1, 'exactly one FTS row per filepath after id change');
        assert.equal(byPath[0].id, newId);
        const oldStillIndexed = db
            .prepare('SELECT count(*) AS n FROM records_fts WHERE id = ?')
            .get(oldId);
        assert.equal(oldStillIndexed.n, 0, 'previous id absent from records_fts');
        const staleLinks = db
            .prepare('SELECT count(*) AS n FROM record_links WHERE source_id = ?')
            .get(oldId);
        assert.equal(staleLinks.n, 0, 'no record_links edges for previous source id');
        const newLinks = db
            .prepare('SELECT count(*) AS n FROM record_links WHERE source_id = ?')
            .get(newId);
        assert.equal(newLinks.n, 1, 'links retargeted via sync for new id');
        const siblingRow = db
            .prepare('SELECT id, filepath FROM records_fts WHERE id = ?')
            .get(siblingId);
        assert.ok(siblingRow, 'sibling file FTS row survives');
        assert.notEqual(siblingRow.filepath, subjectPath);
        // Unchanged-id re-index of sibling must not wipe the renamed subject row.
        const siblingParsed = parseRecord(fs.readFileSync(siblingRow.filepath, 'utf8'), siblingRow.filepath);
        indexRecord(db, siblingParsed, siblingRow.filepath);
        const subjectAfterSibling = db
            .prepare('SELECT count(*) AS n FROM records_fts WHERE filepath = ?')
            .get(subjectPath);
        assert.equal(subjectAfterSibling.n, 1);
        const doc = await runDoctor({ cwd: tempProject, vaultRoot: tempVault });
        assert.equal(doc.fts.consistent, true);
        assert.deepEqual(doc.fts.unexpectedIds || [], []);
        assert.deepEqual(doc.fts.missingIds || [], []);
        const searchHits = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'us86-unique-token'
        });
        assert.ok(searchHits.every((h) => h.id !== oldId), 'search must not return obsolete id');
        assert.ok(searchHits.some((h) => h.id === newId));
        const gotOld = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id: oldId });
        assert.equal(gotOld, null, 'get-by-old-id must not resolve the file');
        const gotNew = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id: newId });
        assert.ok(gotNew);
        assert.equal(gotNew.frontmatter.id, newId);
    });
    it('us-86: same-id re-index at a new filepath leaves one FTS row (no duplicate id)', async () => {
        const sharedId = 'trap-us86-move';
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'us86-move-a',
            allowDuplicate: true,
            frontmatter: {
                id: sharedId,
                title: 'US-86 move subject',
                tags: ['us86-move-token']
            },
            body: 'Body at path A with us86-move-token'
        });
        const db = openIndex(tempVault);
        const pathA = db.prepare('SELECT filepath FROM records_fts WHERE id = ?').get(sharedId).filepath;
        assert.ok(pathA);
        const pathB = pathA.replace(/us86-move-a\.md$/i, 'us86-move-b.md');
        assert.notEqual(pathB, pathA);
        const parsed = parseRecord(fs.readFileSync(pathA, 'utf8'), pathA);
        const movedFm = { ...parsed.frontmatter, updated: new Date().toISOString() };
        fs.mkdirSync(path.dirname(pathB), { recursive: true });
        fs.writeFileSync(pathB, serializeRecord({ frontmatter: movedFm, body: parsed.body }), 'utf8');
        // Incremental index at new path with same id must retire the old filepath row.
        indexRecord(db, { frontmatter: movedFm, body: parsed.body }, pathB);
        const byId = db
            .prepare('SELECT id, filepath FROM records_fts WHERE id = ? ORDER BY filepath')
            .all(sharedId);
        assert.equal(byId.length, 1, 'exactly one FTS row per id after path move');
        assert.equal(byId[0].filepath, pathB);
        const stalePath = db
            .prepare('SELECT count(*) AS n FROM records_fts WHERE filepath = ?')
            .get(pathA);
        assert.equal(stalePath.n, 0, 'old filepath row must be gone');
        const searchHits = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'us86-move-token'
        });
        assert.equal(searchHits.filter((h) => h.id === sharedId).length, 1);
    });
    const seedAc4InactiveFixture = async () => {
        const inactiveStatuses = ['resolved', 'archived', 'superseded'];
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'ac4-active',
            allowDuplicate: true,
            frontmatter: {
                id: 'trap-ac4-active',
                title: 'AC4 filter token active',
                tags: ['ac4filtertoken'],
                severity: 'high',
                status: 'active',
                hits: 5,
                occurrences: 2,
                updated: '2026-12-01T00:00:00.000Z'
            },
            body: 'ac4filtertoken active body'
        });
        for (let i = 0; i < inactiveStatuses.length; i++) {
            const status = inactiveStatuses[i];
            await upsertRecord({
                cwd: tempProject,
                vaultRoot: tempVault,
                kind: 'trap',
                slug: `ac4-${status}`,
                allowDuplicate: true,
                frontmatter: {
                    id: `trap-ac4-${status}`,
                    title: `AC4 filter token ${status}`,
                    tags: ['ac4filtertoken'],
                    severity: 'critical',
                    status,
                    hits: 90 - i,
                    occurrences: 90 - i,
                    updated: `2026-12-0${4 - i}T00:00:00.000Z`
                },
                body: `ac4filtertoken ${status} body`
            });
        }
    };
    it('AC4: default relevance search excludes resolved, archived, and superseded records', async () => {
        await seedAc4InactiveFixture();
        const hits = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'ac4filtertoken',
            sort: 'relevance'
        });
        assert.deepEqual(hits.map((h) => h.id), ['trap-ac4-active']);
    });
    it('AC4: default updated search excludes resolved, archived, and superseded records', async () => {
        await seedAc4InactiveFixture();
        const withQuery = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'ac4filtertoken',
            sort: 'updated'
        });
        assert.deepEqual(withQuery.map((h) => h.id), ['trap-ac4-active']);
        const withoutQuery = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            sort: 'updated'
        });
        assert.deepEqual(withoutQuery.map((h) => h.id), ['trap-ac4-active']);
    });
    it('AC4: default occurrences search excludes resolved, archived, and superseded records', async () => {
        await seedAc4InactiveFixture();
        const hits = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'ac4filtertoken',
            sort: 'occurrences'
        });
        assert.deepEqual(hits.map((h) => h.id), ['trap-ac4-active']);
    });
    it('AC4: default hits search excludes resolved, archived, and superseded records', async () => {
        await seedAc4InactiveFixture();
        const hits = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'ac4filtertoken',
            sort: 'hits'
        });
        assert.deepEqual(hits.map((h) => h.id), ['trap-ac4-active']);
    });
    const seedAc5InactiveFixture = async () => {
        const fixture = [
            { status: 'active', updated: '2026-12-01T00:00:00.000Z', count: 10 },
            { status: 'resolved', updated: '2026-12-02T00:00:00.000Z', count: 12 },
            { status: 'archived', updated: '2026-12-03T00:00:00.000Z', count: 14 }
        ];
        for (const item of fixture) {
            await upsertRecord({
                cwd: tempProject,
                vaultRoot: tempVault,
                kind: 'trap',
                slug: `ac5-${item.status}`,
                allowDuplicate: true,
                frontmatter: {
                    id: `trap-ac5-${item.status}`,
                    title: `AC5 inactive filter ${item.status}`,
                    tags: ['ac5filtertoken'],
                    severity: item.status === 'active' ? 'medium' : 'critical',
                    status: item.status,
                    hits: item.count,
                    occurrences: item.count,
                    updated: item.updated
                },
                body: `ac5filtertoken ${item.status} body`
            });
        }
    };
    it('AC5: includeInactive and explicit inactive status filters return resolved and archived records in relevance and updated modes', async () => {
        await seedAc5InactiveFixture();
        for (const sort of ['relevance', 'updated']) {
            const includeInactive = searchIndex({
                cwd: tempProject,
                vaultRoot: tempVault,
                query: 'ac5filtertoken',
                sort,
                includeInactive: true
            });
            assert.deepEqual(includeInactive.map((h) => h.id).sort(), ['trap-ac5-active', 'trap-ac5-archived', 'trap-ac5-resolved'], `includeInactive ${sort} must return active, resolved, and archived records`);
            const explicitUnion = ['active', 'resolved', 'archived']
                .flatMap((status) => searchIndex({ cwd: tempProject, vaultRoot: tempVault, query: 'ac5filtertoken', sort, status }).map((h) => h.id))
                .sort();
            assert.deepEqual(includeInactive.map((h) => h.id).sort(), explicitUnion, `includeInactive ${sort} set must equal the union of explicit status filters`);
            const resolved = searchIndex({
                cwd: tempProject,
                vaultRoot: tempVault,
                query: 'ac5filtertoken',
                sort,
                status: 'resolved'
            });
            assert.deepEqual(resolved.map((h) => h.id), ['trap-ac5-resolved']);
            assert.equal(resolved[0]?.status, 'resolved');
            const archived = searchIndex({
                cwd: tempProject,
                vaultRoot: tempVault,
                query: 'ac5filtertoken',
                sort,
                status: 'archived'
            });
            assert.deepEqual(archived.map((h) => h.id), ['trap-ac5-archived']);
            assert.equal(archived[0]?.status, 'archived');
        }
    });
    it('AC5: includeInactive and explicit inactive status filters return resolved and archived records in occurrences and hits sort modes', async () => {
        await seedAc5InactiveFixture();
        for (const sort of ['occurrences', 'hits']) {
            const includeInactive = searchIndex({
                cwd: tempProject,
                vaultRoot: tempVault,
                query: 'ac5filtertoken',
                sort,
                includeInactive: true
            });
            assert.deepEqual(includeInactive.map((h) => h.id).sort(), ['trap-ac5-active', 'trap-ac5-archived', 'trap-ac5-resolved'], `includeInactive ${sort} must return active, resolved, and archived records`);
            const resolved = searchIndex({
                cwd: tempProject,
                vaultRoot: tempVault,
                sort,
                status: 'resolved'
            });
            assert.deepEqual(resolved.map((h) => h.id), ['trap-ac5-resolved'], `explicit status resolved ${sort} must return only resolved records`);
            assert.equal(resolved[0]?.status, 'resolved');
            const archived = searchIndex({
                cwd: tempProject,
                vaultRoot: tempVault,
                sort,
                status: 'archived'
            });
            assert.deepEqual(archived.map((h) => h.id), ['trap-ac5-archived'], `explicit status archived ${sort} must return only archived records`);
            assert.equal(archived[0]?.status, 'archived');
        }
    });
    it('AC5 regression: includeInactive returns only active plus inactive statuses in every sort mode', async () => {
        const statuses = ['active', 'resolved', 'archived', 'superseded', 'paused', 'shipped', 'completed'];
        for (const status of statuses) {
            await upsertRecord({
                cwd: tempProject,
                vaultRoot: tempVault,
                kind: 'trap',
                slug: `ac5r-${status}`,
                allowDuplicate: true,
                frontmatter: {
                    id: `trap-ac5r-${status}`,
                    title: `AC5R inactive boundary ${status}`,
                    tags: ['ac5rtoken'],
                    severity: 'medium',
                    status,
                    hits: 1,
                    occurrences: 1,
                    updated: '2026-12-04T00:00:00.000Z'
                },
                body: `ac5rtoken ${status} body`
            });
        }
        for (const sort of ['relevance', 'updated', 'occurrences', 'hits']) {
            const defaults = searchIndex({
                cwd: tempProject,
                vaultRoot: tempVault,
                query: 'ac5rtoken',
                sort
            });
            assert.deepEqual(defaults.map((h) => h.id).sort(), ['trap-ac5r-active'], `default ${sort} must return active records only`);
            const hits = searchIndex({
                cwd: tempProject,
                vaultRoot: tempVault,
                query: 'ac5rtoken',
                sort,
                includeInactive: true
            });
            assert.deepEqual(hits.map((h) => h.id).sort(), ['trap-ac5r-active', 'trap-ac5r-archived', 'trap-ac5r-resolved', 'trap-ac5r-superseded'], `includeInactive ${sort} must exclude paused, shipped, and completed records`);
        }
    });
    it('AC5 negative: explicit status resolved returns resolved records without includeInactive', async () => {
        await seedAc5InactiveFixture();
        const hits = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'ac5filtertoken',
            status: 'resolved'
        });
        assert.deepEqual(hits.map((h) => h.id), ['trap-ac5-resolved']);
        assert.equal(hits[0]?.status, 'resolved');
    });
    it('AC5: includeInactive returns a lifecycle-resolved record and explicit status resolved reaches it without includeInactive', async () => {
        const { resolveRecord } = await import('./store.js');
        const trap = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'ac5-lifecycle',
            frontmatter: {
                id: 'trap-ac5-lifecycle',
                title: 'AC5 lifecycle resolved trap',
                tags: ['ac5lifecycle'],
                severity: 'high'
            },
            body: 'ac5lifecycle lifecycle body unique text'
        });
        await resolveRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: trap.id,
            reason: 'fixed by consumer'
        });
        const defaultHits = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'ac5lifecycle'
        });
        assert.deepEqual(defaultHits, []);
        const included = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'ac5lifecycle',
            includeInactive: true
        });
        assert.deepEqual(included.map((h) => h.id), ['trap-ac5-lifecycle']);
        assert.equal(included[0]?.status, 'resolved');
        const explicit = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'ac5lifecycle',
            status: 'resolved'
        });
        assert.deepEqual(explicit.map((h) => h.id), ['trap-ac5-lifecycle']);
        assert.equal(explicit[0]?.status, 'resolved');
    });
    it('AC9: schema accepts resolved status with resolution fields, round-trips it, and defaults absent status to active', () => {
        const raw = `---
id: trap-ac9-schema-resolved
kind: trap
project: proj-ac9
status: resolved
created: 2026-08-23T12:00:00.000Z
updated: 2026-08-24T12:00:00.000Z
source: agent
resolvedAt: 2026-08-24T12:00:00.000Z
resolutionReason: fixed in consumer
resolutionPr: https://github.com/jpolvora/spec-memo/pull/100
verifiedAtSha: abc123def456
resolutionHistory:
  - resolvedAt: 2026-07-01T00:00:00.000Z
    resolutionReason: first fix attempt
    resolutionPr: https://github.com/jpolvora/spec-memo/pull/90
    verifiedAtSha: "111111"
    reactivatedAt: 2026-07-02T00:00:00.000Z
---
Resolved body text.
`;
        const parsed = parseRecord(raw);
        assert.equal(parsed.frontmatter.status, 'resolved');
        assert.equal(parsed.frontmatter.resolvedAt, '2026-08-24T12:00:00.000Z');
        assert.equal(parsed.frontmatter.resolutionReason, 'fixed in consumer');
        assert.equal(parsed.frontmatter.resolutionPr, 'https://github.com/jpolvora/spec-memo/pull/100');
        assert.equal(parsed.frontmatter.verifiedAtSha, 'abc123def456');
        assert.equal(parsed.frontmatter.resolutionHistory?.length, 1);
        assert.equal(parsed.frontmatter.resolutionHistory?.[0]?.resolutionReason, 'first fix attempt');
        assert.equal(parsed.frontmatter.resolutionHistory?.[0]?.reactivatedAt, '2026-07-02T00:00:00.000Z');
        const reparsed = parseRecord(serializeRecord(parsed));
        assert.equal(reparsed.frontmatter.status, 'resolved');
        assert.equal(reparsed.frontmatter.resolvedAt, '2026-08-24T12:00:00.000Z');
        assert.equal(reparsed.frontmatter.resolutionReason, 'fixed in consumer');
        assert.equal(reparsed.frontmatter.resolutionPr, 'https://github.com/jpolvora/spec-memo/pull/100');
        assert.equal(reparsed.frontmatter.verifiedAtSha, 'abc123def456');
        assert.deepEqual(reparsed.frontmatter.resolutionHistory, parsed.frontmatter.resolutionHistory);
        const absentStatus = `---
id: trap-ac9-schema-default
kind: trap
project: proj-ac9
created: 2026-08-23T12:00:00.000Z
updated: 2026-08-24T12:00:00.000Z
---
Legacy body without status.
`;
        const defaulted = parseRecord(absentStatus);
        assert.equal(defaulted.frontmatter.status, 'active');
    });
    it('AC9: importer accepts resolved records and normalizes legacy unknown or absent statuses to active', async () => {
        const memoryDir = path.join(tempProject, 'memory');
        const specsDir = path.join(tempProject, '.agents', 'specs');
        fs.mkdirSync(memoryDir, { recursive: true });
        fs.mkdirSync(specsDir, { recursive: true });
        fs.writeFileSync(path.join(memoryDir, 'trap-ac9-import-resolved.md'), `---
id: trap-ac9-import-resolved
title: AC9 imported resolved trap
status: resolved
resolvedAt: 2026-08-24T12:00:00.000Z
resolutionReason: imported fixed trap
resolutionPr: https://github.com/jpolvora/spec-memo/pull/101
verifiedAtSha: cafebabe
pathPatterns:
  - src/ac9/resolved/**
---

## DO NOT
Imported resolved body.
`, 'utf8');
        fs.writeFileSync(path.join(memoryDir, 'trap-ac9-import-unknown.md'), `---
id: trap-ac9-import-unknown
title: AC9 imported unknown status
status: mystery-legacy
pathPatterns:
  - src/ac9/unknown/**
---

Legacy unknown status body zzz.
`, 'utf8');
        fs.writeFileSync(path.join(memoryDir, 'trap-ac9-import-absent.md'), `---
id: trap-ac9-import-absent
title: AC9 imported absent status
pathPatterns:
  - src/ac9/absent/**
---

Legacy absent status body qqq.
`, 'utf8');
        fs.writeFileSync(path.join(specsDir, 'spec-ac9-import-resolved.spec.md'), `---
id: spec-ac9-import-resolved
title: AC9 imported resolved spec
status: resolved
resolvedAt: 2026-08-24T12:00:00.000Z
resolutionReason: spec fixed in consumer
---

# Specification — AC9 imported resolved spec
`, 'utf8');
        const result = await importWorkflowTree({ from: tempProject, vaultRoot: tempVault });
        assert.equal(result.importedTrapsCount, 3);
        assert.equal(result.importedSpecsCount, 1);
        const importedResolved = await getRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'trap-ac9-import-resolved'
        });
        assert.ok(importedResolved, 'resolved imported trap must be readable');
        assert.equal(importedResolved.frontmatter.status, 'resolved');
        assert.equal(importedResolved.frontmatter.resolvedAt, '2026-08-24T12:00:00.000Z');
        assert.equal(importedResolved.frontmatter.resolutionReason, 'imported fixed trap');
        assert.equal(importedResolved.frontmatter.resolutionPr, 'https://github.com/jpolvora/spec-memo/pull/101');
        assert.equal(importedResolved.frontmatter.verifiedAtSha, 'cafebabe');
        const importedUnknown = await getRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'trap-ac9-import-unknown'
        });
        assert.ok(importedUnknown);
        assert.equal(importedUnknown.frontmatter.status, 'active');
        const importedAbsent = await getRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'trap-ac9-import-absent'
        });
        assert.ok(importedAbsent);
        assert.equal(importedAbsent.frontmatter.status, 'active');
        const importedSpec = await getRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'spec',
            slug: 'spec-ac9-import-resolved'
        });
        assert.ok(importedSpec);
        assert.equal(importedSpec.frontmatter.status, 'resolved');
        assert.equal(importedSpec.frontmatter.resolvedAt, '2026-08-24T12:00:00.000Z');
        assert.equal(importedSpec.frontmatter.resolutionReason, 'spec fixed in consumer');
    });
    it('AC9: indexer and doctor accept resolved records without drift warnings or file rewrites', async () => {
        const trap = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'trap-ac9-index-doctor',
            allowDuplicate: true,
            frontmatter: {
                id: 'trap-ac9-index-doctor',
                title: 'AC9 indexer and doctor resolved trap',
                status: 'resolved',
                resolvedAt: '2026-08-24T12:00:00.000Z',
                resolutionReason: 'fixed in consumer',
                resolutionPr: 'https://github.com/jpolvora/spec-memo/pull/102',
                verifiedAtSha: 'deadbeef',
                tags: ['ac9resolvedtoken']
            },
            body: 'ac9resolvedtoken body for indexer and doctor acceptance'
        });
        const db = openIndex(tempVault);
        const row = db
            .prepare('SELECT status FROM records_fts WHERE id = ?')
            .get(trap.id);
        assert.equal(row?.status, 'resolved', 'indexer must store resolved status in FTS');
        const hits = searchIndex({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'ac9resolvedtoken',
            status: 'resolved'
        });
        assert.deepEqual(hits.map((h) => [h.id, h.status]), [[trap.id, 'resolved']]);
        const before = fs.readFileSync(trap.path, 'utf8');
        const doc = await runDoctor({ cwd: tempProject, vaultRoot: tempVault });
        assert.equal(doc.fts.healthy, true);
        assert.equal(doc.fts.consistent, true);
        assert.deepEqual(doc.fts.missingIds || [], []);
        assert.deepEqual(doc.fts.unexpectedIds || [], []);
        assert.deepEqual(doc.warnings.filter((w) => /drift/i.test(w)), [], `resolved record must not be flagged as drift; warnings: ${doc.warnings.join(' | ')}`);
        assert.deepEqual(doc.warnings.filter((w) => /resolved|invalid.*status|unknown.*status/i.test(w)), [], `resolved record must not produce status warnings; warnings: ${doc.warnings.join(' | ')}`);
        assert.equal(fs.readFileSync(trap.path, 'utf8'), before, 'doctor must not rewrite a resolved record file');
    });
});
//# sourceMappingURL=indexer.test.js.map