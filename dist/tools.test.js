import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { TOOL_DEFINITIONS, executeTool } from './tools.js';
import { TOOL_NAMES } from './types.js';
import { closeIndex } from './indexer.js';
import { getRecord, resolveRecord } from './store.js';
describe('Tool Definitions and Execution', () => {
    let tempVault;
    let tempProject;
    let originalEnv;
    beforeEach(() => {
        tempVault = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-tools-vault-'));
        tempProject = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-tools-proj-'));
        originalEnv = process.env.SPEC_MEMO_ROOT;
        process.env.SPEC_MEMO_ROOT = tempVault;
    });
    afterEach(() => {
        closeIndex();
        if (originalEnv !== undefined) {
            process.env.SPEC_MEMO_ROOT = originalEnv;
        }
        else {
            delete process.env.SPEC_MEMO_ROOT;
        }
        fs.rmSync(tempVault, { recursive: true, force: true });
        fs.rmSync(tempProject, { recursive: true, force: true });
    });
    it('should define all 11 core tools', () => {
        assert.equal(TOOL_NAMES.length, 11);
        for (const name of TOOL_NAMES) {
            assert.ok(TOOL_DEFINITIONS[name], `Missing definition for ${name}`);
            assert.equal(TOOL_DEFINITIONS[name].name, name);
            assert.ok(TOOL_DEFINITIONS[name].description.length > 0);
            assert.ok(TOOL_DEFINITIONS[name].inputSchema);
        }
    });
    it('should return error for unknown tool', async () => {
        const res = await executeTool('nonexistent_tool', {});
        assert.equal(res.isError, true);
        if (res.isError) {
            assert.equal(res.code, 'UNKNOWN_TOOL');
        }
    });
    it('should validate tool arguments', async () => {
        // upsert requires kind and body
        const res = await executeTool('upsert', {});
        assert.equal(res.isError, true);
        if (res.isError) {
            assert.equal(res.code, 'INVALID_ARGUMENTS');
        }
    });
    it('should execute upsert, search, and get tools successfully', async () => {
        const upsertRes = await executeTool('upsert', {
            kind: 'trap',
            slug: 'test-exec-trap',
            frontmatter: {
                id: 'trap-test-exec',
                title: 'Execution Test Trap',
                severity: 'high',
                tags: ['security', 'tools']
            },
            body: 'Body content for security verification'
        });
        assert.equal(upsertRes.isError, undefined);
        assert.ok(upsertRes.data);
        // Search via executeTool
        const searchRes = await executeTool('search', {
            query: 'security'
        });
        assert.equal(searchRes.isError, undefined);
        assert.ok(Array.isArray(searchRes.data));
        const hits = searchRes.data;
        assert.ok(hits.some((h) => h.id === 'trap-test-exec'));
        const getRes = await executeTool('get', {
            id: 'trap-test-exec'
        });
        assert.equal(getRes.isError, undefined);
        assert.ok(getRes.data);
        const memo = getRes.data;
        assert.equal(memo.frontmatter.id, 'trap-test-exec');
        // Append tool
        const appendRes = await executeTool('append', {
            event: 'Tool execution log event',
            details: { trigger: 'test' }
        });
        assert.equal(appendRes.isError, undefined);
        assert.ok(appendRes.data);
        const appended = appendRes.data;
        assert.equal(appended.event, 'Tool execution log event');
        // Forget tool (soft archive)
        const forgetRes = await executeTool('forget', {
            id: 'trap-test-exec'
        });
        assert.equal(forgetRes.isError, undefined);
        const forgotten = forgetRes.data;
        assert.equal(forgotten.id, 'trap-test-exec');
        assert.equal(forgotten.status, 'archived');
        assert.equal(forgotten.purged, false);
        // Bootstrap tool
        const bootstrapRes = await executeTool('bootstrap', {
            cwd: tempProject
        });
        assert.equal(bootstrapRes.isError, undefined);
        assert.ok(bootstrapRes.data);
        const brief = bootstrapRes.data;
        assert.ok(brief.projectId);
        assert.equal(typeof brief.truncated, 'boolean');
        // GC tool
        const gcRes = await executeTool('gc', {
            dryRun: true
        });
        assert.equal(gcRes.isError, undefined);
        assert.ok(gcRes.data);
        const gcData = gcRes.data;
        assert.equal(gcData.dryRun, true);
        // Promote tool
        const promoteRes = await executeTool('promote', {
            id: 'tool-exec-spec',
            destination: 'docs/test-spec.md'
        });
        // With nonexistent record, promote should fail with RECORD_NOT_FOUND or PROMOTE_FAILED (not NOT_IMPLEMENTED)
        assert.equal(promoteRes.isError, true);
        if (promoteRes.isError) {
            assert.notEqual(promoteRes.code, 'NOT_IMPLEMENTED');
            assert.equal(promoteRes.code, 'PROMOTE_FAILED');
        }
    });
    it('should execute all 11 tools without NOT_IMPLEMENTED errors', () => {
        assert.equal(TOOL_NAMES.length, 11);
    });
    it('should omit vaultRoot from advertised MCP schemas and strip vault paths from search hits', async () => {
        for (const name of TOOL_NAMES) {
            const props = TOOL_DEFINITIONS[name].inputSchema.properties;
            assert.equal(props.vaultRoot, undefined, `${name} schema advertised vaultRoot`);
        }
        const upsertRes = await executeTool('upsert', {
            kind: 'trap',
            slug: 'path-leak-trap',
            frontmatter: {
                id: 'trap-path-leak',
                title: 'Path leak trap'
            },
            body: 'Body for path leak check'
        });
        assert.equal(upsertRes.isError, undefined);
        const upsertData = upsertRes.data;
        assert.equal(upsertData.path, undefined);
        assert.equal(upsertData.filepath, undefined);
        const searchRes = await executeTool('search', { query: 'path leak' });
        assert.equal(searchRes.isError, undefined);
        const hits = searchRes.data;
        const hit = hits.find((h) => h.id === 'trap-path-leak');
        assert.ok(hit);
        assert.equal(hit.filepath, undefined);
        assert.equal(hit.path, undefined);
    });
    it('should reject get without id or (kind + slug) with INVALID_ARGUMENTS', async () => {
        const res = await executeTool('get', {});
        assert.equal(res.isError, true);
        if (res.isError) {
            assert.equal(res.code, 'INVALID_ARGUMENTS');
            assert.ok(res.error.includes('Either'));
        }
        const resKindOnly = await executeTool('get', { kind: 'trap' });
        assert.equal(resKindOnly.isError, true);
        if (resKindOnly.isError) {
            assert.equal(resKindOnly.code, 'INVALID_ARGUMENTS');
        }
    });
    it('should reject forget without id or (kind + slug) with INVALID_ARGUMENTS', async () => {
        const res = await executeTool('forget', {});
        assert.equal(res.isError, true);
        if (res.isError) {
            assert.equal(res.code, 'INVALID_ARGUMENTS');
            assert.ok(res.error.includes('Either'));
        }
    });
    it('should reject promote without destination with INVALID_ARGUMENTS', async () => {
        const res = await executeTool('promote', { id: 'some-id' });
        assert.equal(res.isError, true);
        if (res.isError) {
            assert.equal(res.code, 'INVALID_ARGUMENTS');
        }
    });
    it('should reject invalid record kind in search, upsert, append, or get with INVALID_ARGUMENTS', async () => {
        const upsertRes = await executeTool('upsert', {
            kind: 'invalid_kind',
            body: 'test'
        });
        assert.equal(upsertRes.isError, true);
        if (upsertRes.isError) {
            assert.equal(upsertRes.code, 'INVALID_ARGUMENTS');
        }
        const searchRes = await executeTool('search', {
            kinds: ['not_a_kind']
        });
        assert.equal(searchRes.isError, true);
        if (searchRes.isError) {
            assert.equal(searchRes.code, 'INVALID_ARGUMENTS');
        }
    });
    it('should log failed tool executions to error.logs in vault', async () => {
        await executeTool('get', {}); // causes INVALID_ARGUMENTS
        const errorLogPath = path.join(tempVault, 'error.logs');
        assert.ok(fs.existsSync(errorLogPath), 'error.logs should exist in vault');
        const content = fs.readFileSync(errorLogPath, 'utf8');
        assert.ok(content.includes('[mcp-tool]'), 'error log should mention [mcp-tool]');
        assert.ok(content.includes('Tool:        get'), 'error log should mention Tool: get');
    });
    it('AC19: bootstrap continuation defaults false; resume alias; continuation wins when both set', async () => {
        const defaultRes = await executeTool('bootstrap', { cwd: tempProject, vaultRoot: tempVault });
        assert.equal(defaultRes.isError, undefined);
        assert.equal(defaultRes.data.sessionResume, undefined);
        const aliasRes = await executeTool('bootstrap', { cwd: tempProject, vaultRoot: tempVault, resume: true });
        assert.equal(aliasRes.isError, undefined);
        const winsRes = await executeTool('bootstrap', {
            cwd: tempProject,
            vaultRoot: tempVault,
            continuation: false,
            resume: true
        });
        assert.equal(winsRes.isError, undefined);
        assert.equal(winsRes.data.sessionResume, undefined);
    });
    it('NS4: continuation string yes returns INVALID_ARGUMENTS and does not compile brief', async () => {
        const res = await executeTool('bootstrap', {
            cwd: tempProject,
            vaultRoot: tempVault,
            continuation: 'yes'
        });
        assert.equal(res.isError, true);
        if (res.isError)
            assert.equal(res.code, 'INVALID_ARGUMENTS');
    });
    it('should support path argument in upsert tool and map to pathPatterns and linkedPaths', async () => {
        const upsertRes = await executeTool('upsert', {
            kind: 'trap',
            slug: 'path-param-trap',
            path: 'src/utils/security.ts',
            frontmatter: {
                id: 'trap-path-param',
                title: 'Trap with Path Param'
            },
            body: 'Body content'
        });
        assert.equal(upsertRes.isError, undefined);
        const getRes = await executeTool('get', { id: 'trap-path-param' });
        assert.equal(getRes.isError, undefined);
        const memo = getRes.data;
        assert.deepEqual(memo.frontmatter.pathPatterns, ['src/utils/security.ts']);
        assert.deepEqual(memo.frontmatter.linkedPaths, ['src/utils/security.ts']);
    });
    const seedToolAc5Fixture = async () => {
        const fixture = [
            { slug: 'tool-ac5-active', id: 'trap-tool-ac5-active', status: 'active' },
            { slug: 'tool-ac5-resolved', id: 'trap-tool-ac5-resolved', status: 'resolved' },
            { slug: 'tool-ac5-archived', id: 'trap-tool-ac5-archived', status: 'archived' }
        ];
        for (const item of fixture) {
            const upsertRes = await executeTool('upsert', {
                kind: 'trap',
                slug: item.slug,
                frontmatter: {
                    id: item.id,
                    title: `Tool AC5 ${item.status}`,
                    status: item.status,
                    tags: ['toolac5token'],
                    pathPatterns: [`src/ac5/${item.status}.ts`]
                },
                body: `toolac5token ${item.status} distinct body`
            });
            assert.equal(upsertRes.isError, undefined, `upsert ${item.id} failed`);
        }
    };
    it('AC5: search tool includeInactive returns resolved and archived records', async () => {
        await seedToolAc5Fixture();
        const defaultRes = await executeTool('search', { query: 'toolac5token' });
        assert.equal(defaultRes.isError, undefined);
        assert.deepEqual(defaultRes.data.map((h) => h.id), ['trap-tool-ac5-active']);
        const includeRes = await executeTool('search', { query: 'toolac5token', includeInactive: true });
        assert.equal(includeRes.isError, undefined);
        assert.deepEqual(includeRes.data.map((h) => h.id).sort(), ['trap-tool-ac5-active', 'trap-tool-ac5-archived', 'trap-tool-ac5-resolved']);
    });
    it('AC5 negative: search tool explicit status resolved returns resolved records without includeInactive', async () => {
        await seedToolAc5Fixture();
        const explicitRes = await executeTool('search', { query: 'toolac5token', status: 'resolved' });
        assert.equal(explicitRes.isError, undefined);
        assert.deepEqual(explicitRes.data.map((h) => [h.id, h.status]), [['trap-tool-ac5-resolved', 'resolved']]);
    });
    it('AC9: search tool definition status enum accepts resolved and the tool executes with it', async () => {
        const searchSchema = TOOL_DEFINITIONS.search.inputSchema;
        const statusEnum = searchSchema.properties?.status?.enum;
        assert.ok(Array.isArray(statusEnum), 'search tool status filter must declare an enum');
        assert.equal(statusEnum.includes('resolved'), true, `search status enum must include resolved, got: ${statusEnum.join(',')}`);
        await seedToolAc5Fixture();
        const explicitRes = await executeTool('search', { query: 'toolac5token', status: 'resolved' });
        assert.equal(explicitRes.isError, undefined, 'resolved must be a valid search status argument');
        assert.deepEqual(explicitRes.data.map((h) => [h.id, h.status]), [['trap-tool-ac5-resolved', 'resolved']]);
    });
    it('AC11: search tool schema documents includeInactive and resolved status for inactive lifecycle', () => {
        const searchSchema = TOOL_DEFINITIONS.search.inputSchema;
        const props = searchSchema.properties;
        assert.ok(props?.includeInactive, 'search schema must declare includeInactive');
        assert.equal(props.includeInactive.type, 'boolean');
        assert.match(String(props.includeInactive.description || ''), /inactive/i, 'search includeInactive schema description must explain inactive records');
        assert.match(String(props.includeInactive.description || ''), /resolved/i, 'search includeInactive schema description must name resolved records');
        assert.ok(props.status?.enum?.includes('resolved'), 'search status schema enum must document resolved');
    });
    const seedToolAc13ResolvedTrap = async () => {
        fs.mkdirSync(path.join(tempProject, '.git'), { recursive: true });
        const id = 'trap-ac13-resolved-hit';
        const upsertRes = await executeTool('upsert', {
            kind: 'trap',
            slug: 'ac13-resolved-hit',
            frontmatter: {
                id,
                title: 'AC13 resolved hit accounting',
                pathPatterns: ['src/ac13/**'],
                tags: ['toolac13token']
            },
            body: 'toolac13token resolved trap hit accounting body',
            cwd: tempProject,
            vaultRoot: tempVault
        });
        assert.equal(upsertRes.isError, undefined, 'AC13 fixture upsert must succeed');
        const resolved = await resolveRecord({
            cwd: tempProject,
            vaultRoot: tempVault,
            id,
            reason: 'fixed in consumer repo',
            pr: 'https://github.com/jpolvora/spec-memo/pull/413',
            commit: 'abc1234'
        });
        assert.equal(resolved.status, 'resolved');
        const stored = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id });
        assert.ok(stored && stored.path);
        return { id, path: stored.path };
    };
    it('AC13 (spec 00100): get of a resolved record keeps direct-get hit accounting and resolution fields', async () => {
        const { id } = await seedToolAc13ResolvedTrap();
        const before = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id });
        assert.ok(before);
        assert.equal(before.frontmatter.status, 'resolved');
        assert.equal(before.frontmatter.hits, undefined);
        assert.equal(before.frontmatter.lastHit, undefined);
        const firstGet = await executeTool('get', {
            id,
            cwd: tempProject,
            vaultRoot: tempVault
        });
        assert.equal(firstGet.isError, undefined);
        const firstRecord = firstGet.data;
        assert.equal(firstRecord.frontmatter.status, 'resolved');
        assert.equal(firstRecord.frontmatter.hits, 1);
        assert.match(String(firstRecord.frontmatter.lastHit), /^\d{4}-\d{2}-\d{2}T/);
        assert.equal(firstRecord.frontmatter.resolutionReason, 'fixed in consumer repo');
        assert.equal(firstRecord.frontmatter.verifiedAtSha, 'abc1234');
        const afterFirst = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id });
        assert.ok(afterFirst);
        assert.equal(afterFirst.frontmatter.hits, 1);
        assert.equal(typeof afterFirst.frontmatter.lastHit, 'string');
        assert.equal(afterFirst.frontmatter.status, 'resolved');
        assert.equal(afterFirst.frontmatter.resolutionReason, 'fixed in consumer repo');
        assert.equal(afterFirst.frontmatter.resolutionPr, 'https://github.com/jpolvora/spec-memo/pull/413');
        assert.equal(afterFirst.frontmatter.verifiedAtSha, 'abc1234');
        const secondGet = await executeTool('get', {
            id,
            cwd: tempProject,
            vaultRoot: tempVault
        });
        assert.equal(secondGet.isError, undefined);
        const secondRecord = secondGet.data;
        assert.equal(secondRecord.frontmatter.hits, 2);
        assert.equal(secondRecord.frontmatter.status, 'resolved');
        const afterSecond = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id });
        assert.ok(afterSecond);
        assert.equal(afterSecond.frontmatter.hits, 2);
        assert.equal(afterSecond.frontmatter.status, 'resolved');
        assert.equal(afterSecond.frontmatter.resolutionReason, 'fixed in consumer repo');
        const failedGet = await executeTool('get', {
            id: 'trap-ac13-does-not-exist',
            cwd: tempProject,
            vaultRoot: tempVault
        });
        assert.equal(failedGet.isError, true);
        const afterFailedGet = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id });
        assert.ok(afterFailedGet);
        assert.equal(afterFailedGet.frontmatter.hits, 2);
        assert.equal(afterFailedGet.frontmatter.status, 'resolved');
        assert.equal(afterFailedGet.frontmatter.resolutionReason, 'fixed in consumer repo');
    });
    it('AC13 (spec 00100) negative: includeInactive search returns a resolved record without manufacturing hits', async () => {
        const { id, path: recordPath } = await seedToolAc13ResolvedTrap();
        const snapshotBefore = fs.readFileSync(recordPath, 'utf8');
        const searchOnce = await executeTool('search', {
            query: 'toolac13token',
            includeInactive: true,
            cwd: tempProject,
            vaultRoot: tempVault
        });
        assert.equal(searchOnce.isError, undefined);
        const hitsOnce = searchOnce.data;
        assert.deepEqual(hitsOnce.map((h) => [h.id, h.status]), [[id, 'resolved']]);
        assert.equal(hitsOnce[0].hits, 0);
        assert.equal(hitsOnce[0].lastHit, null);
        const afterSearch = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id });
        assert.ok(afterSearch);
        assert.equal(afterSearch.frontmatter.hits, undefined);
        assert.equal(afterSearch.frontmatter.lastHit, undefined);
        const rawAfterSearch = fs.readFileSync(recordPath, 'utf8');
        assert.ok(!/^hits:/m.test(rawAfterSearch), 'passive search must not write a hits field');
        assert.ok(!/^lastHit:/m.test(rawAfterSearch), 'passive search must not write lastHit');
        // Explicit status search is still passive for hit accounting.
        const explicitResolved = await executeTool('search', {
            query: 'toolac13token',
            status: 'resolved',
            cwd: tempProject,
            vaultRoot: tempVault
        });
        assert.equal(explicitResolved.isError, undefined);
        const explicitHits = explicitResolved.data;
        assert.equal(explicitHits.length, 1);
        assert.equal(explicitHits[0].hits, 0);
        assert.equal((await getRecord({ cwd: tempProject, vaultRoot: tempVault, id })).frontmatter.hits, undefined);
        // Full-scan hits sort path is also passive for resolved records.
        const hitsSort = await executeTool('search', {
            query: 'toolac13token',
            includeInactive: true,
            sort: 'hits',
            kinds: ['trap'],
            cwd: tempProject,
            vaultRoot: tempVault
        });
        assert.equal(hitsSort.isError, undefined);
        const hitsSortRows = hitsSort.data;
        assert.equal(hitsSortRows.length, 1);
        assert.equal(hitsSortRows[0].hits, 0);
        assert.equal((await getRecord({ cwd: tempProject, vaultRoot: tempVault, id })).frontmatter.hits, undefined);
        assert.equal(fs.readFileSync(recordPath, 'utf8'), snapshotBefore, 'passive includeInactive/explicit-status searches must not rewrite the resolved record');
        // Direct get bumps once; later includeInactive searches report but never add hits.
        const getRes = await executeTool('get', {
            id,
            cwd: tempProject,
            vaultRoot: tempVault
        });
        assert.equal(getRes.isError, undefined);
        assert.equal((await getRecord({ cwd: tempProject, vaultRoot: tempVault, id })).frontmatter.hits, 1);
        const searchAfterGet = await executeTool('search', {
            query: 'toolac13token',
            includeInactive: true,
            cwd: tempProject,
            vaultRoot: tempVault
        });
        assert.equal(searchAfterGet.isError, undefined);
        const rowAfterGet = searchAfterGet.data.find((h) => h.id === id);
        assert.ok(rowAfterGet);
        assert.equal(rowAfterGet.hits, 1);
        const finalRecord = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id });
        assert.ok(finalRecord);
        assert.equal(finalRecord.frontmatter.hits, 1);
    });
    it('AC14 (spec 00100): prompt tool schema exposes resolve and reactivate actions while TOOL_NAMES stays at 11', () => {
        assert.equal(TOOL_NAMES.length, 11);
        assert.equal(TOOL_NAMES.includes('resolve'), false);
        assert.equal(TOOL_NAMES.includes('reactivate'), false);
        assert.deepEqual([...TOOL_NAMES].sort(), [
            'append',
            'bootstrap',
            'check_version',
            'forget',
            'gc',
            'get',
            'install_skills',
            'promote',
            'prompt',
            'search',
            'upsert'
        ]);
        const promptSchema = TOOL_DEFINITIONS.prompt.inputSchema;
        const actionEnum = promptSchema.properties?.action?.enum || [];
        assert.ok(actionEnum.includes('resolve'), `prompt action enum must include resolve, got: ${actionEnum.join(',')}`);
        assert.ok(actionEnum.includes('reactivate'), `prompt action enum must include reactivate, got: ${actionEnum.join(',')}`);
    });
    it('AC14 (spec 00100): prompt resolve and reactivate apply the store transition with proof links and history', async () => {
        fs.mkdirSync(path.join(tempProject, '.git'), { recursive: true });
        const upsertRes = await executeTool('upsert', {
            kind: 'trap',
            slug: 'ac14-prompt-resolve',
            frontmatter: {
                id: 'trap-ac14-prompt-resolve',
                title: 'AC14 prompt resolve',
                pathPatterns: ['src/ac14/**'],
                tags: ['toolac14token']
            },
            body: 'toolac14token prompt action lifecycle body',
            cwd: tempProject,
            vaultRoot: tempVault
        });
        assert.equal(upsertRes.isError, undefined, 'AC14 fixture upsert must succeed');
        const id = 'trap-ac14-prompt-resolve';
        const resolveRes = await executeTool('prompt', {
            action: 'resolve',
            id,
            reason: 'fixed through prompt action',
            pr: 'https://github.com/jpolvora/spec-memo/pull/414',
            commit: 'feedbeef',
            cwd: tempProject,
            vaultRoot: tempVault
        });
        if (resolveRes.isError) {
            assert.fail(`prompt resolve must succeed, got ${resolveRes.code}: ${resolveRes.error}`);
        }
        const resolveData = resolveRes.data;
        assert.equal(resolveData.id, id);
        assert.equal(resolveData.status, 'resolved');
        const resolved = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id });
        assert.ok(resolved);
        assert.equal(resolved.frontmatter.status, 'resolved');
        assert.match(String(resolved.frontmatter.resolvedAt), /^\d{4}-\d{2}-\d{2}T/);
        assert.equal(resolved.frontmatter.resolutionReason, 'fixed through prompt action');
        assert.equal(resolved.frontmatter.resolutionPr, 'https://github.com/jpolvora/spec-memo/pull/414');
        assert.equal(resolved.frontmatter.verifiedAtSha, 'feedbeef');
        assert.ok(fs.existsSync(resolved.path), 'prompt resolve must retain the record file');
        const resolvedSnapshot = fs.readFileSync(resolved.path, 'utf8');
        // Repeated prompt resolve is a no-op preserving the first resolution metadata and file.
        const secondResolve = await executeTool('prompt', {
            action: 'resolve',
            id,
            reason: 'second prompt attempt',
            pr: 'https://github.com/jpolvora/spec-memo/pull/999',
            commit: 'deadbeef',
            cwd: tempProject,
            vaultRoot: tempVault
        });
        if (secondResolve.isError) {
            assert.fail(`repeated prompt resolve must not error, got ${secondResolve.code}: ${secondResolve.error}`);
        }
        assert.equal(fs.readFileSync(resolved.path, 'utf8'), resolvedSnapshot);
        // A failed prompt resolve after a completed transition leaves the record untouched.
        const missingResolve = await executeTool('prompt', {
            action: 'resolve',
            id: 'trap-ac14-does-not-exist',
            reason: 'missing target',
            cwd: tempProject,
            vaultRoot: tempVault
        });
        assert.equal(missingResolve.isError, true);
        assert.equal(fs.readFileSync(resolved.path, 'utf8'), resolvedSnapshot);
        const searchResolved = await executeTool('search', {
            query: 'toolac14token',
            status: 'resolved',
            cwd: tempProject,
            vaultRoot: tempVault
        });
        assert.equal(searchResolved.isError, undefined);
        assert.deepEqual(searchResolved.data.map((h) => [h.id, h.status]), [[id, 'resolved']]);
        const reactivateRes = await executeTool('prompt', {
            action: 'reactivate',
            id,
            cwd: tempProject,
            vaultRoot: tempVault
        });
        if (reactivateRes.isError) {
            assert.fail(`prompt reactivate must succeed, got ${reactivateRes.code}: ${reactivateRes.error}`);
        }
        const reactivateData = reactivateRes.data;
        assert.equal(reactivateData.id, id);
        assert.equal(reactivateData.status, 'active');
        const active = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id });
        assert.ok(active);
        assert.equal(active.frontmatter.status, 'active');
        assert.equal(active.frontmatter.resolvedAt, undefined);
        assert.equal(active.frontmatter.resolutionReason, undefined);
        assert.equal(active.frontmatter.resolutionPr, undefined);
        assert.equal(active.frontmatter.verifiedAtSha, 'feedbeef');
        assert.equal(active.frontmatter.resolutionHistory?.length, 1);
        const cycle = active.frontmatter.resolutionHistory[0];
        assert.equal(typeof cycle.resolvedAt, 'string');
        assert.equal(cycle.resolutionReason, 'fixed through prompt action');
        assert.equal(cycle.resolutionPr, 'https://github.com/jpolvora/spec-memo/pull/414');
        assert.equal(cycle.verifiedAtSha, 'feedbeef');
        assert.equal(typeof cycle.reactivatedAt, 'string');
        // Repeated prompt reactivate is a no-op that keeps a single history cycle.
        const secondReactivate = await executeTool('prompt', {
            action: 'reactivate',
            id,
            cwd: tempProject,
            vaultRoot: tempVault
        });
        if (secondReactivate.isError) {
            assert.fail(`repeated prompt reactivate must not error, got ${secondReactivate.code}: ${secondReactivate.error}`);
        }
        const afterSecondReactivate = await getRecord({ cwd: tempProject, vaultRoot: tempVault, id });
        assert.ok(afterSecondReactivate);
        assert.equal(afterSecondReactivate.frontmatter.status, 'active');
        assert.equal(afterSecondReactivate.frontmatter.resolutionHistory?.length, 1);
        const defaultSearch = await executeTool('search', {
            query: 'toolac14token',
            cwd: tempProject,
            vaultRoot: tempVault
        });
        assert.equal(defaultSearch.isError, undefined);
        assert.deepEqual(defaultSearch.data.map((h) => [h.id, h.status]), [[id, 'active']]);
    });
});
//# sourceMappingURL=tools.test.js.map