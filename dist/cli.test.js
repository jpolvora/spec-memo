import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as net from 'node:net';
import * as http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_DAEMON_PROBE_TIMEOUT_MS, isCliMainEntry, parseServicePort, runCli, stdioServeEnablesStatus } from './cli.js';
import { TOOL_NAMES } from './types.js';
import { probeHttpService } from './status-cmd.js';
import { closeIndex } from './indexer.js';
describe('CLI entry gate (npm-link shim)', () => {
    it('treats compiled and source cli paths as main', () => {
        assert.equal(isCliMainEntry('/opt/spec-memo/dist/cli.js'), true);
        assert.equal(isCliMainEntry('L:\\source\\spec-memo\\src\\cli.ts'), true);
    });
    it('treats npm-link / global bin shims named memo as main', () => {
        assert.equal(isCliMainEntry('/root/.nvm/versions/node/v24.16.0/bin/memo'), true);
        assert.equal(isCliMainEntry('C:\\Users\\me\\AppData\\Roaming\\npm\\memo.cmd'), true);
        assert.equal(isCliMainEntry('/usr/local/bin/memo.ps1'), true);
    });
    it('does not treat unrelated scripts as main', () => {
        assert.equal(isCliMainEntry(undefined), false);
        assert.equal(isCliMainEntry('/opt/spec-memo/dist/cli.test.js'), false);
        assert.equal(isCliMainEntry('/usr/bin/node'), false);
    });
    it('does not start stdio status companion unless --status or --status-port', () => {
        assert.equal(stdioServeEnablesStatus({}), false);
        assert.equal(stdioServeEnablesStatus({ sse: true }), false);
        assert.equal(stdioServeEnablesStatus({ status: true }), true);
        assert.equal(stdioServeEnablesStatus({ 'status-port': '3124' }), true);
        assert.equal(stdioServeEnablesStatus({ statusPort: 3124 }), true);
        assert.equal(stdioServeEnablesStatus({ status: true, 'no-status': true }), false);
    });
    it('returns exit 1 with stderr when Node runtime guard throws', async () => {
        const prev = process.env.SPEC_MEMO_SIMULATE_NODE;
        process.env.SPEC_MEMO_SIMULATE_NODE = '20.19.0';
        let capturedErr = '';
        const origErr = console.error;
        console.error = (...args) => {
            capturedErr += args.join(' ') + '\n';
        };
        try {
            const code = await runCli(['bootstrap', '--cwd', '.']);
            assert.equal(code, 1);
            assert.ok(capturedErr.includes('requires Node.js >= 22'));
        }
        finally {
            console.error = origErr;
            if (prev === undefined) {
                delete process.env.SPEC_MEMO_SIMULATE_NODE;
            }
            else {
                process.env.SPEC_MEMO_SIMULATE_NODE = prev;
            }
        }
    });
});
async function allocateLoopbackPort() {
    const server = net.createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = server.address().port;
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    return port;
}
async function assertPortBindable(port) {
    const probeServer = net.createServer();
    await new Promise((resolve, reject) => {
        probeServer.once('error', reject);
        probeServer.listen(port, '127.0.0.1', () => resolve());
    });
    await new Promise((resolve, reject) => {
        probeServer.close((err) => (err ? reject(err) : resolve()));
    });
}
async function runExternalCli(args, env) {
    const cliJs = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli.js');
    const child = spawn(process.execPath, [cliJs, ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, ...env }
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
        stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk) => {
        stderr += chunk.toString();
    });
    return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            child.kill();
            reject(new Error(`CLI process did not exit: memo ${args.join(' ')}`));
        }, 5000);
        child.once('error', (err) => {
            clearTimeout(timer);
            reject(err);
        });
        child.once('close', (code) => {
            clearTimeout(timer);
            resolve({ code, stdout, stderr });
        });
    });
}
describe('CLI Integration', { concurrency: false }, () => {
    it('stdio memo serve does not bind status port unless --status', async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-stdio-status-bind-'));
        const vaultRoot = path.join(tempDir, 'vault');
        fs.mkdirSync(vaultRoot, { recursive: true });
        const statusPort = await allocateLoopbackPort();
        fs.writeFileSync(path.join(vaultRoot, 'config.json'), JSON.stringify({
            version: '1.0',
            mode: 'local',
            ports: { sse: statusPort + 1, status: statusPort, canvas: statusPort + 2 }
        }), 'utf8');
        const cliJs = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli.js');
        const spawnServe = (args) => spawn(process.execPath, [cliJs, 'serve', '--vaultRoot', vaultRoot, ...args], {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env, SPEC_MEMO_ROOT: vaultRoot }
        });
        const stop = async (child) => {
            if (!child.killed && child.exitCode === null) {
                child.kill();
                await new Promise((resolve) => child.once('exit', () => resolve()));
            }
        };
        let off;
        let on;
        try {
            off = spawnServe([]);
            await new Promise((r) => setTimeout(r, 1000));
            await assertPortBindable(statusPort);
            await stop(off);
            on = spawnServe(['--status', '--status-port', String(statusPort)]);
            let live = { running: false };
            for (let attempt = 0; attempt < 8; attempt++) {
                await new Promise((r) => setTimeout(r, 400));
                live = await probeHttpService(`http://127.0.0.1:${statusPort}/api/status`, 800);
                if (live.running)
                    break;
            }
            assert.equal(live.running, true);
            assert.ok(live.statusCode === 200 || live.statusCode === 401);
        }
        finally {
            if (off)
                await stop(off);
            if (on)
                await stop(on);
            closeIndex(vaultRoot);
            try {
                fs.rmSync(tempDir, { recursive: true, force: true });
            }
            catch {
                // Windows may briefly lock sqlite after kill
            }
        }
    });
    it('should print general help with 0 exit code', async () => {
        let capturedLogs = '';
        const origLog = console.log;
        console.log = (...args) => {
            capturedLogs += args.join(' ') + '\n';
        };
        try {
            const code = await runCli(['--help']);
            assert.equal(code, 0);
            assert.ok(capturedLogs.includes('spec-memo — Local working memory for coding agents'));
            for (const name of TOOL_NAMES) {
                assert.ok(capturedLogs.includes(name), `Help should include command: ${name}`);
            }
            assert.ok(capturedLogs.includes('doctor'));
            assert.ok(capturedLogs.includes('import'));
        }
        finally {
            console.log = origLog;
        }
    });
    it('should print subcommand help with 0 exit code', async () => {
        let capturedLogs = '';
        const origLog = console.log;
        console.log = (...args) => {
            capturedLogs += args.join(' ') + '\n';
        };
        try {
            const code = await runCli(['bootstrap', '--help']);
            assert.equal(code, 0);
            assert.ok(capturedLogs.includes('Usage: memo bootstrap'));
            assert.ok(capturedLogs.includes('--cwd'));
            capturedLogs = '';
            const docCode = await runCli(['doctor', '--help']);
            assert.equal(docCode, 0);
            assert.ok(capturedLogs.includes('Usage: memo doctor'));
            capturedLogs = '';
            const impCode = await runCli(['import', '--help']);
            assert.equal(impCode, 0);
            assert.ok(capturedLogs.includes('Usage: memo import'));
        }
        finally {
            console.log = origLog;
        }
    });
    it('should print package version with --version and -v', async () => {
        let capturedLogs = '';
        const origLog = console.log;
        console.log = (...args) => {
            capturedLogs += args.join(' ') + '\n';
        };
        try {
            const code1 = await runCli(['--version']);
            assert.equal(code1, 0);
            assert.ok(capturedLogs.trim().match(/^\d+\.\d+\.\d+/));
            capturedLogs = '';
            const code2 = await runCli(['-v']);
            assert.equal(code2, 0);
            assert.ok(capturedLogs.trim().match(/^\d+\.\d+\.\d+/));
            capturedLogs = '';
            const code3 = await runCli(['--version', '--json']);
            assert.equal(code3, 0);
            const parsed = JSON.parse(capturedLogs.trim());
            assert.ok(parsed.version && parsed.version.match(/^\d+\.\d+\.\d+/));
        }
        finally {
            console.log = origLog;
        }
    });
    it('should execute memo gc with text and json outputs', async () => {
        let capturedLogs = '';
        const origLog = console.log;
        console.log = (...args) => {
            capturedLogs += args.join(' ') + '\n';
        };
        try {
            // JSON mode
            const codeJson = await runCli(['gc', '--dry-run', '--json']);
            assert.equal(codeJson, 0);
            const parsed = JSON.parse(capturedLogs.trim());
            assert.ok(parsed.projectId);
            assert.equal(parsed.dryRun, true);
            // Text mode
            capturedLogs = '';
            const codeText = await runCli(['gc', '--dry-run']);
            assert.equal(codeText, 0);
            assert.ok(capturedLogs.includes('Curator GC completed'));
            assert.ok(capturedLogs.includes('Purged expired scratch records'));
            assert.ok(capturedLogs.includes('Compacted shipped plans'));
        }
        finally {
            console.log = origLog;
        }
    });
    it('should execute memo bootstrap with text and json outputs', async () => {
        let capturedLogs = '';
        const origLog = console.log;
        console.log = (...args) => {
            capturedLogs += args.join(' ') + '\n';
        };
        try {
            // JSON mode
            const codeJson = await runCli(['bootstrap', '--cwd', '.', '--json']);
            assert.equal(codeJson, 0);
            const parsed = JSON.parse(capturedLogs.trim());
            assert.ok(parsed.projectId);
            assert.equal(typeof parsed.truncated, 'boolean');
            // Text mode
            capturedLogs = '';
            const codeText = await runCli(['bootstrap', '--cwd', '.']);
            assert.equal(codeText, 0);
            assert.ok(capturedLogs.includes('Bootstrap Context Brief'));
            assert.ok(capturedLogs.includes('Active Traps'));
            assert.ok(capturedLogs.includes('Active Decisions'));
        }
        finally {
            console.log = origLog;
        }
    });
    it('should execute memo doctor command with text and json outputs', async () => {
        let capturedLogs = '';
        const origLog = console.log;
        console.log = (...args) => {
            capturedLogs += args.join(' ') + '\n';
        };
        try {
            // JSON mode
            const codeJson = await runCli(['doctor', '--json']);
            // Returns 0 or 1 depending on whether in-repo pollution is present
            assert.ok(codeJson === 0 || codeJson === 1);
            const parsed = JSON.parse(capturedLogs.trim());
            assert.equal(parsed.vaultRoot, undefined);
            assert.equal(parsed.fts?.dbPath, undefined);
            assert.ok(parsed.project);
            assert.ok(parsed.fts);
            if (Array.isArray(parsed.pollution?.items)) {
                for (const item of parsed.pollution.items) {
                    assert.equal(item.absolutePath, undefined);
                }
            }
            // Text mode
            capturedLogs = '';
            const codeText = await runCli(['doctor']);
            assert.ok(codeText === 0 || codeText === 1);
            assert.ok(capturedLogs.includes('spec-memo — Doctor Diagnostic Report'));
            assert.ok(capturedLogs.includes('Vault Location:'));
            assert.ok(capturedLogs.includes('SQLite FTS:'));
        }
        finally {
            console.log = origLog;
        }
    });
    it('should execute memo upsert, memo get, memo promote, search, append, forget', async () => {
        let capturedLogs = '';
        const origLog = console.log;
        console.log = (...args) => {
            capturedLogs += args.join(' ') + '\n';
        };
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-cli-full-'));
        const tempVault = path.join(tempDir, 'vault');
        const tempRepo = path.join(tempDir, 'product');
        fs.mkdirSync(tempVault, { recursive: true });
        fs.mkdirSync(path.join(tempRepo, '.git'), { recursive: true });
        try {
            // Upsert
            const upsertCode = await runCli([
                'upsert',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--kind',
                'decision',
                '--slug',
                'cli-adr-01',
                '--title',
                'CLI Architecture Decision',
                '--body',
                'CLI Decision text',
                '--json'
            ]);
            assert.equal(upsertCode, 0);
            const upsertParsed = JSON.parse(capturedLogs.trim());
            assert.equal(upsertParsed.id, 'cli-adr-01');
            // Get (JSON mode)
            capturedLogs = '';
            const getCode = await runCli(['get', 'cli-adr-01', '--cwd', tempRepo, '--vaultRoot', tempVault, '--json']);
            assert.equal(getCode, 0);
            const getParsed = JSON.parse(capturedLogs.trim());
            assert.equal(getParsed.frontmatter.id, 'cli-adr-01');
            // Spec 0059 AC12/AC15: CLI --json carries the same untrusted fence as MCP.
            assert.ok(getParsed.body.includes('<!-- spec-memo-untrusted-begin -->'));
            assert.ok(getParsed.body.includes('CLI Decision text'));
            assert.ok(getParsed.body.includes('<!-- spec-memo-untrusted-end -->'));
            assert.equal(getParsed.ioGuard?.untrusted, true);
            assert.equal(getParsed.ioGuard?.alg, 'sha256');
            // Get (Text mode)
            capturedLogs = '';
            const getTextCode = await runCli(['get', 'cli-adr-01', '--cwd', tempRepo, '--vaultRoot', tempVault]);
            assert.equal(getTextCode, 0);
            assert.ok(capturedLogs.includes('id: cli-adr-01'));
            assert.ok(capturedLogs.includes('CLI Decision text'));
            // Promote (JSON mode)
            capturedLogs = '';
            const promoteCode = await runCli([
                'promote',
                'cli-adr-01',
                'docs/adr/001.md',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--json'
            ]);
            assert.equal(promoteCode, 0);
            const promoteParsed = JSON.parse(capturedLogs.trim());
            assert.equal(promoteParsed.id, 'cli-adr-01');
            assert.equal(promoteParsed.destination, 'docs/adr/001.md');
            assert.ok(fs.existsSync(path.join(tempRepo, 'docs', 'adr', '001.md')));
            // Promote (Text mode with force)
            capturedLogs = '';
            const promoteTextCode = await runCli([
                'promote',
                'cli-adr-01',
                'docs/adr/001.md',
                '--force',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault
            ]);
            assert.equal(promoteTextCode, 0);
            assert.ok(capturedLogs.includes('[PROMOTE] Record cli-adr-01'));
            // Search CLI with JSON
            capturedLogs = '';
            const searchCode = await runCli(['search', 'Architecture', '--cwd', tempRepo, '--vaultRoot', tempVault, '--json']);
            assert.equal(searchCode, 0);
            const searchParsed = JSON.parse(capturedLogs.trim());
            // Spec 0059 AC15: CLI --json search prints { hits, ioGuard }.
            assert.ok(Array.isArray(searchParsed.hits));
            assert.ok(searchParsed.hits.some((h) => h.id === 'cli-adr-01'));
            assert.equal(searchParsed.ioGuard?.untrusted, true);
            // Append CLI
            capturedLogs = '';
            const appendCode = await runCli([
                'append',
                'Audit log via CLI test',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--json'
            ]);
            assert.equal(appendCode, 0);
            const appendParsed = JSON.parse(capturedLogs.trim());
            assert.ok(appendParsed.id.startsWith('log-'));
            assert.equal(appendParsed.event, 'Audit log via CLI test');
            // Forget CLI (archive)
            capturedLogs = '';
            const forgetCode = await runCli(['forget', 'cli-adr-01', '--cwd', tempRepo, '--vaultRoot', tempVault, '--json']);
            assert.equal(forgetCode, 0);
            const forgetParsed = JSON.parse(capturedLogs.trim());
            assert.equal(forgetParsed.id, 'cli-adr-01');
            assert.equal(forgetParsed.status, 'archived');
            assert.equal(forgetParsed.purged, false);
            // Forget CLI (purge)
            capturedLogs = '';
            const purgeCode = await runCli([
                'forget',
                'cli-adr-01',
                '--purge',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--json'
            ]);
            assert.equal(purgeCode, 0);
            const purgeParsed = JSON.parse(capturedLogs.trim());
            assert.equal(purgeParsed.id, 'cli-adr-01');
            assert.equal(purgeParsed.status, 'purged');
            assert.equal(purgeParsed.purged, true);
        }
        finally {
            console.log = origLog;
            try {
                fs.rmSync(tempDir, { recursive: true, force: true });
            }
            catch {
                // Ignore
            }
        }
    });
    it('should execute memo import command via CLI', async () => {
        let capturedLogs = '';
        const origLog = console.log;
        console.log = (...args) => {
            capturedLogs += args.join(' ') + '\n';
        };
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-cli-import-'));
        const tempVault = path.join(tempDir, 'vault');
        const fixtureRepo = path.join(tempDir, 'fixture');
        fs.mkdirSync(tempVault, { recursive: true });
        fs.mkdirSync(path.join(fixtureRepo, '.git'), { recursive: true });
        const specDir = path.join(fixtureRepo, '.agents', 'specs');
        fs.mkdirSync(specDir, { recursive: true });
        fs.writeFileSync(path.join(specDir, 'cli-import.spec.md'), '---\nid: cli-import\ntitle: CLI Import Spec\n---\n# CLI Import Spec\n', 'utf8');
        try {
            // JSON mode
            const importCode = await runCli([
                'import',
                fixtureRepo,
                '--vaultRoot',
                tempVault,
                '--cwd',
                fixtureRepo,
                '--json'
            ]);
            assert.equal(importCode, 0);
            const parsed = JSON.parse(capturedLogs.trim());
            assert.equal(parsed.importedSpecsCount, 1);
            assert.ok(parsed.totalImported >= 1);
            assert.equal(parsed.vaultRoot, undefined);
            if (Array.isArray(parsed.records)) {
                for (const rec of parsed.records) {
                    assert.equal(rec.vaultPath, undefined);
                }
            }
            // Text mode
            capturedLogs = '';
            const importTextCode = await runCli([
                'import',
                fixtureRepo,
                '--vaultRoot',
                tempVault,
                '--cwd',
                fixtureRepo
            ]);
            assert.equal(importTextCode, 0);
            assert.ok(capturedLogs.includes('Imported Legacy Workflow Tree into Vault'));
            // Second run on the unchanged tree is an idempotent no-op (AC4).
            assert.ok(capturedLogs.includes('Specs:     0'));
        }
        finally {
            console.log = origLog;
            try {
                fs.rmSync(tempDir, { recursive: true, force: true });
            }
            catch {
                // Ignore
            }
        }
    });
    it('should execute memo export-vault and memo import-vault via CLI', async () => {
        let capturedLogs = '';
        const origLog = console.log;
        console.log = (...args) => {
            capturedLogs += args.join(' ') + '\n';
        };
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-cli-backup-test-'));
        const sourceVault = path.join(tempDir, 'source-vault');
        const targetVault = path.join(tempDir, 'target-vault');
        const fixtureRepo = path.join(tempDir, 'repo');
        const archiveFile = path.join(tempDir, 'archive.json');
        fs.mkdirSync(sourceVault, { recursive: true });
        fs.mkdirSync(targetVault, { recursive: true });
        fs.mkdirSync(fixtureRepo, { recursive: true });
        fs.mkdirSync(path.join(fixtureRepo, '.git'), { recursive: true });
        try {
            // Upsert a record first
            await runCli([
                'upsert',
                '--kind',
                'trap',
                '--slug',
                'cli-trap-test',
                '--title',
                'CLI Trap Test',
                '--cwd',
                fixtureRepo,
                '--vaultRoot',
                sourceVault,
                '--body',
                'Trap content for backup verification'
            ]);
            // Export vault via CLI
            capturedLogs = '';
            const exportCode = await runCli([
                'export-vault',
                '--vaultRoot',
                sourceVault,
                '--output',
                archiveFile,
                '--password',
                'CliTestPassword123!',
                '--json'
            ]);
            assert.equal(exportCode, 0);
            const exportJson = JSON.parse(capturedLogs.trim());
            assert.equal(exportJson.encrypted, true);
            assert.equal(exportJson.recordsCount, 1);
            assert.ok(fs.existsSync(archiveFile));
            // Import vault via CLI
            capturedLogs = '';
            const importCode = await runCli([
                'import-vault',
                archiveFile,
                '--vaultRoot',
                targetVault,
                '--password',
                'CliTestPassword123!',
                '--json'
            ]);
            assert.equal(importCode, 0);
            const importJson = JSON.parse(capturedLogs.trim());
            assert.equal(importJson.restoredRecordsCount, 1);
            assert.equal(importJson.rebuiltFts, true);
        }
        finally {
            console.log = origLog;
            try {
                fs.rmSync(tempDir, { recursive: true, force: true });
            }
            catch {
                // Ignore
            }
        }
    });
    it('should execute memo promote with --format adr via CLI', async () => {
        let capturedLogs = '';
        const origLog = console.log;
        console.log = (...args) => {
            capturedLogs += args.join(' ') + '\n';
        };
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-cli-promote-test-'));
        const vaultRoot = path.join(tempDir, 'vault');
        const fixtureRepo = path.join(tempDir, 'repo');
        fs.mkdirSync(vaultRoot, { recursive: true });
        fs.mkdirSync(fixtureRepo, { recursive: true });
        fs.mkdirSync(path.join(fixtureRepo, '.git'), { recursive: true });
        try {
            // Upsert a decision record
            await runCli([
                'upsert',
                '--kind',
                'decision',
                '--slug',
                'cli-adr-decision',
                '--title',
                'Architecture Decision for CLI',
                '--cwd',
                fixtureRepo,
                '--vaultRoot',
                vaultRoot,
                '--body',
                'ADR body explaining architectural choice'
            ]);
            // Promote with --format adr
            capturedLogs = '';
            const promoteCode = await runCli([
                'promote',
                'cli-adr-decision',
                'docs/adr/0001-cli.md',
                '--format',
                'adr',
                '--cwd',
                fixtureRepo,
                '--vaultRoot',
                vaultRoot
            ]);
            assert.equal(promoteCode, 0);
            assert.ok(capturedLogs.includes('[PROMOTE]'));
            assert.ok(capturedLogs.includes('(format: adr)'));
            const writtenFile = path.join(fixtureRepo, 'docs', 'adr', '0001-cli.md');
            assert.ok(fs.existsSync(writtenFile));
            const content = fs.readFileSync(writtenFile, 'utf8');
            assert.ok(content.includes('# ADR: Architecture Decision for CLI'));
            assert.ok(content.includes('## Context and Problem Statement'));
        }
        finally {
            console.log = origLog;
            try {
                fs.rmSync(tempDir, { recursive: true, force: true });
            }
            catch {
                // Ignore
            }
        }
    });
    it('should print help for canvas, sync-vault, and serve commands', async () => {
        let capturedLogs = '';
        const origLog = console.log;
        console.log = (...args) => {
            capturedLogs += args.join(' ') + '\n';
        };
        try {
            capturedLogs = '';
            const canvasCode = await runCli(['canvas', '--help']);
            assert.equal(canvasCode, 0);
            assert.ok(capturedLogs.includes('Usage: memo canvas'));
            capturedLogs = '';
            const syncCode = await runCli(['sync-vault', '--help']);
            assert.equal(syncCode, 0);
            assert.ok(capturedLogs.includes('Usage: memo sync-vault'));
            capturedLogs = '';
            const serveCode = await runCli(['serve', '--help']);
            assert.equal(serveCode, 0);
            assert.ok(capturedLogs.includes('Usage: memo serve'));
            assert.ok(capturedLogs.includes('--sse'));
            assert.ok(capturedLogs.includes('--status'));
        }
        finally {
            console.log = origLog;
        }
    });
    it('should execute memo sync-vault between two vault directories', async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-cli-sync-test-'));
        const vaultA = path.join(tempDir, 'vault-a');
        const vaultB = path.join(tempDir, 'vault-b');
        const fixtureRepo = path.join(tempDir, 'fixture-repo');
        fs.mkdirSync(fixtureRepo, { recursive: true });
        let capturedLogs = '';
        const origLog = console.log;
        console.log = (...args) => {
            capturedLogs += args.join(' ') + '\n';
        };
        try {
            // 1. Create a trap in Vault A
            await runCli([
                'upsert',
                '--kind',
                'trap',
                '--slug',
                'cli-sync-trap',
                '--cwd',
                fixtureRepo,
                '--vaultRoot',
                vaultA,
                '--body',
                '# CLI Sync Trap Body'
            ]);
            // 2. Sync from Vault A to Vault B with --json
            capturedLogs = '';
            const syncJsonCode = await runCli([
                'sync-vault',
                vaultB,
                '--vaultRoot',
                vaultA,
                '--two-way',
                '--json'
            ]);
            assert.equal(syncJsonCode, 0);
            const parsed = JSON.parse(capturedLogs.trim());
            assert.ok(parsed.forward);
            assert.ok(parsed.forward.applied >= 1);
            // 3. Sync from Vault A to Vault B with standard text output
            capturedLogs = '';
            const syncTextCode = await runCli([
                'sync-vault',
                vaultB,
                '--vaultRoot',
                vaultA,
                '--two-way'
            ]);
            assert.equal(syncTextCode, 0);
            assert.ok(capturedLogs.includes('Vault Synchronization Complete'));
            assert.ok(capturedLogs.includes('Forward Sync'));
        }
        finally {
            console.log = origLog;
            try {
                fs.rmSync(tempDir, { recursive: true, force: true });
            }
            catch {
                // Ignore
            }
        }
    });
    it('should execute memo install-skills without crashing when boolean flags are passed', async () => {
        let capturedLogs = '';
        const origLog = console.log;
        console.log = (...args) => {
            capturedLogs += args.join(' ') + '\n';
        };
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-cli-inst-'));
        const tempConsumer = path.join(tempDir, 'consumer');
        fs.mkdirSync(path.join(tempConsumer, '.git'), { recursive: true });
        try {
            const code = await runCli([
                'install-skills',
                tempConsumer,
                '--scope',
                'local',
                '--host',
                'cursor',
                '--force',
                '--yes',
                '--json'
            ]);
            assert.equal(code, 0);
            const parsed = JSON.parse(capturedLogs.trim());
            assert.ok(Array.isArray(parsed.installed));
        }
        finally {
            console.log = origLog;
            try {
                fs.rmSync(tempDir, { recursive: true, force: true });
            }
            catch {
                // Ignore
            }
        }
    });
    it('fails closed for non-TTY hook writes without explicit scope, host, and confirmation', async () => {
        let capturedErr = '';
        const origErr = console.error;
        console.error = (...args) => {
            capturedErr += args.join(' ') + '\n';
        };
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-cli-hook-gate-'));
        const productRoot = path.join(tempDir, 'consumer');
        fs.mkdirSync(productRoot, { recursive: true });
        try {
            const code = await runCli([
                'install-hooks',
                '--apply',
                '--host',
                'cursor',
                '--product-root',
                productRoot
            ]);
            assert.equal(code, 1);
            assert.match(capturedErr, /scope/i);
            assert.equal(fs.existsSync(path.join(productRoot, '.cursor')), false);
        }
        finally {
            console.error = origErr;
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });
    it('applies confirmed non-TTY hook writes when --yes and --apply are provided', async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-cli-hook-apply-'));
        const productRoot = path.join(tempDir, 'consumer');
        fs.mkdirSync(productRoot, { recursive: true });
        try {
            const code = await runCli([
                'install-hooks',
                '--scope',
                'local',
                '--host',
                'cursor',
                '--conflictPolicy',
                'update',
                '--yes',
                '--apply',
                '--product-root',
                productRoot
            ]);
            assert.equal(code, 0);
            assert.equal(fs.existsSync(path.join(productRoot, '.cursor', 'hooks.json')), true);
        }
        finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });
    it('JSON installer preview requires explicit target but never writes without confirmation', async () => {
        let captured = '';
        const origLog = console.log;
        console.log = (...args) => {
            captured += args.join(' ') + '\n';
        };
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-cli-json-preview-'));
        const productRoot = path.join(tempDir, 'consumer');
        fs.mkdirSync(productRoot, { recursive: true });
        try {
            const code = await runCli([
                'install-hooks',
                '--scope',
                'local',
                '--host',
                'cursor',
                '--conflictPolicy',
                'update',
                '--json',
                '--product-root',
                productRoot
            ]);
            assert.equal(code, 0);
            const parsed = JSON.parse(captured.trim());
            assert.equal(parsed.status, 'preview');
            assert.equal(fs.existsSync(path.join(productRoot, '.cursor')), false);
        }
        finally {
            console.log = origLog;
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });
    it('should output datetime in search and rank human-readable CLI outputs', async () => {
        let capturedLogs = '';
        const origLog = console.log;
        console.log = (...args) => {
            capturedLogs += args.join(' ') + '\n';
        };
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-cli-dt-'));
        const tempVault = path.join(tempDir, 'vault');
        const tempRepo = path.join(tempDir, 'repo');
        fs.mkdirSync(tempVault, { recursive: true });
        fs.mkdirSync(path.join(tempRepo, '.git'), { recursive: true });
        try {
            const fixedIso = new Date().toISOString();
            const dayPrefix = fixedIso.slice(0, 10); // YYYY-MM-DD
            await runCli([
                'upsert',
                '--cwd', tempRepo,
                '--vaultRoot', tempVault,
                '--kind', 'trap',
                '--slug', 'dt-test-trap',
                '--title', 'Datetime Output Trap',
                '--severity', 'high',
                '--body', `### [${fixedIso}] Datetime Output Trap\n- **Layer**: Web\n- **Module**: UI\n- **Severity**: High\n- **PathPattern**: src/ui.ts\n- **Scenario / Context**: X\n- **DO NOT**: Y\n- **INSTEAD DO**: Z`
            ]);
            // Search in text mode
            capturedLogs = '';
            const searchCode = await runCli([
                'search',
                'Datetime Output Trap',
                '--cwd', tempRepo,
                '--vaultRoot', tempVault
            ]);
            assert.equal(searchCode, 0);
            assert.ok(capturedLogs.includes('dt-test-trap'));
            assert.ok(capturedLogs.includes(dayPrefix + 'T'));
            // Rank in text mode
            capturedLogs = '';
            const rankCode = await runCli([
                'rank',
                '--cwd', tempRepo,
                '--vaultRoot', tempVault
            ]);
            assert.equal(rankCode, 0);
            assert.ok(capturedLogs.includes('lastSeen: ' + dayPrefix + 'T'));
        }
        finally {
            console.log = origLog;
            try {
                fs.rmSync(tempDir, { recursive: true, force: true });
            }
            catch {
                // Ignore
            }
        }
    });
    it('prompt / prompts / session / activity CLI actions (JSON)', async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-cli-prompt-'));
        const tempVault = path.join(tempDir, 'vault');
        const tempRepo = path.join(tempDir, 'repo');
        fs.mkdirSync(tempVault, { recursive: true });
        fs.mkdirSync(tempRepo, { recursive: true });
        let capturedLogs = '';
        const origLog = console.log;
        console.log = (...args) => {
            capturedLogs += args.join(' ') + '\n';
        };
        try {
            capturedLogs = '';
            const helpCode = await runCli(['prompt', '--help']);
            assert.equal(helpCode, 0);
            assert.ok(capturedLogs.includes('memo prompt'));
            assert.ok(capturedLogs.includes('derive-rules'));
            capturedLogs = '';
            const startCode = await runCli([
                'session',
                'start',
                'cli-sess-1',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--slug',
                'cli-prompt-slice',
                '--client',
                'acme',
                '--json'
            ]);
            assert.equal(startCode, 0);
            const started = JSON.parse(capturedLogs.trim());
            assert.equal(started.isError, undefined);
            assert.equal(started.sessionId, 'cli-sess-1');
            capturedLogs = '';
            const recordCode = await runCli([
                'prompt',
                'record',
                '--body',
                'Always use uniqueCliZebraToken in backoff loops.',
                '--session-id',
                'cli-sess-1',
                '--ide',
                'cursor',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--json'
            ]);
            assert.equal(recordCode, 0);
            capturedLogs = '';
            const listCode = await runCli([
                'prompts',
                'list',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--json'
            ]);
            assert.equal(listCode, 0);
            const listed = JSON.parse(capturedLogs.trim());
            assert.ok(listed.total >= 1);
            const promptId = listed.items[0].frontmatter.id;
            capturedLogs = '';
            const searchCode = await runCli([
                'prompt',
                'search',
                'uniqueCliZebraToken',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--json'
            ]);
            assert.equal(searchCode, 0);
            const searched = JSON.parse(capturedLogs.trim());
            assert.ok(searched.total >= 1);
            capturedLogs = '';
            const showCode = await runCli([
                'prompt',
                'show',
                promptId,
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--json'
            ]);
            assert.equal(showCode, 0);
            const shown = JSON.parse(capturedLogs.trim());
            assert.equal(shown.frontmatter.id, promptId);
            capturedLogs = '';
            const sessCode = await runCli([
                'prompt',
                'session',
                'cli-sess-1',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--json'
            ]);
            assert.equal(sessCode, 0);
            const sess = JSON.parse(capturedLogs.trim());
            assert.ok(Array.isArray(sess.turns) || Array.isArray(sess));
            const exportOut = path.join(tempDir, 'story.md');
            capturedLogs = '';
            const exportCode = await runCli([
                'prompt',
                'export',
                'cli-sess-1',
                '--output',
                exportOut,
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--json'
            ]);
            assert.equal(exportCode, 0);
            assert.ok(fs.existsSync(exportOut));
            capturedLogs = '';
            const endCode = await runCli([
                'session',
                'end',
                'cli-sess-1',
                '--summary',
                'Finished CLI prompt coverage',
                '--pr',
                'https://github.com/org/repo/pull/42',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--json'
            ]);
            assert.equal(endCode, 0);
            const ended = JSON.parse(capturedLogs.trim());
            assert.equal(ended.status, 'completed');
            assert.ok(Array.isArray(ended.deliverables));
            assert.ok(ended.deliverables.length >= 1);
            capturedLogs = '';
            const actCode = await runCli([
                'activity',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--json'
            ]);
            assert.equal(actCode, 0);
            const act = JSON.parse(capturedLogs.trim());
            assert.ok(act.totalSessions >= 1);
            assert.ok(act.byClient);
            capturedLogs = '';
            const deriveCode = await runCli([
                'prompt',
                'derive-rules',
                '--session-id',
                'cli-sess-1',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--json'
            ]);
            assert.equal(deriveCode, 0);
            const derived = JSON.parse(capturedLogs.trim());
            assert.ok(Array.isArray(derived.rules));
        }
        finally {
            console.log = origLog;
            try {
                const { closeIndex } = await import('./indexer.js');
                closeIndex(tempVault);
            }
            catch { }
            try {
                fs.rmSync(tempDir, { recursive: true, force: true });
            }
            catch { }
        }
    });
    it('should support memo reset, backups, and restore CLI commands', async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-cli-reset-'));
        const tempVault = path.join(tempDir, 'vault');
        const tempRepo = path.join(tempDir, 'repo');
        fs.mkdirSync(tempVault, { recursive: true });
        fs.mkdirSync(tempRepo, { recursive: true });
        let capturedLogs = '';
        const origLog = console.log;
        console.log = (...args) => {
            capturedLogs += args.join(' ') + '\n';
        };
        try {
            // 1. Verify help outputs
            capturedLogs = '';
            const resetHelp = await runCli(['reset', '--help']);
            assert.equal(resetHelp, 0);
            assert.ok(capturedLogs.includes('Usage: memo reset'));
            capturedLogs = '';
            const restoreHelp = await runCli(['restore', '--help']);
            assert.equal(restoreHelp, 0);
            assert.ok(capturedLogs.includes('Usage: memo restore'));
            capturedLogs = '';
            const backupsHelp = await runCli(['backups', '--help']);
            assert.equal(backupsHelp, 0);
            assert.ok(capturedLogs.includes('Usage: memo backups'));
            // 2. Upsert a trap record
            capturedLogs = '';
            const upCode = await runCli([
                'upsert',
                '--kind',
                'trap',
                '--title',
                'CLI Reset Trap',
                '--severity',
                'high',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--json',
                'Body of CLI trap'
            ]);
            assert.equal(upCode, 0);
            // 3. Reset vault with --force
            capturedLogs = '';
            const resetCode = await runCli([
                'reset',
                '--all',
                '--force',
                '--vaultRoot',
                tempVault,
                '--json'
            ]);
            assert.equal(resetCode, 0);
            const resetRes = JSON.parse(capturedLogs.trim());
            assert.equal(resetRes.ok, true);
            assert.ok(resetRes.backupFilename.endsWith('.zip'));
            assert.equal(resetRes.wipedRecordsCount, 1);
            // 4. List backups via CLI
            capturedLogs = '';
            const backupsCode = await runCli([
                'backups',
                '--vaultRoot',
                tempVault,
                '--json'
            ]);
            assert.equal(backupsCode, 0);
            const backupsRes = JSON.parse(capturedLogs.trim());
            assert.equal(backupsRes.ok, true);
            assert.ok(backupsRes.backups.length >= 1);
            assert.equal(backupsRes.backups[0].filename, resetRes.backupFilename);
            // 5. Restore from latest backup via CLI
            capturedLogs = '';
            const restoreCode = await runCli([
                'restore',
                '--latest',
                '--vaultRoot',
                tempVault,
                '--json'
            ]);
            assert.equal(restoreCode, 0);
            const restoreRes = JSON.parse(capturedLogs.trim());
            assert.equal(restoreRes.restoredRecordsCount, 1);
            // Verify search finds the restored trap
            capturedLogs = '';
            const searchCode = await runCli([
                'search',
                'Reset Trap',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--json'
            ]);
            assert.equal(searchCode, 0);
            const searchRes = JSON.parse(capturedLogs.trim());
            assert.ok(Array.isArray(searchRes.hits));
            assert.equal(searchRes.hits.length, 1);
        }
        finally {
            console.log = origLog;
            try {
                const { closeIndex } = await import('./indexer.js');
                closeIndex(tempVault);
            }
            catch { }
            try {
                fs.rmSync(tempDir, { recursive: true, force: true });
            }
            catch { }
        }
    });
});
describe('CLI wiki extra', () => {
    it('should print help for wiki', async () => {
        let capturedLogs = '';
        const origLog = console.log;
        console.log = (...args) => {
            capturedLogs += args.join(' ') + '\n';
        };
        try {
            const code = await runCli(['wiki', '--help']);
            assert.equal(code, 0);
            assert.ok(capturedLogs.includes('Usage: memo wiki'));
            assert.ok(capturedLogs.includes('--regenerate'));
        }
        finally {
            console.log = origLog;
        }
    });
    it('cli wiki --project prints body or empty stdout+stderr; exit 0 when project exists', async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-cli-wiki-get-'));
        const tempVault = path.join(tempDir, 'vault');
        const tempRepo = path.join(tempDir, 'product');
        fs.mkdirSync(tempRepo, { recursive: true });
        fs.mkdirSync(path.join(tempRepo, '.git'), { recursive: true });
        let capturedLogs = '';
        let capturedErr = '';
        const origLog = console.log;
        const origErr = console.error;
        console.log = (...args) => {
            capturedLogs += args.join(' ') + '\n';
        };
        console.error = (...args) => {
            capturedErr += args.join(' ') + '\n';
        };
        try {
            await runCli([
                'upsert',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--kind',
                'trap',
                '--slug',
                'cli-wiki-trap',
                '--title',
                'CLI wiki trap',
                '--body',
                'wiki trap body',
                '--json'
            ]);
            const projectId = fs.readdirSync(path.join(tempVault, 'projects'))[0];
            capturedLogs = '';
            capturedErr = '';
            const missingCode = await runCli(['wiki', '--project', projectId, '--vaultRoot', tempVault]);
            assert.equal(missingCode, 0);
            assert.equal(capturedLogs.trim(), '');
            assert.ok(capturedErr.includes('No WIKI.md'));
            capturedLogs = '';
            capturedErr = '';
            const regen = await runCli(['wiki', '--project', projectId, '--regenerate', '--vaultRoot', tempVault, '--json']);
            assert.equal(regen, 0);
            const regenJson = JSON.parse(capturedLogs.trim());
            assert.equal(regenJson.ok, true);
            capturedLogs = '';
            capturedErr = '';
            const printCode = await runCli(['wiki', '--project', projectId, '--vaultRoot', tempVault]);
            assert.equal(printCode, 0);
            assert.ok(capturedLogs.includes('## Overview'));
            assert.ok(capturedLogs.includes('AUTO-GENERATED'));
        }
        finally {
            console.log = origLog;
            console.error = origErr;
            closeIndex(tempVault);
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });
    it('cli wiki --project --regenerate persist path matches HTTP regenerate; exit 0', async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-cli-wiki-regen-'));
        const tempVault = path.join(tempDir, 'vault');
        const tempRepo = path.join(tempDir, 'product');
        fs.mkdirSync(tempRepo, { recursive: true });
        fs.mkdirSync(path.join(tempRepo, '.git'), { recursive: true });
        let capturedLogs = '';
        const origLog = console.log;
        console.log = (...args) => {
            capturedLogs += args.join(' ') + '\n';
        };
        try {
            await runCli([
                'upsert',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--kind',
                'decision',
                '--slug',
                'cli-wiki-adr',
                '--title',
                'CLI wiki adr',
                '--body',
                'adr',
                '--json'
            ]);
            const projectId = fs.readdirSync(path.join(tempVault, 'projects'))[0];
            capturedLogs = '';
            const code = await runCli(['wiki', '--project', projectId, '--regenerate', '--vaultRoot', tempVault]);
            assert.equal(code, 0);
            const wikiPath = path.join(tempVault, 'projects', projectId, 'WIKI.md');
            assert.ok(fs.existsSync(wikiPath));
            const body = fs.readFileSync(wikiPath, 'utf8');
            assert.ok(body.includes('./INDEX.md'));
            assert.ok(body.includes('./decisions/'));
        }
        finally {
            console.log = origLog;
            closeIndex(tempVault);
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });
    it('cli wiki without project or cwd identity exits non-zero and does not regen all', async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-cli-wiki-noproj-'));
        const tempVault = path.join(tempDir, 'vault');
        fs.mkdirSync(tempVault, { recursive: true });
        const stray = path.join(tempDir, 'unbound');
        fs.mkdirSync(stray, { recursive: true });
        let capturedErr = '';
        const origErr = console.error;
        console.error = (...args) => {
            capturedErr += args.join(' ') + '\n';
        };
        try {
            const code = await runCli(['wiki', '--cwd', stray, '--vaultRoot', tempVault, '--regenerate']);
            assert.notEqual(code, 0);
            assert.match(capturedErr, /projectId|--project/i);
            const projectsDir = path.join(tempVault, 'projects');
            if (fs.existsSync(projectsDir)) {
                for (const id of fs.readdirSync(projectsDir)) {
                    assert.ok(!fs.existsSync(path.join(projectsDir, id, 'WIKI.md')));
                }
            }
        }
        finally {
            console.error = origErr;
            closeIndex(tempVault);
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });
    it('cli wiki in remote mode exits non-zero without writing vault files', async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-cli-wiki-remote-'));
        const tempVault = path.join(tempDir, 'vault');
        fs.mkdirSync(path.join(tempVault, 'projects', 'remote-proj'), { recursive: true });
        fs.writeFileSync(path.join(tempVault, 'config.json'), JSON.stringify({
            version: '0.18.0',
            defaultRemote: 'origin',
            mode: 'remote',
            ttl: { scratchDays: 7, reviewDays: 14 },
            bootstrap: { maxBytes: 8192, maxTraps: 10 }
        }), 'utf8');
        let capturedErr = '';
        const origErr = console.error;
        console.error = (...args) => {
            capturedErr += args.join(' ') + '\n';
        };
        try {
            const code = await runCli([
                'wiki',
                '--project',
                'remote-proj',
                '--regenerate',
                '--vaultRoot',
                tempVault
            ]);
            assert.notEqual(code, 0);
            assert.match(capturedErr, /remote mode/i);
            assert.ok(!fs.existsSync(path.join(tempVault, 'projects', 'remote-proj', 'WIKI.md')));
        }
        finally {
            console.error = origErr;
            closeIndex(tempVault);
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });
});
describe('retrieval-lens-resume CLI extras (AC17-AC20)', () => {
    it('AC17: TOOL_NAMES length is 11 and does not include resume', () => {
        assert.equal(TOOL_NAMES.length, 11);
        assert.ok(!TOOL_NAMES.includes('resume'));
    });
    it('AC18: memo resume query invokes bootstrap with continuation true', async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-resume-cli-'));
        const tempVault = path.join(tempDir, 'vault');
        const tempRepo = path.join(tempDir, 'product');
        fs.mkdirSync(tempRepo, { recursive: true });
        fs.mkdirSync(path.join(tempRepo, '.git'), { recursive: true });
        let out = '';
        const orig = console.log;
        console.log = (...a) => { out += a.join(' ') + '\n'; };
        try {
            const code = await runCli([
                'resume',
                'bugfix',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--json'
            ]);
            assert.equal(code, 0);
            const parsed = JSON.parse(out.trim());
            assert.equal(parsed.truncated, false);
            assert.equal(parsed.sessionResume, undefined);
        }
        finally {
            console.log = orig;
            closeIndex(tempVault);
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });
    it('AC19: continuation defaults false; resume alias; continuation wins when both set', async () => {
        const { executeTool } = await import('./tools.js');
        const tempVault = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-resume-tools-'));
        const tempProject = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-resume-proj-'));
        process.env.SPEC_MEMO_ROOT = tempVault;
        try {
            const defaultRes = await executeTool('bootstrap', { cwd: tempProject });
            assert.equal(defaultRes.isError, undefined);
            assert.equal(defaultRes.data.sessionResume, undefined);
            const aliasRes = await executeTool('bootstrap', { cwd: tempProject, resume: true });
            assert.equal(aliasRes.isError, undefined);
            const winsRes = await executeTool('bootstrap', {
                cwd: tempProject,
                continuation: false,
                resume: true
            });
            assert.equal(winsRes.isError, undefined);
            assert.equal(winsRes.data.sessionResume, undefined);
        }
        finally {
            delete process.env.SPEC_MEMO_ROOT;
            closeIndex(tempVault);
            fs.rmSync(tempVault, { recursive: true, force: true });
            fs.rmSync(tempProject, { recursive: true, force: true });
        }
    });
    it('NS4: continuation string yes returns INVALID_ARGUMENTS and does not compile brief', async () => {
        const { executeTool } = await import('./tools.js');
        const tempVault = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-resume-invalid-'));
        const tempProject = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-resume-invalid-proj-'));
        process.env.SPEC_MEMO_ROOT = tempVault;
        try {
            const res = await executeTool('bootstrap', { cwd: tempProject, continuation: 'yes' });
            assert.equal(res.isError, true);
            if (res.isError)
                assert.equal(res.code, 'INVALID_ARGUMENTS');
        }
        finally {
            delete process.env.SPEC_MEMO_ROOT;
            closeIndex(tempVault);
            fs.rmSync(tempVault, { recursive: true, force: true });
            fs.rmSync(tempProject, { recursive: true, force: true });
        }
    });
});
describe('CLI init and vault rename/merge (AC6-AC10, AC20, AC28, NS1)', () => {
    it('AC6-AC7: init writes .spec-memo.json with inferred id from basename', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-init-'));
        const proj = path.join(tmp, 'MyProj');
        fs.mkdirSync(proj, { recursive: true });
        const vault = path.join(tmp, 'vault');
        fs.mkdirSync(vault, { recursive: true });
        let out = '';
        const orig = console.log;
        console.log = (...a) => { out += a.join(' ') + '\n'; };
        try {
            const code = await runCli(['init', '--cwd', proj, '--vaultRoot', vault]);
            assert.equal(code, 0);
            const cfgPath = path.join(proj, '.spec-memo.json');
            assert.ok(fs.existsSync(cfgPath));
            const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
            assert.ok(parsed.projectId);
            assert.equal(parsed.projectId, 'myproj');
            assert.ok(out.includes('Created'));
        }
        finally {
            console.log = orig;
            closeIndex(vault);
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
    it('AC8: init --project-id validates filesystem safety', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-init-id-'));
        const proj = path.join(tmp, 'proj');
        fs.mkdirSync(proj, { recursive: true });
        const vault = path.join(tmp, 'vault');
        fs.mkdirSync(vault, { recursive: true });
        let err = '';
        const origErr = console.error;
        console.error = (...a) => { err += a.join(' ') + '\n'; };
        try {
            const bad = await runCli(['init', '--cwd', proj, '--vaultRoot', vault, '--project-id', 'BAD ID!']);
            assert.notEqual(bad, 0);
            assert.match(err, /Invalid project id/i);
            const ok = await runCli(['init', '--cwd', proj, '--vaultRoot', vault, '--project-id', 'custom-id']);
            assert.equal(ok, 0);
            assert.equal(JSON.parse(fs.readFileSync(path.join(proj, '.spec-memo.json'), 'utf8')).projectId, 'custom-id');
        }
        finally {
            console.error = origErr;
            closeIndex(vault);
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
    it('NS1: init refuses overwrite without --force', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-init-ns1-'));
        const proj = path.join(tmp, 'proj');
        fs.mkdirSync(proj, { recursive: true });
        const vault = path.join(tmp, 'vault');
        fs.mkdirSync(vault, { recursive: true });
        fs.writeFileSync(path.join(proj, '.spec-memo.json'), JSON.stringify({ projectId: 'orig' }), 'utf8');
        let err = '';
        const origErr = console.error;
        console.error = (...a) => { err += a.join(' ') + '\n'; };
        try {
            const code = await runCli(['init', '--cwd', proj, '--vaultRoot', vault]);
            assert.notEqual(code, 0);
            assert.match(err, /already exists/i);
            assert.equal(JSON.parse(fs.readFileSync(path.join(proj, '.spec-memo.json'), 'utf8')).projectId, 'orig');
            const forced = await runCli(['init', '--cwd', proj, '--vaultRoot', vault, '--force', '--project-id', 'next']);
            assert.equal(forced, 0);
            assert.equal(JSON.parse(fs.readFileSync(path.join(proj, '.spec-memo.json'), 'utf8')).projectId, 'next');
        }
        finally {
            console.error = origErr;
            closeIndex(vault);
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
    it('AC10: init --json returns ok/path/projectId', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-init-json-'));
        const proj = path.join(tmp, 'proj');
        fs.mkdirSync(proj, { recursive: true });
        const vault = path.join(tmp, 'vault');
        fs.mkdirSync(vault, { recursive: true });
        let out = '';
        const orig = console.log;
        console.log = (...a) => { out += a.join(' ') + '\n'; };
        try {
            const code = await runCli(['init', '--cwd', proj, '--vaultRoot', vault, '--json']);
            assert.equal(code, 0);
            const parsed = JSON.parse(out.trim());
            assert.equal(parsed.ok, true);
            assert.ok(parsed.path);
            assert.ok(parsed.projectId);
        }
        finally {
            console.log = orig;
            closeIndex(vault);
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
    it('init refuses inside vault directory', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-init-vault-'));
        const vault = path.join(tmp, 'vault');
        fs.mkdirSync(path.join(vault, 'projects'), { recursive: true });
        fs.writeFileSync(path.join(vault, 'config.json'), JSON.stringify({ version: '1.0' }), 'utf8');
        let err = '';
        const origErr = console.error;
        console.error = (...a) => { err += a.join(' ') + '\n'; };
        try {
            const code = await runCli(['init', '--cwd', vault, '--vaultRoot', vault]);
            assert.notEqual(code, 0);
            assert.match(err, /inside the vault/i);
        }
        finally {
            console.error = origErr;
            closeIndex(vault);
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
    it('AC20: vault rename executes and exits 0', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-rename-'));
        const vault = path.join(tmp, 'vault');
        fs.mkdirSync(path.join(vault, 'projects', 'old-proj'), { recursive: true });
        fs.writeFileSync(path.join(vault, 'projects', 'old-proj', 'project.json'), JSON.stringify({ projectId: 'old-proj' }), 'utf8');
        let out = '';
        const orig = console.log;
        console.log = (...a) => { out += a.join(' ') + '\n'; };
        try {
            const code = await runCli(['vault', 'rename', '--from', 'old-proj', '--to', 'new-proj', '--vaultRoot', vault]);
            assert.equal(code, 0);
            assert.ok(out.includes('Renamed'));
            assert.ok(fs.existsSync(path.join(vault, 'projects', 'new-proj')));
        }
        finally {
            console.log = orig;
            closeIndex(vault);
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
    it('AC28: vault merge supports --no-dedup and --delete-sources flags', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-merge-flags-'));
        const vault = path.join(tmp, 'vault');
        const { ensureVaultStructure } = await import('./vault.js');
        ensureVaultStructure(vault);
        const { upsertRecord } = await import('./store.js');
        await upsertRecord({ vaultRoot: vault, projectId: 'm-src', kind: 'trap', slug: 't1', frontmatter: { title: 'T1', severity: 'low' }, body: 'merge flags body unique qzxw' });
        const { persistVaultBackup } = await import('./backup.js');
        const bk = await persistVaultBackup({ vaultRoot: vault });
        let out = '';
        const orig = console.log;
        console.log = (...a) => { out += a.join(' ') + '\n'; };
        try {
            const code = await runCli(['vault', 'merge', '--source', 'm-src', '--target', 'm-tgt', '--copy-records', '--no-dedup', '--delete-sources', '--confirm', '--backup-id', bk.filename, '--manifest-reviewed', '--vaultRoot', vault]);
            assert.equal(code, 0);
            assert.ok(out.includes('deduplicated='));
            assert.ok(!fs.existsSync(path.join(vault, 'projects', 'm-src')));
        }
        finally {
            console.log = orig;
            closeIndex(vault);
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
});
describe('CLI start, stop, restart, and service shortcuts (spec 0065)', () => {
    it('AC1, AC2, AC8: start --help exits 0 with usage and services', async () => {
        let out = '';
        const origLog = console.log;
        console.log = (...a) => { out += a.join(' ') + '\n'; };
        try {
            const code = await runCli(['start', '--help']);
            assert.equal(code, 0);
            assert.match(out, /Usage: memo start/);
            assert.match(out, /monitor/);
            assert.match(out, /canvas/);
            assert.match(out, /server/);
            assert.match(out, /mcp/);
        }
        finally {
            console.log = origLog;
        }
    });
    it('AC8: start without target exits 1 with usage', async () => {
        let out = '';
        const origLog = console.log;
        console.log = (...a) => { out += a.join(' ') + '\n'; };
        try {
            const code = await runCli(['start']);
            assert.equal(code, 1);
            assert.match(out, /Usage: memo start/);
        }
        finally {
            console.log = origLog;
        }
    });
    it('AC8: start unknown exits 1 with error and code', async () => {
        let err = '';
        const origErr = console.error;
        console.error = (...a) => { err += a.join(' ') + '\n'; };
        try {
            const code = await runCli(['start', 'bogus']);
            assert.equal(code, 1);
            assert.match(err, /Unknown service 'bogus'/);
        }
        finally {
            console.error = origErr;
        }
        let jsonOut = '';
        const origLog = console.log;
        console.log = (...a) => { jsonOut += a.join(' ') + '\n'; };
        try {
            const code = await runCli(['start', 'bogus', '--json']);
            assert.equal(code, 1);
            const parsed = JSON.parse(jsonOut.trim());
            assert.equal(parsed.isError, true);
            assert.equal(parsed.code, 'UNKNOWN_SERVICE');
        }
        finally {
            console.log = origLog;
        }
    });
    it('AC6: restart --help exits 0, restart without args exits 1', async () => {
        let out = '';
        const origLog = console.log;
        console.log = (...a) => { out += a.join(' ') + '\n'; };
        try {
            const code = await runCli(['restart', '--help']);
            assert.equal(code, 0);
            assert.match(out, /Usage: memo restart/);
            const codeNoArgs = await runCli(['restart']);
            assert.equal(codeNoArgs, 1);
        }
        finally {
            console.log = origLog;
        }
    });
    it('AC7: stop --help exits 0, stop unknown exits 1', async () => {
        let out = '';
        const origLog = console.log;
        console.log = (...a) => { out += a.join(' ') + '\n'; };
        try {
            const code = await runCli(['stop', '--help']);
            assert.equal(code, 0);
            assert.match(out, /Usage: memo stop/);
        }
        finally {
            console.log = origLog;
        }
        let err = '';
        const origErr = console.error;
        console.error = (...a) => { err += a.join(' ') + '\n'; };
        try {
            const code = await runCli(['stop', 'bogus']);
            assert.equal(code, 1);
            assert.match(err, /Unknown stop service 'bogus'/);
        }
        finally {
            console.error = origErr;
        }
    });
    it('AC7: stop server/monitor/canvas --dry-run --json emits report', async () => {
        let out = '';
        const origLog = console.log;
        console.log = (...a) => { out += a.join(' ') + '\n'; };
        try {
            const codeServer = await runCli(['stop', 'server', '--dry-run', '--json']);
            assert.equal(codeServer, 0);
            const parsedServer = JSON.parse(out.trim());
            assert.equal(parsedServer.ok, true);
            out = '';
            const codeMonitor = await runCli(['stop', 'monitor', '--dry-run', '--json']);
            assert.equal(codeMonitor, 0);
            const parsedMonitor = JSON.parse(out.trim());
            assert.equal(parsedMonitor.ok, true);
            out = '';
            const codeCanvas = await runCli(['stop', 'canvas', '--dry-run', '--json']);
            assert.equal(codeCanvas, 0);
            const parsedCanvas = JSON.parse(out.trim());
            assert.equal(parsedCanvas.ok, true);
            out = '';
            const codeScope = await runCli(['stop', '--scope', 'monitor', '--dry-run', '--json']);
            assert.equal(codeScope, 0);
            const parsedScope = JSON.parse(out.trim());
            assert.equal(parsedScope.ok, true);
        }
        finally {
            console.log = origLog;
        }
    });
    it('AC5: shortcuts monitor/server/mcp with --help exit 0', async () => {
        assert.equal(await runCli(['monitor', '--help']), 0);
        assert.equal(await runCli(['server', '--help']), 0);
        assert.equal(await runCli(['mcp', '--help']), 0);
    });
    it('AC9, AC10: idempotent detection when service is already running on port', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-cli-idempotent-'));
        const vault = path.join(tmp, 'vault');
        fs.mkdirSync(vault, { recursive: true });
        const { ensureVaultStructure } = await import('./vault.js');
        ensureVaultStructure(vault);
        // Start a mock HTTP server to simulate an already-running service
        const mockPort = await allocateLoopbackPort();
        const mockServer = http.createServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, status: 'mock' }));
        });
        await new Promise((resolve) => mockServer.listen(mockPort, '127.0.0.1', () => resolve()));
        // Start a foreign mock server returning 404 to verify it is NOT treated as already-running
        const foreignPort = await allocateLoopbackPort();
        const foreignServer = http.createServer((req, res) => {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('Not Found');
        });
        await new Promise((resolve) => foreignServer.listen(foreignPort, '127.0.0.1', () => resolve()));
        let out = '';
        const origLog = console.log;
        console.log = (...a) => { out += a.join(' ') + '\n'; };
        try {
            // Test monitor idempotent start
            const codeMonitor = await runCli(['start', 'monitor', '--port', String(mockPort), '--vaultRoot', vault, '--json']);
            assert.equal(codeMonitor, 0);
            const parsedMonitor = JSON.parse(out.trim());
            assert.equal(parsedMonitor.status, 'already-running');
            assert.equal(parsedMonitor.service, 'status-monitor');
            assert.equal(parsedMonitor.port, mockPort);
            // Foreign 404 server must NOT be treated as already-running (fails bind with error)
            out = '';
            const codeForeign = await runCli(['start', 'monitor', '--port', String(foreignPort), '--vaultRoot', vault, '--json']);
            assert.equal(codeForeign, 1);
            const parsedForeign = JSON.parse(out.trim());
            assert.equal(parsedForeign.isError, true);
            assert.equal(parsedForeign.code, 'STATUS_SERVER_ERROR');
            // Test canvas idempotent start
            out = '';
            const codeCanvas = await runCli(['start', 'canvas', '--port', String(mockPort), '--vaultRoot', vault, '--json']);
            assert.equal(codeCanvas, 0);
            const parsedCanvas = JSON.parse(out.trim());
            assert.equal(parsedCanvas.status, 'already-running');
            assert.equal(parsedCanvas.service, 'canvas');
            // Test server idempotent start
            out = '';
            const codeServer = await runCli(['start', 'server', '--port', String(mockPort), '--vaultRoot', vault, '--json']);
            assert.equal(codeServer, 0);
            const parsedServer = JSON.parse(out.trim());
            assert.equal(parsedServer.status, 'already-running');
            assert.equal(parsedServer.service, 'mcp-sse');
        }
        finally {
            console.log = origLog;
            await new Promise((resolve) => mockServer.close(() => resolve()));
            await new Promise((resolve) => foreignServer.close(() => resolve()));
            closeIndex(vault);
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
    describe('parseServicePort & port validation (PR #74 review)', () => {
        it('parseServicePort parses valid port integers and falls back when undefined', () => {
            assert.equal(parseServicePort(3124), 3124);
            assert.equal(parseServicePort('3124'), 3124);
            assert.equal(parseServicePort('  8080  '), 8080);
            assert.equal(parseServicePort(undefined, 3123), 3123);
            assert.equal(parseServicePort(null, 3123), 3123);
        });
        it('parseServicePort throws on non-numeric, booleans, or out-of-range ports', () => {
            assert.throws(() => parseServicePort('abc', undefined, 'port'), /Invalid --port value: abc/);
            assert.throws(() => parseServicePort(true, undefined, 'port'), /Invalid --port value: true/);
            assert.throws(() => parseServicePort('0', undefined, 'port'), /Invalid --port value: 0/);
            assert.throws(() => parseServicePort('65536', undefined, 'port'), /Invalid --port value: 65536/);
            assert.throws(() => parseServicePort('-1', undefined, 'status-port'), /Invalid --status-port value: -1/);
            assert.throws(() => parseServicePort('12.34', undefined, 'port'), /Invalid --port value: 12.34/);
        });
        it('memo start rejects invalid --port with exit code 1', async () => {
            let err = '';
            const origErr = console.error;
            console.error = (...a) => { err += a.join(' ') + '\n'; };
            try {
                const code = await runCli(['start', 'monitor', '--port', 'abc']);
                assert.equal(code, 1);
                assert.match(err, /Invalid --port value: abc/);
            }
            finally {
                console.error = origErr;
            }
            let jsonOut = '';
            const origLog = console.log;
            console.log = (...a) => { jsonOut += a.join(' ') + '\n'; };
            try {
                const code = await runCli(['start', 'canvas', '--port', '99999', '--json']);
                assert.equal(code, 1);
                const parsed = JSON.parse(jsonOut.trim());
                assert.equal(parsed.isError, true);
                assert.equal(parsed.code, 'CANVAS_ERROR');
                assert.match(parsed.error, /Invalid --port value: 99999/);
            }
            finally {
                console.log = origLog;
            }
        });
        it('memo start server rejects invalid --status-port with exit code 1', async () => {
            let jsonOut = '';
            const origLog = console.log;
            console.log = (...a) => { jsonOut += a.join(' ') + '\n'; };
            try {
                const code = await runCli(['start', 'server', '--status-port', 'not-a-port', '--json']);
                assert.equal(code, 1);
                const parsed = JSON.parse(jsonOut.trim());
                assert.equal(parsed.isError, true);
                assert.equal(parsed.code, 'SSE_ERROR');
                assert.match(parsed.error, /Invalid --status-port value: not-a-port/);
            }
            finally {
                console.log = origLog;
            }
        });
        it('memo restart rejects invalid --port with exit code 1', async () => {
            let err = '';
            const origErr = console.error;
            console.error = (...a) => { err += a.join(' ') + '\n'; };
            try {
                const code = await runCli(['restart', 'monitor', '--port', '-5']);
                assert.equal(code, 1);
                assert.match(err, /Invalid --port value: -5/);
            }
            finally {
                console.error = origErr;
            }
        });
        it('memo stop rejects invalid --port with exit code 1', async () => {
            let err = '';
            const origErr = console.error;
            console.error = (...a) => { err += a.join(' ') + '\n'; };
            try {
                const code = await runCli(['stop', '--port', 'invalid']);
                assert.equal(code, 1);
                assert.match(err, /Invalid --port value: invalid/);
            }
            finally {
                console.error = origErr;
            }
        });
    });
    describe('background daemon lifecycle (memo start, restart, stop non-blocking terminal)', () => {
        it('start monitor starts background daemon, probes 200, and stop monitor halts it', async () => {
            const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-cli-daemon-'));
            const vault = path.join(tmp, 'vault');
            fs.mkdirSync(vault, { recursive: true });
            const { ensureVaultStructure } = await import('./vault.js');
            ensureVaultStructure(vault);
            const testPort = await allocateLoopbackPort();
            let out = '';
            const origLog = console.log;
            console.log = (...a) => { out += a.join(' ') + '\n'; };
            try {
                // 1. Start daemon on testPort
                const codeStart = await runCli(['start', 'monitor', '--port', String(testPort), '--vaultRoot', vault, '--json']);
                assert.equal(codeStart, 0);
                const parsedStart = JSON.parse(out.trim());
                assert.equal(parsedStart.status, 'running');
                assert.equal(parsedStart.service, 'status-monitor');
                assert.equal(parsedStart.port, testPort);
                // Verify reachable (200 or 401 when token active)
                const probe = await probeHttpService(`http://127.0.0.1:${testPort}/api/status`, 1000);
                assert.ok(probe.statusCode === 200 || probe.statusCode === 401);
                // 2. Start again when running is idempotent and reports already-running
                out = '';
                const codeIdempotent = await runCli(['start', 'monitor', '--port', String(testPort), '--vaultRoot', vault, '--json']);
                assert.equal(codeIdempotent, 0);
                const parsedIdempotent = JSON.parse(out.trim());
                assert.equal(parsedIdempotent.status, 'already-running');
                // 3. Stop daemon
                out = '';
                const codeStop = await runCli(['stop', 'monitor', '--port', String(testPort), '--vaultRoot', vault, '--json']);
                assert.equal(codeStop, 0);
                const parsedStop = JSON.parse(out.trim());
                assert.equal(parsedStop.ok, true);
                // Verify stopped
                const probeAfter = await probeHttpService(`http://127.0.0.1:${testPort}/api/status`, 500);
                assert.equal(probeAfter.running, false);
            }
            finally {
                console.log = origLog;
                await runCli(['stop', 'monitor', '--port', String(testPort), '--vaultRoot', vault, '--force']);
                closeIndex(vault);
                fs.rmSync(tmp, { recursive: true, force: true });
            }
        });
        it('restart monitor stops existing daemon and starts a fresh one', async () => {
            const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-cli-restart-'));
            const vault = path.join(tmp, 'vault');
            fs.mkdirSync(vault, { recursive: true });
            const { ensureVaultStructure } = await import('./vault.js');
            ensureVaultStructure(vault);
            const testPort = await allocateLoopbackPort();
            let out = '';
            const origLog = console.log;
            console.log = (...a) => { out += a.join(' ') + '\n'; };
            try {
                // Start initial daemon
                const codeStart = await runCli(['start', 'monitor', '--port', String(testPort), '--vaultRoot', vault, '--json']);
                assert.equal(codeStart, 0);
                // Restart daemon
                out = '';
                const codeRestart = await runCli(['restart', 'monitor', '--port', String(testPort), '--vaultRoot', vault, '--json']);
                assert.equal(codeRestart, 0);
                const parsedRestart = JSON.parse(out.trim());
                assert.equal(parsedRestart.status, 'running');
                assert.equal(parsedRestart.service, 'status-monitor');
                // Verify still reachable
                const probe = await probeHttpService(`http://127.0.0.1:${testPort}/api/status`, 1000);
                assert.ok(probe.statusCode === 200 || probe.statusCode === 401);
            }
            finally {
                console.log = origLog;
                await runCli(['stop', 'monitor', '--port', String(testPort), '--vaultRoot', vault, '--force']);
                closeIndex(vault);
                fs.rmSync(tmp, { recursive: true, force: true });
            }
        });
        it('external start, restart, and stop commands exit after reporting status', async () => {
            const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-cli-external-lifecycle-'));
            const vault = path.join(tmp, 'vault');
            fs.mkdirSync(vault, { recursive: true });
            const { ensureVaultStructure } = await import('./vault.js');
            ensureVaultStructure(vault);
            const testPort = await allocateLoopbackPort();
            const commonArgs = ['monitor', '--port', String(testPort), '--vaultRoot', vault, '--json'];
            try {
                const started = await runExternalCli(['start', ...commonArgs], { SPEC_MEMO_ROOT: vault });
                assert.equal(started.code, 0, started.stderr);
                assert.equal(JSON.parse(started.stdout.trim()).status, 'running');
                const restarted = await runExternalCli(['restart', ...commonArgs], { SPEC_MEMO_ROOT: vault });
                assert.equal(restarted.code, 0, restarted.stderr);
                assert.equal(JSON.parse(restarted.stdout.trim()).status, 'running');
                const stopped = await runExternalCli(['stop', 'monitor', '--port', String(testPort), '--vaultRoot', vault, '--json'], { SPEC_MEMO_ROOT: vault });
                assert.equal(stopped.code, 0, stopped.stderr);
                assert.equal(JSON.parse(stopped.stdout.trim()).ok, true);
            }
            finally {
                await runCli(['stop', 'monitor', '--port', String(testPort), '--vaultRoot', vault, '--force']);
                closeIndex(vault);
                fs.rmSync(tmp, { recursive: true, force: true });
            }
        });
        it('supports -f and --foreground flag in start help and argument parsing', async () => {
            let out = '';
            const origLog = console.log;
            console.log = (...a) => { out += a.join(' ') + '\n'; };
            try {
                const code = await runCli(['start', '--help']);
                assert.equal(code, 0);
                assert.match(out, /-f, --foreground/);
            }
            finally {
                console.log = origLog;
            }
        });
        it('background readiness probe tolerates slow authenticated /api/status responses', async () => {
            const server = http.createServer((_req, res) => {
                setTimeout(() => {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end('{"status":"ok"}');
                }, 400);
            });
            await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
            const port = server.address().port;
            try {
                const url = `http://127.0.0.1:${port}/api/status`;
                const tolerant = await probeHttpService(url, BACKGROUND_DAEMON_PROBE_TIMEOUT_MS, 'token');
                assert.equal(tolerant.statusCode, 200);
                const tooShort = await probeHttpService(url, 150, 'token');
                assert.notEqual(tooShort.statusCode, 200);
            }
            finally {
                await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
            }
        });
    });
});
describe('CLI resolve/reactivate and inactive search (spec 00100)', { concurrency: false }, () => {
    async function withCliVault(fn) {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-cli-ac56-'));
        const tempVault = path.join(tempDir, 'vault');
        const tempRepo = path.join(tempDir, 'repo');
        fs.mkdirSync(tempVault, { recursive: true });
        fs.mkdirSync(path.join(tempRepo, '.git'), { recursive: true });
        try {
            await fn({ tempVault, tempRepo });
        }
        finally {
            closeIndex(tempVault);
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    }
    async function captureRunCli(args) {
        let logs = '';
        let errors = '';
        const origLog = console.log;
        const origErr = console.error;
        console.log = (...parts) => {
            logs += parts.join(' ') + '\n';
        };
        console.error = (...parts) => {
            errors += parts.join(' ') + '\n';
        };
        try {
            const code = await runCli(args);
            return { code, logs, errors };
        }
        finally {
            console.log = origLog;
            console.error = origErr;
        }
    }
    async function seedCliAc5Fixture(tempRepo, tempVault) {
        const { upsertRecord } = await import('./store.js');
        const fixture = [
            { slug: 'cli-ac5-active', id: 'trap-cli-ac5-active', status: 'active', updated: '2026-12-01T00:00:00.000Z' },
            { slug: 'cli-ac5-resolved', id: 'trap-cli-ac5-resolved', status: 'resolved', updated: '2026-12-02T00:00:00.000Z' },
            { slug: 'cli-ac5-archived', id: 'trap-cli-ac5-archived', status: 'archived', updated: '2026-12-03T00:00:00.000Z' }
        ];
        for (const item of fixture) {
            await upsertRecord({
                cwd: tempRepo,
                vaultRoot: tempVault,
                kind: 'trap',
                slug: item.slug,
                allowDuplicate: true,
                frontmatter: {
                    id: item.id,
                    title: `CLI AC5 ${item.status}`,
                    status: item.status,
                    tags: ['cli-ac5-token'],
                    updated: item.updated
                },
                body: `cli-ac5-token ${item.status} body`
            });
        }
    }
    it('AC5: memo search --include-inactive returns resolved and archived records', async () => {
        await withCliVault(async ({ tempVault, tempRepo }) => {
            await seedCliAc5Fixture(tempRepo, tempVault);
            const defaultRun = await captureRunCli([
                'search',
                'cli-ac5-token',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--json'
            ]);
            assert.equal(defaultRun.code, 0, defaultRun.errors);
            const defaultParsed = JSON.parse(defaultRun.logs.trim());
            assert.deepEqual(defaultParsed.hits.map((h) => h.id), ['trap-cli-ac5-active']);
            const includeRun = await captureRunCli([
                'search',
                'cli-ac5-token',
                '--include-inactive',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--json'
            ]);
            assert.equal(includeRun.code, 0, includeRun.errors);
            const includeParsed = JSON.parse(includeRun.logs.trim());
            assert.deepEqual(includeParsed.hits.map((h) => h.id).sort(), ['trap-cli-ac5-active', 'trap-cli-ac5-archived', 'trap-cli-ac5-resolved']);
            const statusById = new Map(includeParsed.hits.map((h) => [h.id, h.status]));
            assert.equal(statusById.get('trap-cli-ac5-resolved'), 'resolved');
            assert.equal(statusById.get('trap-cli-ac5-archived'), 'archived');
        });
    });
    it('AC5 negative: memo search explicit --status filters return resolved and archived records without --include-inactive', async () => {
        await withCliVault(async ({ tempVault, tempRepo }) => {
            await seedCliAc5Fixture(tempRepo, tempVault);
            const resolvedRun = await captureRunCli([
                'search',
                'cli-ac5-token',
                '--status',
                'resolved',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--json'
            ]);
            assert.equal(resolvedRun.code, 0, resolvedRun.errors);
            const resolvedParsed = JSON.parse(resolvedRun.logs.trim());
            assert.deepEqual(resolvedParsed.hits.map((h) => h.id), ['trap-cli-ac5-resolved']);
            const archivedRun = await captureRunCli([
                'search',
                'cli-ac5-token',
                '--status',
                'archived',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--json'
            ]);
            assert.equal(archivedRun.code, 0, archivedRun.errors);
            const archivedParsed = JSON.parse(archivedRun.logs.trim());
            assert.deepEqual(archivedParsed.hits.map((h) => h.id), ['trap-cli-ac5-archived']);
        });
    });
    it('AC13 (spec 00100): memo get of a resolved record keeps hit accounting and --include-inactive search manufactures no hits', async () => {
        await withCliVault(async ({ tempVault, tempRepo }) => {
            const { upsertRecord, resolveRecord, getRecord } = await import('./store.js');
            const trap = await upsertRecord({
                cwd: tempRepo,
                vaultRoot: tempVault,
                kind: 'trap',
                slug: 'cli-ac13-resolved-hit',
                frontmatter: {
                    id: 'trap-cli-ac13-resolved-hit',
                    title: 'CLI AC13 resolved hit accounting',
                    pathPatterns: ['src/cli/**'],
                    tags: ['cli-ac13-token']
                },
                body: 'cli-ac13-token resolved hit accounting body.'
            });
            await resolveRecord({
                cwd: tempRepo,
                vaultRoot: tempVault,
                id: trap.id,
                reason: 'fixed via CLI',
                commit: 'abc1234'
            });
            const searchRun = await captureRunCli([
                'search',
                'cli-ac13-token',
                '--include-inactive',
                '--json',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault
            ]);
            assert.equal(searchRun.code, 0, searchRun.errors);
            const searchParsed = JSON.parse(searchRun.logs.trim());
            const hit = searchParsed.hits.find((h) => h.id === trap.id);
            assert.ok(hit, 'include-inactive search must return the resolved record');
            assert.equal(hit.status, 'resolved');
            assert.equal(hit.hits, 0);
            assert.equal(hit.lastHit, null);
            const afterSearch = await getRecord({ cwd: tempRepo, vaultRoot: tempVault, id: trap.id });
            assert.ok(afterSearch);
            assert.equal(afterSearch.frontmatter.hits, undefined);
            assert.equal(afterSearch.frontmatter.lastHit, undefined);
            const getRun = await captureRunCli([
                'get',
                trap.id,
                '--json',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault
            ]);
            assert.equal(getRun.code, 0, getRun.errors);
            const getParsed = JSON.parse(getRun.logs.trim());
            assert.equal(getParsed.frontmatter.status, 'resolved');
            assert.equal(getParsed.frontmatter.hits, 1);
            assert.match(String(getParsed.frontmatter.lastHit), /^\d{4}-\d{2}-\d{2}T/);
            assert.equal(getParsed.frontmatter.resolutionReason, 'fixed via CLI');
            const afterGet = await getRecord({ cwd: tempRepo, vaultRoot: tempVault, id: trap.id });
            assert.ok(afterGet);
            assert.equal(afterGet.frontmatter.hits, 1);
            const searchAgain = await captureRunCli([
                'search',
                'cli-ac13-token',
                '--include-inactive',
                '--json',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault
            ]);
            assert.equal(searchAgain.code, 0, searchAgain.errors);
            const searchAgainParsed = JSON.parse(searchAgain.logs.trim());
            const hitAgain = searchAgainParsed.hits.find((h) => h.id === trap.id);
            assert.ok(hitAgain);
            assert.equal(hitAgain.hits, 1);
            const finalRecord = await getRecord({ cwd: tempRepo, vaultRoot: tempVault, id: trap.id });
            assert.ok(finalRecord);
            assert.equal(finalRecord.frontmatter.hits, 1);
        });
    });
    it('AC6: memo reactivate returns a resolved record to active and clears active resolution fields while retaining history', async () => {
        await withCliVault(async ({ tempVault, tempRepo }) => {
            const { upsertRecord, resolveRecord, getRecord } = await import('./store.js');
            const trap = await upsertRecord({
                cwd: tempRepo,
                vaultRoot: tempVault,
                kind: 'trap',
                slug: 'cli-ac6-reactivate',
                frontmatter: {
                    id: 'trap-cli-ac6-reactivate',
                    title: 'CLI AC6 reactivate',
                    pathPatterns: ['src/**/*.ts']
                },
                body: 'CLI reactivate body.'
            });
            await resolveRecord({
                cwd: tempRepo,
                vaultRoot: tempVault,
                id: trap.id,
                reason: 'fixed by CLI consumer',
                pr: 'https://github.com/jpolvora/spec-memo/pull/102',
                commit: 'feedface'
            });
            const firstRun = await captureRunCli([
                'reactivate',
                trap.id,
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--json'
            ]);
            assert.equal(firstRun.code, 0, firstRun.errors);
            const firstParsed = JSON.parse(firstRun.logs.trim());
            assert.equal(firstParsed.id, trap.id);
            assert.equal(firstParsed.status, 'active');
            let rec = await getRecord({ cwd: tempRepo, vaultRoot: tempVault, id: trap.id });
            assert.ok(rec);
            assert.equal(rec.frontmatter.status, 'active');
            assert.equal(rec.frontmatter.resolvedAt, undefined);
            assert.equal(rec.frontmatter.resolutionReason, undefined);
            assert.equal(rec.frontmatter.resolutionPr, undefined);
            assert.equal(rec.frontmatter.resolutionHistory?.length, 1);
            assert.equal(rec.frontmatter.resolutionHistory?.[0].resolutionReason, 'fixed by CLI consumer');
            assert.equal(rec.frontmatter.resolutionHistory?.[0].resolutionPr, 'https://github.com/jpolvora/spec-memo/pull/102');
            assert.equal(typeof rec.frontmatter.resolutionHistory?.[0].reactivatedAt, 'string');
            await resolveRecord({
                cwd: tempRepo,
                vaultRoot: tempVault,
                id: trap.id,
                reason: 'second fix by CLI consumer',
                pr: 'https://github.com/jpolvora/spec-memo/pull/103',
                commit: 'cafebabe'
            });
            const secondRun = await captureRunCli([
                'reactivate',
                '--id',
                trap.id,
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--json'
            ]);
            assert.equal(secondRun.code, 0, secondRun.errors);
            const secondParsed = JSON.parse(secondRun.logs.trim());
            assert.equal(secondParsed.id, trap.id);
            assert.equal(secondParsed.status, 'active');
            rec = await getRecord({ cwd: tempRepo, vaultRoot: tempVault, id: trap.id });
            assert.ok(rec);
            assert.equal(rec.frontmatter.status, 'active');
            assert.equal(rec.frontmatter.resolvedAt, undefined);
            assert.equal(rec.frontmatter.resolutionReason, undefined);
            assert.equal(rec.frontmatter.resolutionPr, undefined);
            assert.deepEqual(rec.frontmatter.resolutionHistory?.map((entry) => entry.resolutionReason), ['fixed by CLI consumer', 'second fix by CLI consumer']);
        });
    });
    it('AC8: memo resolve twice succeeds as a no-op with a clear already-resolved message', async () => {
        await withCliVault(async ({ tempVault, tempRepo }) => {
            const { upsertRecord, getRecord } = await import('./store.js');
            const trap = await upsertRecord({
                cwd: tempRepo,
                vaultRoot: tempVault,
                kind: 'trap',
                slug: 'cli-ac8-resolve-twice',
                frontmatter: {
                    id: 'trap-cli-ac8-resolve-twice',
                    title: 'CLI AC8 resolve twice',
                    pathPatterns: ['src/**/*.ts']
                },
                body: 'CLI AC8 resolve twice body.'
            });
            const firstRun = await captureRunCli([
                'resolve',
                trap.id,
                '--reason',
                'fixed via CLI',
                '--pr',
                'https://github.com/jpolvora/spec-memo/pull/301',
                '--commit',
                'cafebabe',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--json'
            ]);
            assert.equal(firstRun.code, 0, firstRun.errors);
            const firstParsed = JSON.parse(firstRun.logs.trim());
            assert.equal(firstParsed.id, trap.id);
            assert.equal(firstParsed.status, 'resolved');
            assert.notEqual(firstParsed.alreadyResolved, true);
            const recAfterFirst = await getRecord({ cwd: tempRepo, vaultRoot: tempVault, id: trap.id });
            assert.ok(recAfterFirst);
            assert.equal(recAfterFirst.frontmatter.status, 'resolved');
            assert.equal(recAfterFirst.frontmatter.resolutionReason, 'fixed via CLI');
            assert.equal(recAfterFirst.frontmatter.resolutionPr, 'https://github.com/jpolvora/spec-memo/pull/301');
            assert.equal(recAfterFirst.frontmatter.verifiedAtSha, 'cafebabe');
            const snapshot = fs.readFileSync(trap.path, 'utf8');
            const secondRun = await captureRunCli([
                'resolve',
                '--id',
                trap.id,
                '--reason',
                'second attempt',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--json'
            ]);
            assert.equal(secondRun.code, 0, secondRun.errors);
            const secondParsed = JSON.parse(secondRun.logs.trim());
            assert.equal(secondParsed.id, trap.id);
            assert.equal(secondParsed.status, 'resolved');
            assert.equal(secondParsed.alreadyResolved, true);
            assert.match(String(secondParsed.message || ''), /already resolved/i);
            assert.ok(String(secondParsed.message || '').includes(trap.id));
            assert.equal(fs.readFileSync(trap.path, 'utf8'), snapshot, 'double resolve must not rewrite the resolved record');
            const thirdRun = await captureRunCli([
                'resolve',
                trap.id,
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault
            ]);
            assert.equal(thirdRun.code, 0, thirdRun.errors);
            assert.match(thirdRun.logs, /already resolved/i);
            assert.ok(thirdRun.logs.includes(trap.id));
            assert.equal(fs.readFileSync(trap.path, 'utf8'), snapshot);
        });
    });
    it('AC8: memo reactivate twice succeeds as a no-op with a clear already-active message', async () => {
        await withCliVault(async ({ tempVault, tempRepo }) => {
            const { upsertRecord, resolveRecord, getRecord } = await import('./store.js');
            const trap = await upsertRecord({
                cwd: tempRepo,
                vaultRoot: tempVault,
                kind: 'trap',
                slug: 'cli-ac8-reactivate-twice',
                frontmatter: {
                    id: 'trap-cli-ac8-reactivate-twice',
                    title: 'CLI AC8 reactivate twice',
                    pathPatterns: ['src/**/*.ts']
                },
                body: 'CLI AC8 reactivate twice body.'
            });
            await resolveRecord({
                cwd: tempRepo,
                vaultRoot: tempVault,
                id: trap.id,
                reason: 'fixed via CLI reactivate',
                pr: 'https://github.com/jpolvora/spec-memo/pull/302',
                commit: 'deadbeef'
            });
            const firstRun = await captureRunCli([
                'reactivate',
                trap.id,
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--json'
            ]);
            assert.equal(firstRun.code, 0, firstRun.errors);
            const firstParsed = JSON.parse(firstRun.logs.trim());
            assert.equal(firstParsed.id, trap.id);
            assert.equal(firstParsed.status, 'active');
            assert.notEqual(firstParsed.alreadyActive, true);
            const snapshot = fs.readFileSync(trap.path, 'utf8');
            const secondRun = await captureRunCli([
                'reactivate',
                '--kind',
                'trap',
                '--slug',
                'cli-ac8-reactivate-twice',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--json'
            ]);
            assert.equal(secondRun.code, 0, secondRun.errors);
            const secondParsed = JSON.parse(secondRun.logs.trim());
            assert.equal(secondParsed.id, trap.id);
            assert.equal(secondParsed.status, 'active');
            assert.equal(secondParsed.alreadyActive, true);
            assert.match(String(secondParsed.message || ''), /already active/i);
            assert.ok(String(secondParsed.message || '').includes(trap.id));
            assert.equal(fs.readFileSync(trap.path, 'utf8'), snapshot, 'double reactivate must not rewrite the active record');
            const thirdRun = await captureRunCli([
                'reactivate',
                trap.id,
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault
            ]);
            assert.equal(thirdRun.code, 0, thirdRun.errors);
            assert.match(thirdRun.logs, /already active/i);
            assert.ok(thirdRun.logs.includes(trap.id));
            assert.equal(fs.readFileSync(trap.path, 'utf8'), snapshot);
            const rec = await getRecord({ cwd: tempRepo, vaultRoot: tempVault, id: trap.id });
            assert.ok(rec);
            assert.equal(rec.frontmatter.status, 'active');
            assert.equal(rec.frontmatter.resolvedAt, undefined);
            assert.equal(rec.frontmatter.resolutionHistory?.length, 1);
        });
    });
    it('AC8: memo resolve and memo reactivate non-existent id error like forget and write nothing', async () => {
        await withCliVault(async ({ tempVault, tempRepo }) => {
            const { upsertRecord } = await import('./store.js');
            const existing = await upsertRecord({
                cwd: tempRepo,
                vaultRoot: tempVault,
                kind: 'trap',
                slug: 'cli-ac8-existing',
                frontmatter: {
                    id: 'trap-cli-ac8-existing',
                    title: 'CLI AC8 existing seed',
                    pathPatterns: ['src/**/*.ts']
                },
                body: 'CLI AC8 existing seed body.'
            });
            const beforeFiles = fs.readdirSync(path.dirname(existing.path)).sort();
            const beforeContent = fs.readFileSync(existing.path, 'utf8');
            const missingId = 'trap-cli-ac8-ghost';
            const forgetRun = await captureRunCli([
                'forget',
                missingId,
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--json'
            ]);
            assert.equal(forgetRun.code, 1, 'forget on a missing id must exit 1');
            const forgetParsed = JSON.parse(forgetRun.logs.trim());
            assert.equal(forgetParsed.isError, true);
            assert.equal(forgetParsed.error, `Record not found: ${missingId}`);
            const resolveRun = await captureRunCli([
                'resolve',
                missingId,
                '--reason',
                'nope',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--json'
            ]);
            assert.equal(resolveRun.code, 1, 'resolve on a missing id must exit 1');
            assert.ok(resolveRun.logs.trim().startsWith('{'), `resolve --json must emit JSON error output, got: ${resolveRun.logs.trim()} ${resolveRun.errors.trim()}`);
            const resolveParsed = JSON.parse(resolveRun.logs.trim());
            assert.equal(resolveParsed.isError, true);
            assert.equal(resolveParsed.error, forgetParsed.error);
            const reactivateRun = await captureRunCli([
                'reactivate',
                missingId,
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault,
                '--json'
            ]);
            assert.equal(reactivateRun.code, 1, 'reactivate on a missing id must exit 1');
            assert.ok(reactivateRun.logs.trim().startsWith('{'));
            const reactivateParsed = JSON.parse(reactivateRun.logs.trim());
            assert.equal(reactivateParsed.isError, true);
            assert.equal(reactivateParsed.error, forgetParsed.error);
            assert.deepEqual(fs.readdirSync(path.dirname(existing.path)).sort(), beforeFiles);
            assert.equal(fs.readFileSync(existing.path, 'utf8'), beforeContent);
            const tombstonesDir = path.join(tempVault, '.sync', 'tombstones');
            if (fs.existsSync(tombstonesDir)) {
                for (const file of fs.readdirSync(tombstonesDir)) {
                    assert.equal(fs.readFileSync(path.join(tombstonesDir, file), 'utf8').includes(missingId), false, `no tombstone may be written for missing ${missingId}`);
                }
            }
        });
    });
    it('AC9: status monitor and canvas accept resolved records and expose resolved status', async () => {
        await withCliVault(async ({ tempVault, tempRepo }) => {
            const { upsertRecord, getRecord } = await import('./store.js');
            const { createActivityBus } = await import('./activity.js');
            const { startStatusServer } = await import('./status.js');
            const { generateProjectGraph, startCanvasServer } = await import('./canvas.js');
            const trap = await upsertRecord({
                cwd: tempRepo,
                vaultRoot: tempVault,
                kind: 'trap',
                slug: 'cli-ac9-resolved-consumer',
                allowDuplicate: true,
                frontmatter: {
                    id: 'trap-cli-ac9-resolved',
                    title: 'CLI AC9 resolved consumer record',
                    status: 'resolved',
                    resolvedAt: '2026-12-01T00:00:00.000Z',
                    resolutionReason: 'fixed in consumer',
                    resolutionPr: 'https://github.com/jpolvora/spec-memo/pull/103',
                    verifiedAtSha: 'feedface',
                    tags: ['cli-ac9-resolved-token']
                },
                body: 'cli-ac9-resolved-token body'
            });
            const stored = await getRecord({ cwd: tempRepo, vaultRoot: tempVault, id: trap.id });
            assert.ok(stored);
            const projectId = String(stored.frontmatter.project);
            const graph = generateProjectGraph(tempVault, projectId);
            const graphNode = graph.nodes.find((n) => n.id === trap.id);
            assert.ok(graphNode, 'canvas graph must include resolved records');
            assert.equal(graphNode.status, 'resolved');
            const savedTokens = {
                auth: process.env.SPEC_MEMO_AUTH_TOKEN,
                sse: process.env.SPEC_MEMO_SSE_TOKEN,
                status: process.env.SPEC_MEMO_STATUS_TOKEN
            };
            delete process.env.SPEC_MEMO_AUTH_TOKEN;
            delete process.env.SPEC_MEMO_SSE_TOKEN;
            delete process.env.SPEC_MEMO_STATUS_TOKEN;
            try {
                const canvasServer = await startCanvasServer({
                    vaultRoot: tempVault,
                    port: 0,
                    host: '127.0.0.1'
                });
                try {
                    const canvasRes = await fetch(`${canvasServer.url}/api/project/${encodeURIComponent(projectId)}/graph`);
                    assert.equal(canvasRes.status, 200);
                    const canvasGraph = (await canvasRes.json());
                    const httpNode = canvasGraph.nodes.find((n) => n.id === trap.id);
                    assert.ok(httpNode, 'canvas HTTP graph must include resolved records');
                    assert.equal(httpNode.status, 'resolved');
                }
                finally {
                    await canvasServer.close();
                }
                const bus = createActivityBus({ capacity: 50 });
                const statusServer = await startStatusServer({
                    vaultRoot: tempVault,
                    port: 0,
                    host: '127.0.0.1',
                    activityBus: bus
                });
                try {
                    const recordsRes = await fetch(`${statusServer.url}/api/records?project=${encodeURIComponent(projectId)}`);
                    assert.equal(recordsRes.status, 200);
                    const payload = (await recordsRes.json());
                    const item = payload.records.find((r) => r.id === trap.id);
                    assert.ok(item, 'status monitor records API must include resolved records');
                    assert.equal(item.status, 'resolved');
                }
                finally {
                    bus.close();
                    await statusServer.close();
                }
            }
            finally {
                if (savedTokens.auth !== undefined)
                    process.env.SPEC_MEMO_AUTH_TOKEN = savedTokens.auth;
                if (savedTokens.sse !== undefined)
                    process.env.SPEC_MEMO_SSE_TOKEN = savedTokens.sse;
                if (savedTokens.status !== undefined)
                    process.env.SPEC_MEMO_STATUS_TOKEN = savedTokens.status;
            }
        });
    });
    it('AC11: general and subcommand help document memo resolve and memo reactivate lifecycle options', async () => {
        const general = await captureRunCli(['--help']);
        assert.equal(general.code, 0, general.errors);
        assert.match(general.logs, /\bresolve\b/, 'general help must list resolve');
        assert.match(general.logs, /\breactivate\b/, 'general help must list reactivate');
        const resolveHelp = await captureRunCli(['resolve', '--help']);
        assert.equal(resolveHelp.code, 0, resolveHelp.errors);
        assert.ok(resolveHelp.logs.includes('Usage: memo resolve'));
        assert.ok(resolveHelp.logs.includes('--reason'));
        assert.ok(resolveHelp.logs.includes('--pr'));
        assert.ok(resolveHelp.logs.includes('--commit'));
        const reactivateHelp = await captureRunCli(['reactivate', '--help']);
        assert.equal(reactivateHelp.code, 0, reactivateHelp.errors);
        assert.ok(reactivateHelp.logs.includes('Usage: memo reactivate'));
        assert.match(reactivateHelp.logs, /resolutionHistory/);
    });
    it('AC11: memo search --help documents the --include-inactive CLI flag', async () => {
        const searchHelp = await captureRunCli(['search', '--help']);
        assert.equal(searchHelp.code, 0, searchHelp.errors);
        assert.ok(searchHelp.logs.includes('--include-inactive'), `search help must document --include-inactive, got:\n${searchHelp.logs}`);
        assert.match(searchHelp.logs, /inactive/i);
        assert.match(searchHelp.logs, /resolved/i);
    });
    it('AC12: memo gc --dry-run names resolved records as retained history in text and JSON output', async () => {
        await withCliVault(async ({ tempVault, tempRepo }) => {
            const { upsertRecord, resolveRecord } = await import('./store.js');
            const past = new Date(Date.now() - 10 * 86400 * 1000).toISOString();
            const trap = await upsertRecord({
                cwd: tempRepo,
                vaultRoot: tempVault,
                kind: 'trap',
                slug: 'cli-ac12-resolved-retained',
                frontmatter: {
                    id: 'trap-cli-ac12-resolved-retained',
                    title: 'CLI AC12 resolved retained trap',
                    pathPatterns: ['src/**/*.ts'],
                    expires_at: past,
                    created: past,
                    updated: past
                },
                body: 'Resolved trap must stay outside GC archive and purge.'
            });
            await resolveRecord({
                cwd: tempRepo,
                vaultRoot: tempVault,
                id: trap.id,
                reason: 'issue fixed in consumer repo'
            });
            const before = fs.readFileSync(trap.path, 'utf8');
            const jsonRun = await captureRunCli([
                'gc',
                '--dry-run',
                '--json',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault
            ]);
            assert.equal(jsonRun.code, 0, jsonRun.errors);
            const parsed = JSON.parse(jsonRun.logs.trim());
            assert.equal(parsed.dryRun, true);
            assert.equal(parsed.resolvedRetainedCount, 1);
            assert.ok(Array.isArray(parsed.details?.resolvedRetainedIds), 'gc result details must name resolved retained ids');
            assert.ok(parsed.details.resolvedRetainedIds.includes(trap.id));
            const textRun = await captureRunCli([
                'gc',
                '--dry-run',
                '--cwd',
                tempRepo,
                '--vaultRoot',
                tempVault
            ]);
            assert.equal(textRun.code, 0, textRun.errors);
            assert.match(textRun.logs, /resolved/i, 'gc dry-run text must mention resolved treatment');
            assert.match(textRun.logs, /retain/i, 'gc dry-run text must say resolved records are retained');
            assert.ok(textRun.logs.includes(trap.id), `gc dry-run text must name the resolved retained record ${trap.id}`);
            assert.equal(fs.readFileSync(trap.path, 'utf8'), before, 'gc dry-run must not modify the resolved record');
        });
    });
});
//# sourceMappingURL=cli.test.js.map