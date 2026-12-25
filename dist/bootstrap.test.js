import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { compileBootstrapBrief, calculatePayloadSize } from './bootstrap.js';
import { upsertRecord, resolveRecord } from './store.js';
import { closeIndex } from './indexer.js';
describe('Bootstrap Brief Engine', () => {
    let tempVault;
    let tempProject;
    beforeEach(() => {
        tempVault = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-boot-vault-'));
        tempProject = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-boot-proj-'));
    });
    afterEach(() => {
        closeIndex();
        fs.rmSync(tempVault, { recursive: true, force: true });
        fs.rmSync(tempProject, { recursive: true, force: true });
    });
    it('should resolve project identity and compile basic brief without writing to product tree', async () => {
        // 1. Create a decision in the vault
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'decision',
            slug: 'adr-001',
            frontmatter: {
                id: 'adr-001',
                title: 'Use standard ESM',
                status: 'active'
            },
            body: 'Decided to use ESM.'
        });
        const filesBefore = fs.readdirSync(tempProject);
        // 2. Run bootstrap
        const brief = await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault
        });
        // Verify brief properties
        assert.ok(brief.projectId);
        assert.equal(brief.decisions.length, 1);
        assert.equal(brief.decisions[0].frontmatter.id, 'adr-001');
        assert.equal(brief.truncated, false);
        assert.ok(brief.byteLength > 0);
        assert.equal(brief.budgetBytes, 8192);
        assert.ok(brief.byteLength <= 8192);
        // AC6: Ensure ZERO files created in product tree
        const filesAfter = fs.readdirSync(tempProject);
        assert.deepEqual(filesAfter, filesBefore);
    });
    it('should rank traps by path relevance and severity', async () => {
        // 1. Low severity trap without path filter
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'trap-low-general',
            frontmatter: {
                id: 'trap-low-general',
                title: 'Low severity general trap',
                severity: 'low'
            },
            body: 'Low severity body'
        });
        // 2. High severity trap without path filter
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'trap-high-general',
            frontmatter: {
                id: 'trap-high-general',
                title: 'High severity general trap',
                severity: 'high'
            },
            body: 'High severity body'
        });
        // 3. Medium severity trap matching specific path
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'trap-db-specific',
            frontmatter: {
                id: 'trap-db-specific',
                title: 'DB specific trap',
                severity: 'medium',
                pathPatterns: ['src/db/**/*.ts']
            },
            body: 'DB trap body'
        });
        // Bootstrap with path filter pointing to src/db/indexer.ts
        const brief = await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault,
            path: 'src/db/indexer.ts'
        });
        assert.equal(brief.traps.length, 3);
        // Matching path pattern should rank first
        assert.equal(brief.traps[0].frontmatter.id, 'trap-db-specific');
        // High severity should rank second
        assert.equal(brief.traps[1].frontmatter.id, 'trap-high-general');
        // Low severity should rank last
        assert.equal(brief.traps[2].frontmatter.id, 'trap-low-general');
    });
    it('should strictly cap payload at byte budget and drop low-severity items with truncated: true', async () => {
        // Generate 30 traps of varying severity
        for (let i = 1; i <= 30; i++) {
            const severity = i <= 5 ? 'critical' : i <= 15 ? 'high' : i <= 25 ? 'medium' : 'low';
            await upsertRecord({
                cwd: tempProject,
                vaultRoot: tempVault,
                kind: 'trap',
                slug: `trap-batch-${i}`,
                allowDuplicate: true,
                frontmatter: {
                    id: `trap-batch-${String(i).padStart(2, '0')}`,
                    title: `Trap #${i} with detailed description and extensive explanation`,
                    severity
                },
                body: `## Details for trap #${i}\nExtensive context description for anti-regression rule #${i} to take up payload bytes.`
            });
        }
        // Set tight budget of 3000 bytes
        const budgetBytes = 3000;
        const brief = await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault,
            maxBytes: budgetBytes
        });
        assert.equal(brief.truncated, true);
        assert.ok(brief.byteLength <= budgetBytes);
        assert.ok(calculatePayloadSize(brief) <= budgetBytes);
        assert.ok(brief.traps.length < 30);
        assert.ok(brief.notices.length > 0);
        // The io-guard untrusted-data notice precedes the truncation receipt.
        assert.ok(brief.notices.some((n) => n.includes('truncated')));
        // Critical/High severity traps should be retained before low severity
        const severities = brief.traps.map((t) => t.frontmatter.severity);
        assert.ok(severities.includes('critical'));
    });
    it('should include active slice spec and plan when slug is specified', async () => {
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'spec',
            slug: 'auth-flow',
            frontmatter: {
                id: 'spec-auth-flow',
                title: 'Authentication Flow Specification'
            },
            body: 'Specification body for auth flow'
        });
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'plan',
            slug: 'auth-flow',
            frontmatter: {
                id: 'plan-auth-flow',
                title: 'Authentication Implementation Plan'
            },
            body: 'Delivery plan for auth flow'
        });
        const brief = await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault,
            slug: 'auth-flow'
        });
        assert.ok(brief.activeSlice);
        assert.equal(brief.activeSlice.slug, 'auth-flow');
        assert.ok(brief.activeSlice.spec);
        assert.equal(brief.activeSlice.spec.frontmatter.title, 'Authentication Flow Specification');
        assert.ok(brief.activeSlice.plan);
        assert.equal(brief.activeSlice.plan.frontmatter.title, 'Authentication Implementation Plan');
    });
    it('should detect spec drift when linked file differs from verifiedAtSha', async () => {
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'spec',
            slug: 'drifted-spec',
            frontmatter: {
                id: 'spec-drifted-spec',
                title: 'Drifted Spec',
                status: 'active',
                linkedPaths: ['src/dummy.ts'],
                verifiedAtSha: 'old-commit-sha-000000000000000000000000'
            },
            body: 'Spec body'
        });
        const brief = await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault
        });
        assert.ok(brief.drift);
        assert.equal(brief.drift.length, 1);
        assert.ok(brief.drift[0].specSlug === 'spec-drifted-spec' || brief.drift[0].specSlug === 'drifted-spec');
        assert.deepEqual(brief.drift[0].modifiedPaths, ['src/dummy.ts']);
        assert.ok(brief.notices.some((n) => n.includes('Spec drift detected')));
    });
    it('should not flag drift when linked file content matches verifiedAtSha after later unrelated commits', async () => {
        const { execFileSync } = await import('node:child_process');
        fs.mkdirSync(path.join(tempProject, 'src'), { recursive: true });
        fs.writeFileSync(path.join(tempProject, 'src', 'dummy.ts'), 'export const n = 1;\n');
        execFileSync('git', ['init'], { cwd: tempProject, stdio: 'ignore' });
        execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tempProject, stdio: 'ignore' });
        execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tempProject, stdio: 'ignore' });
        execFileSync('git', ['add', '.'], { cwd: tempProject, stdio: 'ignore' });
        execFileSync('git', ['commit', '-m', 'add dummy'], { cwd: tempProject, stdio: 'ignore' });
        const verifiedAtSha = execFileSync('git', ['rev-parse', 'HEAD'], {
            cwd: tempProject,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore']
        }).trim();
        fs.writeFileSync(path.join(tempProject, 'README.md'), 'unrelated\n');
        execFileSync('git', ['add', 'README.md'], { cwd: tempProject, stdio: 'ignore' });
        execFileSync('git', ['commit', '-m', 'unrelated'], { cwd: tempProject, stdio: 'ignore' });
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'spec',
            slug: 'stable-spec',
            frontmatter: {
                id: 'spec-stable-spec',
                title: 'Stable Spec',
                status: 'active',
                linkedPaths: ['src/dummy.ts'],
                verifiedAtSha
            },
            body: 'Spec body'
        });
        const brief = await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault
        });
        assert.equal(brief.drift, undefined);
    });
    it('should handle linkedPaths with leading ./ without false drift flags', async () => {
        const { execFileSync } = await import('node:child_process');
        fs.mkdirSync(path.join(tempProject, 'src'), { recursive: true });
        fs.writeFileSync(path.join(tempProject, 'src', 'helper.ts'), 'export const val = 42;\n');
        execFileSync('git', ['init'], { cwd: tempProject, stdio: 'ignore' });
        execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tempProject, stdio: 'ignore' });
        execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tempProject, stdio: 'ignore' });
        execFileSync('git', ['add', '.'], { cwd: tempProject, stdio: 'ignore' });
        execFileSync('git', ['commit', '-m', 'add helper'], { cwd: tempProject, stdio: 'ignore' });
        const verifiedAtSha = execFileSync('git', ['rev-parse', 'HEAD'], {
            cwd: tempProject,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore']
        }).trim();
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'spec',
            slug: 'dot-prefix-spec',
            frontmatter: {
                id: 'spec-dot-prefix-spec',
                title: 'Dot Prefix Spec',
                status: 'active',
                linkedPaths: ['./src/helper.ts'],
                verifiedAtSha
            },
            body: 'Spec body'
        });
        const brief = await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault
        });
        assert.equal(brief.drift, undefined);
    });
    it('should trim oversized activeSlice until the brief fits the byte budget', async () => {
        const hugeBody = 'x'.repeat(6000);
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'spec',
            slug: 'huge-slice',
            frontmatter: {
                id: 'spec-huge-slice',
                title: 'Huge Slice Spec',
                status: 'active'
            },
            body: hugeBody
        });
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'plan',
            slug: 'huge-slice',
            frontmatter: {
                id: 'plan-huge-slice',
                title: 'Huge Slice Plan',
                status: 'active'
            },
            body: hugeBody
        });
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'state',
            slug: 'huge-slice',
            frontmatter: {
                id: 'state-huge-slice',
                title: 'Huge Slice State',
                status: 'active'
            },
            body: hugeBody
        });
        const budgetBytes = 2500;
        const brief = await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault,
            slug: 'huge-slice',
            maxBytes: budgetBytes
        });
        assert.equal(brief.truncated, true);
        assert.ok(brief.byteLength <= budgetBytes);
        assert.ok(calculatePayloadSize(brief) <= budgetBytes);
    });
    it('should fail closed when identity metadata alone exceeds the byte budget', async () => {
        const budgetBytes = 200;
        const brief = await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault,
            maxBytes: budgetBytes
        });
        assert.equal(brief.truncated, true);
        assert.ok(brief.byteLength <= budgetBytes);
        assert.ok(calculatePayloadSize(brief) <= budgetBytes);
        assert.equal(brief.lastSeenRoot, undefined);
        assert.equal(brief.gitRemote, undefined);
    });
    it('should use vault config.bootstrap.maxBytes when per-call maxBytes is omitted', async () => {
        for (let i = 1; i <= 40; i++) {
            await upsertRecord({
                cwd: tempProject,
                vaultRoot: tempVault,
                kind: 'trap',
                slug: `trap-config-budget-${i}`,
                allowDuplicate: true,
                frontmatter: {
                    id: `trap-config-budget-${String(i).padStart(2, '0')}`,
                    title: `Config budget trap #${i} with detailed description`,
                    severity: i <= 10 ? 'high' : 'medium'
                },
                body: `## Details for trap #${i}\nExtensive context description for anti-regression rule #${i} to take up payload bytes.`
            });
        }
        const configPath = path.join(tempVault, 'config.json');
        const existing = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        existing.bootstrap = { ...existing.bootstrap, maxBytes: 16000 };
        fs.writeFileSync(configPath, JSON.stringify(existing, null, 2), 'utf8');
        const brief = await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault
        });
        assert.equal(brief.budgetBytes, 16000);
        assert.ok(brief.byteLength <= 16000);
        assert.ok(brief.byteLength > 8192);
    });
    it('should let per-call maxBytes override vault config.bootstrap.maxBytes', async () => {
        for (let i = 1; i <= 30; i++) {
            await upsertRecord({
                cwd: tempProject,
                vaultRoot: tempVault,
                kind: 'trap',
                slug: `trap-call-override-${i}`,
                allowDuplicate: true,
                frontmatter: {
                    id: `trap-call-override-${String(i).padStart(2, '0')}`,
                    title: `Call override trap #${i} with detailed description`,
                    severity: i <= 5 ? 'critical' : 'high'
                },
                body: `## Details for trap #${i}\nExtensive context description for anti-regression rule #${i} to take up payload bytes.`
            });
        }
        const configPath = path.join(tempVault, 'config.json');
        const existing = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        existing.bootstrap = { ...existing.bootstrap, maxBytes: 16000 };
        fs.writeFileSync(configPath, JSON.stringify(existing, null, 2), 'utf8');
        const budgetBytes = 3000;
        const brief = await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault,
            maxBytes: budgetBytes
        });
        assert.equal(brief.budgetBytes, budgetBytes);
        assert.equal(brief.truncated, true);
        assert.ok(brief.byteLength <= budgetBytes);
        assert.ok(calculatePayloadSize(brief) <= budgetBytes);
    });
    it('should attach budgetReport when explain is true', async () => {
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'trap-explain-a',
            frontmatter: {
                id: 'trap-explain-a',
                title: 'Explain trap A',
                severity: 'high',
                status: 'active'
            },
            body: 'Trap A body'
        });
        const brief = await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault,
            explain: true
        });
        assert.ok(brief.budgetReport);
        assert.equal(brief.budgetReport.budgetBytes, brief.budgetBytes);
        assert.ok(brief.budgetReport.candidates.length >= 1);
        assert.ok(brief.budgetReport.includedCount >= 1);
        const included = brief.budgetReport.candidates.filter((c) => c.status === 'included');
        assert.ok(included.length >= 1);
        const briefOnly = { ...brief, budgetReport: undefined };
        assert.ok(calculatePayloadSize(briefOnly) <= brief.budgetBytes);
    });
    it('budgetReport marks truncated traps when explain is true', async () => {
        const budgetBytes = 1200;
        for (let i = 1; i <= 15; i++) {
            await upsertRecord({
                cwd: tempProject,
                vaultRoot: tempVault,
                kind: 'trap',
                slug: `trap-trunc-${i}`,
                frontmatter: {
                    id: `trap-trunc-${i}`,
                    title: `Trap ${i}`,
                    severity: 'high',
                    status: 'active'
                },
                body: 'x'.repeat(600)
            });
        }
        const brief = await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault,
            explain: true,
            maxBytes: budgetBytes
        });
        assert.equal(brief.truncated, true);
        assert.ok(brief.budgetReport);
        const truncated = brief.budgetReport.candidates.filter((c) => c.status === 'truncated_budget_exhausted');
        assert.ok(truncated.length > 0);
        assert.ok(brief.budgetReport.includedCount < brief.budgetReport.candidates.length);
    });
    it('AC9: task lens table classifies query; unmatched is general', async () => {
        const { inferTaskLens, taskLensMatchesToken } = await import('./retrieval-lens.js');
        assert.equal(inferTaskLens('fix the bug'), 'bugfix');
        assert.equal(inferTaskLens('spec-memo docs'), 'docs');
        assert.equal(inferTaskLens('spec-memo'), 'general');
        assert.equal(inferTaskLens('write spec tests'), 'test');
        assert.ok(taskLensMatchesToken('write spec tests', 'spec'));
        assert.equal(inferTaskLens('unrelated tokens only'), 'general');
    });
    it('AC10: brief JSON has no suggestedFiles or codeGraph', async () => {
        const brief = await compileBootstrapBrief({ cwd: tempProject, vaultRoot: tempVault, query: 'feature add' });
        const json = JSON.parse(JSON.stringify(brief));
        assert.equal(json.suggestedFiles, undefined);
        assert.equal(json.codeGraph, undefined);
    });
    it('AC11: bugfix vs feature relative scores; release notice; no logs in traps or decisions', async () => {
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'task-trap',
            frontmatter: { id: 'trap-task', title: 'Task trap', severity: 'medium', status: 'active' },
            body: 'task trap body'
        });
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'decision',
            slug: 'task-decision',
            frontmatter: { id: 'decision-task', title: 'Task decision', status: 'active' },
            body: 'task decision body'
        });
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'log',
            slug: 'task-log',
            frontmatter: { id: 'log-task', title: 'Task log', status: 'active' },
            body: 'task log body'
        });
        const bugfix = await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'bugfix failure'
        });
        assert.equal(bugfix.traps[0]?.frontmatter.id, 'trap-task');
        assert.ok(!bugfix.traps.some((t) => t.frontmatter.kind === 'log'));
        assert.ok(!bugfix.decisions.some((d) => d.frontmatter.kind === 'log'));
        const feature = await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'feature implement'
        });
        assert.equal(feature.decisions[0]?.frontmatter.id, 'decision-task');
        const release = await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'release ship'
        });
        assert.ok(release.notices.some((n) => n.includes('kind=log')));
    });
    it('AC12: no query and continuation false keeps current scoreTrap trap id order', async () => {
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'trap-ac12-low',
            frontmatter: { id: 'trap-ac12-low', title: 'AC12 low', severity: 'low', status: 'active' },
            body: 'zebra entirely unique low trap ac12'
        });
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'trap-ac12-high',
            frontmatter: { id: 'trap-ac12-high', title: 'AC12 high', severity: 'high', status: 'active' },
            body: 'octopus entirely unique high trap ac12'
        });
        const brief = await compileBootstrapBrief({ cwd: tempProject, vaultRoot: tempVault, continuation: false });
        assert.deepEqual(brief.traps.map((t) => t.frontmatter.id), ['trap-ac12-high', 'trap-ac12-low']);
    });
    it('AC13: explain true sets budgetReport.taskLens; false omits; not in byteLength', async () => {
        const explained = await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'bugfix',
            explain: true
        });
        assert.equal(explained.budgetReport?.taskLens, 'bugfix');
        const withoutReport = { ...explained, budgetReport: undefined };
        assert.ok(calculatePayloadSize(withoutReport) <= explained.budgetBytes);
        const plain = await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault,
            query: 'bugfix',
            explain: false
        });
        assert.equal(plain.budgetReport, undefined);
    });
    it('AC14: omittedIds lists every truncated_budget_exhausted trap or decision', async () => {
        for (let i = 1; i <= 8; i++) {
            await upsertRecord({
                cwd: tempProject,
                vaultRoot: tempVault,
                kind: 'trap',
                slug: `omit-trap-${i}`,
                frontmatter: { id: `trap-omit-${i}`, title: `Omit ${i}`, severity: 'high', status: 'active' },
                body: 'x'.repeat(500)
            });
        }
        const brief = await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault,
            explain: true,
            maxBytes: 1500
        });
        const truncated = brief.budgetReport.candidates.filter((c) => c.status === 'truncated_budget_exhausted');
        assert.equal(brief.budgetReport.omittedIds?.length, truncated.length);
        for (const row of brief.budgetReport.omittedIds || []) {
            assert.equal(row.reason, 'truncated_budget_exhausted');
        }
    });
    it('AC15: omittedIds excludes included and excluded_expired', async () => {
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'omit-included',
            frontmatter: { id: 'trap-omit-included', title: 'Included', severity: 'high', status: 'active' },
            body: 'small'
        });
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'omit-expired',
            frontmatter: {
                id: 'trap-omit-expired',
                title: 'Expired',
                severity: 'high',
                status: 'archived'
            },
            body: 'small'
        });
        const brief = await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault,
            explain: true,
            maxBytes: 8192
        });
        const omittedIds = brief.budgetReport?.omittedIds?.map((o) => o.id) || [];
        assert.ok(!omittedIds.includes('trap-omit-included'));
        assert.ok(!omittedIds.includes('trap-omit-expired'));
    });
    it('AC16: byteLength excludes budgetReport; maxBytes overrides config then 8192', async () => {
        fs.writeFileSync(path.join(tempVault, 'config.json'), JSON.stringify({ version: '1.0', bootstrap: { maxBytes: 4096 } }), 'utf8');
        const fromConfig = await compileBootstrapBrief({ cwd: tempProject, vaultRoot: tempVault, explain: true });
        assert.equal(fromConfig.budgetBytes, 4096);
        assert.ok(calculatePayloadSize({ ...fromConfig, budgetReport: undefined }) <= fromConfig.budgetBytes);
        const override = await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault,
            maxBytes: 2048,
            explain: true
        });
        assert.equal(override.budgetBytes, 2048);
    });
    it('AC21: continuation true injects sessionResume or omits when none', async () => {
        const without = await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault,
            continuation: true
        });
        assert.equal(without.sessionResume, undefined);
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'session',
            slug: 'session-resume-1',
            frontmatter: {
                id: 'session-resume-1',
                kind: 'session',
                sessionId: 'sess-r1',
                summary: 'Prior session summary',
                status: 'completed',
                updated: '2026-09-13T12:00:00.000Z'
            },
            body: 'Prior session body'
        });
        const withSession = await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault,
            continuation: true
        });
        assert.equal(withSession.sessionResume?.id, 'session-resume-1');
        assert.equal(withSession.sessionResume?.summary, 'Prior session summary');
    });
    it('AC22: claimed handoff is not re-delivered on continuation', async () => {
        const { startSessionRecord, endSessionRecord } = await import('./prompt.js');
        const { resolveOwner, resolveGitBranch } = await import('./handoff.js');
        await startSessionRecord({ vaultRoot: tempVault, cwd: tempProject, sessionId: 'resume-handoff-s1' });
        await endSessionRecord({
            vaultRoot: tempVault,
            cwd: tempProject,
            sessionId: 'resume-handoff-s1',
            body: 'done',
            handoff: {
                nextSteps: ['Resume step'],
                owner: resolveOwner(tempProject),
                branch: resolveGitBranch(tempProject)
            }
        });
        const first = await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault,
            continuation: true,
            sessionId: 'claim-1'
        });
        assert.ok(first.handoff);
        const second = await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault,
            continuation: true,
            sessionId: 'claim-2'
        });
        assert.equal(second.handoff, undefined);
    });
    it('AC23: continuation true caps traps at 3 by hits then severity then scoreTrap', async () => {
        for (let i = 1; i <= 5; i++) {
            await upsertRecord({
                cwd: tempProject,
                vaultRoot: tempVault,
                kind: 'trap',
                slug: `cap-trap-${i}`,
                frontmatter: {
                    id: `trap-cap-${i}`,
                    title: `Cap trap ${i}`,
                    severity: i <= 2 ? 'critical' : 'low',
                    hits: i,
                    status: 'active'
                },
                body: `cap trap unique body ${i} ${'y'.repeat(i * 15)}`
            });
        }
        const brief = await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault,
            continuation: true,
            maxBytes: 8192
        });
        assert.ok(brief.traps.length <= 3);
        assert.equal(brief.traps[0]?.frontmatter.id, 'trap-cap-5');
    });
    it('NS2: continuation false omits sessionResume and does not force trap cap', async () => {
        for (let i = 1; i <= 4; i++) {
            await upsertRecord({
                cwd: tempProject,
                vaultRoot: tempVault,
                kind: 'trap',
                slug: `trap-dumpfree-${i}`,
                frontmatter: { id: `trap-dumpfree-${i}`, title: `Trap ${i}`, severity: 'medium', status: 'active' },
                body: `${['alpha', 'bravo', 'charlie', 'delta'][i - 1]} dumpfree trap unique ${i} only`
            });
        }
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'session',
            slug: 'dumpfree-session',
            frontmatter: {
                id: 'session-dumpfree',
                kind: 'session',
                summary: 'Should not appear',
                status: 'completed'
            },
            body: 'session body'
        });
        const brief = await compileBootstrapBrief({ cwd: tempProject, vaultRoot: tempVault, continuation: false });
        assert.equal(brief.sessionResume, undefined);
        assert.ok(brief.traps.length > 3);
    });
    it('NS3: tight maxBytes truncates; drops extra traps then sessionResume; keeps fitted handoff', async () => {
        const { startSessionRecord, endSessionRecord } = await import('./prompt.js');
        const { resolveOwner, resolveGitBranch } = await import('./handoff.js');
        await startSessionRecord({ vaultRoot: tempVault, cwd: tempProject, sessionId: 'ns3-s1' });
        await endSessionRecord({
            vaultRoot: tempVault,
            cwd: tempProject,
            sessionId: 'ns3-s1',
            body: 'ns3',
            handoff: {
                nextSteps: ['Keep handoff'],
                owner: resolveOwner(tempProject),
                branch: resolveGitBranch(tempProject)
            }
        });
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'session',
            slug: 'ns3-session',
            frontmatter: {
                id: 'session-ns3',
                kind: 'session',
                summary: 'x'.repeat(400),
                status: 'completed'
            },
            body: 'x'.repeat(400)
        });
        for (let i = 1; i <= 3; i++) {
            await upsertRecord({
                cwd: tempProject,
                vaultRoot: tempVault,
                kind: 'trap',
                slug: `ns3-trap-${i}`,
                frontmatter: { id: `trap-ns3-${i}`, title: `NS3 ${i}`, severity: 'high', hits: i, status: 'active' },
                body: 'x'.repeat(300)
            });
        }
        const brief = await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault,
            continuation: true,
            maxBytes: 900,
            sessionId: 'ns3-claim'
        });
        assert.equal(brief.truncated, true);
        assert.ok(brief.byteLength <= brief.budgetBytes);
        assert.ok(brief.handoff || brief.handoffMarkdown);
    });
    it('AC26: continuation does not write consumer product cwd files', async () => {
        const before = fs.readdirSync(tempProject);
        await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault,
            continuation: true,
            query: 'resume'
        });
        const after = fs.readdirSync(tempProject);
        assert.deepEqual(after, before);
    });
    it('AC3: resolved trap is never injected into the bootstrap brief across the resolve lifecycle', async () => {
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'ac3-active-trap',
            frontmatter: {
                id: 'trap-ac3-active',
                title: 'AC3 active trap title',
                severity: 'high',
                status: 'active'
            },
            body: 'ac3 active trap body token'
        });
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'ac3-resolved-trap',
            frontmatter: {
                id: 'trap-ac3-resolved',
                title: 'AC3 resolved trap unique title token',
                severity: 'critical',
                hits: 99,
                pathPatterns: ['src/**/*.ts']
            },
            body: 'ac3resolvedbodytoken unique body'
        });
        const before = await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault,
            path: 'src/ac3.ts'
        });
        assert.deepEqual(before.traps.map((t) => t.frontmatter.id).sort(), ['trap-ac3-active', 'trap-ac3-resolved']);
        await resolveRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: 'trap-ac3-resolved',
            reason: 'fixed in consumer'
        });
        for (const continuation of [false, true]) {
            const brief = await compileBootstrapBrief({
                cwd: tempProject,
                vaultRoot: tempVault,
                path: 'src/ac3.ts',
                continuation
            });
            assert.deepEqual(brief.traps.map((t) => t.frontmatter.id), ['trap-ac3-active']);
            assert.equal(brief.totalTrapsCount, 1);
            const serialized = JSON.stringify({ ...brief, budgetReport: undefined });
            assert.equal(serialized.includes('trap-ac3-resolved'), false, 'resolved trap id must not be injected');
            assert.equal(serialized.includes('AC3 resolved trap unique title token'), false, 'resolved trap title must not be injected');
            assert.equal(serialized.includes('ac3resolvedbodytoken'), false, 'resolved trap body must not be injected');
        }
    });
    it('AC3: resolved decision and pre-existing resolved trap stay out of the bootstrap brief', async () => {
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'decision',
            slug: 'ac3-active-decision',
            frontmatter: {
                id: 'decision-ac3-active',
                title: 'AC3 active decision',
                status: 'active'
            },
            body: 'ac3 active decision body'
        });
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'decision',
            slug: 'ac3-resolved-decision',
            frontmatter: {
                id: 'decision-ac3-resolved',
                title: 'AC3 resolved decision unique title token',
                status: 'resolved',
                resolvedAt: '2026-12-01T00:00:00.000Z',
                resolutionReason: 'superseded by new architecture'
            },
            body: 'ac3resolveddecisionbodytoken'
        });
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'ac3-preexisting-resolved-trap',
            allowDuplicate: true,
            frontmatter: {
                id: 'trap-ac3-preexisting-resolved',
                title: 'AC3 pre-existing resolved trap unique title token',
                severity: 'critical',
                status: 'resolved',
                resolvedAt: '2026-12-01T00:00:00.000Z',
                resolutionReason: 'already fixed'
            },
            body: 'ac3preexistingresolvedbodytoken'
        });
        const brief = await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault
        });
        assert.deepEqual(brief.traps, []);
        assert.deepEqual(brief.decisions.map((d) => d.frontmatter.id), ['decision-ac3-active']);
        assert.equal(brief.totalTrapsCount, 0);
        assert.equal(brief.totalDecisionsCount, 1);
        const serialized = JSON.stringify({ ...brief, budgetReport: undefined });
        assert.equal(serialized.includes('trap-ac3-preexisting-resolved'), false);
        assert.equal(serialized.includes('decision-ac3-resolved'), false);
        assert.equal(serialized.includes('ac3preexistingresolvedbodytoken'), false);
        assert.equal(serialized.includes('ac3resolveddecisionbodytoken'), false);
    });
    it('AC9: resolved spec with stale linkedPaths is not flagged as spec drift', async () => {
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'spec',
            slug: 'ac9-resolved-spec-drift',
            frontmatter: {
                id: 'spec-ac9-resolved-drift',
                title: 'AC9 resolved spec with stale proof',
                status: 'resolved',
                resolvedAt: '2026-12-01T00:00:00.000Z',
                resolutionReason: 'spec fixed in consumer',
                linkedPaths: ['src/dummy.ts'],
                verifiedAtSha: 'old-commit-sha-000000000000000000000000'
            },
            body: 'Resolved spec body must not be drift-scanned'
        });
        const brief = await compileBootstrapBrief({
            cwd: tempProject,
            vaultRoot: tempVault
        });
        assert.equal(brief.drift, undefined);
        assert.equal(brief.notices.some((n) => n.includes('Spec drift detected')), false, `resolved spec must not emit drift notices; notices: ${brief.notices.join(' | ')}`);
        const serialized = JSON.stringify({ ...brief, budgetReport: undefined });
        assert.equal(serialized.includes('spec-ac9-resolved-drift'), false);
    });
});
//# sourceMappingURL=bootstrap.test.js.map