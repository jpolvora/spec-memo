import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as http from 'node:http';
import { execFileSync } from 'node:child_process';
import { ensureVaultStructure, initVaultGit, commitVaultChange, resolveVaultGitAtomic, redactVaultGitRemoteUrl, flushVaultGit, flushScheduledVaultGit, withVaultLockSync, parseAutostashRefs, REQUIRED_VAULT_GITIGNORE } from './vault.js';
import { upsertRecord, appendEvent, forgetRecord } from './store.js';
import { flushDebouncedPushes, clearDebouncedPushes } from './hybrid-sync.js';
import { closeIndex } from './indexer.js';
import { startSessionRecord, endSessionRecord } from './prompt.js';
import { syncDual, flushOnShutdown } from './dual-sync.js';
import { runCli } from './cli.js';
import { executeTool } from './tools.js';
import { runDoctor } from './doctor.js';
import { runStatusCheck, formatStatusDashboard } from './status-cmd.js';
import { readVaultGitState, redactVaultGitError } from './vault-git-state.js';
function gitLog(root) {
    try {
        return execFileSync('git', ['log', '--oneline'], { cwd: root, encoding: 'utf8' });
    }
    catch {
        return '';
    }
}
async function loadLifecycleStore() {
    const mod = (await import('./store.js'));
    assert.equal(typeof mod.resolveRecord, 'function', 'resolveRecord must be exported from src/store.ts');
    assert.equal(typeof mod.reactivateRecord, 'function', 'reactivateRecord must be exported from src/store.ts');
    return { resolveRecord: mod.resolveRecord, reactivateRecord: mod.reactivateRecord };
}
function enableVaultGit(root, extra = {}) {
    const configPath = path.join(root, 'config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config.vaultGit = { enabled: true, ...extra };
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
}
describe('vault-git-hybrid-sync', () => {
    let tempVault;
    let tempProject;
    let prevTimeout;
    beforeEach(() => {
        tempVault = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-vghs-vault-'));
        tempProject = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-vghs-proj-'));
        ensureVaultStructure(tempVault);
        prevTimeout = process.env.SPEC_MEMO_SYNC_TIMEOUT_MS;
        if (!process.env.SPEC_MEMO_SYNC_TIMEOUT_MS) {
            process.env.SPEC_MEMO_SYNC_TIMEOUT_MS = '5000';
        }
    });
    afterEach(async () => {
        await flushScheduledVaultGit().catch(() => undefined);
        closeIndex();
        if (prevTimeout === undefined)
            delete process.env.SPEC_MEMO_SYNC_TIMEOUT_MS;
        else
            process.env.SPEC_MEMO_SYNC_TIMEOUT_MS = prevTimeout;
        try {
            fs.rmSync(tempVault, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        }
        catch {
            // Windows may keep git.exe cwd lock on the temp vault
        }
        try {
            fs.rmSync(tempProject, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        }
        catch {
            // ignore
        }
    });
    it('AC1: omitted atomic defaults to false when vaultGit is enabled', () => {
        enableVaultGit(tempVault);
        const config = JSON.parse(fs.readFileSync(path.join(tempVault, 'config.json'), 'utf8'));
        assert.equal(resolveVaultGitAtomic(config), false);
    });
    it('AC2: autoCommit aliases atomic when atomic is omitted', () => {
        enableVaultGit(tempVault, { autoCommit: true });
        const config = JSON.parse(fs.readFileSync(path.join(tempVault, 'config.json'), 'utf8'));
        assert.equal(resolveVaultGitAtomic(config), true);
    });
    it('AC2: atomic wins over autoCommit', () => {
        enableVaultGit(tempVault, { autoCommit: true, atomic: false });
        const config = JSON.parse(fs.readFileSync(path.join(tempVault, 'config.json'), 'utf8'));
        assert.equal(resolveVaultGitAtomic(config), false);
    });
    it('AC4: invalid atomic string does not crash upsert', async () => {
        enableVaultGit(tempVault);
        const configPath = path.join(tempVault, 'config.json');
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        config.vaultGit.atomic = 'yes';
        fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
        const res = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'scratch',
            slug: 'invalid-atomic',
            body: 'hello'
        });
        assert.ok(res.id);
        assert.equal(gitLog(tempVault).includes('upsert'), false);
    });
    it('AC5: batched upsert creates no git commit', async () => {
        enableVaultGit(tempVault);
        assert.equal(initVaultGit(tempVault), true);
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'batched-no-commit',
            frontmatter: { title: 'Batched', pathPatterns: ['src/**'] },
            body: '### Repeat\n- **DO NOT**: x\n- **INSTEAD DO**: y\n'
        });
        assert.equal(gitLog(tempVault).includes('upsert trap:'), false);
    });
    it('AC11: atomic upsert creates a structured git commit', async () => {
        enableVaultGit(tempVault, { atomic: true });
        assert.equal(initVaultGit(tempVault), true);
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'atomic-commit',
            frontmatter: { title: 'Atomic', pathPatterns: ['src/**'] },
            body: '### Repeat\n- **DO NOT**: x\n- **INSTEAD DO**: y\n'
        });
        assert.match(gitLog(tempVault), /upsert trap:/);
    });
    it('AC12: git remote failure does not throw from atomic upsert', async () => {
        enableVaultGit(tempVault, {
            atomic: true,
            remoteUrl: 'file:///no-such-spec-memo-vault.git'
        });
        initVaultGit(tempVault);
        const res = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'scratch',
            slug: 'remote-fail',
            body: 'still written'
        });
        assert.ok(res.id);
        assert.ok(fs.existsSync(res.path));
    });
    it('AC31: initVaultGit appends required gitignore lines', () => {
        enableVaultGit(tempVault);
        initVaultGit(tempVault);
        const gi = fs.readFileSync(path.join(tempVault, '.gitignore'), 'utf8');
        for (const line of REQUIRED_VAULT_GITIGNORE) {
            assert.ok(gi.includes(line), `missing ${line}`);
        }
    });
    it('AC33: remote mode skips vault git init', () => {
        const configPath = path.join(tempVault, 'config.json');
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        config.mode = 'remote';
        config.remote = { url: 'http://127.0.0.1:9' };
        config.vaultGit = { enabled: true };
        fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
        assert.equal(initVaultGit(tempVault), false);
        assert.equal(fs.existsSync(path.join(tempVault, '.git')), false);
    });
    it('AC9: empty flush skips empty commit', async () => {
        enableVaultGit(tempVault);
        initVaultGit(tempVault);
        commitVaultChange('seed', tempVault, [], { force: true, skipRemote: true });
        const before = gitLog(tempVault);
        const flush = await flushVaultGit(tempVault, { trigger: 'sync' });
        assert.equal(flush.committed, false);
        assert.equal(gitLog(tempVault), before);
    });
    it('AC21: dry-run flush does not commit', async () => {
        enableVaultGit(tempVault);
        initVaultGit(tempVault);
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'scratch',
            slug: 'dry-run-flush',
            body: 'dirty'
        });
        const flush = await flushVaultGit(tempVault, { dryRun: true, trigger: 'sync' });
        assert.equal(flush.committed, false);
        assert.ok((flush.wouldCommit || []).length > 0);
        assert.equal(gitLog(tempVault), '');
    });
    it('AC21: dual-mode syncDual dry-run reports both channels without commit', async () => {
        const configPath = path.join(tempVault, 'config.json');
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        config.mode = 'hybrid';
        config.remote = { url: 'http://127.0.0.1:1' };
        config.vaultGit = { enabled: true };
        fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
        initVaultGit(tempVault);
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'scratch',
            slug: 'dual-dry-run',
            body: 'dual dry'
        });
        const report = await syncDual({
            vaultRoot: tempVault,
            trigger: 'sync',
            dryRun: true
        });
        assert.ok(report.hybrid);
        assert.ok(report.vaultGit);
        assert.equal(report.vaultGit?.committed, false);
        assert.ok((report.vaultGit?.wouldCommit || []).length > 0);
        assert.equal(gitLog(tempVault), '');
    });
    it('AC21: git-only memo sync --dry-run via CLI does not commit', async () => {
        enableVaultGit(tempVault);
        initVaultGit(tempVault);
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'scratch',
            slug: 'cli-git-dry-run',
            body: 'cli dry'
        });
        let captured = '';
        const origLog = console.log;
        console.log = (...args) => {
            captured += args.map(String).join(' ') + '\n';
        };
        try {
            const code = await runCli(['sync', '--dry-run', '--json', '--vaultRoot', tempVault, '--cwd', tempProject]);
            assert.equal(code, 0);
            const parsed = JSON.parse(captured.trim());
            assert.equal(parsed.committed, false);
            assert.ok((parsed.wouldCommit || []).length > 0);
            assert.equal(gitLog(tempVault), '');
        }
        finally {
            console.log = origLog;
        }
    });
    it('AC21: dual-mode memo sync --dry-run via CLI reports both channels', async () => {
        const configPath = path.join(tempVault, 'config.json');
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        config.mode = 'hybrid';
        config.remote = { url: 'http://127.0.0.1:1' };
        config.vaultGit = { enabled: true };
        fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
        initVaultGit(tempVault);
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'scratch',
            slug: 'cli-dual-dry-run',
            body: 'dual cli dry'
        });
        let captured = '';
        const origLog = console.log;
        console.log = (...args) => {
            captured += args.map(String).join(' ') + '\n';
        };
        try {
            const code = await runCli(['sync', '--dry-run', '--json', '--vaultRoot', tempVault, '--cwd', tempProject]);
            assert.ok(code === 0 || code === 1);
            const parsed = JSON.parse(captured.trim());
            assert.ok(parsed.hybrid);
            assert.ok(parsed.vaultGit);
            assert.equal(parsed.vaultGit.committed, false);
            assert.ok((parsed.vaultGit.wouldCommit || []).length > 0);
            assert.equal(gitLog(tempVault), '');
        }
        finally {
            console.log = origLog;
        }
    });
    it('AC23: session_end flush commits batched dirty tree', async () => {
        enableVaultGit(tempVault);
        initVaultGit(tempVault);
        const start = await startSessionRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            sessionId: 's-flush'
        });
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'scratch',
            slug: 'session-dirty',
            body: 'pending commit'
        });
        assert.equal(gitLog(tempVault), '');
        const end = await endSessionRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            sessionId: start.sessionId
        });
        assert.equal(end.status, 'completed');
        assert.match(gitLog(tempVault), /vault-git flush/);
    });
    it('AC39: batched append and forget create no git commit', async () => {
        enableVaultGit(tempVault);
        initVaultGit(tempVault);
        await appendEvent({
            cwd: tempProject,
            vaultRoot: tempVault,
            event: 'hello log'
        });
        const created = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'scratch',
            slug: 'to-forget',
            body: 'gone'
        });
        await forgetRecord({ cwd: tempProject, vaultRoot: tempVault, id: created.id });
        assert.equal(gitLog(tempVault).includes('append'), false);
        assert.equal(gitLog(tempVault).includes('forget'), false);
    });
    it('AC2: batched resolve and reactivate commit resolve/reactivate <kind>:<id>', async () => {
        enableVaultGit(tempVault);
        assert.equal(initVaultGit(tempVault), true);
        const { resolveRecord, reactivateRecord } = await loadLifecycleStore();
        const trap = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'batched-resolve',
            frontmatter: { title: 'Batched resolve', pathPatterns: ['src/**'] },
            body: 'Batched resolve commit message.'
        });
        assert.equal(gitLog(tempVault).includes('upsert trap:'), false);
        await resolveRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: trap.id,
            reason: 'fixed in consumer'
        });
        assert.match(gitLog(tempVault), /resolve trap:trap-batched-resolve/);
        await reactivateRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: trap.id
        });
        assert.match(gitLog(tempVault), /reactivate trap:trap-batched-resolve/);
    });
    it('AC2: atomic resolve and reactivate commit resolve/reactivate <kind>:<id>', async () => {
        enableVaultGit(tempVault, { atomic: true });
        assert.equal(initVaultGit(tempVault), true);
        const { resolveRecord, reactivateRecord } = await loadLifecycleStore();
        const trap = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'atomic-resolve',
            frontmatter: { title: 'Atomic resolve', pathPatterns: ['src/**'] },
            body: 'Atomic resolve commit message.'
        });
        await resolveRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: trap.id,
            reason: 'fixed in consumer'
        });
        assert.match(gitLog(tempVault), /resolve trap:trap-atomic-resolve/);
        await reactivateRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id: trap.id
        });
        assert.match(gitLog(tempVault), /reactivate trap:trap-atomic-resolve/);
    });
    it('AC2: resolve and reactivate schedule hybrid push with the updated status', async () => {
        const pushes = [];
        const server = http.createServer((req, res) => {
            if (req.method === 'POST' && (req.url || '').startsWith('/api/sync/push')) {
                let raw = '';
                req.on('data', (chunk) => {
                    raw += chunk;
                });
                req.on('end', () => {
                    let payload = {};
                    try {
                        payload = JSON.parse(raw);
                    }
                    catch {
                        payload = {};
                    }
                    pushes.push(payload);
                    const records = Array.isArray(payload?.changeset?.records) ? payload.changeset.records : [];
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        applied: records.length,
                        skipped: 0,
                        conflicts: 0,
                        dryRun: false,
                        recordsApplied: []
                    }));
                });
                return;
            }
            res.writeHead(404);
            res.end();
        });
        await new Promise((resolve) => {
            server.listen(0, '127.0.0.1', () => resolve());
        });
        const addr = server.address();
        const cfgPath = path.join(tempVault, 'config.json');
        const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        cfg.mode = 'hybrid';
        cfg.remote = { url: `http://127.0.0.1:${addr.port}` };
        fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
        try {
            const { resolveRecord, reactivateRecord } = await loadLifecycleStore();
            const trap = await upsertRecord({
                cwd: tempProject,
                vaultRoot: tempVault,
                kind: 'trap',
                slug: 'hybrid-resolve',
                frontmatter: { title: 'Hybrid resolve', pathPatterns: ['src/**'] },
                body: 'Hybrid push scheduling on lifecycle transitions.'
            });
            assert.equal(pushes.length, 0, 'upsert in store does not schedule hybrid push');
            await resolveRecord({
                cwd: tempProject,
                vaultRoot: tempVault,
                id: trap.id,
                reason: 'fixed'
            });
            await flushDebouncedPushes();
            assert.ok(pushes.length >= 1, 'resolve must schedule a hybrid push');
            const resolvedRecord = (pushes[0]?.changeset?.records || []).find((record) => record?.frontmatter?.id === trap.id);
            assert.ok(resolvedRecord, 'hybrid push changeset must include the resolved record');
            assert.equal(resolvedRecord.frontmatter.status, 'resolved');
            const pushesAfterResolve = pushes.length;
            await new Promise((resolve) => setTimeout(resolve, 10));
            await reactivateRecord({
                cwd: tempProject,
                vaultRoot: tempVault,
                id: trap.id
            });
            await flushDebouncedPushes();
            assert.ok(pushes.length > pushesAfterResolve, 'reactivate must schedule a hybrid push');
            const activeRecord = (pushes[pushes.length - 1]?.changeset?.records || []).find((record) => record?.frontmatter?.id === trap.id);
            assert.ok(activeRecord, 'hybrid push changeset must include the reactivated record');
            assert.equal(activeRecord.frontmatter.status, 'active');
        }
        finally {
            clearDebouncedPushes();
            await new Promise((resolve) => server.close(() => resolve()));
        }
    });
    it('AC14 (spec 00100): prompt resolve and reactivate delegate to the store transition and vault-git/hybrid sync path', async () => {
        const pushes = [];
        const server = http.createServer((req, res) => {
            if (req.method === 'POST' && (req.url || '').startsWith('/api/sync/push')) {
                let raw = '';
                req.on('data', (chunk) => {
                    raw += chunk;
                });
                req.on('end', () => {
                    let payload = {};
                    try {
                        payload = JSON.parse(raw);
                    }
                    catch {
                        payload = {};
                    }
                    pushes.push(payload);
                    const records = Array.isArray(payload?.changeset?.records) ? payload.changeset.records : [];
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        applied: records.length,
                        skipped: 0,
                        conflicts: 0,
                        dryRun: false,
                        recordsApplied: []
                    }));
                });
                return;
            }
            res.writeHead(404);
            res.end();
        });
        await new Promise((resolve) => {
            server.listen(0, '127.0.0.1', () => resolve());
        });
        const addr = server.address();
        const cfgPath = path.join(tempVault, 'config.json');
        const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        cfg.mode = 'hybrid';
        cfg.remote = { url: `http://127.0.0.1:${addr.port}` };
        fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
        enableVaultGit(tempVault);
        assert.equal(initVaultGit(tempVault), true);
        try {
            const trap = await upsertRecord({
                cwd: tempProject,
                vaultRoot: tempVault,
                kind: 'trap',
                slug: 'prompt-action-sync',
                frontmatter: {
                    id: 'trap-prompt-action-sync',
                    title: 'Prompt action sync',
                    pathPatterns: ['src/**']
                },
                body: 'Prompt action prompt-action-sync body.'
            });
            assert.equal(gitLog(tempVault).includes('upsert trap:'), false);
            const resolveRes = await executeTool('prompt', {
                action: 'resolve',
                id: trap.id,
                reason: 'fixed via prompt action',
                pr: 'https://github.com/jpolvora/spec-memo/pull/414',
                commit: 'feedbeef',
                cwd: tempProject,
                vaultRoot: tempVault
            });
            if (resolveRes.isError) {
                assert.fail(`prompt resolve must succeed, got ${resolveRes.code}: ${resolveRes.error}`);
            }
            const resolvedData = resolveRes.data;
            assert.equal(resolvedData.id, trap.id);
            assert.equal(resolvedData.status, 'resolved');
            assert.match(gitLog(tempVault), /resolve trap:trap-prompt-action-sync/);
            await flushDebouncedPushes();
            assert.ok(pushes.length >= 1, 'prompt resolve must schedule a hybrid push');
            const pushedResolved = (pushes[0]?.changeset?.records || []).find((record) => record?.frontmatter?.id === trap.id);
            assert.ok(pushedResolved, 'hybrid push changeset must include the prompt-resolved record');
            assert.equal(pushedResolved.frontmatter.status, 'resolved');
            assert.equal(pushedResolved.frontmatter.resolutionReason, 'fixed via prompt action');
            const pushesAfterResolve = pushes.length;
            await new Promise((resolve) => setTimeout(resolve, 10));
            const reactivateRes = await executeTool('prompt', {
                action: 'reactivate',
                id: trap.id,
                cwd: tempProject,
                vaultRoot: tempVault
            });
            if (reactivateRes.isError) {
                assert.fail(`prompt reactivate must succeed, got ${reactivateRes.code}: ${reactivateRes.error}`);
            }
            const reactivatedData = reactivateRes.data;
            assert.equal(reactivatedData.id, trap.id);
            assert.equal(reactivatedData.status, 'active');
            assert.match(gitLog(tempVault), /reactivate trap:trap-prompt-action-sync/);
            await flushDebouncedPushes();
            assert.ok(pushes.length > pushesAfterResolve, 'prompt reactivate must schedule a hybrid push');
            const pushedActive = (pushes[pushes.length - 1]?.changeset?.records || []).find((record) => record?.frontmatter?.id === trap.id);
            assert.ok(pushedActive, 'hybrid push changeset must include the prompt-reactivated record');
            assert.equal(pushedActive.frontmatter.status, 'active');
        }
        finally {
            clearDebouncedPushes();
            await new Promise((resolve) => server.close(() => resolve()));
        }
    });
    it('AC17: dual sync still commits vault-git when hybrid fails', async () => {
        const configPath = path.join(tempVault, 'config.json');
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        config.mode = 'hybrid';
        config.remote = { url: 'http://127.0.0.1:1' };
        config.vaultGit = { enabled: true };
        fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
        initVaultGit(tempVault);
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'scratch',
            slug: 'dual-dirty',
            body: 'needs flush'
        });
        const report = await syncDual({
            vaultRoot: tempVault,
            trigger: 'sync',
            projectId: 'x'
        });
        assert.ok(report.hybrid);
        assert.equal(report.hybrid?.ok, false);
        assert.ok(report.vaultGit);
        assert.equal(report.vaultGit?.committed, true);
        assert.match(gitLog(tempVault), /vault-git flush/);
    });
    it('AC19: memo sync --json includes both channels when dual-mode', async () => {
        const configPath = path.join(tempVault, 'config.json');
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        config.mode = 'hybrid';
        config.remote = { url: 'http://127.0.0.1:1' };
        config.vaultGit = { enabled: true };
        fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
        initVaultGit(tempVault);
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'scratch',
            slug: 'cli-dual',
            body: 'cli dual'
        });
        let captured = '';
        const origLog = console.log;
        console.log = (...args) => {
            captured += args.map(String).join(' ') + '\n';
        };
        try {
            const code = await runCli(['sync', '--json', '--vaultRoot', tempVault, '--cwd', tempProject]);
            assert.ok(code === 0 || code === 1);
            const parsed = JSON.parse(captured.trim());
            assert.ok(parsed.hybrid);
            assert.ok(parsed.vaultGit);
            assert.equal(parsed.trigger, 'sync');
        }
        finally {
            console.log = origLog;
        }
    });
    it('AC20: vault lock is not held across async git remote I/O', async () => {
        enableVaultGit(tempVault, { remoteUrl: 'file:///no-such-spec-memo-vault.git' });
        initVaultGit(tempVault);
        commitVaultChange('seed', tempVault, [], { force: true, skipRemote: true });
        let lockMs = 0;
        const started = Date.now();
        const lockP = new Promise((resolve) => {
            setImmediate(() => {
                withVaultLockSync(tempVault, () => {
                    lockMs = Date.now() - started;
                });
                resolve();
            });
        });
        await Promise.all([flushVaultGit(tempVault, { trigger: 'sync' }), lockP]);
        assert.ok(lockMs >= 0 && lockMs < 800, `lock wait ${lockMs}ms`);
    });
    it('AC34: status reports Enabled (batched) and redacts userinfo', async () => {
        enableVaultGit(tempVault, { remoteUrl: 'http://user:secret@example.com/vault.git' });
        const status = await runStatusCheck({ vaultRoot: tempVault, cwd: tempProject });
        assert.equal(status.operational.vaultGit.enabled, true);
        assert.equal(status.operational.vaultGit.atomic, false);
        assert.equal(status.operational.vaultGit.remoteUrl?.includes('secret'), false);
        const dash = formatStatusDashboard(status);
        assert.match(dash, /Enabled \(batched\)/);
    });
    it('AC35: doctor json includes vault-git without secret', async () => {
        enableVaultGit(tempVault, { remoteUrl: 'http://user:secret@example.com/vault.git' });
        const doc = await runDoctor({ vaultRoot: tempVault, cwd: tempProject });
        assert.equal(doc.vaultGit?.enabled, true);
        assert.equal(doc.vaultGit?.atomic, false);
        assert.equal((doc.vaultGit?.remoteUrl || '').includes('secret'), false);
    });
    it('AC29: failed remote flush marks vault-git-state dirty', async () => {
        enableVaultGit(tempVault, { remoteUrl: 'file:///no-such-spec-memo-vault.git' });
        initVaultGit(tempVault);
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'scratch',
            slug: 'dirty-state',
            body: 'x'
        });
        await flushVaultGit(tempVault, { trigger: 'sync' });
        const state = readVaultGitState(tempVault);
        assert.equal(state.dirty, true);
        assert.ok(state.lastError);
    });
    it('AC45 helper: redactVaultGitRemoteUrl strips user:pass', () => {
        assert.equal(redactVaultGitRemoteUrl('http://alice:pw@host/repo.git'), 'http://***:***@host/repo.git');
    });
    it('AC24: flushOnShutdown is no-op in default local mode', async () => {
        const configPath = path.join(tempVault, 'config.json');
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        config.mode = 'local';
        delete config.vaultGit;
        delete config.remote;
        fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
        await flushOnShutdown(tempVault);
    });
    it('AC24: flushOnShutdown completes within shutdown cap (SPEC_MEMO_SYNC_TIMEOUT_MS)', async () => {
        const prev = process.env.SPEC_MEMO_SYNC_TIMEOUT_MS;
        process.env.SPEC_MEMO_SYNC_TIMEOUT_MS = '150';
        try {
            enableVaultGit(tempVault, { remoteUrl: 'http://127.0.0.1:9/unreachable.git' });
            const configPath = path.join(tempVault, 'config.json');
            const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
            config.mode = 'hybrid';
            config.remote = { url: 'http://127.0.0.1:9' };
            fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
            initVaultGit(tempVault);
            const started = Date.now();
            await flushOnShutdown(tempVault);
            const elapsed = Date.now() - started;
            assert.ok(elapsed < 3000, `shutdown flush took ${elapsed}ms`);
        }
        finally {
            if (prev === undefined)
                delete process.env.SPEC_MEMO_SYNC_TIMEOUT_MS;
            else
                process.env.SPEC_MEMO_SYNC_TIMEOUT_MS = prev;
        }
    });
    it('AC44: git status failure does not treat vault as clean', async () => {
        enableVaultGit(tempVault);
        initVaultGit(tempVault);
        const gitDir = path.join(tempVault, '.git');
        fs.rmSync(gitDir, { recursive: true, force: true });
        fs.writeFileSync(path.join(tempVault, '.git'), 'corrupt-not-a-repo');
        const result = await flushVaultGit(tempVault, { trigger: 'sync' });
        assert.equal(result.ok, false);
        assert.ok(result.error);
    });
    it('lastError redacts user:pass embedded in git failure messages', async () => {
        enableVaultGit(tempVault, { remoteUrl: 'http://alice:secret@example.com/vault.git' });
        initVaultGit(tempVault);
        const result = await flushVaultGit(tempVault, { trigger: 'sync' });
        if (result.error) {
            assert.equal(result.error.includes('secret'), false);
            assert.equal(result.error.includes('alice'), false);
        }
        const state = readVaultGitState(tempVault);
        if (state.lastError) {
            assert.equal(state.lastError.includes('secret'), false);
            assert.equal(state.lastError.includes('alice'), false);
        }
        assert.equal(redactVaultGitError('fatal: http://bob:token@host/repo.git denied'), 'fatal: http://***:***@host/repo.git denied');
    });
    it('US-55 AC1: flushVaultGit pull autostashes a dirty tree during rebase', async () => {
        const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-vg-remote-'));
        const remoteBare = path.join(remoteDir, 'remote.git');
        try {
            execFileSync('git', ['init', '--bare', remoteBare]);
            enableVaultGit(tempVault, { remoteUrl: remoteBare, branch: 'master' });
            assert.equal(initVaultGit(tempVault), true);
            execFileSync('git', ['checkout', '-B', 'master'], { cwd: tempVault });
            execFileSync('git', ['config', 'user.name', 'spec-memo-test'], { cwd: tempVault });
            execFileSync('git', ['config', 'user.email', 'spec-memo-test@example.com'], { cwd: tempVault });
            // Tracked root file outside the flush add-paths (projects/config.json/.gitignore),
            // so its dirt survives the flush commit and is still unstaged at pull time.
            fs.writeFileSync(path.join(tempVault, 'notes.txt'), 'v1\n');
            execFileSync('git', ['-C', tempVault, 'add', '-A']);
            execFileSync('git', ['-c', 'user.name=spec-memo-test', '-c', 'user.email=spec-memo-test@example.com', 'commit', '-m', 'seed'], { cwd: tempVault });
            execFileSync('git', ['push', '-u', 'origin', 'master'], { cwd: tempVault });
            // Advance the remote on an unrelated file (no content conflict with notes.txt).
            const cloneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-vg-clone-'));
            try {
                execFileSync('git', ['clone', remoteBare, cloneDir]);
                execFileSync('git', ['checkout', '-B', 'master', 'origin/master'], { cwd: cloneDir });
                execFileSync('git', ['config', 'user.name', 'spec-memo-test'], { cwd: cloneDir });
                execFileSync('git', ['config', 'user.email', 'spec-memo-test@example.com'], { cwd: cloneDir });
                fs.writeFileSync(path.join(cloneDir, 'remote.txt'), 'remote advance\n');
                execFileSync('git', ['-C', cloneDir, 'add', '-A']);
                execFileSync('git', ['-c', 'user.name=spec-memo-test', '-c', 'user.email=spec-memo-test@example.com', 'commit', '-m', 'remote advance'], { cwd: cloneDir });
                execFileSync('git', ['push', 'origin', 'master'], { cwd: cloneDir });
            }
            finally {
                try {
                    fs.rmSync(cloneDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
                }
                catch {
                    // ignore Windows lock races
                }
            }
            // Re-dirty the tracked file after the flush commit would have run.
            fs.writeFileSync(path.join(tempVault, 'notes.txt'), 'v1\ndirty-after-commit\n');
            const flush = await flushVaultGit(tempVault, { trigger: 'sync' });
            assert.equal(flush.pulled, true);
            assert.equal(flush.pushed, true);
            assert.equal(flush.ok, true);
            if (flush.error) {
                assert.equal(flush.error.includes('unstaged changes'), false);
            }
            assert.ok(fs.readFileSync(path.join(tempVault, 'notes.txt'), 'utf8').includes('dirty-after-commit'), 'autostash must round-trip the dirty tree');
        }
        finally {
            try {
                fs.rmSync(remoteDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
            }
            catch {
                // ignore Windows lock races
            }
        }
    });
    it('US-55 follow-up: syncDual preserves all:true in hybrid fallback when hybrid fails', async () => {
        const configPath = path.join(tempVault, 'config.json');
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        config.mode = 'hybrid';
        config.remote = { url: 'http://127.0.0.1:1' };
        config.vaultGit = { enabled: true };
        fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
        initVaultGit(tempVault);
        const report = await syncDual({ vaultRoot: tempVault, trigger: 'sync', all: true });
        assert.ok(report.hybrid);
        assert.equal(report.hybrid?.ok, false);
        // Fallback report must echo the requested scope, not hardcoded false.
        assert.equal(report.hybrid?.report?.all, true);
        assert.ok(typeof report.hybrid?.error === 'string' && report.hybrid.error.length > 0);
        // Sequential orchestration still runs vault-git after hybrid failure.
        assert.ok(report.vaultGit);
    });
    it('PR-58 review: parseAutostashRefs selects only autostash entries', () => {
        const mixed = [
            'stash@{0}: On master: autostash',
            'stash@{1}: WIP on master: my manual work',
            'stash@{2}: On master: AutoStash recovery point'
        ].join('\n');
        assert.deepEqual(parseAutostashRefs(mixed), ['stash@{0}', 'stash@{2}']);
        assert.deepEqual(parseAutostashRefs('stash@{0}: WIP on master: user work\n'), []);
        assert.deepEqual(parseAutostashRefs(''), []);
    });
    it('AC11: vaultGitErrorCode names failure classes', async () => {
        const { vaultGitErrorCode: code } = await import('./vault.js');
        assert.equal(code('identity', 'Author identity unknown'), 'GIT_IDENTITY_MISSING');
        assert.equal(code('pull', 'rebase conflict'), 'REBASE_CONFLICT');
        assert.equal(code('flush', 'EBUSY resource busy'), 'FILE_LOCK');
        assert.equal(code('push', 'operation timed out after 30000ms'), 'GIT_TIMEOUT');
        assert.equal(code('pull', 'remote hung up'), 'PULL_FAILED');
        assert.equal(code('push', 'denied'), 'PUSH_FAILED');
        assert.equal(code('commit', 'x'), 'COMMIT_FAILED');
        assert.equal(code('mystery', 'x'), 'VAULT_GIT_FAILED');
    });
    it('AC11: dry-run flush exposes dirty transition and cursor impact', async () => {
        enableVaultGit(tempVault);
        initVaultGit(tempVault);
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'scratch',
            slug: 'ac11-dry-run',
            body: 'dirty'
        });
        const flush = await flushVaultGit(tempVault, { dryRun: true, trigger: 'sync' });
        assert.equal(flush.ok, true);
        assert.equal(flush.errorCode, undefined);
        assert.deepEqual(flush.dirtyTransition, { before: true, after: true });
        assert.deepEqual(flush.cursorImpact?.advanced, []);
        assert.equal((flush.cursorImpact?.preserved || []).length, 1);
        assert.equal(typeof flush.durationMs, 'number');
        assert.equal(flush.lastPhase, 'dry-run');
    });
    it('AC11: syncDual exposes per-channel ok, code, phase, duration, dirty and cursor truth', async () => {
        const configPath = path.join(tempVault, 'config.json');
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        config.mode = 'hybrid';
        config.remote = { url: 'http://127.0.0.1:1' };
        config.vaultGit = { enabled: true };
        fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
        initVaultGit(tempVault);
        const report = await syncDual({ vaultRoot: tempVault, trigger: 'sync', dryRun: true });
        assert.ok(report.hybrid);
        assert.equal(typeof report.hybrid?.durationMs, 'number');
        assert.equal(report.hybrid?.errorCode, 'HYBRID_UNREACHABLE');
        assert.ok(report.hybrid?.dirtyTransition);
        assert.ok(report.hybrid?.cursorImpact);
        assert.ok(report.vaultGit);
        assert.equal(typeof report.vaultGit?.durationMs, 'number');
        assert.ok(report.vaultGit?.dirtyTransition);
        assert.ok(report.vaultGit?.cursorImpact);
        assert.equal(report.ok, false);
    });
    it('NS4: missing git identity fails closed with lastError and no clean transition', async () => {
        enableVaultGit(tempVault);
        initVaultGit(tempVault);
        try {
            execFileSync('git', ['config', '--unset', 'user.email'], { cwd: tempVault, stdio: 'ignore' });
        }
        catch { /* already unset */ }
        try {
            execFileSync('git', ['config', '--unset', 'user.name'], { cwd: tempVault, stdio: 'ignore' });
        }
        catch { /* already unset */ }
        const emptyCfg = path.join(tempVault, 'empty-gitconfig');
        fs.writeFileSync(emptyCfg, '', 'utf8');
        const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
        const prevNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
        process.env.GIT_CONFIG_GLOBAL = emptyCfg;
        process.env.GIT_CONFIG_NOSYSTEM = '1';
        try {
            const flush = await flushVaultGit(tempVault, { trigger: 'sync' });
            assert.equal(flush.ok, false);
            assert.equal(flush.lastPhase, 'identity');
            assert.equal(flush.errorCode, 'GIT_IDENTITY_MISSING');
            const { readVaultGitState: readState } = await import('./vault-git-state.js');
            const st = readState(tempVault);
            assert.equal(st.dirty, true);
            assert.ok((st.lastError || '').toLowerCase().includes('identity'));
        }
        finally {
            if (prevGlobal === undefined)
                delete process.env.GIT_CONFIG_GLOBAL;
            else
                process.env.GIT_CONFIG_GLOBAL = prevGlobal;
            if (prevNoSystem === undefined)
                delete process.env.GIT_CONFIG_NOSYSTEM;
            else
                process.env.GIT_CONFIG_NOSYSTEM = prevNoSystem;
        }
    });
    it('AC14/NS8: cursor diff keeps unacknowledged projects preserved', async () => {
        const { diffHybridCursors } = await import('./dual-sync.js');
        const impact = diffHybridCursors({ a: 't1', b: 't1' }, { a: 't2', b: 't1', c: 't1' });
        assert.deepEqual(impact.advanced, ['a', 'c']);
        assert.deepEqual(impact.preserved, ['b']);
    });
    it('AC10/NS17: user-facing surfaces describe sequential dual sync', () => {
        const files = ['README.md', 'PRODUCT.PRD', 'PLAN.md', '.agents/specs/index.PRD', 'docs/index.html'];
        const re = /parallel[^.\n]{0,40}(sync|dispatch)|(sync|dispatch)[^.\n]{0,40}parallel/i;
        for (const f of files) {
            const text = fs.readFileSync(path.join(process.cwd(), f), 'utf8');
            assert.ok(!re.test(text), f + ' still describes parallel sync');
        }
    });
});
//# sourceMappingURL=vault-git-hybrid-sync.test.js.map