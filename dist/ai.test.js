import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { TOOL_NAMES } from './types.js';
import { upsertRecord, getRecord } from './store.js';
import { closeIndex, searchIndex } from './indexer.js';
import { runDoctor } from './doctor.js';
import { ensureVaultStructure, DEFAULT_VAULT_CONFIG } from './vault.js';
import { compileBootstrapBrief } from './bootstrap.js';
import { NoopVaultAiAgent } from './ai/noop.js';
import { CursorSdkVaultAiAgent, archiveStaleSpecMemoCloudAgents, buildCursorSdkPromptOptions, createDefaultPromptFn, isCloudAgentLimitError, raceWithTimeout, SPEC_MEMO_CLOUD_AGENT_METADATA } from './ai/cursor-sdk.js';
import { defaultAiConfig, parseAiConfig, resolveAiConfig } from './ai/config.js';
import { resolveVaultAiAgent } from './ai/index.js';
import { AiOpsJournaledAgent } from './ai/ops-log.js';
import { assertAiConfigValid } from './ai/index.js';
import { clearAiStateForTests, dropPendingRefineForRecord, enqueueRefineJob, getAiLastError, getAiQueueDepth } from './ai/refine-queue.js';
import { searchIndexRanked } from './ai/search.js';
class FakeVaultAiAgent {
    refineCalls = [];
    rankCalls = [];
    refineDelayMs = 0;
    refineResult = {
        ok: true,
        searchTerms: ['retrieval-aid-term'],
        summary: 'Fake retrieval summary.'
    };
    rankBehavior = 'identity';
    available = true;
    isAvailable() {
        return this.available;
    }
    async refineForSearch(input) {
        this.refineCalls.push(input);
        if (this.refineDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, this.refineDelayMs));
        }
        return this.refineResult;
    }
    async rankCandidates(input) {
        this.rankCalls.push(input);
        if (this.rankBehavior === 'throw') {
            throw new Error('fake rank failure');
        }
        if (this.rankBehavior === 'empty') {
            return { orderedIds: [] };
        }
        const ids = input.candidates.map((c) => c.id);
        if (this.rankBehavior === 'reverse') {
            return { orderedIds: [...ids].reverse() };
        }
        return { orderedIds: ids };
    }
}
async function waitForAids(vaultRoot, cwd, id, timeoutMs = 8000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        const rec = await getRecord({ cwd, vaultRoot, id });
        if (rec && Array.isArray(rec.frontmatter.aiSearchTerms)) {
            return rec;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return getRecord({ cwd, vaultRoot, id });
}
describe('Vault AI assistance (spec 0056)', () => {
    let tempVault;
    let tempProject;
    let savedCursorKey;
    beforeEach(() => {
        tempVault = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-ai-vault-'));
        tempProject = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-ai-proj-'));
        savedCursorKey = process.env.CURSOR_API_KEY;
        delete process.env.CURSOR_API_KEY;
        clearAiStateForTests();
    });
    afterEach(() => {
        if (savedCursorKey === undefined)
            delete process.env.CURSOR_API_KEY;
        else
            process.env.CURSOR_API_KEY = savedCursorKey;
        clearAiStateForTests();
        closeIndex();
        fs.rmSync(tempVault, { recursive: true, force: true });
        fs.rmSync(tempProject, { recursive: true, force: true });
    });
    it('AC6: MCP tool surface stays at 11 tools with no ai/refine/embed tool', () => {
        assert.equal(TOOL_NAMES.length, 11);
        assert.ok(!TOOL_NAMES.includes('ai'));
        assert.ok(!TOOL_NAMES.includes('refine'));
        assert.ok(!TOOL_NAMES.includes('embed'));
    });
    it('AC1/AC4: Noop agent is unavailable; startup resolves Noop when ai is omitted', () => {
        const noop = new NoopVaultAiAgent();
        assert.equal(noop.isAvailable(), false);
        const { agent, config } = resolveVaultAiAgent(tempVault);
        assert.ok(agent instanceof NoopVaultAiAgent);
        assert.equal(config.enabled, false);
    });
    it('AC4: enabled cursor-sdk resolves the Cursor adapter; unknown provider throws', () => {
        const { agent } = resolveVaultAiAgent(tempVault, {
            ...defaultAiConfig(),
            enabled: true,
            provider: 'cursor-sdk'
        });
        // Issue #66: runtime agent must be journal-wrapped at the choke point.
        assert.ok(agent instanceof AiOpsJournaledAgent);
        assert.ok(!(agent instanceof NoopVaultAiAgent));
        assert.throws(() => resolveVaultAiAgent(tempVault, {
            ...defaultAiConfig(),
            enabled: true,
            provider: 'openai'
        }));
    });
    it('AC4: startup validation fails closed on unknown ai.provider in raw config.json', () => {
        ensureVaultStructure(tempVault);
        const configPath = path.join(tempVault, 'config.json');
        const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        raw.ai = { enabled: true, provider: 'openai' };
        fs.writeFileSync(configPath, JSON.stringify(raw, null, 2), 'utf8');
        assert.throws(() => assertAiConfigValid(tempVault), /ai/);
        raw.ai = { enabled: true, provider: 'cursor-sdk' };
        fs.writeFileSync(configPath, JSON.stringify(raw, null, 2), 'utf8');
        const valid = assertAiConfigValid(tempVault);
        assert.equal(valid.enabled, true);
        assert.equal(valid.provider, 'cursor-sdk');
    });
    it('AC27: Zod ai defaults and unknown-provider rejection', () => {
        assert.equal(parseAiConfig(undefined), null);
        assert.equal(parseAiConfig(null), null);
        const defaults = resolveAiConfig({});
        assert.equal(defaults.enabled, false);
        assert.equal(defaults.model, 'composer-2.5');
        assert.equal(defaults.apiKeyEnv, 'CURSOR_API_KEY');
        assert.equal(defaults.timeoutMs, 30000);
        assert.equal(defaults.rankTopK, 20);
        assert.throws(() => parseAiConfig({ enabled: true, provider: 'openai' }), /ai/);
        assert.throws(() => parseAiConfig('yes'), /ai/);
    });
    it('Issue #70: ai.timeoutMs defaults to 30s, honors config, single source of truth', async () => {
        // Fresh defaults and the vault seed both use 30000.
        assert.equal(defaultAiConfig().timeoutMs, 30000);
        assert.equal(DEFAULT_VAULT_CONFIG.ai?.timeoutMs, 30000);
        // Configured values win over the default.
        assert.equal(resolveAiConfig({ ai: { timeoutMs: 45000 } }).timeoutMs, 45000);
        // The adapter honors the resolved value on both refine and rank paths.
        const hanging = new CursorSdkVaultAiAgent({ ...defaultAiConfig(), enabled: true, timeoutMs: 1200 }, { promptFn: () => new Promise(() => undefined) });
        process.env.CURSOR_API_KEY = 'test-key';
        const timed = await hanging.refineForSearch({
            id: 't',
            kind: 'trap',
            title: 't',
            body: 'b',
            tags: [],
            pathPatterns: []
        });
        assert.equal(timed.ok, false);
        assert.match(String(timed.error), /timed out after 1200ms/);
        const rankTimed = await hanging.rankCandidates({
            query: 'q',
            candidates: [{ id: 'a', kind: 'trap', title: 'a', snippet: 's' }]
        });
        assert.match(String(rankTimed.error), /timed out after 1200ms/);
    });
    it('AC7/AC8: adapter option shape uses cloud no-repo runtime and never a vault cwd', () => {
        const config = { ...defaultAiConfig(), enabled: true };
        const opts = buildCursorSdkPromptOptions(config, 'test-key');
        assert.equal(opts.model.id, 'composer-2.5');
        assert.deepEqual(opts.cloud, { repos: [], metadata: { ...SPEC_MEMO_CLOUD_AGENT_METADATA } });
        assert.equal(opts.timeoutMs, 30000);
        assert.ok(!('local' in opts));
        assert.ok(!('cwd' in opts));
        assert.ok(!JSON.stringify(opts).includes(tempVault));
        const custom = buildCursorSdkPromptOptions({ ...config, model: 'custom-model' }, 'k');
        assert.equal(custom.model.id, 'custom-model');
        const blank = buildCursorSdkPromptOptions({ ...config, model: '   ' }, 'k');
        assert.equal(blank.model.id, 'composer-2.5');
        const timed = buildCursorSdkPromptOptions({ ...config, timeoutMs: 45000 }, 'k');
        assert.equal(timed.timeoutMs, 45000);
    });
    function attachTestCode(err, code) {
        err.code = code;
        return err;
    }
    it('cloud agent limit errors are detected and stale spec-memo agents can be reclaimed', async () => {
        assert.equal(isCloudAgentLimitError(new Error('[validation_error] Upgrade to Ultra for more Cloud Agents: You\'ve reached the limit for your current plan.')), true);
        assert.equal(isCloudAgentLimitError(new Error('cursor refine timed out after 30000ms')), false);
        assert.equal(isCloudAgentLimitError(attachTestCode(new Error("You've reached the limit for your current plan."), 'validation_error')), true);
        assert.equal(isCloudAgentLimitError({ code: 'validation_error', message: 'plan limit reached' }), true);
        assert.equal(isCloudAgentLimitError({ code: 'validation_error', message: 'unknown model foo' }), false);
        let archived = 0;
        const fakeAgentApi = {
            create() {
                throw new Error('unused in this test');
            },
            async cancelRun() { },
            async archive(agentId) {
                archived += 1;
                assert.equal(agentId, 'bc-stale');
            },
            async delete() { },
            async list() {
                return {
                    items: [
                        {
                            agentId: 'bc-stale',
                            status: 'finished',
                            metadata: { source: SPEC_MEMO_CLOUD_AGENT_METADATA.source }
                        },
                        {
                            agentId: 'bc-other',
                            status: 'finished',
                            metadata: { source: 'other-client' }
                        },
                        {
                            agentId: 'bc-running',
                            status: 'running',
                            metadata: { source: SPEC_MEMO_CLOUD_AGENT_METADATA.source }
                        }
                    ]
                };
            }
        };
        const reclaimed = await archiveStaleSpecMemoCloudAgents(fakeAgentApi, 'test-key');
        assert.equal(reclaimed, 1);
        assert.equal(archived, 1);
    });
    it('raceWithTimeout invokes cancel hook instead of leaving cloud runs running', async () => {
        let cancelled = false;
        const never = new Promise(() => undefined);
        await assert.rejects(raceWithTimeout(never, 30, 'cursor sdk prompt', async () => {
            cancelled = true;
        }), /timed out after 30ms/);
        assert.equal(cancelled, true);
    });
    it('raceWithTimeout reports displayTimeoutMs when remainingMs triggers earlier', async () => {
        let cancelled = false;
        const never = new Promise(() => undefined);
        await assert.rejects(raceWithTimeout(never, 30, 'cursor sdk prompt', async () => {
            cancelled = true;
        }, 60000), /timed out after 60000ms/);
        assert.equal(cancelled, true);
    });
    it('default prompt reclaims stale agents once on limit errors only', async () => {
        let managedCalls = 0;
        let listCalls = 0;
        const limitErr = attachTestCode(new Error("You've reached the limit for your current plan."), 'validation_error');
        const fakeAgentApi = {
            create() {
                managedCalls += 1;
                const attempt = managedCalls;
                return {
                    async send() {
                        return {
                            id: `run-${attempt}`,
                            agentId: 'bc-test',
                            supports: () => true,
                            async cancel() { },
                            async wait() {
                                if (attempt === 1)
                                    throw limitErr;
                                return {
                                    status: 'finished',
                                    result: '{"searchTerms":["ok"],"summary":"s"}'
                                };
                            }
                        };
                    },
                    async [Symbol.asyncDispose]() { }
                };
            },
            async cancelRun() { },
            async archive() { },
            async delete() { },
            async list() {
                listCalls += 1;
                return {
                    items: [
                        {
                            agentId: 'bc-stale',
                            status: 'finished',
                            metadata: { source: SPEC_MEMO_CLOUD_AGENT_METADATA.source }
                        }
                    ]
                };
            }
        };
        const promptFn = createDefaultPromptFn(async () => fakeAgentApi);
        const out = await promptFn('hello', buildCursorSdkPromptOptions(defaultAiConfig(), 'k'));
        const text = typeof out === 'string' ? out : String(out.result || '');
        assert.equal(text, '{"searchTerms":["ok"],"summary":"s"}');
        assert.equal(managedCalls, 2);
        assert.equal(listCalls, 1);
        let nonLimitLists = 0;
        const nonLimitAgent = {
            create() {
                throw attachTestCode(new Error('unknown model foo'), 'validation_error');
            },
            async cancelRun() { },
            async archive() { },
            async delete() { },
            async list() {
                nonLimitLists += 1;
                return { items: [] };
            }
        };
        await assert.rejects(createDefaultPromptFn(async () => nonLimitAgent)('hello', buildCursorSdkPromptOptions(defaultAiConfig(), 'k')), /unknown model foo/);
        assert.equal(nonLimitLists, 0);
    });
    it('awaits Agent.create when it returns a Promise (SDK thenable handle)', async () => {
        let sendCalls = 0;
        const fakeAgentApi = {
            create() {
                return Promise.resolve({
                    agentId: 'bc-async',
                    async send() {
                        sendCalls += 1;
                        return {
                            id: 'run-1',
                            agentId: 'bc-async',
                            supports: () => true,
                            async cancel() { },
                            async wait() {
                                return { status: 'finished', result: '{"searchTerms":["ok"],"summary":"s"}' };
                            }
                        };
                    },
                    async [Symbol.asyncDispose]() { }
                });
            },
            async cancelRun() { },
            async archive() { },
            async delete() { },
            async list() {
                return { items: [] };
            }
        };
        const promptFn = createDefaultPromptFn(async () => fakeAgentApi);
        const out = await promptFn('hello', buildCursorSdkPromptOptions(defaultAiConfig(), 'k'));
        const text = typeof out === 'string' ? out : String(out.result || '');
        assert.equal(text, '{"searchTerms":["ok"],"summary":"s"}');
        assert.equal(sendCalls, 1);
    });
    it('raceWithTimeout rejects even when the cancel hook hangs', async () => {
        const never = new Promise(() => undefined);
        const started = Date.now();
        await assert.rejects(raceWithTimeout(never, 30, 'cursor sdk prompt', () => new Promise(() => undefined)), /timed out after 30ms/);
        assert.ok(Date.now() - started < 2500);
    });
    it('AC9/AC12: missing CURSOR_API_KEY means unavailable; upsert behaves as Noop', async () => {
        const agent = new CursorSdkVaultAiAgent({ ...defaultAiConfig(), enabled: true });
        assert.equal(agent.isAvailable(), false);
        const res = await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'ai-no-key',
            frontmatter: { id: 'ai-no-key', title: 'No key trap' },
            body: '## DO NOT\nSkip.\n\n## INSTEAD DO\nWait.',
            aiAgent: agent
        });
        assert.equal(res.id, 'ai-no-key');
        await new Promise((resolve) => setTimeout(resolve, 150));
        assert.equal(getAiQueueDepth(), 0);
        const rec = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id: 'ai-no-key' });
        assert.ok(rec);
        assert.equal(rec.frontmatter.aiSearchTerms, undefined);
    });
    it('AC10/AC11: adapter timeout and non-JSON output fail open without network', async () => {
        const hanging = new CursorSdkVaultAiAgent({ ...defaultAiConfig(), enabled: true, timeoutMs: 40 }, {
            promptFn: () => new Promise(() => undefined)
        });
        process.env.CURSOR_API_KEY = 'test-key';
        const timed = await hanging.refineForSearch({
            id: 'x',
            kind: 'trap',
            title: 't',
            body: 'b',
            tags: [],
            pathPatterns: []
        });
        assert.equal(timed.ok, false);
        const garbage = new CursorSdkVaultAiAgent({ ...defaultAiConfig(), enabled: true }, { promptFn: () => Promise.resolve({ result: 'not json at all {{{' }) });
        const bad = await garbage.refineForSearch({
            id: 'x',
            kind: 'trap',
            title: 't',
            body: 'b',
            tags: [],
            pathPatterns: []
        });
        assert.equal(bad.ok, false);
        const rankBad = await garbage.rankCandidates({
            query: 'q',
            candidates: [{ id: 'a', kind: 'trap', title: 't', snippet: 's' }]
        });
        assert.deepEqual(rankBad.orderedIds, ['a']);
    });
    it('AC13/AC15/AC17: fake agent DI writes retrieval aids only, body untouched', async () => {
        const fake = new FakeVaultAiAgent();
        const body = '## DO NOT\nDelete prod.\n\n## INSTEAD DO\nSnapshot first.';
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'ai-refine-trap',
            frontmatter: { id: 'ai-refine-trap', title: 'Refine me' },
            body,
            aiAgent: fake
        });
        const refined = await waitForAids(tempVault, tempProject, 'ai-refine-trap');
        assert.ok(refined, 'expected background refine to persist aids');
        assert.deepEqual(refined.frontmatter.aiSearchTerms, ['retrieval-aid-term']);
        assert.equal(refined.frontmatter.summary, undefined);
        assert.equal(refined.frontmatter.aiSummary, 'Fake retrieval summary.');
        assert.equal(refined.body, body);
        assert.ok(typeof refined.frontmatter.aiRefineHash === 'string');
        // FTS document text includes the aids (Notes sidecar contract).
        const ftsHits = searchIndex({ vaultRoot: tempVault, cwd: tempProject, query: 'retrieval-aid-term' });
        assert.ok(ftsHits.some((h) => h.id === 'ai-refine-trap'));
    });
    it('AC13/AC14: upsert never awaits a slow agent and never floats a rejection', async () => {
        const fake = new FakeVaultAiAgent();
        fake.refineDelayMs = 1200;
        let refineDone = false;
        const original = fake.refineForSearch.bind(fake);
        fake.refineForSearch = async (input) => {
            const out = await original(input);
            refineDone = true;
            return out;
        };
        const started = Date.now();
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'decision',
            slug: 'ai-slow-decision',
            frontmatter: { id: 'ai-slow-decision', title: 'Slow refine' },
            body: 'Decision body with enough text to index.',
            aiAgent: fake
        });
        const elapsed = Date.now() - started;
        assert.equal(refineDone, false, 'upsert must resolve before the slow agent finishes');
        assert.ok(elapsed < 1100, `upsert blocked on agent (${elapsed}ms)`);
        const refined = await waitForAids(tempVault, tempProject, 'ai-slow-decision');
        assert.ok(refined);
        assert.ok(refineDone);
    });
    it('AC18: ineligible kinds never enqueue refine', async () => {
        const fake = new FakeVaultAiAgent();
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'scratch',
            slug: 'ai-scratch',
            frontmatter: { id: 'ai-scratch', title: 'Scratch note' },
            body: 'Temporary scratch content.',
            aiAgent: fake
        });
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal(fake.refineCalls.length, 0);
        assert.equal(getAiQueueDepth(), 0);
    });
    it('AC19: forget drops the pending job for the record', async () => {
        const fake = new FakeVaultAiAgent();
        fake.refineDelayMs = 500;
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'ai-drop-trap',
            frontmatter: { id: 'ai-drop-trap', title: 'Drop me' },
            body: '## DO NOT\nX.\n\n## INSTEAD DO\nY.',
            aiAgent: fake
        });
        dropPendingRefineForRecord('ai-drop-trap');
        assert.equal(getAiQueueDepth(), 0);
        assert.equal(getAiLastError(), null);
    });
    it('AC20/AC22: rank throw keeps lexical order and marks explain skipped', async () => {
        for (const [slug, title, body, pattern] of [
            ['ai-rank-alpha', 'Alpha adapter', 'alpha wibble quark', 'src/alpha.ts'],
            ['ai-rank-beta', 'Beta adapter', 'beta wibble quark', 'src/beta.ts'],
            ['ai-rank-gamma', 'Gamma adapter', 'gamma wibble quark', 'src/gamma.ts']
        ]) {
            await upsertRecord({
                cwd: tempProject,
                vaultRoot: tempVault,
                kind: 'trap',
                slug,
                frontmatter: { id: slug, title, pathPatterns: [pattern] },
                body: `Record about ${body}.`
            });
        }
        const lexical = searchIndex({
            vaultRoot: tempVault,
            cwd: tempProject,
            query: 'wibble quark',
            explain: true
        });
        assert.ok(lexical.length >= 3);
        const lexicalIds = lexical.map((h) => h.id);
        const throwing = new FakeVaultAiAgent();
        throwing.rankBehavior = 'throw';
        const failed = await searchIndexRanked({ vaultRoot: tempVault, cwd: tempProject, query: 'wibble quark', explain: true }, { agent: throwing, rankTopK: 20 });
        assert.deepEqual(failed.hits.map((h) => h.id), lexicalIds);
        assert.equal(failed.aiRank, 'skipped');
        for (const hit of failed.hits) {
            assert.equal(hit.explain?.aiRank, 'skipped');
        }
        const reverser = new FakeVaultAiAgent();
        reverser.rankBehavior = 'reverse';
        const ranked = await searchIndexRanked({ vaultRoot: tempVault, cwd: tempProject, query: 'wibble quark', explain: true }, { agent: reverser, rankTopK: 3 });
        assert.equal(ranked.aiRank, 'applied');
        assert.deepEqual(ranked.hits.slice(0, 3).map((h) => h.id), [...lexicalIds.slice(0, 3)].reverse());
        assert.equal(ranked.hits[0].explain?.aiRank, 'applied');
    });
    it('AC23: bootstrap skips rank on empty query, ranks on query', async () => {
        const fake = new FakeVaultAiAgent();
        fake.rankBehavior = 'reverse';
        for (const [slug, title] of [
            ['ai-boot-one', 'Bootstrapping adapters'],
            ['ai-boot-two', 'Adapter bootstrap guide']
        ]) {
            await upsertRecord({
                cwd: tempProject,
                vaultRoot: tempVault,
                kind: 'trap',
                slug,
                frontmatter: { id: slug, title, severity: 'high' },
                body: `Bootstrap record about ${title.toLowerCase()} patterns.`
            });
        }
        await compileBootstrapBrief({ cwd: tempProject, vaultRoot: tempVault }, { agent: fake });
        assert.equal(fake.rankCalls.length, 0);
        await compileBootstrapBrief({ cwd: tempProject, vaultRoot: tempVault, query: 'adapter bootstrap' }, { agent: fake, rankTopK: 20 });
        assert.ok(fake.rankCalls.length >= 1);
    });
    it('AC25: get by id never calls the agent', async () => {
        const fake = new FakeVaultAiAgent();
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'ai-get-trap',
            frontmatter: { id: 'ai-get-trap', title: 'Get trap' },
            body: '## DO NOT\nZ.\n\n## INSTEAD DO\nW.'
        });
        const rec = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id: 'ai-get-trap' });
        assert.ok(rec);
        assert.equal(fake.refineCalls.length, 0);
        assert.equal(fake.rankCalls.length, 0);
    });
    it('AC28/AC32: doctor ai field present; setup merge preserves ai', async () => {
        const doctor = await runDoctor({ vaultRoot: tempVault, cwd: tempProject });
        assert.ok(doctor.ai);
        assert.equal(doctor.ai.enabled, false);
        assert.equal(doctor.ai.provider, 'cursor-sdk');
        assert.equal(doctor.ai.available, false);
        assert.equal(doctor.ai.queueDepth, 0);
        assert.equal(doctor.ai.lastError, null);
        const configPath = path.join(tempVault, 'config.json');
        ensureVaultStructure(tempVault);
        const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        raw.ai = { enabled: true, provider: 'cursor-sdk', model: 'composer-2.5' };
        raw.ttl.scratchDays = 9;
        fs.writeFileSync(configPath, JSON.stringify(raw, null, 2), 'utf8');
        const merged = ensureVaultStructure(tempVault);
        assert.equal(merged.ai?.enabled, true);
        assert.equal(merged.ai?.provider, 'cursor-sdk');
        assert.equal(merged.ttl?.scratchDays, 9);
        const seeded = ensureVaultStructure(fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-ai-seed-')));
        assert.equal(seeded.ai?.enabled, false);
    });
    it('AC31: secret-looking text is redacted before the SDK call', async () => {
        let seenPrompt = '';
        const agent = new CursorSdkVaultAiAgent({ ...defaultAiConfig(), enabled: true }, {
            promptFn: (message) => {
                seenPrompt = message;
                return Promise.resolve({ result: '{"searchTerms": ["ok"], "summary": "s"}' });
            }
        });
        process.env.CURSOR_API_KEY = 'test-key';
        const out = await agent.refineForSearch({
            id: 'sec',
            kind: 'trap',
            title: 'Bearer abcdefghijklmnopqrstuvwxyz123456 in title',
            body: 'note with Bearer abcdefghijklmnopqrstuvwxyz123456 trailing',
            tags: ['Bearer abcdefghijklmnopqrstuvwxyz123456'],
            pathPatterns: ['src/sec.ts']
        });
        assert.equal(out.ok, true);
        assert.ok(!seenPrompt.includes('Bearer abcdefghijklmnopqrstuvwxyz123456'));
        assert.ok(seenPrompt.includes('src/sec.ts'));
    });
    it('Review: forged caller aids are stripped; aids carry over only on unchanged body', async () => {
        // Forged aids with no agent running must not persist.
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'ai-forged',
            frontmatter: {
                id: 'ai-forged',
                title: 'Forged aids',
                aiSearchTerms: ['forged-term'],
                aiSummary: 'Forged summary.',
                aiRefineHash: 'deadbeef'
            },
            body: '## DO NOT\nForge.\n\n## INSTEAD DO\nEarn.',
            aiAgent: null
        });
        const forged = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id: 'ai-forged' });
        assert.ok(forged);
        assert.equal(forged.frontmatter.aiSearchTerms, undefined);
        assert.equal(forged.frontmatter.aiSummary, undefined);
        assert.equal(forged.frontmatter.aiRefineHash, undefined);
        // Genuine aids from the job carry over on a metadata-only upsert…
        const fake = new FakeVaultAiAgent();
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'ai-carry',
            frontmatter: { id: 'ai-carry', title: 'Carry aids' },
            body: '## DO NOT\nLose.\n\n## INSTEAD DO\nKeep.',
            aiAgent: fake
        });
        const refined = await waitForAids(tempVault, tempProject, 'ai-carry');
        assert.ok(refined);
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'ai-carry',
            frontmatter: { id: 'ai-carry', title: 'Carry aids (retitled)' },
            body: '## DO NOT\nLose.\n\n## INSTEAD DO\nKeep.',
            aiAgent: null
        });
        const carried = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id: 'ai-carry' });
        assert.ok(carried);
        assert.deepEqual(carried.frontmatter.aiSearchTerms, ['retrieval-aid-term']);
        // …but a body edit clears them for regeneration.
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'ai-carry',
            frontmatter: { id: 'ai-carry', title: 'Carry aids (retitled)' },
            body: '## DO NOT\nLose ever.\n\n## INSTEAD DO\nKeep always.',
            aiAgent: null
        });
        const cleared = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id: 'ai-carry' });
        assert.ok(cleared);
        assert.equal(cleared.frontmatter.aiSearchTerms, undefined);
        assert.equal(cleared.frontmatter.aiRefineHash, undefined);
    });
    it('Review: model-echoed secrets are never persisted as retrieval aids', async () => {
        const leaky = new FakeVaultAiAgent();
        leaky.refineResult = {
            ok: true,
            searchTerms: ['ghp_abcdefghijklmnopqrstuvwxyz1234567890ABCD'], // pragma: allowlist secret
            summary: 'leaked sk_test_abcdefghijklmnopqrstuvwxyz1234 key'
        };
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'ai-leaky',
            frontmatter: { id: 'ai-leaky', title: 'Leaky model' },
            body: '## DO NOT\nLeak.\n\n## INSTEAD DO\nRedact.',
            aiAgent: leaky
        });
        const start = Date.now();
        let rec = null;
        while (Date.now() - start < 5000) {
            rec = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id: 'ai-leaky' });
            if (getAiLastError() !== null || rec?.frontmatter.aiSearchTerms)
                break;
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
        assert.ok(rec);
        assert.equal(rec.frontmatter.aiSearchTerms, undefined);
        assert.ok(getAiLastError() !== null);
    });
    it('Review: maxConcurrent serializes bursts and the queue still drains', async () => {
        const fake = new FakeVaultAiAgent();
        fake.refineDelayMs = 120;
        const slugs = ['ai-burst-one', 'ai-burst-two', 'ai-burst-three'];
        for (const slug of slugs) {
            const res = await upsertRecord({
                cwd: tempProject,
                vaultRoot: tempVault,
                kind: 'trap',
                slug,
                frontmatter: { id: slug, title: `Burst ${slug}`, pathPatterns: [`src/${slug}.ts`] },
                body: `## DO NOT\nBurst ${slug}.\n\n## INSTEAD DO\nSerialize ${slug}.`,
                aiAgent: fake
            });
            // Guard against trap-dedup collapsing the burst into a recurrence bump.
            assert.equal(res.recurrence, undefined);
        }
        for (const slug of slugs) {
            const refined = await waitForAids(tempVault, tempProject, slug);
            assert.ok(refined, `expected ${slug} to drain through the refine queue`);
        }
        assert.equal(getAiQueueDepth(), 0);
    });
    it('Review: a dropped generation never writes, even when a fresh job follows', async () => {
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'ai-drop-re',
            frontmatter: { id: 'ai-drop-re', title: 'Drop then re-enqueue' },
            body: '## DO NOT\nDrop.\n\n## INSTEAD DO\nRequeue.',
            aiAgent: null
        });
        const seed = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id: 'ai-drop-re' });
        assert.ok(seed?.path);
        const projectId = String(seed.frontmatter.project);
        let releaseG1;
        const g1gate = new Promise((resolve) => {
            releaseG1 = resolve;
        });
        const g1 = new FakeVaultAiAgent();
        g1.refineForSearch = async (input) => {
            g1.refineCalls.push(input);
            await g1gate;
            return { ok: true, searchTerms: ['g1-stale-terms'], summary: 'g1' };
        };
        const base = {
            vaultRoot: tempVault,
            projectId,
            filePath: seed.path,
            id: 'ai-drop-re',
            kind: 'trap',
            title: 'Drop then re-enqueue',
            body: '## DO NOT\nDrop.\n\n## INSTEAD DO\nRequeue.',
            tags: [],
            pathPatterns: [],
            timeoutMs: 5000,
            maxConcurrent: 1
        };
        assert.equal(enqueueRefineJob({ ...base, agent: g1 }), true);
        // Forget while G1 awaits the slow agent, then re-enqueue a fresh job
        // that fails fast. G1 must observe the cancellation and write nothing.
        dropPendingRefineForRecord('ai-drop-re');
        const g2 = new FakeVaultAiAgent();
        g2.refineResult = { ok: false, error: 'g2 boom' };
        assert.equal(enqueueRefineJob({ ...base, agent: g2 }), true);
        releaseG1();
        const start = Date.now();
        while (getAiQueueDepth() > 0 && Date.now() - start < 8000) {
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
        assert.equal(getAiQueueDepth(), 0);
        assert.equal(g1.refineCalls.length, 1);
        assert.equal(g2.refineCalls.length, 1);
        const rec = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id: 'ai-drop-re' });
        assert.ok(rec);
        assert.equal(rec.frontmatter.aiSearchTerms, undefined);
    });
    it('Review: dropping a waiting job evicts it before it ever runs', async () => {
        for (const slug of ['ai-slot-a', 'ai-slot-b']) {
            await upsertRecord({
                cwd: tempProject,
                vaultRoot: tempVault,
                kind: 'trap',
                slug,
                frontmatter: { id: slug, title: `Slot ${slug}`, pathPatterns: [`src/${slug}.ts`] },
                body: `## DO NOT\nSlot ${slug}.\n\n## INSTEAD DO\nWait ${slug}.`,
                aiAgent: null
            });
        }
        const recA = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id: 'ai-slot-a' });
        const recB = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id: 'ai-slot-b' });
        assert.ok(recA?.path && recB?.path);
        const projectId = String(recA.frontmatter.project);
        let releaseA;
        const gateA = new Promise((resolve) => {
            releaseA = resolve;
        });
        const slowA = new FakeVaultAiAgent();
        slowA.refineForSearch = async (input) => {
            slowA.refineCalls.push(input);
            await gateA;
            return { ok: true, searchTerms: ['slot-a-term'] };
        };
        const waiterB = new FakeVaultAiAgent();
        const mkArgs = (id, filePath) => ({
            vaultRoot: tempVault,
            projectId,
            filePath,
            id,
            kind: 'trap',
            title: id,
            body: 'b',
            tags: [],
            pathPatterns: [],
            timeoutMs: 5000,
            maxConcurrent: 1
        });
        assert.equal(enqueueRefineJob({ ...mkArgs('ai-slot-a', recA.path), agent: slowA }), true);
        assert.equal(enqueueRefineJob({ ...mkArgs('ai-slot-b', recB.path), agent: waiterB }), true);
        dropPendingRefineForRecord('ai-slot-b');
        releaseA();
        const start = Date.now();
        while (getAiQueueDepth() > 0 && Date.now() - start < 8000) {
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
        assert.equal(getAiQueueDepth(), 0);
        assert.equal(waiterB.refineCalls.length, 0);
        const doneA = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id: 'ai-slot-a' });
        assert.deepEqual(doneA?.frontmatter.aiSearchTerms, ['slot-a-term']);
    });
    it('Review: oversized and duplicated terms are capped before persisting', async () => {
        const big = new FakeVaultAiAgent();
        big.refineResult = {
            ok: true,
            searchTerms: ['x'.repeat(3000), 'dup', 'dup', '  ok-term  '],
            summary: 's'
        };
        await upsertRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            kind: 'trap',
            slug: 'ai-big-terms',
            frontmatter: { id: 'ai-big-terms', title: 'Big terms' },
            body: '## DO NOT\nBloat.\n\n## INSTEAD DO\nCap.',
            aiAgent: big
        });
        const refined = await waitForAids(tempVault, tempProject, 'ai-big-terms');
        assert.ok(refined);
        const terms = refined.frontmatter.aiSearchTerms;
        assert.ok(Array.isArray(terms));
        assert.ok(terms.length <= 20);
        for (const term of terms) {
            assert.ok(term.length <= 80, `term exceeds 80 chars (${term.length})`);
        }
        assert.equal(terms.filter((t) => t === 'dup').length, 1);
        assert.ok(terms.includes('ok-term'));
    });
    it('Review: timeoutMs is bounded (1000..120000)', () => {
        assert.throws(() => parseAiConfig({ timeoutMs: 500 }), /ai/);
        assert.throws(() => parseAiConfig({ timeoutMs: 200000 }), /ai/);
        assert.equal(parseAiConfig({ timeoutMs: 1000 })?.timeoutMs, 1000);
        assert.equal(parseAiConfig({ timeoutMs: 120000 })?.timeoutMs, 120000);
        assert.equal(parseAiConfig({}) === null, false);
    });
});
//# sourceMappingURL=ai.test.js.map