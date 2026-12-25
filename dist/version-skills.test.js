import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from './mcp.js';
import { TOOL_NAMES } from './types.js';
import { executeTool, TOOL_DEFINITIONS } from './tools.js';
import { checkVersion, clearPackageVersionCache, getPackageVersion, isSemverNewer } from './version.js';
import { installSkills, listRelativeFiles, resolveSkillInstallTargets } from './skills-install.js';
import { getPackageRoot } from './version.js';
import { runCli } from './cli.js';
import { getVaultRoot } from './vault.js';
import { resolveErrorLogPath } from './error-logger.js';
describe('check_version and install_skills', () => {
    it('registers 11 MCP tools including check_version and install_skills', async () => {
        assert.equal(TOOL_NAMES.length, 11);
        assert.ok(TOOL_NAMES.includes('check_version'));
        assert.ok(TOOL_NAMES.includes('install_skills'));
        assert.ok(TOOL_NAMES.includes('prompt'));
        const server = createMcpServer();
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: 'test-client', version: '1.0.0' });
        await server.connect(serverTransport);
        await client.connect(clientTransport);
        const toolsResult = await client.listTools();
        assert.equal(toolsResult.tools.length, 11);
        const names = toolsResult.tools.map((t) => t.name);
        assert.ok(names.includes('check_version'));
        assert.ok(names.includes('install_skills'));
        assert.ok(names.includes('prompt'));
        await client.close();
        await server.close();
    });
    it('publishes permission fields as required install_skills MCP inputs', () => {
        assert.deepEqual(TOOL_DEFINITIONS.install_skills.inputSchema.required, [
            'scope',
            'hosts',
            'conflictPolicy',
            'confirm'
        ]);
    });
    it('check_version returns payload and soft-fails when latest lookup is offline', async () => {
        const current = getPackageVersion();
        const offline = await checkVersion({
            fetchLatest: async () => null
        });
        assert.equal(offline.current, current);
        assert.equal(offline.latest, null);
        assert.equal(offline.updateAvailable, 'unknown');
        assert.equal(offline.source, 'offline');
        const viaTool = await executeTool('check_version', {});
        assert.equal(viaTool.isError, undefined);
        const data = viaTool.data;
        assert.equal(data.current, current);
        assert.ok(data.source === 'npm' || data.source === 'offline');
        assert.ok(data.updateAvailable === true ||
            data.updateAvailable === false ||
            data.updateAvailable === 'unknown');
    });
    it('check_version sets updateAvailable from semver when latest is known', async () => {
        assert.equal(isSemverNewer('0.3.0', '0.2.0'), true);
        assert.equal(isSemverNewer('0.2.0', '0.2.0'), false);
        assert.equal(isSemverNewer('0.1.9', '0.2.0'), false);
        const current = getPackageVersion();
        const newer = await checkVersion({
            fetchLatest: async () => '99.0.0'
        });
        assert.equal(newer.current, current);
        assert.equal(newer.latest, '99.0.0');
        assert.equal(newer.updateAvailable, true);
        assert.equal(newer.source, 'npm');
        const same = await checkVersion({
            fetchLatest: async () => current
        });
        assert.equal(same.updateAvailable, false);
    });
    it('install_skills copies ws-memo into a temp product root', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-skills-'));
        const productRoot = path.join(tmp, 'consumer');
        fs.mkdirSync(productRoot, { recursive: true });
        // minimal git remote so identity binds
        const gitDir = path.join(productRoot, '.git');
        fs.mkdirSync(gitDir, { recursive: true });
        fs.writeFileSync(path.join(gitDir, 'config'), '[remote "origin"]\n\turl = https://github.com/example/consumer.git\n');
        fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
        try {
            const result = await installSkills({
                productRoot,
                packageRoot: getPackageRoot()
            });
            assert.equal(result.installed.length, 2);
            assert.equal(result.installed[0].skill, 'ws-memo');
            assert.equal(result.installed[1].skill, 'ws-session-tracking');
            assert.equal(result.installed[0].identical, false);
            const dest = path.join(productRoot, result.installed[0].destination);
            assert.ok(fs.existsSync(path.join(dest, 'SKILL.md')));
            assert.ok(listRelativeFiles(dest).length >= 2);
            // idempotent identical reinstall
            const again = await installSkills({
                productRoot,
                packageRoot: getPackageRoot()
            });
            assert.equal(again.installed[0].identical, true);
            assert.equal(again.installed[0].bytesWritten, 0);
            assert.equal(again.installed[1].identical, true);
        }
        finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
    it('install_skills refuses overwrite without force and allows force', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-skills-force-'));
        const productRoot = path.join(tmp, 'consumer');
        fs.mkdirSync(productRoot, { recursive: true });
        const gitDir = path.join(productRoot, '.git');
        fs.mkdirSync(gitDir, { recursive: true });
        fs.writeFileSync(path.join(gitDir, 'config'), '[remote "origin"]\n\turl = https://github.com/example/consumer2.git\n');
        fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
        const destSkill = path.join(productRoot, '.agents', 'skills', 'ws-memo');
        fs.mkdirSync(destSkill, { recursive: true });
        fs.writeFileSync(path.join(destSkill, 'SKILL.md'), '# diverged consumer edit\n');
        try {
            await assert.rejects(() => installSkills({
                productRoot,
                packageRoot: getPackageRoot()
            }), /force/i);
            assert.equal(fs.readFileSync(path.join(destSkill, 'SKILL.md'), 'utf8'), '# diverged consumer edit\n');
            const forced = await installSkills({
                productRoot,
                force: true,
                packageRoot: getPackageRoot()
            });
            assert.equal(forced.installed[0].identical, false);
            const body = fs.readFileSync(path.join(destSkill, 'SKILL.md'), 'utf8');
            assert.ok(body.includes('ws-memo'));
            assert.notEqual(body, '# diverged consumer edit\n');
        }
        finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
    it('install_skills refuses vault root as product destination', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-skills-vault-'));
        const vaultRoot = path.join(tmp, 'vault');
        fs.mkdirSync(path.join(vaultRoot, 'projects'), { recursive: true });
        fs.writeFileSync(path.join(vaultRoot, 'config.json'), JSON.stringify({ version: '0.2.0', projects: {} }));
        try {
            await assert.rejects(() => installSkills({
                productRoot: vaultRoot,
                vaultRoot,
                packageRoot: getPackageRoot()
            }), /vault/i);
        }
        finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
    it('install_skills --global refuses destinations that overlap the vault', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-skills-global-vault-'));
        const home = path.join(tmp, 'home');
        const vaultRoot = path.join(home, '.agents', 'skills', 'ws-memo');
        fs.mkdirSync(path.join(vaultRoot, 'projects'), { recursive: true });
        fs.writeFileSync(path.join(vaultRoot, 'config.json'), JSON.stringify({ version: '0.11.0', projects: {} }));
        try {
            await assert.rejects(() => installSkills({
                global: true,
                homeDir: home,
                vaultRoot,
                packageRoot: getPackageRoot(),
                force: true
            }), /vault/i);
            assert.ok(fs.existsSync(path.join(vaultRoot, 'config.json')));
        }
        finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
    it('install_skills --global refuses when the vault sits inside destDir', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-skills-global-nested-vault-'));
        const home = path.join(tmp, 'home');
        const destDir = path.join(home, '.agents', 'skills', 'ws-memo');
        const vaultRoot = path.join(destDir, 'nested-vault');
        fs.mkdirSync(path.join(vaultRoot, 'projects'), { recursive: true });
        fs.writeFileSync(path.join(vaultRoot, 'config.json'), JSON.stringify({ version: '0.11.0', projects: {} }));
        try {
            await assert.rejects(() => installSkills({
                global: true,
                homeDir: home,
                vaultRoot,
                packageRoot: getPackageRoot(),
                force: true
            }), /overlap the vault/i);
            assert.ok(fs.existsSync(path.join(vaultRoot, 'config.json')));
        }
        finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
    it('install_skills copies ws-session-tracking into a temp product root', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-skills-st-'));
        const productRoot = path.join(tmp, 'consumer');
        fs.mkdirSync(productRoot, { recursive: true });
        const gitDir = path.join(productRoot, '.git');
        fs.mkdirSync(gitDir, { recursive: true });
        fs.writeFileSync(path.join(gitDir, 'config'), '[remote "origin"]\n\turl = https://github.com/example/consumer.git\n');
        fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
        try {
            const result = await installSkills({
                productRoot,
                skills: ['ws-session-tracking'],
                packageRoot: getPackageRoot()
            });
            assert.equal(result.installed.length, 1);
            assert.equal(result.installed[0].skill, 'ws-session-tracking');
            const dest = path.join(productRoot, result.installed[0].destination);
            assert.ok(fs.existsSync(path.join(dest, 'SKILL.md')));
        }
        finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
    it('install_skills fails closed on unknown skill ids', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-skills-unknown-'));
        const productRoot = path.join(tmp, 'consumer');
        fs.mkdirSync(productRoot, { recursive: true });
        try {
            await assert.rejects(() => installSkills({
                productRoot,
                skills: ['not-a-real-skill'],
                packageRoot: getPackageRoot()
            }), /Unknown skill/);
        }
        finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
    it('install_skills --global installs to agents and antigravity when present', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-skills-global-'));
        const home = path.join(tmp, 'home');
        const agentsSkills = path.join(home, '.agents', 'skills');
        const geminiConfig = path.join(home, '.gemini', 'config');
        const antiSkills = path.join(geminiConfig, 'skills');
        fs.mkdirSync(geminiConfig, { recursive: true });
        try {
            const result = await installSkills({
                global: true,
                homeDir: home,
                packageRoot: getPackageRoot(),
                force: true
            });
            assert.equal(result.mode, 'global');
            assert.equal(result.installed.length, 4);
            assert.ok(result.installed.every((r) => r.target === 'agents' || r.target === 'antigravity'));
            assert.ok(fs.existsSync(path.join(agentsSkills, 'ws-memo', 'SKILL.md')));
            assert.ok(fs.existsSync(path.join(agentsSkills, 'ws-session-tracking', 'SKILL.md')));
            assert.ok(fs.existsSync(path.join(antiSkills, 'ws-memo', 'SKILL.md')));
            assert.ok(fs.existsSync(path.join(antiSkills, 'ws-session-tracking', 'SKILL.md')));
            assert.equal(result.skippedTargets, undefined);
        }
        finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
    it('install_skills --global skips antigravity when config missing', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-skills-global-skip-'));
        const home = path.join(tmp, 'home');
        fs.mkdirSync(home, { recursive: true });
        try {
            const result = await installSkills({
                global: true,
                homeDir: home,
                packageRoot: getPackageRoot(),
                force: true
            });
            assert.equal(result.mode, 'global');
            assert.equal(result.installed.length, 2);
            assert.ok(result.installed.every((r) => r.target === 'agents'));
            assert.ok(result.skippedTargets?.some((s) => s.kind === 'antigravity'));
            assert.ok(fs.existsSync(path.join(home, '.agents', 'skills', 'ws-memo', 'SKILL.md')));
            assert.equal(fs.existsSync(path.join(home, '.gemini')), false);
        }
        finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
    it('explicit global host selection does not infer Antigravity skills per AC15', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-skills-global-host-'));
        const home = path.join(tmp, 'home');
        fs.mkdirSync(path.join(home, '.gemini', 'config'), { recursive: true });
        try {
            const result = await installSkills({
                scope: 'global',
                hosts: ['cursor'],
                conflictPolicy: 'force',
                confirm: true,
                homeDir: home,
                packageRoot: getPackageRoot(),
                vaultRoot: path.join(tmp, 'vault')
            });
            assert.equal(result.installed.length, 2);
            assert.ok(result.installed.every((row) => row.target === 'agents'));
            assert.equal(fs.existsSync(path.join(home, '.gemini', 'config', 'skills', 'ws-memo')), false);
            assert.equal(fs.existsSync(path.join(home, '.agents', 'skills', 'ws-memo', 'SKILL.md')), true);
        }
        finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
    it('local host selection includes only selected host-specific skill roots', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-skills-local-host-'));
        const productRoot = path.join(tmp, 'consumer');
        fs.mkdirSync(productRoot, { recursive: true });
        try {
            const result = await installSkills({
                scope: 'local',
                hosts: ['codex'],
                conflictPolicy: 'force',
                confirm: true,
                productRoot,
                packageRoot: getPackageRoot(),
                vaultRoot: path.join(tmp, 'vault')
            });
            assert.equal(result.installed.length, 4);
            assert.equal(fs.existsSync(path.join(productRoot, '.agents', 'skills', 'ws-memo', 'SKILL.md')), true);
            assert.equal(fs.existsSync(path.join(productRoot, '.codex', 'skills', 'ws-memo', 'SKILL.md')), true);
            assert.equal(fs.existsSync(path.join(productRoot, '.claude', 'skills', 'ws-memo')), false);
            const targets = resolveSkillInstallTargets({
                scope: 'local',
                productRoot,
                hosts: ['codex']
            });
            assert.ok(targets.some((target) => target.root.endsWith(path.join('.codex', 'skills'))));
        }
        finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
    it('MCP install_skills requires confirm, scope, hosts, and conflict policy per AC20/AC21', async () => {
        const isolatedVault = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-test-vault-'));
        try {
            const response = await executeTool('install_skills', {
                productRoot: path.join(os.tmpdir(), 'spec-memo-no-write'),
                confirm: false,
                scope: 'local',
                hosts: ['cursor'],
                conflictPolicy: 'skip',
                vaultRoot: isolatedVault
            });
            assert.equal(response.isError, true);
            assert.match(response.error, /confirm/i);
        }
        finally {
            fs.rmSync(isolatedVault, { recursive: true, force: true });
        }
    });
    it('MCP install_skills rejects whitespace-only hosts without falling back to defaults', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-skills-empty-host-'));
        const isolatedVault = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-test-vault-'));
        const productRoot = path.join(tmp, 'consumer');
        fs.mkdirSync(productRoot, { recursive: true });
        try {
            const response = await executeTool('install_skills', {
                productRoot,
                confirm: true,
                scope: 'local',
                hosts: [' '],
                conflictPolicy: 'skip',
                vaultRoot: isolatedVault
            });
            assert.equal(response.isError, true);
            assert.match(response.error, /at least one non-empty host/i);
            assert.equal(fs.existsSync(path.join(productRoot, '.agents')), false);
        }
        finally {
            fs.rmSync(tmp, { recursive: true, force: true });
            fs.rmSync(isolatedVault, { recursive: true, force: true });
        }
    });
    it('install_skills expected-fail fixtures never append to the operator vault (issue #67)', async () => {
        const operatorLogPath = resolveErrorLogPath(undefined);
        let beforeSize = -1;
        let beforeMtime = 0;
        try {
            const st = fs.statSync(operatorLogPath);
            beforeSize = st.size;
            beforeMtime = st.mtimeMs;
        }
        catch {
            beforeSize = -1;
        }
        const isolatedVault = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-test-vault-'));
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-skills-isolation-'));
        try {
            const first = await executeTool('install_skills', {
                productRoot: path.join(os.tmpdir(), 'spec-memo-no-write'),
                confirm: false,
                scope: 'local',
                hosts: ['cursor'],
                conflictPolicy: 'skip',
                vaultRoot: isolatedVault
            });
            assert.equal(first.isError, true);
            const productRoot = path.join(tmp, 'consumer');
            fs.mkdirSync(productRoot, { recursive: true });
            const second = await executeTool('install_skills', {
                productRoot,
                confirm: true,
                scope: 'local',
                hosts: [' '],
                conflictPolicy: 'skip',
                vaultRoot: isolatedVault
            });
            assert.equal(second.isError, true);
            // Isolated vault received the WARN rows.
            const isolatedLog = resolveErrorLogPath(isolatedVault);
            assert.ok(fs.existsSync(isolatedLog), 'isolated vault should capture fixture diagnostics');
            // Operator vault unchanged.
            if (beforeSize === -1) {
                assert.ok(!fs.existsSync(operatorLogPath) || fs.statSync(operatorLogPath).size === 0);
            }
            else {
                const after = fs.statSync(operatorLogPath);
                assert.equal(after.size, beforeSize);
                assert.equal(after.mtimeMs, beforeMtime);
            }
            void getVaultRoot;
        }
        finally {
            fs.rmSync(tmp, { recursive: true, force: true });
            fs.rmSync(isolatedVault, { recursive: true, force: true });
        }
    });
    it('packaged skill versions match package.json version', () => {
        const version = getPackageVersion();
        const root = getPackageRoot();
        for (const skill of ['ws-memo', 'ws-session-tracking']) {
            const text = fs.readFileSync(path.join(root, 'skills', skill, 'SKILL.md'), 'utf8');
            const m = text.match(/^version:\s*(.+)$/m);
            assert.ok(m, `${skill} missing version frontmatter`);
            assert.equal(m[1].trim(), version, `${skill} version must match package.json`);
        }
    });
    it('CLI check-version --json and install-skills --json work', async () => {
        let captured = '';
        const origLog = console.log;
        console.log = (...args) => {
            captured += args.join(' ') + '\n';
        };
        try {
            const code = await runCli(['check-version', '--json']);
            assert.equal(code, 0);
            const parsed = JSON.parse(captured.trim());
            assert.ok(parsed.current);
            assert.ok('latest' in parsed);
            assert.ok('updateAvailable' in parsed);
            assert.ok(parsed.source === 'npm' || parsed.source === 'offline');
        }
        finally {
            console.log = origLog;
        }
    });
    it('getPackageVersion caches on success and degrades gracefully on missing or malformed package.json', () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-version-'));
        try {
            clearPackageVersionCache();
            // 1. Missing package.json returns 'unknown' without throwing
            const nonExistent = path.join(tmp, 'missing');
            assert.equal(getPackageVersion(nonExistent), 'unknown');
            // 2. Malformed package.json returns 'unknown' without throwing
            const malformedDir = path.join(tmp, 'malformed');
            fs.mkdirSync(malformedDir, { recursive: true });
            fs.writeFileSync(path.join(malformedDir, 'package.json'), '{ not valid json');
            assert.equal(getPackageVersion(malformedDir), 'unknown');
            // 3. package.json missing version field returns 'unknown' without throwing
            const noVersionDir = path.join(tmp, 'no-version');
            fs.mkdirSync(noVersionDir, { recursive: true });
            fs.writeFileSync(path.join(noVersionDir, 'package.json'), JSON.stringify({ name: 'test' }));
            assert.equal(getPackageVersion(noVersionDir), 'unknown');
            // 4. Valid package.json is read and cached
            const validDir = path.join(tmp, 'valid');
            fs.mkdirSync(validDir, { recursive: true });
            const pkgFile = path.join(validDir, 'package.json');
            fs.writeFileSync(pkgFile, JSON.stringify({ version: '1.2.3' }));
            assert.equal(getPackageVersion(validDir), '1.2.3');
            // 5. Subsequent call returns cached version even if file is removed (e.g. during npm swap)
            fs.rmSync(pkgFile);
            assert.equal(getPackageVersion(validDir), '1.2.3');
            // 6. Reload option falls back to cached version if file still missing
            assert.equal(getPackageVersion(validDir, { reload: true }), '1.2.3');
            // 7. Clear cache drops cached version; now missing returns 'unknown'
            clearPackageVersionCache();
            assert.equal(getPackageVersion(validDir), 'unknown');
            // 8. Restoring file allows re-reading and caching new version
            fs.writeFileSync(pkgFile, JSON.stringify({ version: '1.2.4' }));
            assert.equal(getPackageVersion(validDir), '1.2.4');
            // 9. In-place upgrade on disk is picked up immediately by long-running process
            fs.writeFileSync(pkgFile, JSON.stringify({ version: '1.2.5' }));
            assert.equal(getPackageVersion(validDir), '1.2.5');
            // 10. Transient file removal falls back to the newly upgraded version
            fs.rmSync(pkgFile);
            assert.equal(getPackageVersion(validDir), '1.2.5');
        }
        finally {
            clearPackageVersionCache();
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
});
describe('AC11 documentation and packaged skill routing (spec 00100)', () => {
    const root = getPackageRoot();
    function assertDocumentedCommand(text, doc, command) {
        const documented = new RegExp(`memo\\s+${command}\\b`).test(text) ||
            text.includes('`' + command + '`') ||
            new RegExp(`\\|\\s*${command}\\s*\\|`).test(text);
        assert.ok(documented, `${doc} must document the ${command} command (memo ${command} or \`${command}\`)`);
    }
    function assertWsMemoLifecycleGuidance(text, label) {
        assert.ok(text.includes('memo resolve'), `${label} must document memo resolve`);
        assert.ok(text.includes('memo reactivate'), `${label} must document memo reactivate`);
        assert.ok(text.includes('--include-inactive'), `${label} must document --include-inactive`);
        const promptStart = text.indexOf('### 11. `prompt`');
        assert.ok(promptStart >= 0, `${label} must keep the prompt tool section`);
        const nextHeading = text.indexOf('\n## ', promptStart + 10);
        const promptSection = text.slice(promptStart, nextHeading > -1 ? nextHeading : undefined);
        assert.match(promptSection, /\bresolve\b/, `${label} prompt action inventory must list resolve`);
        assert.match(promptSection, /\breactivate\b/, `${label} prompt action inventory must list reactivate`);
        const forgetStart = text.indexOf('### 6. `forget`');
        assert.ok(forgetStart >= 0, `${label} must keep the forget section`);
        const forgetEnd = text.indexOf('### 7. `gc`', forgetStart);
        assert.ok(forgetEnd > forgetStart, `${label} must keep the gc section after forget`);
        const forgetSection = text.slice(forgetStart, forgetEnd);
        assert.match(forgetSection, /\bresolve\b/i, `${label} forget section must direct fixed issues to resolve instead of forget or purge`);
        assert.match(text, /(fixed[\s\S]{0,500}resolve|resolve[\s\S]{0,500}fixed)/i, `${label} must trigger or route fixed trap/issue records to resolve`);
    }
    function assertSessionSkillLifecycleInventory(text, label) {
        assert.match(text, /\bresolve\b/, `${label} prompt action inventory must include resolve`);
        assert.match(text, /\breactivate\b/, `${label} prompt action inventory must include reactivate`);
    }
    it('README.md and FEATURES.md document resolve, reactivate, and --include-inactive', () => {
        for (const doc of ['README.md', 'FEATURES.md']) {
            const text = fs.readFileSync(path.join(root, doc), 'utf8');
            assertDocumentedCommand(text, doc, 'resolve');
            assertDocumentedCommand(text, doc, 'reactivate');
            assert.ok(text.includes('--include-inactive'), `${doc} must document the --include-inactive search flag`);
        }
    });
    it('source packaged ws-memo and ws-session-tracking skills carry the resolution lifecycle guidance', () => {
        const wsMemo = fs.readFileSync(path.join(root, 'skills', 'ws-memo', 'SKILL.md'), 'utf8');
        const wsSession = fs.readFileSync(path.join(root, 'skills', 'ws-session-tracking', 'SKILL.md'), 'utf8');
        assertWsMemoLifecycleGuidance(wsMemo, 'skills/ws-memo/SKILL.md');
        assertSessionSkillLifecycleInventory(wsSession, 'skills/ws-session-tracking/SKILL.md');
    });
    it('memo install-skills routes the documented lifecycle to both consumer skills', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-skills-ac11-'));
        const productRoot = path.join(tmp, 'consumer');
        fs.mkdirSync(productRoot, { recursive: true });
        const gitDir = path.join(productRoot, '.git');
        fs.mkdirSync(gitDir, { recursive: true });
        fs.writeFileSync(path.join(gitDir, 'config'), '[remote "origin"]\n\turl = https://github.com/example/consumer-ac11.git\n');
        fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
        try {
            const result = await installSkills({
                productRoot,
                force: true,
                packageRoot: root
            });
            assert.equal(result.installed.length, 2);
            assert.equal(result.installed[0].skill, 'ws-memo');
            assert.equal(result.installed[1].skill, 'ws-session-tracking');
            const wsMemoPath = path.join(productRoot, '.agents', 'skills', 'ws-memo', 'SKILL.md');
            const wsSessionPath = path.join(productRoot, '.agents', 'skills', 'ws-session-tracking', 'SKILL.md');
            assert.ok(fs.existsSync(wsMemoPath), 'consumer ws-memo SKILL.md must be installed');
            assert.ok(fs.existsSync(wsSessionPath), 'consumer ws-session-tracking SKILL.md must be installed');
            const installedWsMemo = fs.readFileSync(wsMemoPath, 'utf8');
            const installedWsSession = fs.readFileSync(wsSessionPath, 'utf8');
            assertWsMemoLifecycleGuidance(installedWsMemo, 'installed ws-memo/SKILL.md');
            assertSessionSkillLifecycleInventory(installedWsSession, 'installed ws-session-tracking/SKILL.md');
            assert.equal(installedWsMemo, fs.readFileSync(path.join(root, 'skills', 'ws-memo', 'SKILL.md'), 'utf8'), 'installed ws-memo skill must match the packaged source');
            assert.equal(installedWsSession, fs.readFileSync(path.join(root, 'skills', 'ws-session-tracking', 'SKILL.md'), 'utf8'), 'installed ws-session-tracking skill must match the packaged source');
        }
        finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
});
//# sourceMappingURL=version-skills.test.js.map