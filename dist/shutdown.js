/**
 * `memo shutdown` — graceful stop for orphaned memo serve processes.
 *
 * Editors/IDEs do not always stop the spec-memo MCP server on exit, leaving
 * stdio/SSE instances holding the vault lock. This module discovers running
 * memo serve processes by command line, asks each to exit gracefully
 * (SIGTERM, so its own SIGINT/SIGTERM handlers run `close()` plus the
 * fail-open `flushOnShutdown`), waits, and force-terminates survivors.
 *
 * Spec: `.agents/specs/0053-memo-shutdown.spec.md` (issue #56).
 * v1 uses command-line discovery plus OS signals only: no PID files,
 * no HTTP shutdown endpoint, local processes only.
 */
import { execFile } from 'node:child_process';
import { getShutdownFlushMs } from './vault.js';
const SERVE_TOKEN_RE = /(^|\s)(serve|server|mcp|start\s+(server|mcp|serve)|restart\s+(server|mcp|serve))(\s|$)/i;
const CANVAS_TOKEN_RE = /canvas/i;
const MONITOR_TOKEN_RE = /(^|\s)(monitor|status-monitor|start\s+(monitor|status|status-monitor)|restart\s+(monitor|status|status-monitor))(\s|$)/i;
function normalizedCommand(command) {
    return command.replace(/\\/g, '/');
}
/**
 * Redact bearer material before a discovered command line is reported
 * (stdout or --json). A serve instance started with `--auth-token` on the
 * command line must never have the secret echoed into terminal scrollback,
 * CI logs, or JSON artifacts (#58 review).
 */
export function redactCommandForDisplay(command) {
    return String(command).replace(/(--auth-?token[=\s]+)([^\s"']+)/gi, '$1[REDACTED]');
}
/**
 * True when a command line belongs to the memo serve family: it must contain
 * a spec-memo server marker (`spec-memo` plus `dist/cli.js` or `dist/mcp.js`)
 * AND the standalone `serve` token. Plain `node` work (`ng serve`,
 * `yarn dev`, `yarn test`) never qualifies.
 */
export function isMemoServeCommand(command) {
    if (!command)
        return false;
    const norm = normalizedCommand(command);
    if (!norm.toLowerCase().includes('spec-memo'))
        return false;
    if (!norm.includes('dist/cli.js') && !norm.includes('dist/mcp.js'))
        return false;
    return SERVE_TOKEN_RE.test(norm);
}
/** True for `memo canvas` graph UI processes (spec-memo marker required). */
export function isCanvasCommand(command) {
    if (!command)
        return false;
    const norm = normalizedCommand(command);
    if (!norm.toLowerCase().includes('spec-memo'))
        return false;
    if (!norm.includes('dist/cli.js') && !norm.includes('dist/mcp.js'))
        return false;
    return CANVAS_TOKEN_RE.test(norm);
}
/** True for `memo monitor` / `memo start monitor` dashboard processes (spec-memo marker required). */
export function isMonitorCommand(command) {
    if (!command)
        return false;
    const norm = normalizedCommand(command);
    if (!norm.toLowerCase().includes('spec-memo'))
        return false;
    if (!norm.includes('dist/cli.js') && !norm.includes('dist/mcp.js'))
        return false;
    return MONITOR_TOKEN_RE.test(norm);
}
export function classifyMemoCommand(command) {
    if (!command)
        return null;
    const norm = normalizedCommand(command);
    // Never target a stop or shutdown command
    if (/(^|\s)(stop|shutdown)(\s|$)/i.test(norm))
        return null;
    // Never target a shell wrapper process (pwsh, powershell, cmd, bash, sh, zsh)
    if (/(^|[/\\])(pwsh|powershell|cmd|bash|sh|zsh)(\.exe)?(\s|$)/i.test(norm))
        return null;
    // Serve first: a serve orphan whose vault path contains `canvas` or `monitor` is still a
    // serve process and must not be hidden by other classifiers.
    if (isMemoServeCommand(command))
        return 'serve';
    if (isCanvasCommand(command))
        return 'canvas';
    if (isMonitorCommand(command))
        return 'monitor';
    return null;
}
function normalizedRoot(root) {
    return root.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}
function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
/**
 * True when a command line serves the scoped vault root. Requires a
 * path-segment boundary after the root so a sibling prefix
 * (`.../.spec-memo-backup`) never matches a scope of `.../.spec-memo` (#58).
 */
export function matchesScopeRoot(command, scopeRoot) {
    const hay = normalizedCommand(command).toLowerCase();
    return new RegExp(`${escapeRegExp(scopeRoot)}(?=[/\\s"']|$)`).test(hay);
}
/**
 * Check whether a command line matches an explicit port filter, either
 * via an explicit `--port <n>` / `--status-port <n>` argument or falling back
 * to the default port of that service scope.
 */
export function matchesScopePort(command, scope, port) {
    const norm = normalizedCommand(command);
    const portMatch = norm.match(/--port[=\s]+(\d+)/i);
    if (portMatch) {
        return parseInt(portMatch[1], 10) === port;
    }
    const statusPortMatch = norm.match(/--status-port[=\s]+(\d+)/i);
    if (statusPortMatch && parseInt(statusPortMatch[1], 10) === port) {
        return true;
    }
    const defaultPortMap = {
        serve: 3123,
        monitor: 3124,
        canvas: 3125
    };
    return defaultPortMap[scope] === port;
}
/**
 * Filter a raw process list down to shutdown targets. Never returns PID 0/1.
 * The invoking PID is reported as `skipped-self` when it would otherwise
 * match, so the invoker can never kill itself.
 */
export function filterShutdownTargets(processes, options = {}) {
    const currentPid = options.currentPid ?? process.pid;
    const scopeRoot = options.vaultRoot ? normalizedRoot(options.vaultRoot) : undefined;
    const targets = [];
    const skippedSelf = [];
    for (const proc of processes) {
        if (!Number.isInteger(proc.pid) || proc.pid <= 1)
            continue;
        if (!proc.command)
            continue;
        const scope = classifyMemoCommand(proc.command);
        if (!scope)
            continue;
        if (options.scope) {
            if (scope !== options.scope)
                continue;
        }
        else {
            if (scope === 'canvas' && !options.includeCanvas)
                continue;
            if (scope === 'monitor' && !options.includeMonitor)
                continue;
        }
        if (scopeRoot && !matchesScopeRoot(proc.command, scopeRoot)) {
            continue;
        }
        if (options.port) {
            if (!matchesScopePort(proc.command, scope, options.port)) {
                continue;
            }
        }
        if (proc.pid === currentPid) {
            skippedSelf.push({
                pid: proc.pid,
                command: proc.command,
                scope,
                result: 'skipped-self',
                reason: 'invoking process never kills itself'
            });
            continue;
        }
        targets.push({ pid: proc.pid, command: proc.command, scope });
    }
    return { targets, skippedSelf };
}
/** Effective wait: explicit `--timeout-ms`, else `SPEC_MEMO_SYNC_TIMEOUT_MS`, else 8000 ms. */
export function resolveShutdownTimeoutMs(explicitMs) {
    if (explicitMs !== undefined && Number.isFinite(explicitMs) && explicitMs > 0) {
        return Math.floor(explicitMs);
    }
    return getShutdownFlushMs();
}
export const defaultSignalOps = {
    kill: (pid, signal) => {
        process.kill(pid, signal);
    },
    isAlive: (pid) => {
        try {
            process.kill(pid, 0);
            return true;
        }
        catch (err) {
            // EPERM: process exists but is not killable by us — still alive.
            return err?.code === 'EPERM';
        }
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms))
};
const POLL_INTERVAL_MS = 100;
const FORCE_CONFIRM_MS = 1000;
function errnoOf(err) {
    return err?.code;
}
async function waitForExit(pid, timeoutMs, ops) {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    for (;;) {
        if (!ops.isAlive(pid))
            return true;
        if (Date.now() >= deadline)
            return ops.isAlive(pid) === false;
        await ops.sleep(Math.min(POLL_INTERVAL_MS, Math.max(0, deadline - Date.now())));
    }
}
async function stopOneTarget(target, options, ops, verifyTarget) {
    const base = { pid: target.pid, command: target.command, scope: target.scope };
    if (options.dryRun) {
        return { ...base, result: 'skipped', reason: 'dry-run: no action taken' };
    }
    if (!ops.isAlive(target.pid)) {
        return { ...base, result: 'already-exited' };
    }
    // Revalidate identity before any lethal signal: the pid may have been
    // recycled for an unrelated process during the graceful wait.
    const verified = async () => {
        if (!verifyTarget)
            return true;
        try {
            return await verifyTarget(target);
        }
        catch {
            return false;
        }
    };
    const unverified = () => ({
        ...base,
        result: 'skipped',
        reason: 'pid no longer matches a memo serve command; skipped force kill'
    });
    if (options.force) {
        if (!(await verified()))
            return unverified();
        try {
            ops.kill(target.pid, 'SIGKILL');
        }
        catch (err) {
            if (errnoOf(err) === 'ESRCH')
                return { ...base, result: 'already-exited' };
            return {
                ...base,
                result: 'failed',
                reason: `force kill failed: ${err instanceof Error ? err.message : String(err)}`
            };
        }
        const exited = await waitForExit(target.pid, FORCE_CONFIRM_MS, ops);
        return exited
            ? { ...base, result: 'stopped-forced' }
            : { ...base, result: 'failed', reason: 'process survived force termination' };
    }
    try {
        ops.kill(target.pid, 'SIGTERM');
    }
    catch (err) {
        if (errnoOf(err) === 'ESRCH')
            return { ...base, result: 'already-exited' };
        return {
            ...base,
            result: 'failed',
            reason: `graceful kill failed: ${err instanceof Error ? err.message : String(err)}`
        };
    }
    if (await waitForExit(target.pid, options.timeoutMs, ops)) {
        return { ...base, result: 'stopped-graceful' };
    }
    if (!(await verified()))
        return unverified();
    try {
        ops.kill(target.pid, 'SIGKILL');
    }
    catch (err) {
        if (errnoOf(err) === 'ESRCH')
            return { ...base, result: 'already-exited' };
        return {
            ...base,
            result: 'failed',
            reason: `force kill failed: ${err instanceof Error ? err.message : String(err)}`
        };
    }
    const exited = await waitForExit(target.pid, FORCE_CONFIRM_MS, ops);
    return exited
        ? { ...base, result: 'stopped-forced' }
        : { ...base, result: 'failed', reason: 'process survived force termination' };
}
function summarize(results) {
    const summary = {
        total: results.length,
        stoppedGraceful: 0,
        stoppedForced: 0,
        alreadyExited: 0,
        skipped: 0,
        failed: 0
    };
    for (const r of results) {
        switch (r.result) {
            case 'stopped-graceful':
                summary.stoppedGraceful++;
                break;
            case 'stopped-forced':
                summary.stoppedForced++;
                break;
            case 'already-exited':
                summary.alreadyExited++;
                break;
            case 'skipped-self':
            case 'skipped':
                summary.skipped++;
                break;
            case 'failed':
                summary.failed++;
                break;
        }
    }
    return summary;
}
function listWindowsProcesses() {
    return new Promise((resolve) => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        execFile('powershell', [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            'Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress -Depth 2'
        ], { timeout: 10000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
            if (err || !stdout.trim()) {
                resolve([]);
                return;
            }
            try {
                const parsed = JSON.parse(stdout);
                const rows = Array.isArray(parsed) ? parsed : [parsed];
                const out = [];
                for (const row of rows) {
                    const rec = row;
                    const pid = Number(rec.ProcessId);
                    if (!Number.isInteger(pid) || pid <= 0)
                        continue;
                    out.push({ pid, command: typeof rec.CommandLine === 'string' ? rec.CommandLine : '' });
                }
                resolve(out);
            }
            catch {
                resolve([]);
            }
        });
    });
}
function listPosixProcesses() {
    return new Promise((resolve) => {
        execFile('ps', ['-ax', '-o', 'pid=,args='], { timeout: 10000, maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
            if (err || !stdout.trim()) {
                resolve([]);
                return;
            }
            const out = [];
            for (const line of stdout.split('\n')) {
                const match = line.match(/^\s*(\d+)\s+(.*)$/);
                if (!match)
                    continue;
                out.push({ pid: Number(match[1]), command: (match[2] || '').trim() });
            }
            resolve(out);
        });
    });
}
/** Cross-platform process enumeration (pid + full command line). Fail-open: []. */
export async function listMemoProcesses() {
    try {
        if (process.platform === 'win32')
            return await listWindowsProcesses();
        return await listPosixProcesses();
    }
    catch {
        return [];
    }
}
/**
 * Discover memo serve targets and stop them. Never throws for discovery or
 * per-target failures — they are reported in the result array instead.
 * Exit code: 0 when nothing matched or every target settled; 1 otherwise.
 */
export async function runShutdown(options = {}) {
    const timeoutMs = resolveShutdownTimeoutMs(options.timeoutMs);
    const ops = options.signalOps ?? defaultSignalOps;
    const dryRun = options.dryRun === true;
    const force = options.force === true;
    const listFn = options.listProcesses ?? listMemoProcesses;
    let processes = [];
    try {
        processes = await listFn();
    }
    catch {
        processes = [];
    }
    const { targets, skippedSelf } = filterShutdownTargets(processes, {
        currentPid: options.currentPid,
        vaultRoot: options.vaultRoot,
        includeCanvas: options.includeCanvas,
        includeMonitor: options.includeMonitor,
        scope: options.scope,
        port: options.port
    });
    // Default pre-kill revalidation: confirm the pid still runs the same
    // command before SIGKILL. Fail-closed (skip) when identity cannot be
    // confirmed, so a recycled pid is never killed.
    const verifyTarget = options.verifyTarget ??
        (async (target) => {
            try {
                const current = await listFn();
                const found = current.find((p) => p.pid === target.pid);
                return !!found && found.command === target.command && classifyMemoCommand(found.command) === target.scope;
            }
            catch {
                return false;
            }
        });
    const results = [...skippedSelf];
    for (const target of targets) {
        try {
            results.push(await stopOneTarget(target, { timeoutMs, force, dryRun }, ops, verifyTarget));
        }
        catch (err) {
            results.push({
                pid: target.pid,
                command: target.command,
                scope: target.scope,
                result: 'failed',
                reason: err instanceof Error ? err.message : String(err)
            });
        }
    }
    const summary = summarize(results);
    const ok = summary.failed === 0;
    return {
        report: { ok, dryRun, timeoutMs, targets: results, summary },
        exitCode: ok ? 0 : 1
    };
}
//# sourceMappingURL=shutdown.js.map