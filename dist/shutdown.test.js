import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { classifyMemoCommand, filterShutdownTargets, isCanvasCommand, isMemoServeCommand, isMonitorCommand, matchesScopePort, matchesScopeRoot, redactCommandForDisplay, resolveShutdownTimeoutMs, runShutdown } from './shutdown.js';
import { runCli } from './cli.js';
const SERVE_POSIX = 'node /opt/spec-memo/dist/cli.js serve --vaultRoot /home/dev/.spec-memo';
const SERVE_SSE = 'node /opt/spec-memo/dist/cli.js serve --sse --vaultRoot /home/dev/.spec-memo';
const SERVE_WIN = 'node C:\\Users\\jpolv\\AppData\\Roaming\\npm\\node_modules\\spec-memo\\dist\\cli.js serve --vaultRoot C:\\Users\\jpolv\\.spec-memo';
const SERVE_MCP = 'node /opt/spec-memo/dist/mcp.js serve --vaultRoot /home/dev/.spec-memo';
const CANVAS = 'node /opt/spec-memo/dist/cli.js canvas --port 3125';
const NG_SERVE = 'node /usr/local/bin/ng serve --port 4200';
const YARN_DEV = 'yarn dev';
const YARN_TEST = 'yarn test --watch';
function stubOps(initialAlive, ignoreTerm = []) {
    const alive = new Set(initialAlive);
    const ignore = new Set(ignoreTerm);
    const calls = [];
    return {
        calls,
        ops: {
            kill: (pid, signal) => {
                calls.push(`kill ${pid} ${signal}`);
                if (!alive.has(pid)) {
                    const err = new Error(`kill ESRCH`);
                    err.code = 'ESRCH';
                    throw err;
                }
                if (signal === 'SIGKILL' || !ignore.has(pid)) {
                    alive.delete(pid);
                }
            },
            isAlive: (pid) => alive.has(pid),
            sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20)))
        }
    };
}
describe('shutdown discovery filtering (spec 0053 AC2/AC3)', () => {
    it('matches memo serve family on posix, windows, sse, and mcp.js', () => {
        assert.equal(isMemoServeCommand(SERVE_POSIX), true);
        assert.equal(isMemoServeCommand(SERVE_SSE), true);
        assert.equal(isMemoServeCommand(SERVE_WIN), true);
        assert.equal(isMemoServeCommand(SERVE_MCP), true);
    });
    it('never matches unrelated node work', () => {
        assert.equal(isMemoServeCommand(NG_SERVE), false);
        assert.equal(isMemoServeCommand(YARN_DEV), false);
        assert.equal(isMemoServeCommand(YARN_TEST), false);
        assert.equal(isMemoServeCommand(''), false);
        assert.equal(isMemoServeCommand('node server.js'), false);
    });
    it('requires the spec-memo package marker for daemon commands', () => {
        assert.equal(isMemoServeCommand('node /opt/other/dist/cli.js serve'), false);
        assert.equal(isCanvasCommand('node /opt/other/dist/cli.js canvas'), false);
        assert.equal(isMonitorCommand('node /opt/other/dist/cli.js start monitor'), false);
    });
    it('classifies canvas separately and excludes it by default', () => {
        assert.equal(isCanvasCommand(CANVAS), true);
        assert.equal(classifyMemoCommand(CANVAS), 'canvas');
        assert.equal(classifyMemoCommand(SERVE_POSIX), 'serve');
        assert.equal(classifyMemoCommand(NG_SERVE), null);
        const procs = [
            { pid: 101, command: SERVE_POSIX },
            { pid: 102, command: CANVAS }
        ];
        const withoutCanvas = filterShutdownTargets(procs, { currentPid: 1 });
        assert.deepEqual(withoutCanvas.targets.map((t) => t.pid), [101]);
        const withCanvas = filterShutdownTargets(procs, { currentPid: 1, includeCanvas: true });
        assert.deepEqual(withCanvas.targets.map((t) => t.pid), [101, 102]);
        assert.equal(withCanvas.targets[1]?.scope, 'canvas');
    });
    it('classifies monitor separately and supports scope and port filtering', () => {
        const MONITOR = 'node /opt/spec-memo/dist/cli.js monitor --port 3124';
        const START_MONITOR = 'node /opt/spec-memo/dist/cli.js start monitor';
        const RESTART_MONITOR = 'node /opt/spec-memo/dist/cli.js restart monitor --port 4000';
        assert.equal(isMonitorCommand(MONITOR), true);
        assert.equal(isMonitorCommand(START_MONITOR), true);
        assert.equal(isMonitorCommand(RESTART_MONITOR), true);
        assert.equal(classifyMemoCommand(MONITOR), 'monitor');
        assert.equal(classifyMemoCommand(START_MONITOR), 'monitor');
        // Default shutdown excludes monitor
        const procs = [
            { pid: 201, command: SERVE_POSIX },
            { pid: 202, command: MONITOR },
            { pid: 203, command: CANVAS }
        ];
        const defaultTargets = filterShutdownTargets(procs, { currentPid: 1 });
        assert.deepEqual(defaultTargets.targets.map((t) => t.pid), [201]);
        // Explicit scope: 'monitor' targets only monitor
        const monitorOnly = filterShutdownTargets(procs, { currentPid: 1, scope: 'monitor' });
        assert.deepEqual(monitorOnly.targets.map((t) => t.pid), [202]);
        assert.equal(monitorOnly.targets[0]?.scope, 'monitor');
        // Explicit scope: 'canvas' targets only canvas
        const canvasOnly = filterShutdownTargets(procs, { currentPid: 1, scope: 'canvas' });
        assert.deepEqual(canvasOnly.targets.map((t) => t.pid), [203]);
        // Port filtering
        assert.equal(matchesScopePort(MONITOR, 'monitor', 3124), true);
        assert.equal(matchesScopePort(MONITOR, 'monitor', 9999), false);
        assert.equal(matchesScopePort(START_MONITOR, 'monitor', 3124), true); // default port
        assert.equal(matchesScopePort(CANVAS, 'canvas', 3125), true); // explicit or default
    });
    it('excludes pid 0/1, empty commands, and reports self as skipped-self', () => {
        const procs = [
            { pid: 0, command: SERVE_POSIX },
            { pid: 1, command: SERVE_POSIX },
            { pid: 200, command: '' },
            { pid: 201, command: SERVE_POSIX }
        ];
        const { targets, skippedSelf } = filterShutdownTargets(procs, { currentPid: 201 });
        assert.deepEqual(targets, []);
        assert.equal(skippedSelf.length, 1);
        assert.equal(skippedSelf[0]?.pid, 201);
        assert.equal(skippedSelf[0]?.result, 'skipped-self');
    });
    it('narrows by vaultRoot with normalized separators', () => {
        const procs = [
            { pid: 301, command: SERVE_WIN },
            { pid: 302, command: SERVE_POSIX }
        ];
        const scoped = filterShutdownTargets(procs, {
            currentPid: 1,
            vaultRoot: 'C:/Users/jpolv/.spec-memo'
        });
        assert.deepEqual(scoped.targets.map((t) => t.pid), [301]);
    });
    it('PR-58 review: canvas needs the spec-memo marker; serve wins over canvas path', () => {
        assert.equal(isCanvasCommand('node canvas-renderer.js'), false);
        assert.equal(isCanvasCommand('npm run canvas-test'), false);
        assert.equal(classifyMemoCommand('node canvas-renderer.js'), null);
        const serveInCanvasPath = 'node /opt/spec-memo/dist/cli.js serve --vaultRoot /home/dev/canvas-projects/.spec-memo';
        assert.equal(classifyMemoCommand(serveInCanvasPath), 'serve');
        const filtered = filterShutdownTargets([{ pid: 303, command: serveInCanvasPath }], { currentPid: 1 });
        assert.deepEqual(filtered.targets.map((t) => t.pid), [303]);
    });
    it('PR-58 review: scope requires a path boundary; tokens are redacted', () => {
        const root = '/home/dev/.spec-memo';
        assert.equal(matchesScopeRoot('node /opt/spec-memo/dist/cli.js serve --vaultRoot /home/dev/.spec-memo', root), true);
        assert.equal(matchesScopeRoot('node /opt/spec-memo/dist/cli.js serve --vaultRoot /home/dev/.spec-memo/', root), true);
        assert.equal(matchesScopeRoot('node /opt/spec-memo/dist/cli.js serve --vaultRoot /home/dev/.spec-memo-backup', root), false);
        assert.equal(redactCommandForDisplay('node a/dist/cli.js serve --auth-token s3cr3t --port 3123'), 'node a/dist/cli.js serve --auth-token [REDACTED] --port 3123');
        assert.equal(redactCommandForDisplay('node a/dist/cli.js serve --auth-token=s3cr3t'), 'node a/dist/cli.js serve --auth-token=[REDACTED]');
        assert.equal(redactCommandForDisplay(SERVE_POSIX), SERVE_POSIX);
    });
});
describe('shutdown stop paths (spec 0053 AC4/AC5/AC6)', () => {
    it('stops gracefully with SIGTERM when the target exits', async () => {
        const { ops, calls } = stubOps([401]);
        const { report, exitCode } = await runShutdown({
            listProcesses: async () => [{ pid: 401, command: SERVE_POSIX }],
            signalOps: ops,
            currentPid: 1,
            timeoutMs: 200
        });
        assert.equal(exitCode, 0);
        assert.equal(report.ok, true);
        assert.equal(report.targets[0]?.result, 'stopped-graceful');
        assert.ok(calls.some((c) => c === 'kill 401 SIGTERM'));
        assert.ok(!calls.some((c) => c.includes('SIGKILL')));
    });
    it('force-terminates survivors of the graceful window', async () => {
        const { ops, calls } = stubOps([402], [402]);
        const { report, exitCode } = await runShutdown({
            listProcesses: async () => [{ pid: 402, command: SERVE_POSIX }],
            signalOps: ops,
            currentPid: 1,
            timeoutMs: 30
        });
        assert.equal(exitCode, 0);
        assert.equal(report.targets[0]?.result, 'stopped-forced');
        assert.ok(calls.some((c) => c === 'kill 402 SIGTERM'));
        assert.ok(calls.some((c) => c === 'kill 402 SIGKILL'));
    });
    it('--force skips the graceful wait', async () => {
        const { ops, calls } = stubOps([403]);
        const { report } = await runShutdown({
            listProcesses: async () => [{ pid: 403, command: SERVE_POSIX }],
            signalOps: ops,
            currentPid: 1,
            force: true
        });
        assert.equal(report.targets[0]?.result, 'stopped-forced');
        assert.equal(calls[0], 'kill 403 SIGKILL');
    });
    it('--dry-run lists without killing and exits 0', async () => {
        const { ops, calls } = stubOps([404]);
        const { report, exitCode } = await runShutdown({
            listProcesses: async () => [{ pid: 404, command: SERVE_POSIX }],
            signalOps: ops,
            currentPid: 1,
            dryRun: true
        });
        assert.equal(exitCode, 0);
        assert.equal(report.dryRun, true);
        assert.equal(report.ok, true);
        assert.deepEqual(calls, []);
        assert.equal(report.targets[0]?.result, 'skipped');
    });
    it('reports already-exited for dead pids and failed for force survivors', async () => {
        const { ops } = stubOps([]);
        const exited = await runShutdown({
            listProcesses: async () => [{ pid: 405, command: SERVE_POSIX }],
            signalOps: ops,
            currentPid: 1
        });
        assert.equal(exited.report.targets[0]?.result, 'already-exited');
        assert.equal(exited.exitCode, 0);
        const stubborn = {
            kill: () => undefined,
            isAlive: () => true,
            sleep: () => Promise.resolve()
        };
        const failed = await runShutdown({
            listProcesses: async () => [{ pid: 406, command: SERVE_POSIX }],
            signalOps: stubborn,
            currentPid: 1,
            timeoutMs: 1,
            force: true
        });
        assert.equal(failed.report.targets[0]?.result, 'failed');
        assert.equal(failed.report.ok, false);
        assert.equal(failed.exitCode, 1);
    });
    it('empty run is idempotent with exit 0', async () => {
        const { ops } = stubOps([]);
        const { report, exitCode } = await runShutdown({
            listProcesses: async () => [],
            signalOps: ops,
            currentPid: 1
        });
        assert.equal(exitCode, 0);
        assert.equal(report.ok, true);
        assert.equal(report.summary.total, 0);
    });
    it('PR-58 review: recycled pid is revalidated before SIGKILL', async () => {
        const { ops, calls } = stubOps([407], [407]);
        const { report } = await runShutdown({
            listProcesses: async () => [{ pid: 407, command: SERVE_POSIX }],
            signalOps: ops,
            currentPid: 1,
            timeoutMs: 20,
            verifyTarget: () => false
        });
        assert.equal(report.targets[0]?.result, 'skipped');
        assert.match(report.targets[0]?.reason || '', /no longer matches/);
        assert.ok(calls.some((c) => c === 'kill 407 SIGTERM'));
        assert.ok(!calls.some((c) => c.includes('SIGKILL')));
    });
});
describe('shutdown timeout + CLI surface (spec 0053 AC1/AC9)', () => {
    it('resolves timeout as flag > env > 8000 default', () => {
        assert.equal(resolveShutdownTimeoutMs(250), 250);
        const prev = process.env.SPEC_MEMO_SYNC_TIMEOUT_MS;
        process.env.SPEC_MEMO_SYNC_TIMEOUT_MS = '1234';
        try {
            assert.equal(resolveShutdownTimeoutMs(), 1234);
        }
        finally {
            if (prev === undefined)
                delete process.env.SPEC_MEMO_SYNC_TIMEOUT_MS;
            else
                process.env.SPEC_MEMO_SYNC_TIMEOUT_MS = prev;
        }
        delete process.env.SPEC_MEMO_SYNC_TIMEOUT_MS;
        assert.equal(resolveShutdownTimeoutMs(), 8000);
        assert.equal(resolveShutdownTimeoutMs(-5), 8000);
    });
    it('memo --help lists shutdown under Utility Commands', async () => {
        let captured = '';
        const origLog = console.log;
        console.log = (...args) => {
            captured += args.map(String).join(' ') + '\n';
        };
        try {
            const code = await runCli(['--help']);
            assert.equal(code, 0);
            assert.match(captured, /shutdown/);
        }
        finally {
            console.log = origLog;
        }
    });
    it('memo shutdown --help exits 0', async () => {
        const code = await runCli(['shutdown', '--help']);
        assert.equal(code, 0);
    });
    it('rejects invalid --timeout-ms and unknown flags', async () => {
        assert.equal(await runCli(['shutdown', '--timeout-ms', 'abc']), 1);
        assert.equal(await runCli(['shutdown', '--timeout-ms=-5']), 1);
        assert.equal(await runCli(['shutdown', '--bogus-flag']), 1);
    });
    it('memo shutdown --dry-run --json emits ok/shape without killing', async () => {
        let captured = '';
        const origLog = console.log;
        console.log = (...args) => {
            captured += args.map(String).join(' ') + '\n';
        };
        try {
            const code = await runCli(['shutdown', '--dry-run', '--json']);
            assert.equal(code, 0);
            const payload = JSON.parse(captured.trim());
            assert.equal(payload.ok, true);
            assert.equal(payload.dryRun, true);
            assert.ok(typeof payload.timeoutMs === 'number');
            assert.ok(Array.isArray(payload.targets));
            assert.ok(typeof payload.summary.total === 'number');
        }
        finally {
            console.log = origLog;
        }
    });
});
//# sourceMappingURL=shutdown.test.js.map