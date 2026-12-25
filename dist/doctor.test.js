import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFileSync } from 'node:child_process';
import { runDoctor, scanForRepoPollution } from './doctor.js';
import { upsertRecord } from './store.js';
import { closeIndex } from './indexer.js';
describe('Doctor & Pollution Diagnostics (runDoctor)', () => {
    let tempDir;
    let tempVaultRoot;
    let tempProductRepo;
    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-doctor-test-'));
        tempVaultRoot = path.join(tempDir, 'vault');
        tempProductRepo = path.join(tempDir, 'product-repo');
        fs.mkdirSync(tempVaultRoot, { recursive: true });
        fs.mkdirSync(path.join(tempProductRepo, '.git'), { recursive: true });
        fs.writeFileSync(path.join(tempProductRepo, 'README.md'), '# Clean Repo\n', 'utf8');
    });
    afterEach(() => {
        closeIndex(tempVaultRoot);
        try {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
        catch {
            // Ignore
        }
    });
    it('should report healthy: true on clean product repo with valid vault and FTS index', async () => {
        // Populate at least one record in vault
        await upsertRecord({
            cwd: tempProductRepo,
            vaultRoot: tempVaultRoot,
            kind: 'trap',
            slug: 'clean-trap',
            frontmatter: {
                id: 'clean-trap',
                title: 'Clean Trap Rule'
            },
            body: 'Body content'
        });
        const doc = await runDoctor({
            cwd: tempProductRepo,
            vaultRoot: tempVaultRoot
        });
        assert.equal(doc.vaultExists, true);
        assert.equal(doc.fts.healthy, true);
        assert.ok(doc.fts.indexedRecordsCount >= 1);
        assert.equal(doc.pollution.detected, false);
        assert.equal(doc.pollution.items.length, 0);
    });
    it('should detect planted .agents/plans/foo.md as in-tree pollution', async () => {
        // Plant in-tree plan residue
        const planDir = path.join(tempProductRepo, '.agents', 'plans');
        fs.mkdirSync(planDir, { recursive: true });
        fs.writeFileSync(path.join(planDir, 'foo.md'), '# Planted Plan Residue\n', 'utf8');
        const pollution = scanForRepoPollution(tempProductRepo).items;
        assert.ok(pollution.some((p) => p.type === 'plan_residue' && p.path.includes('.agents/plans/foo.md')));
        const doc = await runDoctor({
            cwd: tempProductRepo,
            vaultRoot: tempVaultRoot
        });
        assert.equal(doc.pollution.detected, true);
        assert.equal(doc.healthy, false);
        assert.ok(doc.warnings.some((w) => w.includes('in-tree workflow pollution')));
    });
    it('should detect in-tree MEMORY.md and memory/*.md files as memory_residue', async () => {
        // Plant in-tree memory files
        fs.writeFileSync(path.join(tempProductRepo, 'MEMORY.md'), '# In-repo memory\n', 'utf8');
        const memDir = path.join(tempProductRepo, 'memory');
        fs.mkdirSync(memDir, { recursive: true });
        fs.writeFileSync(path.join(memDir, 'trap-01.md'), '# In-repo trap\n', 'utf8');
        // Plant nested memory file
        const nestedShared = path.join(tempProductRepo, '.agents', 'skills', 'ws-shared');
        fs.mkdirSync(nestedShared, { recursive: true });
        fs.writeFileSync(path.join(nestedShared, 'MEMORY.md'), '# Nested in-repo memory\n', 'utf8');
        const pollution = scanForRepoPollution(tempProductRepo).items;
        assert.ok(pollution.some((p) => p.type === 'memory_residue' && p.path === 'MEMORY.md'));
        assert.ok(pollution.some((p) => p.type === 'memory_residue' && p.path.includes('trap-01.md')));
        assert.ok(pollution.some((p) => p.type === 'memory_residue' && p.path.includes('ws-shared/MEMORY.md')));
    });
    it('should not flag legitimate product documentation containing memory in path', async () => {
        const docsMemoryDir = path.join(tempProductRepo, 'docs', 'architecture', 'memory');
        fs.mkdirSync(docsMemoryDir, { recursive: true });
        fs.writeFileSync(path.join(docsMemoryDir, 'guide.md'), '# Architecture Memory Guide\n', 'utf8');
        const pollution = scanForRepoPollution(tempProductRepo).items;
        assert.equal(pollution.some((p) => p.path.includes('docs/architecture/memory/guide.md')), false);
    });
    it('should detect in-tree run.json, .state.md, and telemetry dumps as state/telemetry residue', async () => {
        fs.writeFileSync(path.join(tempProductRepo, 'run.json'), '{"step": 1}\n', 'utf8');
        fs.writeFileSync(path.join(tempProductRepo, '.state.md'), '# State\n', 'utf8');
        fs.writeFileSync(path.join(tempProductRepo, 'telemetry.jsonl'), '{"event": "start"}\n', 'utf8');
        const pollution = scanForRepoPollution(tempProductRepo).items;
        assert.ok(pollution.some((p) => p.type === 'state_residue' && p.path.includes('run.json')));
        assert.ok(pollution.some((p) => p.type === 'state_residue' && p.path.includes('.state.md')));
        assert.ok(pollution.some((p) => p.type === 'telemetry_residue' && p.path.includes('telemetry.jsonl')));
    });
    it('should report warnings if vault or FTS index are not yet initialized', async () => {
        const uninitVault = path.join(tempDir, 'nonexistent-vault');
        const doc = await runDoctor({
            cwd: tempProductRepo,
            vaultRoot: uninitVault
        });
        assert.equal(doc.vaultExists, false);
        assert.equal(doc.healthy, false);
        assert.ok(doc.warnings.some((w) => w.includes('Vault root directory does not exist')));
    });
    it('should support rebuilding FTS index when rebuild flag is true', async () => {
        await upsertRecord({
            cwd: tempProductRepo,
            vaultRoot: tempVaultRoot,
            kind: 'trap',
            slug: 'rebuild-trap',
            frontmatter: {
                id: 'rebuild-trap',
                title: 'Rebuild Trap'
            },
            body: 'Rebuild body'
        });
        const doc = await runDoctor({
            cwd: tempProductRepo,
            vaultRoot: tempVaultRoot,
            rebuild: true
        });
        assert.equal(doc.fts.rebuilt, true);
        assert.ok(doc.fts.indexedRecordsCount >= 1);
    });
    it('should support cleaning up in-repo pollution when fix flag is true', async () => {
        // Real git repo so `git ls-files` resolves (untracked residue is still deleted).
        execFileSync('git', ['init'], { cwd: tempProductRepo, stdio: 'ignore' });
        const planDir = path.join(tempProductRepo, '.agents', 'plans');
        fs.mkdirSync(planDir, { recursive: true });
        const plantedFile = path.join(planDir, 'residue.md');
        fs.writeFileSync(plantedFile, '# Planted Residue\n', 'utf8');
        assert.ok(fs.existsSync(plantedFile));
        const doc = await runDoctor({
            cwd: tempProductRepo,
            vaultRoot: tempVaultRoot,
            fix: true
        });
        assert.equal(doc.pollution.fixedCount, 1);
        assert.ok(!fs.existsSync(plantedFile));
        assert.equal(doc.pollution.detected, false);
    });
    it('should not flag vault records or plans as pollution when run from within vaultRoot', async () => {
        // Populate plans and records in vault
        const vaultPlansDir = path.join(tempVaultRoot, 'projects', 'p1', 'plans');
        fs.mkdirSync(vaultPlansDir, { recursive: true });
        fs.writeFileSync(path.join(vaultPlansDir, 'plan-01.md'), '# Vault Plan\n', 'utf8');
        // scanForRepoPollution targeting vaultRoot should return empty
        const pollution = scanForRepoPollution(tempVaultRoot, tempVaultRoot).items;
        assert.equal(pollution.length, 0);
        // runDoctor with cwd = tempVaultRoot should not report pollution
        const doc = await runDoctor({
            cwd: tempVaultRoot,
            vaultRoot: tempVaultRoot
        });
        assert.equal(doc.pollution.detected, false);
        assert.equal(doc.pollution.items.length, 0);
    });
    it('ignore-aware scan suppresses live plans/memory/state covered by .spec-memo-ignore (AC1/AC5)', async () => {
        await upsertRecord({
            cwd: tempProductRepo,
            vaultRoot: tempVaultRoot,
            kind: 'trap',
            slug: 'ignore-fixture-trap',
            frontmatter: { id: 'ignore-fixture-trap', title: 'Ignore Fixture Trap' },
            body: 'Body content'
        });
        const planRunDir = path.join(tempProductRepo, '.agents', 'plans', 'run-1');
        fs.mkdirSync(planRunDir, { recursive: true });
        fs.writeFileSync(path.join(planRunDir, 'plan.md'), '# Live Plan\n', 'utf8');
        const sharedMemDir = path.join(tempProductRepo, 'ws-shared', 'memory');
        fs.mkdirSync(sharedMemDir, { recursive: true });
        fs.writeFileSync(path.join(sharedMemDir, 'trap-a.md'), '# Live Trap\n', 'utf8');
        fs.writeFileSync(path.join(tempProductRepo, 'MEMORY.md'), '# Live Memory\n', 'utf8');
        fs.writeFileSync(path.join(tempProductRepo, 'run.state.md'), '# Live State\n', 'utf8');
        fs.writeFileSync(path.join(tempProductRepo, '.spec-memo-ignore'), ['.agents/plans/', 'ws-shared/memory/', 'MEMORY.md', '*.state.md'].join('\n') + '\n', 'utf8');
        const scan = scanForRepoPollution(tempProductRepo, tempVaultRoot);
        assert.equal(scan.items.length, 0);
        assert.ok(scan.excludedByIgnoreCount > 0);
        const doc = await runDoctor({ cwd: tempProductRepo, vaultRoot: tempVaultRoot });
        assert.equal(doc.pollution.detected, false);
        assert.equal(doc.healthy, true);
        assert.ok((doc.pollution.excludedByIgnoreCount || 0) > 0);
        // NS1: removing the ignore file re-exposes the residue (no over-suppression).
        fs.rmSync(path.join(tempProductRepo, '.spec-memo-ignore'));
        const rescan = scanForRepoPollution(tempProductRepo, tempVaultRoot);
        assert.ok(rescan.items.some((p) => p.type === 'plan_residue'));
        assert.ok(rescan.items.some((p) => p.type === 'memory_residue'));
        assert.ok(rescan.items.some((p) => p.type === 'state_residue'));
    });
    it('run.json boundary matches on filename boundary, not bare suffix (AC2/NS2)', async () => {
        fs.writeFileSync(path.join(tempProductRepo, 'Default.abprun.json'), '{}\n', 'utf8');
        fs.writeFileSync(path.join(tempProductRepo, 'my-run.json'), '{}\n', 'utf8');
        fs.writeFileSync(path.join(tempProductRepo, 'my_run.json'), '{}\n', 'utf8');
        fs.writeFileSync(path.join(tempProductRepo, 'my.run.json'), '{}\n', 'utf8');
        fs.writeFileSync(path.join(tempProductRepo, 'run.json'), '{"step": 1}\n', 'utf8');
        const nestedDir = path.join(tempProductRepo, 'nested', 'dir');
        fs.mkdirSync(nestedDir, { recursive: true });
        fs.writeFileSync(path.join(nestedDir, 'run.json'), '{"step": 2}\n', 'utf8');
        const scan = scanForRepoPollution(tempProductRepo, tempVaultRoot);
        assert.equal(scan.items.some((p) => p.path.includes('abprun.json')), false);
        for (const userFile of ['my-run.json', 'my_run.json', 'my.run.json']) {
            assert.equal(scan.items.some((p) => p.path === userFile), false, `${userFile} is a user file, not state residue`);
        }
        assert.ok(scan.items.some((p) => p.type === 'state_residue' && p.path === 'run.json'));
        assert.ok(scan.items.some((p) => p.type === 'state_residue' && p.path === 'nested/dir/run.json'));
    });
    it('--fix skips git-tracked files by default and deletes them only with --include-tracked (AC3/NS3)', async () => {
        execFileSync('git', ['init'], { cwd: tempProductRepo, stdio: 'ignore' });
        const trackedMemory = path.join(tempProductRepo, 'MEMORY.md');
        fs.writeFileSync(trackedMemory, '# Curated Memory\n', 'utf8');
        execFileSync('git', ['add', 'MEMORY.md'], { cwd: tempProductRepo, stdio: 'ignore' });
        const untrackedState = path.join(tempProductRepo, 'notes.state.md');
        fs.writeFileSync(untrackedState, '# Scratch State\n', 'utf8');
        const doc = await runDoctor({ cwd: tempProductRepo, vaultRoot: tempVaultRoot, fix: true });
        assert.ok(fs.existsSync(trackedMemory));
        assert.ok(!fs.existsSync(untrackedState));
        assert.ok((doc.pollution.skippedTracked || []).some((p) => p.includes('MEMORY.md')));
        assert.ok(doc.warnings.some((w) => w.includes('--include-tracked')));
        const docIncluded = await runDoctor({
            cwd: tempProductRepo,
            vaultRoot: tempVaultRoot,
            fix: true,
            includeTracked: true
        });
        assert.ok(!fs.existsSync(trackedMemory));
        assert.equal((docIncluded.pollution.skippedTracked || []).length, 0);
        assert.ok(docIncluded.warnings.some((w) => w.includes('--include-tracked')));
    });
    it('dual-mode fixture with tracked MEMORY.md reaches healthy without deletions (AC5)', async () => {
        execFileSync('git', ['init'], { cwd: tempProductRepo, stdio: 'ignore' });
        await upsertRecord({
            cwd: tempProductRepo,
            vaultRoot: tempVaultRoot,
            kind: 'trap',
            slug: 'dual-mode-trap',
            frontmatter: { id: 'dual-mode-trap', title: 'Dual Mode Trap' },
            body: 'Body content'
        });
        const planRunDir = path.join(tempProductRepo, '.agents', 'plans', 'run-1');
        fs.mkdirSync(planRunDir, { recursive: true });
        const livePlan = path.join(planRunDir, 'plan.md');
        fs.writeFileSync(livePlan, '# Live Plan\n', 'utf8');
        const sharedMemDir = path.join(tempProductRepo, 'ws-shared', 'memory');
        fs.mkdirSync(sharedMemDir, { recursive: true });
        const liveTrap = path.join(sharedMemDir, 'trap-a.md');
        fs.writeFileSync(liveTrap, '# Live Trap\n', 'utf8');
        const trackedMemory = path.join(tempProductRepo, 'MEMORY.md');
        fs.writeFileSync(trackedMemory, '# Curated Memory\n', 'utf8');
        execFileSync('git', ['add', 'MEMORY.md'], { cwd: tempProductRepo, stdio: 'ignore' });
        fs.writeFileSync(path.join(tempProductRepo, '.spec-memo-ignore'), ['.agents/plans/', 'ws-shared/memory/', 'MEMORY.md'].join('\n') + '\n', 'utf8');
        const doc = await runDoctor({ cwd: tempProductRepo, vaultRoot: tempVaultRoot });
        assert.equal(doc.healthy, true);
        assert.equal(doc.pollution.detected, false);
        assert.ok((doc.pollution.excludedByIgnoreCount || 0) > 0);
        const fixed = await runDoctor({ cwd: tempProductRepo, vaultRoot: tempVaultRoot, fix: true });
        assert.equal(fixed.pollution.fixedCount, 0);
        assert.ok(fs.existsSync(livePlan));
        assert.ok(fs.existsSync(liveTrap));
        assert.ok(fs.existsSync(trackedMemory));
    });
    it('gitignored .agents/plans residue is classified and does not fail doctor', async () => {
        fs.rmSync(path.join(tempProductRepo, '.git'), { recursive: true, force: true });
        execFileSync('git', ['init'], { cwd: tempProductRepo, stdio: 'ignore' });
        await upsertRecord({
            cwd: tempProductRepo,
            vaultRoot: tempVaultRoot,
            kind: 'trap',
            slug: 'gitignore-trap',
            frontmatter: { id: 'gitignore-trap', title: 'Gitignore Trap' },
            body: 'Body'
        });
        fs.writeFileSync(path.join(tempProductRepo, '.gitignore'), '.agents/plans/\n', 'utf8');
        const planDir = path.join(tempProductRepo, '.agents', 'plans');
        fs.mkdirSync(planDir, { recursive: true });
        fs.writeFileSync(path.join(planDir, 'gitignored.md'), '# gitignored plan\n', 'utf8');
        const scan = scanForRepoPollution(tempProductRepo, tempVaultRoot);
        assert.ok(scan.gitignoredCount > 0);
        assert.equal(scan.items.length, 0);
        const doc = await runDoctor({ cwd: tempProductRepo, vaultRoot: tempVaultRoot });
        assert.equal(doc.pollution.detected, false);
        assert.equal(doc.healthy, true);
        assert.ok((doc.pollution.classifiedResidue || []).length > 0);
    });
    it('AC9: diagnosis on a missing vault performs zero filesystem writes', async () => {
        const missing = path.join(tempDir, 'missing-vault');
        const before = fs.readdirSync(tempDir).sort();
        const doc = await runDoctor({ cwd: tempProductRepo, vaultRoot: missing });
        assert.equal(doc.vaultExists, false);
        assert.equal(doc.healthy, false);
        assert.ok(!fs.existsSync(missing));
        assert.deepEqual(fs.readdirSync(tempDir).sort(), before);
    });
    it('AC9: malformed config degrades to defaults without scaffolding or mutation', async () => {
        const badVault = path.join(tempDir, 'bad-vault');
        fs.mkdirSync(badVault, { recursive: true });
        const cfgPath = path.join(badVault, 'config.json');
        fs.writeFileSync(cfgPath, '{ not json', 'utf8');
        const before = fs.readdirSync(badVault).sort();
        const doc = await runDoctor({ cwd: tempProductRepo, vaultRoot: badVault });
        assert.ok(doc.warnings.some((w) => w.includes('Vault config:')));
        assert.equal(fs.readFileSync(cfgPath, 'utf8'), '{ not json');
        assert.deepEqual(fs.readdirSync(badVault).sort(), before);
    });
    it('AC5: live git inspection is bounded and side-effect free without a git repo', async () => {
        const { inspectVaultGitLive } = await import('./vault-git-inspect.js');
        const plain = path.join(tempDir, 'plain-dir');
        fs.mkdirSync(plain, { recursive: true });
        const live = inspectVaultGitLive(plain, {}, true);
        assert.equal(live.gitRepo, false);
        assert.deepEqual(live.porcelainPaths, []);
        assert.equal(live.liveDirty, false);
        assert.equal(typeof live.author.configured, 'boolean');
        assert.deepEqual(fs.readdirSync(plain), []);
    });
    it('AC8: FTS identity mismatch names missing and unexpected ids, not just counts', async () => {
        const { upsertRecord } = await import('./store.js');
        await upsertRecord({
            vaultRoot: tempVaultRoot,
            projectId: 'ac8proj',
            kind: 'trap',
            slug: 'ac8-trap',
            frontmatter: { id: 'ac8-trap', title: 'AC8 Trap' },
            body: 'AC8 body'
        });
        const dir = path.join(tempVaultRoot, 'projects', 'ac8proj', 'traps');
        const files = fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
        assert.ok(files.length >= 1);
        const seedPath = path.join(dir, files[0]);
        const seed = fs.readFileSync(seedPath, 'utf8');
        // Unexpected: indexed id with no markdown source.
        fs.unlinkSync(seedPath);
        // Missing: markdown id with no index row.
        fs.writeFileSync(path.join(dir, 'ac8-manual.md'), seed.replace(/ac8-trap/g, 'ac8-manual'), 'utf8');
        const doc = await runDoctor({ cwd: tempProductRepo, vaultRoot: tempVaultRoot });
        assert.equal(doc.fts.consistent, false);
        assert.ok((doc.fts.missingIds || []).includes('ac8-manual'));
        assert.ok((doc.fts.unexpectedIds || []).includes('ac8-trap'));
        assert.ok(doc.warnings.some((w) => w.includes('identity mismatch')));
    });
    it('AC7: config-vs-package version drift warns without mutation', async () => {
        const cfgPath = path.join(tempVaultRoot, 'config.json');
        fs.writeFileSync(cfgPath, JSON.stringify({ version: '0.0.0-drift-test' }), 'utf8');
        const before = fs.readFileSync(cfgPath, 'utf8');
        const doc = await runDoctor({ cwd: tempProductRepo, vaultRoot: tempVaultRoot });
        assert.ok(doc.warnings.some((w) => w.includes('differs from running package')));
        assert.equal(fs.readFileSync(cfgPath, 'utf8'), before);
    });
});
//# sourceMappingURL=doctor.test.js.map