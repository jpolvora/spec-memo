import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from './mcp.js';
import { TOOL_NAMES } from './types.js';
import { closeIndex } from './indexer.js';
describe('MCP Server Integration', () => {
    let tempVault;
    let tempProject;
    let originalEnv;
    beforeEach(() => {
        tempVault = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-mcp-vault-'));
        tempProject = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-memo-mcp-proj-'));
        originalEnv = process.env.SPEC_MEMO_ROOT;
        process.env.SPEC_MEMO_ROOT = tempVault;
    });
    afterEach(() => {
        closeIndex(tempVault);
        if (originalEnv !== undefined) {
            process.env.SPEC_MEMO_ROOT = originalEnv;
        }
        else {
            delete process.env.SPEC_MEMO_ROOT;
        }
        fs.rmSync(tempVault, { recursive: true, force: true });
        fs.rmSync(tempProject, { recursive: true, force: true });
    });
    it('should list all 11 tools via MCP handshake', async () => {
        const server = createMcpServer();
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: 'test-client', version: '1.0.0' });
        await server.connect(serverTransport);
        await client.connect(clientTransport);
        const toolsResult = await client.listTools();
        assert.ok(toolsResult.tools);
        assert.equal(toolsResult.tools.length, 11);
        const toolNames = toolsResult.tools.map((t) => t.name);
        for (const name of TOOL_NAMES) {
            assert.ok(toolNames.includes(name), `Expected MCP server to expose tool: ${name}`);
        }
        await client.close();
        await server.close();
    });
    it('should handle tool call and return UNKNOWN_TOOL error for invalid tool name', async () => {
        const server = createMcpServer();
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: 'test-client', version: '1.0.0' });
        await server.connect(serverTransport);
        await client.connect(clientTransport);
        const result = await client.callTool({
            name: 'non_existent_tool',
            arguments: {}
        });
        assert.equal(result.isError, true);
        const content = result.content;
        assert.ok(content && content.length > 0);
        assert.equal(content[0].type, 'text');
        const parsed = JSON.parse(content[0].text);
        assert.equal(parsed.isError, true);
        assert.equal(parsed.code, 'UNKNOWN_TOOL');
        await client.close();
        await server.close();
    });
    it('should successfully execute upsert, get, search, append, forget, bootstrap, and gc over MCP', async () => {
        const server = createMcpServer();
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: 'test-client', version: '1.0.0' });
        await server.connect(serverTransport);
        await client.connect(clientTransport);
        const upsertRes = await client.callTool({
            name: 'upsert',
            arguments: {
                kind: 'trap',
                slug: 'mcp-test-trap',
                frontmatter: { id: 'mcp-test-trap', title: 'MCP Trap' },
                body: 'MCP test body'
            }
        });
        assert.equal(upsertRes.isError, undefined);
        const getRes = await client.callTool({
            name: 'get',
            arguments: {
                id: 'mcp-test-trap'
            }
        });
        assert.equal(getRes.isError, undefined);
        const content = getRes.content;
        assert.ok(content && content.length > 0);
        const parsed = JSON.parse(content[0].text);
        assert.equal(parsed.frontmatter.id, 'mcp-test-trap');
        // Test search tool over MCP
        const searchRes = await client.callTool({
            name: 'search',
            arguments: {
                query: 'MCP'
            }
        });
        assert.equal(searchRes.isError, undefined);
        const searchContent = searchRes.content;
        assert.ok(searchContent && searchContent.length > 0);
        const searchHits = JSON.parse(searchContent[0].text);
        assert.ok(Array.isArray(searchHits));
        assert.ok(searchHits.some((h) => h.id === 'mcp-test-trap'));
        // Test bootstrap tool over MCP
        const bootRes = await client.callTool({
            name: 'bootstrap',
            arguments: {
                cwd: tempProject
            }
        });
        assert.equal(bootRes.isError, undefined);
        const bootContent = bootRes.content;
        assert.ok(bootContent && bootContent.length > 0);
        const bootData = JSON.parse(bootContent[0].text);
        assert.ok(bootData.projectId);
        assert.equal(typeof bootData.truncated, 'boolean');
        // Test append tool over MCP
        const appendRes = await client.callTool({
            name: 'append',
            arguments: {
                event: 'MCP append event test'
            }
        });
        assert.equal(appendRes.isError, undefined);
        const appendContent = appendRes.content;
        const appendData = JSON.parse(appendContent[0].text);
        assert.ok(appendData.id.startsWith('log-'));
        // Test forget tool over MCP
        const forgetRes = await client.callTool({
            name: 'forget',
            arguments: {
                id: 'mcp-test-trap'
            }
        });
        assert.equal(forgetRes.isError, undefined);
        const forgetContent = forgetRes.content;
        const forgetData = JSON.parse(forgetContent[0].text);
        assert.equal(forgetData.status, 'archived');
        // Test gc tool over MCP
        const gcRes = await client.callTool({
            name: 'gc',
            arguments: {
                dryRun: true
            }
        });
        assert.equal(gcRes.isError, undefined);
        const gcContent = gcRes.content;
        const gcData = JSON.parse(gcContent[0].text);
        assert.equal(gcData.dryRun, true);
        // Test parameter pre-validation failure returns isError over MCP without crash
        const invalidGetRes = await client.callTool({
            name: 'get',
            arguments: {}
        });
        assert.equal(invalidGetRes.isError, true);
        const errContent = invalidGetRes.content;
        const errData = JSON.parse(errContent[0].text);
        assert.equal(errData.code, 'INVALID_ARGUMENTS');
        // Test upsert tool with stringified JSON frontmatter
        const jsonStrUpsertRes = await client.callTool({
            name: 'upsert',
            arguments: {
                kind: 'trap',
                slug: 'mcp-json-str-trap',
                frontmatter: JSON.stringify({ id: 'mcp-json-str-trap', title: 'Stringified JSON Trap', severity: 'medium' }),
                body: 'DO NOT fail on stringified frontmatter. INSTEAD DO parse it.'
            }
        });
        assert.equal(jsonStrUpsertRes.isError, undefined);
        // Test search with stringified kinds, tags, and hitIds
        const stringifiedSearchRes = await client.callTool({
            name: 'search',
            arguments: {
                query: 'stringified',
                kinds: JSON.stringify(['trap']),
                tags: JSON.stringify(['test-tag']),
                hitIds: JSON.stringify(['mcp-json-str-trap'])
            }
        });
        assert.equal(stringifiedSearchRes.isError, undefined);
        // Test prompt with stringified tags and linkedPaths
        const promptRecordRes = await client.callTool({
            name: 'prompt',
            arguments: {
                action: 'record',
                body: 'Testing stringified arrays in prompt',
                tags: JSON.stringify(['prompt-tag-1', 'prompt-tag-2']),
                linkedPaths: JSON.stringify(['src/tools.ts'])
            }
        });
        assert.equal(promptRecordRes.isError, undefined);
        // Test prompt tool action: session without sessionId (lists sessions)
        const listSessRes = await client.callTool({
            name: 'prompt',
            arguments: {
                action: 'session',
                limit: 10
            }
        });
        assert.equal(listSessRes.isError, undefined);
        await client.close();
        await server.close();
    });
});
//# sourceMappingURL=mcp.test.js.map