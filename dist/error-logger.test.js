import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { resolveErrorLogPath, formatErrorReport, logErrorReport, readErrorLogs, clearErrorLogs, listErrorLogEntries, deleteErrorLogEntries, parseErrorLogDeleteBody, ERROR_LOG_SCAN_MAX_BYTES, ERROR_LOG_MAX_BYTES } from './error-logger.js';
describe('Error Logger Subsystem', () => {
    let testVaultRoot;
    let originalEnv;
    beforeEach(() => {
        testVaultRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-error-log-test-'));
        originalEnv = process.env.SPEC_MEMO_ERROR_LOG;
        delete process.env.SPEC_MEMO_ERROR_LOG;
    });
    afterEach(() => {
        if (originalEnv !== undefined) {
            process.env.SPEC_MEMO_ERROR_LOG = originalEnv;
        }
        else {
            delete process.env.SPEC_MEMO_ERROR_LOG;
        }
        if (fs.existsSync(testVaultRoot)) {
            fs.rmSync(testVaultRoot, { recursive: true, force: true });
        }
    });
    it('resolves default path to <vaultRoot>/error.logs', () => {
        const resolved = resolveErrorLogPath(testVaultRoot);
        assert.strictEqual(resolved, path.join(testVaultRoot, 'error.logs'));
    });
    it('respects SPEC_MEMO_ERROR_LOG environment variable', () => {
        const customEnvPath = path.join(testVaultRoot, 'custom-env.logs');
        process.env.SPEC_MEMO_ERROR_LOG = customEnvPath;
        const resolved = resolveErrorLogPath(testVaultRoot);
        assert.strictEqual(resolved, path.resolve(customEnvPath));
    });
    it('prioritizes explicit customPath argument over env var and default', () => {
        const customArgPath = path.join(testVaultRoot, 'custom-arg.logs');
        process.env.SPEC_MEMO_ERROR_LOG = path.join(testVaultRoot, 'ignored-env.logs');
        const resolved = resolveErrorLogPath(testVaultRoot, customArgPath);
        assert.strictEqual(resolved, path.resolve(customArgPath));
    });
    it('formats ErrorReport with all metadata and stack traces', () => {
        const err = new Error('Test connection reset');
        const report = {
            timestamp: '2026-08-26T20:00:00.000Z',
            level: 'ERROR',
            subsystem: 'sse-server',
            port: 3000,
            host: '127.0.0.1',
            mode: 'hybrid',
            endpoint: '/api/sync/push',
            method: 'POST',
            projectId: 'test-project-123',
            clientIp: '127.0.0.1',
            error: err,
            context: {
                payloadSize: 1024,
                dryRun: false
            }
        };
        const formatted = formatErrorReport(report);
        assert(formatted.includes('[2026-08-26T20:00:00.000Z] [ERROR] [sse-server] (Port: 3000, Host: 127.0.0.1, Mode: hybrid)'));
        assert(formatted.includes('Endpoint:    POST /api/sync/push'));
        assert(formatted.includes('Project ID:  test-project-123'));
        assert(formatted.includes('Client IP:   127.0.0.1'));
        assert(formatted.includes('Error:       Test connection reset'));
        assert(formatted.includes('Stack Trace:'));
        assert(formatted.includes('Context Details:'));
        assert(formatted.includes('"payloadSize": 1024'));
        assert(formatted.includes('================================================================================'));
    });
    it('redacts secrets (bearer tokens, API keys, private keys) from error report', () => {
        const secretToken = 'Bearer secret-token-value-12345678901234567890';
        const secretError = new Error(`Authentication failure with ${secretToken}`);
        const report = {
            subsystem: 'status-server',
            port: 3001,
            error: secretError,
            context: {
                authorization: 'Bearer supersecrettokenvalue12345678901234567890',
                apiKey: 'api_key="12345678901234567890"'
            }
        };
        const formatted = formatErrorReport(report);
        assert(!formatted.includes('secret-token-value-12345678901234567890'));
        assert(!formatted.includes('supersecrettokenvalue12345678901234567890'));
        assert(formatted.includes('[REDACTED:'));
    });
    it('sanitizes short bearer tokens, headers, and query parameters from context', () => {
        const report = {
            subsystem: 'sse-server',
            port: 3000,
            error: 'Unauthorized access',
            context: {
                headers: {
                    authorization: 'Bearer short-123',
                    cookie: 'session_id=abcdef123',
                    'x-api-key': 'shortkey'
                },
                query: {
                    token: 'short-query-token',
                    authToken: 'another-token',
                    project: 'test-proj'
                },
                password: 'cleartext-password'
            }
        };
        const formatted = formatErrorReport(report);
        assert(!formatted.includes('short-123'));
        assert(!formatted.includes('abcdef123'));
        assert(!formatted.includes('shortkey'));
        assert(!formatted.includes('short-query-token'));
        assert(!formatted.includes('another-token'));
        assert(!formatted.includes('cleartext-password'));
        assert(formatted.includes('"project": "test-proj"'));
    });
    it('redacts user:pass in vault-git context gitArgs', () => {
        const report = {
            subsystem: 'vault-git',
            error: new Error('git remote add failed'),
            context: {
                phase: 'init',
                gitArgs: ['remote', 'add', 'origin', 'http://alice:secret@host/vault.git']
            }
        };
        const formatted = formatErrorReport(report);
        assert.equal(formatted.includes('secret'), false);
        assert.equal(formatted.includes('alice'), false);
        assert.ok(formatted.includes('***:***@'));
    });
    it('appends multiple error reports to error.logs without overwriting', () => {
        logErrorReport({
            subsystem: 'sse-server',
            port: 3000,
            error: 'First failure'
        }, { vaultRoot: testVaultRoot });
        logErrorReport({
            subsystem: 'status-server',
            port: 3001,
            error: 'Second failure'
        }, { vaultRoot: testVaultRoot });
        const content = readErrorLogs(testVaultRoot);
        assert(content.includes('First failure'));
        assert(content.includes('Second failure'));
        assert(content.includes('[sse-server]'));
        assert(content.includes('[status-server]'));
    });
    it('clearErrorLogs safely removes the log file', () => {
        logErrorReport({
            subsystem: 'sse-server',
            port: 3000,
            error: 'A transient issue'
        }, { vaultRoot: testVaultRoot });
        assert(fs.existsSync(path.join(testVaultRoot, 'error.logs')));
        clearErrorLogs(testVaultRoot);
        assert(!fs.existsSync(path.join(testVaultRoot, 'error.logs')));
        assert.strictEqual(readErrorLogs(testVaultRoot), '');
    });
    it('parseErrorLogDeleteBody rejects empty, duplicate, and oversized ids', () => {
        assert.throws(() => parseErrorLogDeleteBody({ ids: [] }));
        assert.throws(() => parseErrorLogDeleteBody({ ids: ['elog-0', 'elog-0'] }));
        assert.throws(() => parseErrorLogDeleteBody({ ids: ['not-an-id'] }));
        const ok = parseErrorLogDeleteBody({ ids: ['elog-abc123def456'] });
        assert.deepStrictEqual(ok.ids, ['elog-abc123def456']);
    });
    it('deleteErrorLogEntries removes matching blocks and counts missing ids', () => {
        logErrorReport({ subsystem: 'cli', error: 'keep-me', level: 'WARN' }, { vaultRoot: testVaultRoot });
        logErrorReport({ subsystem: 'cli', error: 'drop-me', level: 'ERROR' }, { vaultRoot: testVaultRoot });
        const list = listErrorLogEntries(testVaultRoot);
        const drop = list.items.find((i) => i.error.includes('drop-me'));
        const keep = list.items.find((i) => i.error.includes('keep-me'));
        assert.ok(drop && keep);
        const missing = deleteErrorLogEntries(testVaultRoot, ['elog-9999']);
        assert.strictEqual(missing.deleted, 0);
        assert.strictEqual(missing.missing, 1);
        assert.strictEqual(missing.deleted + missing.missing, 1);
        const gone = deleteErrorLogEntries(testVaultRoot, [drop.id]);
        assert.strictEqual(gone.deleted, 1);
        assert.strictEqual(gone.missing, 0);
        const after = listErrorLogEntries(testVaultRoot);
        assert.strictEqual(after.total, 1);
        assert.ok(after.items[0].error.includes('keep-me'));
        const emptyFile = deleteErrorLogEntries(path.join(testVaultRoot, 'no-such-vault'), ['elog-0']);
        assert.strictEqual(emptyFile.deleted, 0);
        assert.strictEqual(emptyFile.missing, 1);
    });
    it('deleteErrorLogEntries preserves unread prefix when the file exceeds the scan cap', () => {
        const marker = 'KEEP-PREFIX-BYTES';
        const logPath = path.join(testVaultRoot, 'error.logs');
        const prefix = Buffer.concat([Buffer.from(marker), Buffer.alloc(ERROR_LOG_SCAN_MAX_BYTES, 0x61)]);
        const report = formatErrorReport({
            subsystem: 'cli',
            error: 'tail-only-delete-target',
            level: 'ERROR'
        });
        fs.writeFileSync(logPath, Buffer.concat([prefix, Buffer.from('\n' + report, 'utf8')]));
        const list = listErrorLogEntries(testVaultRoot);
        assert.ok(list.truncated);
        assert.ok(list.items.some((i) => i.error.includes('tail-only-delete-target')));
        const id = list.items.find((i) => i.error.includes('tail-only-delete-target')).id;
        const result = deleteErrorLogEntries(testVaultRoot, [id]);
        assert.strictEqual(result.deleted, 1);
        const after = fs.readFileSync(logPath, 'utf8');
        assert.ok(after.startsWith(marker));
        assert.ok(!after.includes('tail-only-delete-target'));
    });
    it('rotates error.logs to a timestamped backup when the file exceeds the cap', () => {
        const logPath = path.join(testVaultRoot, 'error.logs');
        fs.writeFileSync(logPath, 'x'.repeat(ERROR_LOG_MAX_BYTES), 'utf8');
        logErrorReport({ subsystem: 'cli', error: 'after-rotate', level: 'WARN' }, { vaultRoot: testVaultRoot });
        const backups = fs.readdirSync(testVaultRoot).filter((f) => f.startsWith('error.logs.') && f.endsWith('.bak'));
        assert.ok(backups.length >= 1);
        const current = fs.readFileSync(logPath, 'utf8');
        assert.ok(current.includes('after-rotate'));
        assert.ok(current.length < ERROR_LOG_MAX_BYTES);
    });
});
//# sourceMappingURL=error-logger.test.js.map