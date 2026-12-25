import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import matter from 'gray-matter';
import { upsertRecord, getRecord } from './store.js';
import { closeIndex, openIndex } from './indexer.js';
async function loadResolveRecord() {
    const mod = (await import('./store.js'));
    assert.equal(typeof mod.resolveRecord, 'function', 'resolveRecord must be exported from src/store.ts');
    return mod.resolveRecord;
}
async function loadLifecycleStore() {
    const mod = (await import('./store.js'));
    assert.equal(typeof mod.resolveRecord, 'function', 'resolveRecord must be exported from src/store.ts');
    assert.equal(typeof mod.reactivateRecord, 'function', 'reactivateRecord must be exported from src/store.ts');
    return { resolveRecord: mod.resolveRecord, reactivateRecord: mod.reactivateRecord };
}
function assertNoTombstone(vaultRoot, id) {
    const tombstonesDir = path.join(vaultRoot, '.sync', 'tombstones');
    if (!fs.existsSync(tombstonesDir))
        return;
    for (const file of fs.readdirSync(tombstonesDir)) {
        const content = fs.readFileSync(path.join(tombstonesDir, file), 'utf8');
        assert.equal(content.includes(id), false, `unexpected tombstone written for ${id}`);
    }
}
function snapshotProjectMarkdown(vaultRoot) {
    const projectRoot = path.join(vaultRoot, 'projects');
    const snapshot = {};
    const walk = (dir) => {
        if (!fs.existsSync(dir))
            return;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full);
            }
            else if (entry.name.endsWith('.md')) {
                snapshot[path.relative(vaultRoot, full)] = fs.readFileSync(full, 'utf8');
            }
        }
    };
    walk(projectRoot);
    return snapshot;
}
describe('Store Engine (upsert and get)', () => {
    let tempVault;
    let tempProject;
    beforeEach(() => {
        tempVault = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-store-vault-'));
        tempProject = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-store-proj-'));
    });
    afterEach(() => {
        closeIndex();
        fs.rmSync(tempVault, { recursive: true, force: true });
        fs.rmSync(tempProject, { recursive: true, force: true });
    });
    it('should upsert and get a trap record with auto-compiled views', async () => {
        const upsertRes = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'no-direct-eval',
            frontmatter: {
                id: 'trap-no-direct-eval',
                title: 'Avoid direct eval usage',
                severity: 'critical',
                pathPatterns: ['src/**/*.ts']
            },
            body: '## DO NOT\nNever use eval().\n\n## INSTEAD DO\nUse strict JSON parser.'
        });
        assert.equal(upsertRes.id, 'trap-no-direct-eval');
        assert.equal(upsertRes.kind, 'trap');
        assert.ok(fs.existsSync(upsertRes.path));
        // Check that getRecord retrieves it by id
        const retrieved = await getRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: 'trap-no-direct-eval'
        });
        assert.ok(retrieved);
        assert.equal(retrieved.frontmatter.id, 'trap-no-direct-eval');
        assert.equal(retrieved.frontmatter.severity, 'critical');
        assert.ok(retrieved.body.includes('Never use eval()'));
        // Check that getRecord retrieves it by kind + slug
        const retrievedBySlug = await getRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'no-direct-eval'
        });
        assert.ok(retrievedBySlug);
        assert.equal(retrievedBySlug.frontmatter.id, 'trap-no-direct-eval');
        // Check that TRAPS.md and INDEX.md were generated
        const projectDir = path.dirname(path.dirname(upsertRes.path));
        assert.ok(fs.existsSync(path.join(projectDir, 'TRAPS.md')));
        assert.ok(fs.existsSync(path.join(projectDir, 'INDEX.md')));
        const trapsMd = fs.readFileSync(path.join(projectDir, 'TRAPS.md'), 'utf8');
        assert.ok(trapsMd.includes('[CRITICAL] Avoid direct eval usage'));
        assert.ok(trapsMd.includes('Never use eval()'));
    });
    it('should upsert an ADR decision record and compile DECISIONS.md', async () => {
        const res = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'decision',
            slug: 'adr-001-sqlite-fts',
            frontmatter: {
                id: 'adr-001',
                title: 'Use SQLite FTS5 for local search index',
                status: 'active',
                rationale: 'FTS5 provides fast local full-text search with zero network dependency.'
            },
            body: '## Context\nWe need fast indexing.\n\n## Decision\nUse better-sqlite3 with FTS5.'
        });
        assert.equal(res.id, 'adr-001');
        assert.equal(res.kind, 'decision');
        const projectDir = path.dirname(path.dirname(res.path));
        assert.ok(fs.existsSync(path.join(projectDir, 'DECISIONS.md')));
        const decMd = fs.readFileSync(path.join(projectDir, 'DECISIONS.md'), 'utf8');
        assert.ok(decMd.includes('Use SQLite FTS5 for local search index'));
        assert.ok(decMd.includes('Use better-sqlite3 with FTS5'));
    });
    it('should mark older record as superseded when upserting with supersedes field', async () => {
        // 1. Create older trap
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'trap-v1',
            frontmatter: {
                id: 'trap-v1',
                title: 'Initial Trap Rule',
                severity: 'medium'
            },
            body: 'Old rule body'
        });
        // 2. Create newer trap superseding trap-v1
        const res2 = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'trap-v2',
            frontmatter: {
                id: 'trap-v2',
                title: 'Updated Trap Rule',
                severity: 'high',
                supersedes: 'trap-v1'
            },
            body: 'New rule body'
        });
        assert.equal(res2.superseded, true);
        // Verify older record status updated to superseded
        const older = await getRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: 'trap-v1'
        });
        assert.ok(older);
        assert.equal(older.frontmatter.status, 'superseded');
        // Verify newer record is active
        const newer = await getRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: 'trap-v2'
        });
        assert.ok(newer);
        assert.equal(newer.frontmatter.status, 'active');
    });
    it('should upsert and retrieve all record kinds (spec, plan, state, log, scratch, review)', async () => {
        const kinds = [
            { kind: 'spec', id: 'spec-auth', title: 'OAuth2 Authentication Specification' },
            { kind: 'plan', id: 'plan-auth-phase1', title: 'Phase 1 Delivery Plan' },
            { kind: 'state', id: 'state-session', title: 'Live Agent Session State' },
            { kind: 'log', id: 'log-bootstrap-01', title: 'Session Bootstrap Audit' },
            { kind: 'scratch', id: 'scratch-experiments', title: 'Temporary Scratch Notes' },
            { kind: 'review', id: 'review-pr-42', title: 'Pre-Merge Adversarial Review' }
        ];
        for (const item of kinds) {
            const res = await upsertRecord({
                cwd: tempProject,
                vaultRoot: tempVault,
                kind: item.kind,
                slug: item.id,
                frontmatter: {
                    id: item.id,
                    title: item.title,
                    status: 'active'
                },
                body: `Content for ${item.kind}: ${item.title}`
            });
            assert.equal(res.id, item.id);
            assert.equal(res.kind, item.kind);
            assert.ok(fs.existsSync(res.path));
            const retrieved = await getRecord({
                cwd: tempProject,
                vaultRoot: tempVault,
                id: item.id
            });
            assert.ok(retrieved, `Failed to retrieve record for kind ${item.kind}`);
            assert.equal(retrieved.frontmatter.id, item.id);
            assert.equal(retrieved.frontmatter.kind, item.kind);
        }
    });
    it('should append sequential event records without rewriting previous events', async () => {
        const { appendEvent } = await import('./store.js');
        const ev1 = await appendEvent({
            cwd: tempProject,
            vaultRoot: tempVault,
            event: 'Initial session start event',
            details: { step: 1 }
        });
        const ev2 = await appendEvent({
            cwd: tempProject,
            vaultRoot: tempVault,
            event: 'Secondary checkpoint completed',
            details: { step: 2 }
        });
        assert.notEqual(ev1.id, ev2.id);
        assert.ok(fs.existsSync(ev1.path));
        assert.ok(fs.existsSync(ev2.path));
        const content1 = fs.readFileSync(ev1.path, 'utf8');
        const content2 = fs.readFileSync(ev2.path, 'utf8');
        assert.ok(content1.includes('Initial session start event'));
        assert.ok(content2.includes('Secondary checkpoint completed'));
    });
    it('should archive record on forget by default and permanently delete with purge flag', async () => {
        const { forgetRecord } = await import('./store.js');
        // 1. Create a trap
        const trap = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'forget-target-trap',
            frontmatter: {
                id: 'trap-forget-target',
                title: 'Trap to be forgotten'
            },
            body: 'Body of target trap'
        });
        // 2. Default forget (soft archive)
        const archiveRes = await forgetRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: 'trap-forget-target'
        });
        assert.equal(archiveRes.id, 'trap-forget-target');
        assert.equal(archiveRes.status, 'archived');
        assert.equal(archiveRes.purged, false);
        assert.ok(fs.existsSync(trap.path), 'File should still exist on disk after archive');
        const archivedRecord = await getRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: 'trap-forget-target'
        });
        assert.ok(archivedRecord);
        assert.equal(archivedRecord.frontmatter.status, 'archived');
        // 3. Purge forget (hard delete)
        const purgeRes = await forgetRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: 'trap-forget-target',
            purge: true
        });
        assert.equal(purgeRes.id, 'trap-forget-target');
        assert.equal(purgeRes.status, 'purged');
        assert.equal(purgeRes.purged, true);
        assert.ok(!fs.existsSync(trap.path), 'File should be deleted on purge');
        const purgedRecord = await getRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: 'trap-forget-target'
        });
        assert.equal(purgedRecord, null);
    });
    it('should automatically detect duplicate trap and bump occurrences when >70% token overlap', async () => {
        // 1. Create first trap
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'no-raw-sql',
            frontmatter: {
                id: 'trap-no-raw-sql',
                title: 'Prevent Raw SQL Queries',
                pathPatterns: ['src/db/*.ts']
            },
            body: '## DO NOT\nNever execute raw unescaped SQL strings in database handlers.\n\n## INSTEAD DO\nUse parameterized queries.'
        });
        // 2. Upsert similar evolutionary trap with same pathPatterns and overlapping body
        const res2 = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'no-raw-sql-v2',
            frontmatter: {
                id: 'trap-no-raw-sql-v2',
                title: 'Prevent Raw SQL Queries Updated',
                pathPatterns: ['src/db/*.ts']
            },
            body: '## DO NOT\nNever execute raw unescaped SQL query strings directly.\n\n## INSTEAD DO\nUse parameterized query builders.'
        });
        assert.equal(res2.recurrence, true);
        assert.equal(res2.id, 'trap-no-raw-sql');
        const oldTrap = await getRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: 'trap-no-raw-sql'
        });
        assert.ok(oldTrap);
        assert.equal(oldTrap.frontmatter.status, 'active');
        assert.equal(oldTrap.frontmatter.occurrences, 2);
        const newTrap = await getRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: 'trap-no-raw-sql-v2'
        });
        assert.equal(newTrap, null);
    });
    it('should reject secret-bearing duplicate traps before recurrence short-circuit', async () => {
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'no-raw-sql-secret',
            frontmatter: {
                id: 'trap-no-raw-sql-secret',
                title: 'Prevent Raw SQL Queries',
                pathPatterns: ['src/db/*.ts']
            },
            body: '## DO NOT\nNever execute raw unescaped SQL strings in database handlers.\n\n## INSTEAD DO\nUse parameterized queries.'
        });
        const awsKey = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
        await assert.rejects(() => upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'no-raw-sql-secret-v2',
            frontmatter: {
                id: 'trap-no-raw-sql-secret-v2',
                title: 'Prevent Raw SQL Queries Updated',
                pathPatterns: ['src/db/*.ts']
            },
            body: `## DO NOT\nNever execute raw unescaped SQL query strings directly.\n\n## INSTEAD DO\nUse parameterized query builders.\nkey=${awsKey}`
        }), /Safety violation: Secret detected/);
        const oldTrap = await getRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: 'trap-no-raw-sql-secret'
        });
        assert.equal(oldTrap?.frontmatter.occurrences, 1);
    });
    it('should not treat empty pathPatterns as a wildcard match against patterned traps', async () => {
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'patterned-trap',
            frontmatter: {
                id: 'trap-patterned',
                title: 'Patterned Trap',
                pathPatterns: ['src/db/*.ts']
            },
            body: '## DO NOT\nNever execute raw unescaped SQL strings in database handlers.\n\n## INSTEAD DO\nUse parameterized queries.'
        });
        const res2 = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'unpatterned-trap',
            frontmatter: {
                id: 'trap-unpatterned',
                title: 'Unpatterned Trap',
                pathPatterns: []
            },
            body: '## DO NOT\nNever execute raw unescaped SQL strings in database handlers.\n\n## INSTEAD DO\nUse parameterized queries.'
        });
        assert.equal(res2.superseded, false);
        const oldTrap = await getRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: 'trap-patterned'
        });
        assert.ok(oldTrap);
        assert.equal(oldTrap.frontmatter.status, 'active');
    });
    it('should not supersede itself when updating existing trap with frontmatter.id and omitting slug', async () => {
        // 1. Create initial trap
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'trap-update-self',
            frontmatter: {
                id: 'trap-update-self',
                title: 'Initial Trap Title',
                pathPatterns: ['src/**/*.ts']
            },
            body: '## DO NOT\nOriginal instructions.'
        });
        // 2. Update same trap specifying frontmatter.id without options.slug
        const res2 = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            frontmatter: {
                id: 'trap-update-self',
                title: 'Updated Trap Title',
                pathPatterns: ['src/**/*.ts']
            },
            body: '## DO NOT\nOriginal instructions with minor edit.'
        });
        assert.equal(res2.superseded, false);
        const trap = await getRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: 'trap-update-self'
        });
        assert.ok(trap);
        assert.equal(trap.frontmatter.status, 'active');
        assert.equal(trap.frontmatter.supersedes, undefined);
    });
    it('should succeed when cwd is inside vaultRoot or vault has .git folder', async () => {
        // Initialize .git inside tempVault (simulating vaultGit)
        fs.mkdirSync(path.join(tempVault, '.git'), { recursive: true });
        // Upsert with cwd set to vaultRoot
        const res = await upsertRecord({
            cwd: tempVault,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'vault-cwd-trap',
            frontmatter: {
                id: 'vault-cwd-trap',
                title: 'Vault CWD Trap'
            },
            body: 'Body from inside vault'
        });
        assert.ok(res);
        assert.equal(res.id, 'vault-cwd-trap');
        assert.ok(fs.existsSync(res.path));
        // Get record with cwd in vault
        const rec = await getRecord({
            cwd: tempVault,
            vaultRoot: tempVault,
            id: 'vault-cwd-trap'
        });
        assert.ok(rec);
        assert.equal(rec.frontmatter.title, 'Vault CWD Trap');
        // Upsert with cwd inside a specific vault project directory
        const p1Dir = path.join(tempVault, 'projects', 'p1');
        fs.mkdirSync(p1Dir, { recursive: true });
        const p1Res = await upsertRecord({
            cwd: p1Dir,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'p1-trap',
            frontmatter: {
                id: 'p1-trap',
                title: 'P1 Trap'
            },
            body: 'Body inside p1 partition'
        });
        assert.ok(p1Res);
        assert.ok(p1Res.path.includes(path.join('projects', 'p1', 'traps')));
    });
    it('should normalize frontmatter.path into pathPatterns and linkedPaths', async () => {
        const res = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'fm-path-trap',
            frontmatter: {
                id: 'fm-path-trap',
                title: 'Frontmatter Path Trap',
                path: 'src/modules/auth.ts'
            },
            body: 'Trap body'
        });
        assert.ok(res);
        const rec = await getRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: 'fm-path-trap'
        });
        assert.ok(rec);
        assert.deepEqual(rec.frontmatter.pathPatterns, ['src/modules/auth.ts']);
        assert.deepEqual(rec.frontmatter.linkedPaths, ['src/modules/auth.ts']);
        assert.equal(rec.frontmatter.path, undefined);
    });
    it('should accept uppercase and mixed case severity and normalize it to lowercase', async () => {
        const res = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'case-trap',
            frontmatter: {
                id: 'trap-casing-test',
                title: 'Casing Test Trap',
                severity: 'High'
            },
            body: 'Trap body with High severity'
        });
        assert.ok(res);
        const rec = await getRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: 'trap-casing-test'
        });
        assert.ok(rec);
        assert.equal(rec.frontmatter.severity, 'high');
    });
    it('should retrieve record from sibling project when projectId is omitted in getRecord', async () => {
        // 1. Create a record in project A
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            projectId: 'project-alpha',
            kind: 'decision',
            slug: 'cross-project-decision',
            frontmatter: {
                id: 'dec-alpha-001',
                title: 'Project Alpha Architectural Decision'
            },
            body: 'Alpha architecture details'
        });
        // 2. Query from project B directory without explicit projectId
        const otherProject = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-store-proj-b-'));
        try {
            const rec = await getRecord({
                cwd: otherProject,
                vaultRoot: tempVault,
                id: 'dec-alpha-001'
            });
            assert.ok(rec, 'Should find record in sibling project fallback');
            assert.equal(rec.frontmatter.id, 'dec-alpha-001');
            assert.equal(rec.frontmatter.project, 'project-alpha');
        }
        finally {
            fs.rmSync(otherProject, { recursive: true, force: true });
        }
    });
    it('should not retrieve ephemeral records (scratch, state, review) from sibling projects in getRecord fallback', async () => {
        // 1. Create ephemeral records in project A
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            projectId: 'project-alpha',
            kind: 'scratch',
            slug: 'temp-notes',
            frontmatter: {
                id: 'scratch-alpha-notes',
                title: 'Alpha Scratch Notes'
            },
            body: 'Temporary notes in Alpha'
        });
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            projectId: 'project-alpha',
            kind: 'state',
            slug: 'session-state',
            frontmatter: {
                id: 'state-alpha-session',
                title: 'Alpha Session State'
            },
            body: 'State in Alpha'
        });
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            projectId: 'project-alpha',
            kind: 'review',
            slug: 'pr-review',
            frontmatter: {
                id: 'review-alpha-pr',
                title: 'Alpha PR Review'
            },
            body: 'Review findings in Alpha'
        });
        // 2. Query from project B directory without explicit projectId
        const otherProject = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-store-proj-b-'));
        try {
            const scratchRec = await getRecord({
                cwd: otherProject,
                vaultRoot: tempVault,
                id: 'scratch-alpha-notes'
            });
            assert.equal(scratchRec, null, 'Ephemeral scratch must not leak cross-project in getRecord');
            const stateRec = await getRecord({
                cwd: otherProject,
                vaultRoot: tempVault,
                id: 'state-alpha-session'
            });
            assert.equal(stateRec, null, 'Ephemeral state must not leak cross-project in getRecord');
            const reviewRec = await getRecord({
                cwd: otherProject,
                vaultRoot: tempVault,
                id: 'review-alpha-pr'
            });
            assert.equal(reviewRec, null, 'Ephemeral review must not leak cross-project in getRecord');
        }
        finally {
            fs.rmSync(otherProject, { recursive: true, force: true });
        }
    });
    it('should fail closed (return null) on ambiguous ID existing across multiple sibling projects in getRecord fallback', async () => {
        // 1. Create a trap with the same ID in project A and project B
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            projectId: 'project-alpha',
            kind: 'trap',
            slug: 'duplicate-id-trap',
            frontmatter: {
                id: 'trap-duplicate-shared',
                title: 'Alpha Shared Trap'
            },
            body: 'Trap in Alpha'
        });
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            projectId: 'project-beta',
            kind: 'trap',
            slug: 'duplicate-id-trap',
            frontmatter: {
                id: 'trap-duplicate-shared',
                title: 'Beta Shared Trap'
            },
            body: 'Trap in Beta'
        });
        // 2. Query from project Gamma without projectId
        const gammaProject = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-store-proj-gamma-'));
        try {
            const rec = await getRecord({
                cwd: gammaProject,
                vaultRoot: tempVault,
                id: 'trap-duplicate-shared'
            });
            assert.equal(rec, null, 'Ambiguous ID across sibling projects must return null (fail closed)');
        }
        finally {
            fs.rmSync(gammaProject, { recursive: true, force: true });
        }
    });
    it('should retrieve record from sibling project when filename matches id without false ambiguity', async () => {
        // 1. Create a decision in project Alpha where slug is defaulted to id
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            projectId: 'project-alpha',
            kind: 'decision',
            frontmatter: {
                id: 'adr-shared-default-slug',
                title: 'Alpha Shared Decision Default Slug'
            },
            body: 'Body of shared decision'
        });
        // 2. Query from project Beta without projectId
        const betaProject = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-store-proj-beta-'));
        try {
            const rec = await getRecord({
                cwd: betaProject,
                vaultRoot: tempVault,
                id: 'adr-shared-default-slug'
            });
            assert.ok(rec, 'Must find single unique record from sibling project');
            assert.equal(rec.frontmatter.id, 'adr-shared-default-slug');
            assert.equal(rec.frontmatter.project, 'project-alpha');
        }
        finally {
            fs.rmSync(betaProject, { recursive: true, force: true });
        }
    });
    it('should ignore coincidental sibling filename collisions when frontmatter.id differs', async () => {
        // 1. Create alpha record with target-id in alpha-custom-slug.md
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            projectId: 'project-alpha',
            kind: 'decision',
            slug: 'alpha-custom-slug',
            frontmatter: {
                id: 'target-unique-id',
                title: 'Alpha Real Target'
            },
            body: 'Body of real target'
        });
        // 2. Create beta record stored at filename target-unique-id.md but with frontmatter.id = beta-other-id
        const betaProjDir = path.join(tempVault, 'projects', 'project-beta', 'decisions');
        fs.mkdirSync(betaProjDir, { recursive: true });
        fs.writeFileSync(path.join(betaProjDir, 'target-unique-id.md'), '---\nid: beta-other-id\nkind: decision\nproject: project-beta\nstatus: active\ncreated: 2026-08-28T00:00:00.000Z\nupdated: 2026-08-28T00:00:00.000Z\n---\nOther body', 'utf8');
        // 3. Query from project Gamma for target-unique-id
        const gammaProject = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-store-proj-gamma-'));
        try {
            const rec = await getRecord({
                cwd: gammaProject,
                vaultRoot: tempVault,
                id: 'target-unique-id'
            });
            assert.ok(rec, 'Should match alpha record despite beta filename collision');
            assert.equal(rec.frontmatter.id, 'target-unique-id');
            assert.equal(rec.frontmatter.project, 'project-alpha');
        }
        finally {
            fs.rmSync(gammaProject, { recursive: true, force: true });
        }
    });
    it('us-85: object-shaped pathPatterns/tags/linkedPaths reject without TypeError', async () => {
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'existing-slice-trap',
            frontmatter: {
                id: 'trap-existing-slice',
                title: 'Existing trap for recurrence path',
                pathPatterns: ['src/**']
            },
            body: '## DO NOT\nCall .slice on non-arrays.\n\n## INSTEAD DO\nValidate frontmatter arrays first.'
        });
        await assert.rejects(() => upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'object-shaped-fm',
            frontmatter: {
                id: 'trap-object-shaped',
                title: 'Object shaped arrays',
                pathPatterns: { '0': 'src/**' },
                tags: { '0': 'hardening' },
                linkedPaths: { '0': 'src/store.ts' }
            },
            body: '## DO NOT\nCall .slice on non-arrays.\n\n## INSTEAD DO\nValidate frontmatter arrays first.'
        }), (err) => {
            assert.ok(err instanceof Error);
            assert.ok(!/TypeError|\.slice is not a function/i.test(err.message));
            assert.match(err.message, /Invalid record frontmatter/);
            assert.match(err.message, /pathPatterns/);
            assert.match(err.message, /tags/);
            assert.match(err.message, /linkedPaths/);
            return true;
        });
    });
    it('us-85: non-string array elements reject without TypeError', async () => {
        await assert.rejects(() => upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'numeric-array-elements',
            frontmatter: {
                id: 'trap-numeric-elements',
                title: 'Numeric array elements',
                pathPatterns: [123],
                linkedPaths: [true]
            },
            body: '## DO NOT\nPass non-string array elements.\n\n## INSTEAD DO\nReject with Invalid record frontmatter.'
        }), (err) => {
            assert.ok(err instanceof Error);
            assert.ok(!/TypeError|\.replace is not a function|\.slice is not a function/i.test(err.message));
            assert.match(err.message, /Invalid record frontmatter/);
            assert.match(err.message, /pathPatterns: Expected array of strings/);
            assert.match(err.message, /linkedPaths: Expected array of strings/);
            return true;
        });
    });
    it('us-85: string scalar pathPatterns coerces to one-element array', async () => {
        const res = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'decision',
            slug: 'scalar-path-patterns',
            frontmatter: {
                id: 'decision-scalar-pp',
                title: 'Scalar pathPatterns',
                pathPatterns: 'src/store.ts'
            },
            body: 'String scalar must coerce or structured-reject, never TypeError.'
        });
        const rec = await getRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: res.id
        });
        assert.ok(rec);
        assert.deepEqual(rec.frontmatter.pathPatterns, ['src/store.ts']);
    });
});
describe('Store Engine (resolve/reactivate lifecycle, spec 00100)', () => {
    let tempVault;
    let tempProject;
    beforeEach(() => {
        tempVault = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-resolve-vault-'));
        tempProject = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-resolve-proj-'));
    });
    afterEach(() => {
        closeIndex();
        fs.rmSync(tempVault, { recursive: true, force: true });
        fs.rmSync(tempProject, { recursive: true, force: true });
    });
    it('AC1: resolveRecord marks an active trap resolved with proof metadata and keeps the file without a tombstone', async () => {
        const resolveRecord = await loadResolveRecord();
        const trap = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'resolve-target',
            frontmatter: {
                id: 'trap-resolve-target',
                title: 'Close SQLite DB before unlink',
                pathPatterns: ['src/db/**/*.ts']
            },
            body: '## DO NOT\nLeave SQLite handles open before unlink.\n\n## INSTEAD DO\nCall closeIndex first.'
        });
        const reason = 'fixed by closing DB before unlink in consumer';
        const pr = 'https://github.com/jpolvora/spec-memo/pull/101';
        const commit = 'a1b2c3d4e5f6a7b8c9d0';
        const result = await resolveRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: trap.id,
            reason,
            pr,
            commit
        });
        assert.equal(result.id, trap.id);
        assert.equal(result.status, 'resolved');
        assert.ok(fs.existsSync(trap.path), 'resolveRecord must retain the record file');
        const raw = fs.readFileSync(trap.path, 'utf8');
        const parsed = matter(raw);
        const fm = parsed.data;
        assert.equal(fm.status, 'resolved');
        assert.equal(typeof fm.resolvedAt, 'string');
        assert.ok(!Number.isNaN(Date.parse(String(fm.resolvedAt))), 'resolvedAt must be an ISO timestamp');
        assert.equal(fm.resolutionReason, reason);
        assert.equal(fm.resolutionPr, pr);
        assert.equal(fm.verifiedAtSha, commit);
        assert.ok(parsed.content.includes('Leave SQLite handles open before unlink.'), 'record body must be preserved');
        assertNoTombstone(tempVault, trap.id);
    });
    it('AC1: resolveRecord addresses an active record by kind and slug', async () => {
        const resolveRecord = await loadResolveRecord();
        const trap = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'resolve-by-slug',
            frontmatter: {
                id: 'trap-resolve-by-slug',
                title: 'Addressable by slug',
                pathPatterns: ['src/**/*.ts']
            },
            body: 'Resolve by kind plus slug.'
        });
        const result = await resolveRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'resolve-by-slug',
            reason: 'fixed'
        });
        assert.equal(result.id, trap.id);
        const fm = matter(fs.readFileSync(trap.path, 'utf8')).data;
        assert.equal(fm.status, 'resolved');
        assert.equal(fm.resolutionReason, 'fixed');
    });
    it('AC1: resolving a non-existent id errors exactly like forget with no file or tombstone written', async () => {
        const { forgetRecord } = await import('./store.js');
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'existing-trap',
            frontmatter: {
                id: 'trap-existing',
                title: 'Existing trap',
                pathPatterns: ['src/**/*.ts']
            },
            body: 'Existing record must remain untouched by a failed resolve.'
        });
        const before = snapshotProjectMarkdown(tempVault);
        let forgetMessage = '';
        await assert.rejects(() => forgetRecord({ cwd: tempProject, vaultRoot: tempVault, id: 'trap-ghost' }), (err) => {
            assert.ok(err instanceof Error);
            forgetMessage = err.message;
            return true;
        });
        const resolveRecord = await loadResolveRecord();
        let resolveMessage = '';
        await assert.rejects(() => resolveRecord({ cwd: tempProject, vaultRoot: tempVault, id: 'trap-ghost', reason: 'nope' }), (err) => {
            assert.ok(err instanceof Error);
            resolveMessage = err.message;
            return true;
        });
        assert.match(resolveMessage, /Record not found: trap-ghost/);
        assert.equal(resolveMessage, forgetMessage, 'resolve not-found error must match forget');
        assert.deepEqual(snapshotProjectMarkdown(tempVault), before);
        assertNoTombstone(tempVault, 'trap-ghost');
    });
    it('AC2: resolveRecord reindexes the resolved status and rebuilds compiled views', async () => {
        const resolveRecord = await loadResolveRecord();
        const trap = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'reindex-resolve',
            frontmatter: {
                id: 'trap-reindex-resolve',
                title: 'Reindex on resolve',
                pathPatterns: ['src/**/*.ts']
            },
            body: 'Reindex and recompile this record when resolved.'
        });
        const projectDir = path.dirname(path.dirname(trap.path));
        const trapsViewPath = path.join(projectDir, 'TRAPS.md');
        assert.match(fs.readFileSync(trapsViewPath, 'utf8'), /\*Total active traps: 1\*/);
        await resolveRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: trap.id,
            reason: 'fixed'
        });
        const db = openIndex(tempVault);
        const row = db
            .prepare('SELECT status FROM records_fts WHERE id = ?')
            .get(trap.id);
        assert.equal(row?.status, 'resolved', 'FTS index must be updated under the vault lock');
        const view = fs.readFileSync(trapsViewPath, 'utf8');
        assert.match(view, /\*Total active traps: 0\*/);
        assert.match(view, /\[RESOLVED\]/);
        assert.ok(view.includes(trap.id), 'compiled TRAPS.md must list the resolved trap as inactive');
    });
    it('AC2: reactivateRecord reindexes the record back to active and rebuilds compiled views', async () => {
        const { resolveRecord, reactivateRecord } = await loadLifecycleStore();
        const trap = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'reindex-reactivate',
            frontmatter: {
                id: 'trap-reindex-reactivate',
                title: 'Reindex on reactivate',
                pathPatterns: ['src/**/*.ts']
            },
            body: 'Reindex and recompile this record when reactivated.'
        });
        const projectDir = path.dirname(path.dirname(trap.path));
        const trapsViewPath = path.join(projectDir, 'TRAPS.md');
        await resolveRecord({ cwd: tempProject, vaultRoot: tempVault, id: trap.id, reason: 'fixed' });
        const result = await reactivateRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: trap.id
        });
        assert.equal(result.id, trap.id);
        assert.equal(result.status, 'active');
        const db = openIndex(tempVault);
        const row = db
            .prepare('SELECT status FROM records_fts WHERE id = ?')
            .get(trap.id);
        assert.equal(row?.status, 'active', 'FTS index must record the reactivated status');
        const view = fs.readFileSync(trapsViewPath, 'utf8');
        assert.match(view, /\*Total active traps: 1\*/);
        assert.ok(view.includes('## Active Traps'));
        assert.equal(view.includes('[RESOLVED]'), false);
    });
    it('AC6: reactivateRecord clears active resolution fields and retains the resolved cycle in resolutionHistory', async () => {
        const { resolveRecord, reactivateRecord } = await loadLifecycleStore();
        const trap = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'reactivate-details',
            frontmatter: {
                id: 'trap-reactivate-details',
                title: 'Reactivate clears resolution fields',
                pathPatterns: ['src/db/**/*.ts']
            },
            body: '## DO NOT\nLeave SQLite handles open before unlink.\n\n## INSTEAD DO\nCall closeIndex first.'
        });
        const reason = 'fixed by closing DB before unlink in consumer';
        const pr = 'https://github.com/jpolvora/spec-memo/pull/101';
        const commit = 'a1b2c3d4e5f6a7b8c9d0';
        await resolveRecord({ cwd: tempProject, vaultRoot: tempVault, id: trap.id, reason, pr, commit });
        const resolvedFm = matter(fs.readFileSync(trap.path, 'utf8')).data;
        const resolvedAt = String(resolvedFm.resolvedAt);
        assert.ok(!Number.isNaN(Date.parse(resolvedAt)), 'resolvedAt must be an ISO timestamp before reactivation');
        const result = await reactivateRecord({ cwd: tempProject, vaultRoot: tempVault, id: trap.id });
        assert.equal(result.id, trap.id);
        assert.equal(result.status, 'active');
        const raw = fs.readFileSync(trap.path, 'utf8');
        const rawFm = matter(raw).data;
        assert.equal(rawFm.status, 'active');
        assert.equal('resolvedAt' in rawFm, false, 'resolvedAt must be cleared from frontmatter');
        assert.equal('resolutionReason' in rawFm, false, 'resolutionReason must be cleared from frontmatter');
        assert.equal('resolutionPr' in rawFm, false, 'resolutionPr must be cleared from frontmatter');
        assert.equal(rawFm.verifiedAtSha, commit, 'fix SHA doubles as drift-verification SHA after reactivation');
        const rec = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id: trap.id });
        assert.ok(rec);
        assert.equal(rec.frontmatter.status, 'active');
        assert.equal(rec.frontmatter.resolvedAt, undefined);
        assert.equal(rec.frontmatter.resolutionReason, undefined);
        assert.equal(rec.frontmatter.resolutionPr, undefined);
        assert.ok(Array.isArray(rec.frontmatter.resolutionHistory));
        assert.equal(rec.frontmatter.resolutionHistory.length, 1);
        const entry = rec.frontmatter.resolutionHistory[0];
        assert.equal(entry.resolvedAt, resolvedAt);
        assert.equal(entry.resolutionReason, reason);
        assert.equal(entry.resolutionPr, pr);
        assert.equal(entry.verifiedAtSha, commit);
        assert.equal(typeof entry.reactivatedAt, 'string');
        assert.ok(!Number.isNaN(Date.parse(String(entry.reactivatedAt))), 'reactivatedAt must be an ISO timestamp');
        assert.ok(Date.parse(String(entry.reactivatedAt)) >= Date.parse(resolvedAt), 'reactivatedAt cannot precede resolvedAt');
        assert.ok(rec.body.includes('Leave SQLite handles open before unlink.'), 'record body must be preserved');
        assert.deepEqual(fs.readdirSync(path.dirname(trap.path)).filter((file) => file.endsWith('.md')), [path.basename(trap.path)], 'reactivation must not create a duplicate record file');
    });
    it('AC6: repeated resolve/reactivate cycles append ordered history entries and repeated reactivate does not duplicate history', async () => {
        const { resolveRecord, reactivateRecord } = await loadLifecycleStore();
        const trap = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'multi-cycle-lifecycle',
            frontmatter: {
                id: 'trap-multi-cycle-lifecycle',
                title: 'Multi cycle lifecycle trap',
                pathPatterns: ['src/db/**/*.ts']
            },
            body: '## DO NOT\nReuse stale lifecycle history.\n\n## INSTEAD DO\nAppend each resolved cycle once.'
        });
        await resolveRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: trap.id,
            reason: 'first fix',
            pr: 'https://example.com/pr/1',
            commit: 'commit-one'
        });
        const firstResolvedAt = String(matter(fs.readFileSync(trap.path, 'utf8')).data.resolvedAt);
        const firstReactivation = await reactivateRecord({ cwd: tempProject, vaultRoot: tempVault, id: trap.id });
        assert.equal(firstReactivation.status, 'active');
        const repeatedReactivation = await reactivateRecord({ cwd: tempProject, vaultRoot: tempVault, id: trap.id });
        assert.equal(repeatedReactivation.status, 'active');
        assert.equal(repeatedReactivation.alreadyActive, true);
        let rec = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id: trap.id });
        assert.ok(rec);
        assert.equal(rec.frontmatter.resolutionHistory?.length, 1, 'repeated reactivate must not append a second history entry');
        await resolveRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: trap.id,
            reason: 'second fix',
            pr: 'https://example.com/pr/2',
            commit: 'commit-two'
        });
        const secondResolvedRaw = matter(fs.readFileSync(trap.path, 'utf8')).data;
        assert.equal(secondResolvedRaw.status, 'resolved');
        const secondResolvedAt = String(secondResolvedRaw.resolvedAt);
        const secondReactivation = await reactivateRecord({ cwd: tempProject, vaultRoot: tempVault, id: trap.id });
        assert.equal(secondReactivation.status, 'active');
        rec = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id: trap.id });
        assert.ok(rec);
        assert.equal(rec.frontmatter.status, 'active');
        assert.equal(rec.frontmatter.resolvedAt, undefined);
        assert.equal(rec.frontmatter.resolutionReason, undefined);
        assert.equal(rec.frontmatter.resolutionPr, undefined);
        const history = rec.frontmatter.resolutionHistory ?? [];
        assert.equal(history.length, 2);
        assert.deepEqual(history.map((entry) => entry.resolutionReason), ['first fix', 'second fix']);
        assert.deepEqual(history.map((entry) => entry.resolutionPr), [
            'https://example.com/pr/1',
            'https://example.com/pr/2'
        ]);
        assert.deepEqual(history.map((entry) => entry.verifiedAtSha), ['commit-one', 'commit-two']);
        assert.deepEqual(history.map((entry) => entry.resolvedAt), [firstResolvedAt, secondResolvedAt]);
        for (const entry of history) {
            assert.equal(typeof entry.reactivatedAt, 'string');
            assert.ok(!Number.isNaN(Date.parse(String(entry.reactivatedAt))));
        }
        assert.ok(Date.parse(String(history[1].reactivatedAt)) >= Date.parse(String(history[0].reactivatedAt)), 'history entries must stay in chronological order');
    });
    it('AC6: reactivateRecord handles a legacy resolved record with no resolution metadata and records the reactivation', async () => {
        const { reactivateRecord } = await loadLifecycleStore();
        const seed = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'legacy-seed',
            frontmatter: {
                id: 'trap-legacy-seed',
                title: 'Legacy seed',
                pathPatterns: ['src/**/*.ts']
            },
            body: 'Seed record to locate the project traps directory.'
        });
        const trapsDir = path.dirname(seed.path);
        const projectId = String(matter(fs.readFileSync(seed.path, 'utf8')).data.project);
        const legacyPath = path.join(trapsDir, 'legacy-resolved.md');
        fs.writeFileSync(legacyPath, `---\nid: trap-legacy-resolved\nkind: trap\nproject: ${projectId}\nstatus: resolved\ncreated: 2025-01-01T00:00:00.000Z\nupdated: 2025-01-02T00:00:00.000Z\nsource: agent\ntitle: Legacy resolved trap\n---\n## DO NOT\nLegacy body.\n`, 'utf8');
        const result = await reactivateRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: 'trap-legacy-resolved'
        });
        assert.equal(result.id, 'trap-legacy-resolved');
        assert.equal(result.status, 'active');
        const rec = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id: 'trap-legacy-resolved' });
        assert.ok(rec);
        assert.equal(rec.frontmatter.status, 'active');
        assert.equal(rec.frontmatter.resolvedAt, undefined);
        assert.equal(rec.frontmatter.resolutionReason, undefined);
        assert.equal(rec.frontmatter.resolutionPr, undefined);
        assert.ok(Array.isArray(rec.frontmatter.resolutionHistory));
        assert.equal(rec.frontmatter.resolutionHistory.length, 1);
        assert.equal(rec.frontmatter.resolutionHistory[0].resolvedAt, undefined);
        assert.equal(rec.frontmatter.resolutionHistory[0].resolutionReason, undefined);
        assert.equal(typeof rec.frontmatter.resolutionHistory[0].reactivatedAt, 'string');
        assert.ok(!Number.isNaN(Date.parse(String(rec.frontmatter.resolutionHistory[0].reactivatedAt))));
    });
    it('AC6: a failed reactivate after a successful cycle leaves the active record and history untouched', async () => {
        const { resolveRecord, reactivateRecord } = await loadLifecycleStore();
        const trap = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'failure-after-success',
            frontmatter: {
                id: 'trap-failure-after-success',
                title: 'Failure after success trap',
                pathPatterns: ['src/**/*.ts']
            },
            body: 'Completed reactivation must survive a later failure.'
        });
        await resolveRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: trap.id,
            reason: 'fixed once',
            pr: 'https://example.com/pr/9',
            commit: 'aaaa'
        });
        await reactivateRecord({ cwd: tempProject, vaultRoot: tempVault, id: trap.id });
        const before = fs.readFileSync(trap.path, 'utf8');
        await assert.rejects(() => reactivateRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: 'trap-missing-after-success'
        }), (err) => {
            assert.ok(err instanceof Error);
            assert.match(err.message, /Record not found: trap-missing-after-success/);
            return true;
        });
        assert.equal(fs.readFileSync(trap.path, 'utf8'), before, 'completed reactivation must remain unchanged after a later failure');
        const rec = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id: trap.id });
        assert.ok(rec);
        assert.equal(rec.frontmatter.status, 'active');
        assert.equal(rec.frontmatter.resolutionHistory?.length, 1);
    });
    it('AC7: above-threshold duplicate upsert reactivates a resolved trap, bumps occurrences, and surfaces reactivation', async () => {
        const { resolveRecord } = await loadLifecycleStore();
        const pathPatterns = ['src/db/*.ts'];
        const body = 'Never leave sqlite wal lock handles open before unlink. Close database connection first.';
        const original = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'resolved-recurrence-original',
            frontmatter: {
                id: 'trap-resolved-recurrence-original',
                title: 'Close SQLite before unlink',
                pathPatterns
            },
            body
        });
        await resolveRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: original.id,
            reason: 'fixed by closing DB before unlink',
            pr: 'https://github.com/jpolvora/spec-memo/pull/201',
            commit: 'deadbeef'
        });
        const resolvedFm = matter(fs.readFileSync(original.path, 'utf8')).data;
        const resolvedAt = String(resolvedFm.resolvedAt);
        assert.equal(resolvedFm.status, 'resolved');
        assert.ok(!Number.isNaN(Date.parse(resolvedAt)));
        const duplicate = (await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'resolved-recurrence-duplicate',
            frontmatter: {
                id: 'trap-resolved-recurrence-duplicate',
                title: 'Close SQLite before unlink duplicate',
                pathPatterns
            },
            body
        }));
        assert.equal(duplicate.id, original.id, 'duplicate upsert must reactivate the resolved record instead of creating a shadow duplicate');
        assert.equal(duplicate.recurrence, true);
        assert.equal(duplicate.reactivated, true, 'upsert result must surface the reactivation');
        assert.equal(duplicate.path, original.path);
        const rec = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id: original.id });
        assert.ok(rec);
        assert.equal(rec.frontmatter.status, 'active');
        assert.equal(rec.frontmatter.occurrences, 2);
        assert.equal(rec.frontmatter.resolvedAt, undefined);
        assert.equal(rec.frontmatter.resolutionReason, undefined);
        assert.equal(rec.frontmatter.resolutionPr, undefined);
        assert.equal(rec.frontmatter.verifiedAtSha, 'deadbeef');
        assert.ok(Array.isArray(rec.frontmatter.resolutionHistory));
        assert.equal(rec.frontmatter.resolutionHistory?.length, 1);
        const historyEntry = rec.frontmatter.resolutionHistory[0];
        assert.equal(historyEntry.resolvedAt, resolvedAt);
        assert.equal(historyEntry.resolutionReason, 'fixed by closing DB before unlink');
        assert.equal(historyEntry.resolutionPr, 'https://github.com/jpolvora/spec-memo/pull/201');
        assert.equal(historyEntry.verifiedAtSha, 'deadbeef');
        assert.equal(typeof historyEntry.reactivatedAt, 'string');
        assert.ok(!Number.isNaN(Date.parse(String(historyEntry.reactivatedAt))));
        assert.ok(Date.parse(String(historyEntry.reactivatedAt)) >= Date.parse(resolvedAt));
        const shadow = await getRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: 'trap-resolved-recurrence-duplicate'
        });
        assert.equal(shadow, null, 'no shadow duplicate may be created');
        assert.deepEqual(fs.readdirSync(path.dirname(original.path)), [path.basename(original.path)]);
        const db = openIndex(tempVault);
        const row = db
            .prepare('SELECT status FROM records_fts WHERE id = ?')
            .get(original.id);
        assert.equal(row?.status, 'active', 'reactivated duplicate must reindex as active');
    });
    it('AC7 negative: below-threshold duplicate creates a new active trap and leaves the resolved trap untouched', async () => {
        const { resolveRecord } = await loadLifecycleStore();
        const pathPatterns = ['src/db/*.ts'];
        const original = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'resolved-below-threshold-original',
            frontmatter: {
                id: 'trap-resolved-below-threshold-original',
                title: 'Below threshold original',
                pathPatterns
            },
            body: 'alpha bravo charlie delta echo foxtrot golf hotel india juliet'
        });
        await resolveRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: original.id,
            reason: 'fixed before recurrence',
            pr: 'https://github.com/jpolvora/spec-memo/pull/202',
            commit: 'abc123'
        });
        const beforeRaw = fs.readFileSync(original.path, 'utf8');
        const nearMiss = (await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'resolved-below-threshold-new',
            frontmatter: {
                id: 'trap-resolved-below-threshold-new',
                title: 'Below threshold new trap',
                pathPatterns
            },
            body: 'kilo lima mike november oscar papa quebec romeo sierra tango'
        }));
        assert.equal(nearMiss.id, 'trap-resolved-below-threshold-new');
        assert.equal(nearMiss.recurrence, undefined);
        assert.equal(nearMiss.reactivated, undefined);
        assert.notEqual(nearMiss.path, original.path);
        const resolved = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id: original.id });
        assert.ok(resolved);
        assert.equal(resolved.frontmatter.status, 'resolved');
        assert.equal(resolved.frontmatter.occurrences, 1);
        assert.equal(resolved.frontmatter.resolutionReason, 'fixed before recurrence');
        assert.equal(resolved.frontmatter.resolutionPr, 'https://github.com/jpolvora/spec-memo/pull/202');
        assert.equal(resolved.frontmatter.verifiedAtSha, 'abc123');
        assert.equal(typeof resolved.frontmatter.resolvedAt, 'string');
        assert.equal(resolved.frontmatter.resolutionHistory, undefined);
        assert.equal(fs.readFileSync(original.path, 'utf8'), beforeRaw, 'resolved trap must remain untouched below the overlap threshold');
        const created = await getRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: 'trap-resolved-below-threshold-new'
        });
        assert.ok(created);
        assert.equal(created.frontmatter.status, 'active');
        assert.deepEqual(fs.readdirSync(path.dirname(original.path)).sort(), ['resolved-below-threshold-new.md', 'resolved-below-threshold-original.md']);
    });
    it('AC7: repeated above-threshold duplicate upsert increments occurrences without duplicating reactivation history', async () => {
        const { resolveRecord } = await loadLifecycleStore();
        const pathPatterns = ['src/cache/*.ts'];
        const body = 'Never evict cache entries without flushing their pending writes. Await flush before delete.';
        const original = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'resolved-repeated-recurrence',
            frontmatter: {
                id: 'trap-resolved-repeated-recurrence',
                title: 'Repeated recurrence after reactivation',
                pathPatterns
            },
            body
        });
        await resolveRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: original.id,
            reason: 'fixed cache flush ordering',
            pr: 'https://github.com/jpolvora/spec-memo/pull/203',
            commit: 'feedface'
        });
        const firstDuplicate = (await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'resolved-repeated-recurrence-1',
            frontmatter: {
                id: 'trap-resolved-repeated-recurrence-1',
                title: 'Repeated recurrence duplicate one',
                pathPatterns
            },
            body
        }));
        assert.equal(firstDuplicate.id, original.id);
        assert.equal(firstDuplicate.reactivated, true);
        const secondDuplicate = (await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'resolved-repeated-recurrence-2',
            frontmatter: {
                id: 'trap-resolved-repeated-recurrence-2',
                title: 'Repeated recurrence duplicate two',
                pathPatterns
            },
            body
        }));
        assert.equal(secondDuplicate.id, original.id);
        assert.equal(secondDuplicate.recurrence, true);
        assert.equal(secondDuplicate.reactivated, undefined);
        const rec = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id: original.id });
        assert.ok(rec);
        assert.equal(rec.frontmatter.status, 'active');
        assert.equal(rec.frontmatter.occurrences, 3);
        assert.equal(rec.frontmatter.resolutionReason, undefined);
        assert.equal(rec.frontmatter.resolutionHistory?.length, 1);
        assert.deepEqual(fs.readdirSync(path.dirname(original.path)), [path.basename(original.path)]);
    });
    it('AC7 negative: secret-bearing duplicate upsert against a resolved trap rejects before reactivation', async () => {
        const { resolveRecord } = await loadLifecycleStore();
        const pathPatterns = ['src/queue/*.ts'];
        const body = 'Never acknowledge queue messages before their handler transaction commits. Commit first.';
        const original = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'resolved-secret-recurrence',
            frontmatter: {
                id: 'trap-resolved-secret-recurrence',
                title: 'Secret duplicate against resolved trap',
                pathPatterns
            },
            body
        });
        await resolveRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: original.id,
            reason: 'fixed queue ack ordering',
            pr: 'https://github.com/jpolvora/spec-memo/pull/204',
            commit: 'c0ffee'
        });
        const beforeRaw = fs.readFileSync(original.path, 'utf8');
        const awsKey = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
        await assert.rejects(() => upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'resolved-secret-recurrence-duplicate',
            frontmatter: {
                id: 'trap-resolved-secret-recurrence-duplicate',
                title: 'Secret duplicate against resolved trap two',
                pathPatterns
            },
            body: `${body}\nkey=${awsKey}`
        }), /Safety violation: Secret detected/);
        const rec = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id: original.id });
        assert.ok(rec);
        assert.equal(rec.frontmatter.status, 'resolved');
        assert.equal(rec.frontmatter.occurrences, 1);
        assert.equal(rec.frontmatter.resolutionReason, 'fixed queue ack ordering');
        assert.equal(fs.readFileSync(original.path, 'utf8'), beforeRaw);
    });
    it('AC8: repeated resolveRecord is an idempotent no-op with a clear message and preserves first resolution metadata', async () => {
        const { resolveRecord } = await loadLifecycleStore();
        const trap = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'ac8-double-resolve',
            frontmatter: {
                id: 'trap-ac8-double-resolve',
                title: 'AC8 double resolve',
                pathPatterns: ['src/**/*.ts']
            },
            body: 'Resolve twice must be a successful no-op.'
        });
        const first = await resolveRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: trap.id,
            reason: 'first fix',
            pr: 'https://github.com/jpolvora/spec-memo/pull/301',
            commit: 'cafebabe'
        });
        assert.equal(first.id, trap.id);
        assert.equal(first.status, 'resolved');
        assert.notEqual(first.alreadyResolved, true);
        const snapshot = fs.readFileSync(trap.path, 'utf8');
        const firstFm = matter(snapshot).data;
        const resolvedAt = String(firstFm.resolvedAt);
        const second = await resolveRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: trap.id,
            reason: 'second attempt',
            pr: 'https://github.com/jpolvora/spec-memo/pull/302',
            commit: 'feedface'
        });
        assert.equal(second.id, trap.id);
        assert.equal(second.status, 'resolved');
        assert.equal(second.alreadyResolved, true);
        assert.equal(typeof second.message, 'string');
        assert.match(String(second.message), /already resolved/i);
        assert.ok(String(second.message).includes(trap.id));
        assert.equal(fs.readFileSync(trap.path, 'utf8'), snapshot, 'double resolve must not rewrite the resolved record');
        const rec = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id: trap.id });
        assert.ok(rec);
        assert.equal(rec.frontmatter.status, 'resolved');
        assert.equal(rec.frontmatter.resolvedAt, resolvedAt);
        assert.equal(rec.frontmatter.resolutionReason, 'first fix');
        assert.equal(rec.frontmatter.resolutionPr, 'https://github.com/jpolvora/spec-memo/pull/301');
        assert.equal(rec.frontmatter.verifiedAtSha, 'cafebabe');
        assert.equal(rec.frontmatter.resolutionHistory, undefined);
        assertNoTombstone(tempVault, trap.id);
    });
    it('AC8: repeated reactivateRecord is an idempotent no-op with a clear message and keeps one history cycle', async () => {
        const { resolveRecord, reactivateRecord } = await loadLifecycleStore();
        const trap = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'ac8-double-reactivate',
            frontmatter: {
                id: 'trap-ac8-double-reactivate',
                title: 'AC8 double reactivate',
                pathPatterns: ['src/**/*.ts']
            },
            body: 'Reactivate twice must be a successful no-op.'
        });
        await resolveRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: trap.id,
            reason: 'fixed once',
            pr: 'https://github.com/jpolvora/spec-memo/pull/303',
            commit: 'facefeed'
        });
        const first = await reactivateRecord({ cwd: tempProject, vaultRoot: tempVault, id: trap.id });
        assert.equal(first.id, trap.id);
        assert.equal(first.status, 'active');
        assert.notEqual(first.alreadyActive, true);
        const snapshot = fs.readFileSync(trap.path, 'utf8');
        const second = await reactivateRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'ac8-double-reactivate'
        });
        assert.equal(second.id, trap.id);
        assert.equal(second.status, 'active');
        assert.equal(second.alreadyActive, true);
        assert.equal(typeof second.message, 'string');
        assert.match(String(second.message), /already active/i);
        assert.ok(String(second.message).includes(trap.id));
        assert.equal(fs.readFileSync(trap.path, 'utf8'), snapshot, 'double reactivate must not rewrite the active record');
        const rec = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id: trap.id });
        assert.ok(rec);
        assert.equal(rec.frontmatter.status, 'active');
        assert.equal(rec.frontmatter.resolvedAt, undefined);
        assert.equal(rec.frontmatter.resolutionHistory?.length, 1);
        const activeSeed = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'ac8-already-active',
            frontmatter: {
                id: 'trap-ac8-already-active',
                title: 'AC8 already active',
                pathPatterns: ['src/**/*.ts']
            },
            body: 'Never resolved record reactivated directly must be a no-op.'
        });
        const activeBefore = fs.readFileSync(activeSeed.path, 'utf8');
        const activeNoOp = await reactivateRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: activeSeed.id
        });
        assert.equal(activeNoOp.id, activeSeed.id);
        assert.equal(activeNoOp.status, 'active');
        assert.equal(activeNoOp.alreadyActive, true);
        assert.match(String(activeNoOp.message), /already active/i);
        assert.equal(fs.readFileSync(activeSeed.path, 'utf8'), activeBefore);
        const activeRec = await getRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: activeSeed.id
        });
        assert.ok(activeRec);
        assert.equal(activeRec.frontmatter.resolutionHistory, undefined);
    });
    it('AC8: resolveRecord and reactivateRecord non-existent id errors match forgetRecord exactly and write nothing', async () => {
        const { resolveRecord, reactivateRecord } = await loadLifecycleStore();
        const { forgetRecord } = await import('./store.js');
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'ac8-existing-seed',
            frontmatter: {
                id: 'trap-ac8-existing-seed',
                title: 'AC8 existing seed',
                pathPatterns: ['src/**/*.ts']
            },
            body: 'Existing seed kept untouched by missing-id errors.'
        });
        const before = snapshotProjectMarkdown(tempVault);
        const missingId = 'trap-ac8-ghost';
        const captureError = async (fn) => {
            let message = '';
            await assert.rejects(fn, (err) => {
                assert.ok(err instanceof Error);
                message = err.message;
                return true;
            });
            return message;
        };
        const forgetMessage = await captureError(() => forgetRecord({ cwd: tempProject, vaultRoot: tempVault, id: missingId }));
        const resolveMessage = await captureError(() => resolveRecord({ cwd: tempProject, vaultRoot: tempVault, id: missingId, reason: 'nope' }));
        const reactivateMessage = await captureError(() => reactivateRecord({ cwd: tempProject, vaultRoot: tempVault, id: missingId }));
        assert.equal(forgetMessage, `Record not found: ${missingId}`);
        assert.equal(resolveMessage, forgetMessage);
        assert.equal(reactivateMessage, forgetMessage);
        assert.deepEqual(snapshotProjectMarkdown(tempVault), before);
        assertNoTombstone(tempVault, missingId);
    });
    it('CR-001: resolveRecord rejects non-active source statuses with a clear error and writes nothing', async () => {
        const { resolveRecord } = await loadLifecycleStore();
        const ineligibleStatuses = ['archived', 'superseded', 'paused', 'shipped', 'completed'];
        for (const status of ineligibleStatuses) {
            const seed = await upsertRecord({
                cwd: tempProject,
                vaultRoot: tempVault,
                kind: 'trap',
                slug: `resolve-from-${status}`,
                frontmatter: {
                    id: `trap-resolve-from-${status}`,
                    title: `Resolve from ${status}`,
                    status,
                    pathPatterns: [`src/resolve-from-${status}/**/*.ts`]
                },
                body: `Seed record whose source status is ${status}.`
            });
            const before = snapshotProjectMarkdown(tempVault);
            await assert.rejects(() => resolveRecord({
                cwd: tempProject,
                vaultRoot: tempVault,
                id: seed.id,
                reason: 'must not resolve'
            }), (err) => {
                assert.ok(err instanceof Error);
                assert.match(err.message, new RegExp(`Record ${seed.id} cannot be resolved from status '${status}'`));
                assert.match(err.message, /only active records can be resolved/);
                return true;
            });
            assert.deepEqual(snapshotProjectMarkdown(tempVault), before, `rejected resolve from ${status} must not rewrite any record`);
            const rec = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id: seed.id });
            assert.ok(rec);
            assert.equal(rec.frontmatter.status, status);
            assert.equal(rec.frontmatter.resolvedAt, undefined);
            assert.equal(rec.frontmatter.resolutionReason, undefined);
            assertNoTombstone(tempVault, seed.id);
        }
    });
    it('CR-001: reactivateRecord rejects non-resolved source statuses with a clear error and writes nothing', async () => {
        const { reactivateRecord } = await loadLifecycleStore();
        const ineligibleStatuses = ['archived', 'superseded', 'paused', 'shipped', 'completed'];
        for (const status of ineligibleStatuses) {
            const seed = await upsertRecord({
                cwd: tempProject,
                vaultRoot: tempVault,
                kind: 'trap',
                slug: `reactivate-from-${status}`,
                frontmatter: {
                    id: `trap-reactivate-from-${status}`,
                    title: `Reactivate from ${status}`,
                    status,
                    pathPatterns: [`src/reactivate-from-${status}/**/*.ts`]
                },
                body: `Seed record whose source status is ${status}.`
            });
            const before = snapshotProjectMarkdown(tempVault);
            await assert.rejects(() => reactivateRecord({
                cwd: tempProject,
                vaultRoot: tempVault,
                id: seed.id
            }), (err) => {
                assert.ok(err instanceof Error);
                assert.match(err.message, new RegExp(`Record ${seed.id} cannot be reactivated from status '${status}'`));
                assert.match(err.message, /only resolved records can be reactivated/);
                return true;
            });
            assert.deepEqual(snapshotProjectMarkdown(tempVault), before, `rejected reactivate from ${status} must not rewrite any record`);
            const rec = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id: seed.id });
            assert.ok(rec);
            assert.equal(rec.frontmatter.status, status);
            assert.equal(rec.frontmatter.resolutionHistory, undefined);
            assertNoTombstone(tempVault, seed.id);
        }
    });
});
//# sourceMappingURL=store.test.js.map