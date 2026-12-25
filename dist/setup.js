import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { spawnSync } from 'node:child_process';
import { ensureVaultStructure, getVaultRoot, withVaultLockSync, writeBootstrapVaultRoot } from './vault.js';
import { resolveProjectIdentity } from './identity.js';
export const SUPPORTED_HOSTS = [
    'cursor',
    'vscode',
    'opencode',
    'antigravity',
    'claude',
    'generic',
    'dsh'
];
export const DSH_MCP_CLIENT_NAME = '@deepseek-ai/dsh-mcp-client';
export const DSH_PATCH_FILENAME = 'cordis.patch.yml';
export const DSH_DEFAULT_HTTP_URL = 'http://127.0.0.1:3123/sse';
export const DSH_PROFILE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const DSH_SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
export const DSH_AUTH_ENV_VAR = 'SPEC_MEMO_AUTH_TOKEN';
function dshError(message, code) {
    const err = new Error(message);
    err.code = code;
    return err;
}
export function getDshHome(override) {
    const raw = (override ?? process.env.DSH_HOME ?? '').trim();
    if (raw.length > 0) {
        return path.resolve(raw);
    }
    return path.join(os.homedir(), '.dsh');
}
export function validateDshProfile(profile) {
    if (!DSH_PROFILE_PATTERN.test(profile)) {
        throw dshError(`Invalid DSH profile '${profile}'. Use 1-64 chars of [A-Za-z0-9_-].`, 'DSH_PROFILE_INVALID');
    }
}
export function validateDshServerName(name) {
    if (!DSH_SERVER_NAME_PATTERN.test(name)) {
        throw dshError(`Invalid DSH serverName '${name}'. Use 1-32 chars of [A-Za-z0-9_-].`, 'DSH_SERVER_NAME_INVALID');
    }
}
export function validateDshTransport(value) {
    if (value !== 'stdio' && value !== 'streamable-http') {
        throw dshError(`Invalid DSH transport '${value}'. Supported: stdio, streamable-http.`, 'DSH_TRANSPORT_INVALID');
    }
}
export function resolveDshPatchPath(profile, dshHome) {
    if (!profile || profile.trim().length === 0) {
        throw dshError('DSH profile is required. Pass --profile <name>.', 'DSH_PROFILE_REQUIRED');
    }
    const clean = profile.trim();
    validateDshProfile(clean);
    const base = getDshHome(dshHome);
    return path.join(base, 'profiles', clean, DSH_PATCH_FILENAME);
}
export function getDshServerName(override) {
    const raw = (override ?? 'spec-memo').trim();
    if (raw.length === 0) {
        return 'spec-memo';
    }
    validateDshServerName(raw);
    return raw;
}
function yamlScalar(value) {
    if (value.length === 0) {
        return "''";
    }
    if (/^[A-Za-z0-9_./@+-]+$/.test(value) && !value.includes('://')) {
        return value;
    }
    if (/^[A-Za-z0-9_-]+$/.test(value)) {
        return value;
    }
    return `'${value.replace(/'/g, "''")}'`;
}
function yamlQuoted(value) {
    return `'${value.replace(/'/g, "''")}'`;
}
/**
 * Env entries every generated DSH stdio entry carries so the spawned
 * `memo serve` keeps its bearer token despite the harness credential scrub.
 */
export function dshStdioEnv() {
    return {
        [DSH_AUTH_ENV_VAR]: `!!js process.env.${DSH_AUTH_ENV_VAR}`,
        SPEC_MEMO_SSE_TOKEN: '!!js process.env.SPEC_MEMO_SSE_TOKEN'
    };
}
export function resolveDshCwd(opts) {
    const warnings = [];
    if (opts.projectRoot !== undefined) {
        const raw = opts.projectRoot.trim();
        if (raw.length === 0) {
            throw dshError('Invalid project root: empty path.', 'DSH_PROJECT_ROOT_INVALID');
        }
        const resolved = path.resolve(raw);
        let stat;
        try {
            stat = fs.statSync(resolved);
        }
        catch {
            throw dshError(`Invalid project root '${opts.projectRoot}': path does not exist.`, 'DSH_PROJECT_ROOT_INVALID');
        }
        if (!stat.isDirectory()) {
            throw dshError(`Invalid project root '${opts.projectRoot}': not a directory.`, 'DSH_PROJECT_ROOT_INVALID');
        }
        let identity;
        try {
            identity = resolveProjectIdentity(resolved, { vaultRoot: opts.vaultRoot });
        }
        catch {
            identity = { rootPath: resolved, projectId: 'local-unknown', isFallback: true };
        }
        const cwd = path.resolve(identity.rootPath);
        if (identity.isFallback) {
            warnings.push(`vault operations will bind to a fallback project (${identity.projectId}); pass --project-root <path> to bind the workspace project`);
        }
        return { cwd, warnings, projectId: identity.projectId, isFallback: identity.isFallback };
    }
    const probe = (opts.cwd ?? process.cwd()).trim() || process.cwd();
    let identity;
    try {
        identity = resolveProjectIdentity(probe, { vaultRoot: opts.vaultRoot });
    }
    catch {
        const fallback = path.resolve(probe);
        identity = { rootPath: fallback, projectId: 'local-unknown', isFallback: true };
    }
    const cwd = path.resolve(identity.rootPath);
    if (identity.isFallback) {
        warnings.push(`vault operations will bind to a fallback project (${identity.projectId}); pass --project-root <path> to bind the workspace project`);
    }
    return { cwd, warnings, projectId: identity.projectId, isFallback: identity.isFallback };
}
export function generateDshPatchObject(params) {
    const serverName = getDshServerName(params.serverName);
    validateDshTransport(params.transport);
    const id = `mcp-${serverName}`;
    if (params.transport === 'streamable-http') {
        const url = (params.url ?? DSH_DEFAULT_HTTP_URL).trim() || DSH_DEFAULT_HTTP_URL;
        let parsed;
        try {
            parsed = new URL(url);
        }
        catch {
            throw dshError(`Invalid DSH url '${url}': must include http:// or https://.`, 'DSH_URL_INVALID');
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw dshError(`Invalid DSH url protocol '${parsed.protocol}': only http:// and https:// are supported.`, 'DSH_URL_INVALID');
        }
        return [
            {
                insert: [
                    {
                        id,
                        name: DSH_MCP_CLIENT_NAME,
                        config: {
                            serverName,
                            transport: 'streamable-http',
                            url,
                            headers: { Authorization: '!!js process.env.SPEC_MEMO_AUTH_TOKEN' }
                        }
                    }
                ]
            }
        ];
    }
    const command = (params.command ?? 'memo').trim() || 'memo';
    const args = stripStatusAutostartArgs(params.args ?? ['serve']);
    const cwd = params.cwd ? path.resolve(params.cwd) : path.resolve(process.cwd());
    return [
        {
            insert: [
                {
                    id,
                    name: DSH_MCP_CLIENT_NAME,
                    config: { serverName, transport: 'stdio', command, args, env: dshStdioEnv(), cwd }
                }
            ]
        }
    ];
}
export function serializeDshPatch(patch) {
    const lines = [];
    for (const doc of patch) {
        lines.push('- insert:');
        for (const item of doc.insert) {
            lines.push(`    - id: ${yamlScalar(item.id)}`);
            lines.push(`      name: ${yamlQuoted(item.name)}`);
            lines.push('      config:');
            lines.push(`        serverName: ${yamlScalar(item.config.serverName)}`);
            lines.push(`        transport: ${yamlScalar(item.config.transport)}`);
            if (item.config.transport === 'stdio') {
                const stdio = item.config;
                lines.push(`        command: ${yamlScalar(stdio.command)}`);
                const argList = stdio.args.map((a) => yamlQuoted(a)).join(', ');
                lines.push(`        args: [${argList}]`);
                if (stdio.env && Object.keys(stdio.env).length > 0) {
                    lines.push('        env:');
                    for (const [key, value] of Object.entries(stdio.env)) {
                        // Values are DSH `!!js` expressions: never quote them.
                        lines.push(`          ${key}: ${value}`);
                    }
                }
                lines.push(`        cwd: ${yamlScalar(stdio.cwd)}`);
            }
            else {
                const http = item.config;
                lines.push(`        url: ${yamlScalar(http.url)}`);
                lines.push('        headers:');
                lines.push('          Authorization: !!js process.env.SPEC_MEMO_AUTH_TOKEN');
            }
        }
    }
    return lines.join('\n') + '\n';
}
export function generateDshPatch(params) {
    return serializeDshPatch(generateDshPatchObject(params));
}
/**
 * Normalizes remote daemon URL to origin only (scheme + host + port).
 * Strips /sse, /message, trailing slashes, queries.
 */
export function normalizeRemoteUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
        throw new Error('Remote URL must be a non-empty string.');
    }
    const trimmed = rawUrl.trim();
    let parsed;
    try {
        parsed = new URL(trimmed);
    }
    catch {
        throw new Error(`Invalid remote URL '${trimmed}': must include http:// or https:// scheme and valid host.`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`Invalid remote URL protocol '${parsed.protocol}': only http:// and https:// are supported.`);
    }
    return parsed.origin;
}
export function isTokenConfigured(tokenOverride) {
    if (tokenOverride && tokenOverride.trim().length > 0) {
        return true;
    }
    const envToken = process.env.SPEC_MEMO_AUTH_TOKEN || process.env.SPEC_MEMO_SSE_TOKEN;
    return Boolean(envToken && envToken.trim().length > 0);
}
export function getResolvedAuthToken(tokenOverride) {
    if (tokenOverride && tokenOverride.trim().length > 0) {
        return tokenOverride.trim();
    }
    const envToken = process.env.SPEC_MEMO_AUTH_TOKEN || process.env.SPEC_MEMO_SSE_TOKEN;
    return envToken && envToken.trim().length > 0 ? envToken.trim() : undefined;
}
export function resolveHostConfigPath(host, profile, dshHome) {
    const normalized = host.toLowerCase();
    if (normalized === 'dsh') {
        return resolveDshPatchPath(profile ?? '', dshHome);
    }
    switch (host) {
        case 'cursor':
            return path.join(os.homedir(), '.cursor', 'mcp.json');
        case 'vscode':
            return path.join(os.homedir(), '.vscode', 'mcp.json');
        case 'opencode':
            return path.join(os.homedir(), '.config', 'opencode', 'config.json');
        case 'antigravity':
            return path.join(os.homedir(), '.gemini', 'antigravity', 'mcp_config.json');
        case 'claude':
            if (process.platform === 'win32') {
                const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
                return path.join(appData, 'Claude', 'claude_desktop_config.json');
            }
            if (process.platform === 'darwin') {
                return path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
            }
            return path.join(os.homedir(), '.config', 'Claude', 'claude_desktop_config.json');
        case 'generic':
        default:
            return path.join(os.homedir(), '.mcp', 'mcp_config.json');
    }
}
/**
 * Stdio host MCP config MUST NOT auto-start the :3124 status monitor.
 * Every editor window spawns its own `memo serve`, so a fixed status port
 * collides (EADDRINUSE) once more than one window is open. The companion is
 * opt-in via `memo serve --sse`, never via per-window host MCP args.
 */
export function stripStatusAutostartArgs(args) {
    const cleaned = [];
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--status' || arg === '--no-status') {
            continue;
        }
        if (arg === '--status-port') {
            i += 1;
            continue;
        }
        if (arg.startsWith('--status-port=')) {
            continue;
        }
        cleaned.push(arg);
    }
    return cleaned;
}
/**
 * Generate host-specific MCP configuration snippet.
 * OpenCode uses `type: "local"` + `command: string[]` (McpLocalConfig);
 * all other stdio hosts use `command: string` + `args: string[]`.
 */
export function generateHostMcpSnippet(host, command = 'memo', args = ['serve'], options = {}) {
    const normalizedHost = host.toLowerCase();
    if (!SUPPORTED_HOSTS.includes(normalizedHost)) {
        throw new Error(`Unsupported host '${host}'. Supported hosts: ${SUPPORTED_HOSTS.join(', ')}`);
    }
    if (normalizedHost === 'dsh') {
        const transportRaw = (options.transport ?? 'stdio').trim() || 'stdio';
        validateDshTransport(transportRaw);
        const serverName = getDshServerName(options.serverName);
        const safeArgs = stripStatusAutostartArgs(args);
        if (transportRaw === 'streamable-http') {
            const url = ((options.url ?? DSH_DEFAULT_HTTP_URL).trim() || DSH_DEFAULT_HTTP_URL);
            return generateDshPatch({ serverName, transport: 'streamable-http', url });
        }
        let cwd;
        if (options.projectRoot !== undefined) {
            const raw = options.projectRoot.trim();
            if (raw.length === 0) {
                throw dshError('Invalid project root: empty path.', 'DSH_PROJECT_ROOT_INVALID');
            }
            const resolved = path.resolve(raw);
            let stat;
            try {
                stat = fs.statSync(resolved);
            }
            catch {
                throw dshError(`Invalid project root '${options.projectRoot}': path does not exist.`, 'DSH_PROJECT_ROOT_INVALID');
            }
            if (!stat.isDirectory()) {
                throw dshError(`Invalid project root '${options.projectRoot}': not a directory.`, 'DSH_PROJECT_ROOT_INVALID');
            }
            try {
                const identity = resolveProjectIdentity(resolved, { vaultRoot: options.vaultRoot });
                cwd = path.resolve(identity.rootPath);
            }
            catch {
                cwd = resolved;
            }
        }
        else if (options.cwd !== undefined && options.cwd.trim().length > 0) {
            try {
                const identity = resolveProjectIdentity(options.cwd, { vaultRoot: options.vaultRoot });
                cwd = path.resolve(identity.rootPath);
            }
            catch {
                cwd = path.resolve(options.cwd);
            }
        }
        else {
            try {
                const identity = resolveProjectIdentity(process.cwd(), { vaultRoot: options.vaultRoot });
                cwd = path.resolve(identity.rootPath);
            }
            catch {
                cwd = path.resolve(process.cwd());
            }
        }
        return generateDshPatch({ serverName, transport: 'stdio', cwd, command, args: safeArgs });
    }
    const safeArgs = stripStatusAutostartArgs(args);
    switch (normalizedHost) {
        case 'cursor':
            return {
                mcpServers: {
                    'spec-memo': {
                        command,
                        args: safeArgs
                    }
                }
            };
        case 'vscode':
            return {
                servers: {
                    'spec-memo': {
                        command,
                        args: safeArgs
                    }
                }
            };
        case 'opencode': {
            const fullCommand = [command, ...safeArgs];
            const vaultRoot = options.vaultRoot?.trim();
            const defaultRoot = path.join(os.homedir(), '.spec-memo');
            const isNonDefault = Boolean(vaultRoot) && path.resolve(vaultRoot) !== path.resolve(defaultRoot);
            if (isNonDefault) {
                const root = vaultRoot;
                return {
                    mcp: {
                        'spec-memo': {
                            type: 'local',
                            command: [...fullCommand, '--vaultRoot', root],
                            enabled: true,
                            environment: {
                                SPEC_MEMO_ROOT: root
                            }
                        }
                    }
                };
            }
            return {
                mcp: {
                    'spec-memo': {
                        type: 'local',
                        command: fullCommand,
                        enabled: true
                    }
                }
            };
        }
        case 'antigravity':
        case 'claude':
        case 'generic':
        default:
            return {
                mcpServers: {
                    'spec-memo': {
                        command,
                        args: safeArgs
                    }
                }
            };
    }
}
function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function normalizeDshSnippetToYaml(snippet, serverNameFallback) {
    if (typeof snippet === 'string') {
        const yaml = snippet.endsWith('\n') ? snippet : snippet + '\n';
        const m = yaml.match(/id:\s*['"]?(mcp-[A-Za-z0-9_-]+)['"]?/);
        const serverId = m ? m[1] : `mcp-${getDshServerName(serverNameFallback)}`;
        return { yaml, serverId };
    }
    if (Array.isArray(snippet)) {
        const patch = snippet;
        const yaml = serializeDshPatch(patch);
        const first = patch[0]?.insert?.[0];
        const serverId = first?.id ?? `mcp-${getDshServerName(serverNameFallback)}`;
        return { yaml, serverId };
    }
    if (snippet !== null && typeof snippet === 'object') {
        const rec = snippet;
        if (typeof rec.patch === 'string') {
            const yaml = rec.patch.endsWith('\n') ? rec.patch : rec.patch + '\n';
            const m = yaml.match(/id:\s*['"]?(mcp-[A-Za-z0-9_-]+)['"]?/);
            const serverId = m ? m[1] : `mcp-${getDshServerName(serverNameFallback)}`;
            return { yaml, serverId };
        }
        const json = JSON.stringify(rec);
        const m = json.match(/mcp-[A-Za-z0-9_-]+/);
        const serverId = m ? m[0] : `mcp-${getDshServerName(serverNameFallback)}`;
        throw dshError(`Unsupported DSH snippet object shape for merge (missing patch YAML for ${serverId}).`, 'DSH_SNIPPET_INVALID');
    }
    throw dshError('Unsupported DSH snippet shape for merge.', 'DSH_SNIPPET_INVALID');
}
function findDshEntrySpan(lines, serverId) {
    const starts = [];
    for (let i = 0; i < lines.length; i++) {
        if (lines[i].startsWith('- ')) {
            starts.push(i);
        }
    }
    if (starts.length === 0) {
        return null;
    }
    const idRe = new RegExp(`id:\\s*['"]?${escapeRegExp(serverId)}['"]?`);
    for (let k = 0; k < starts.length; k++) {
        const start = starts[k];
        const end = k + 1 < starts.length ? starts[k + 1] : lines.length;
        const block = lines.slice(start, end).join('\n');
        if (idRe.test(block)) {
            let coreEnd = end;
            while (coreEnd - 1 > start && lines[coreEnd - 1].trim() === '') {
                coreEnd -= 1;
            }
            return { startLine: start, coreEndLine: coreEnd, endLine: end };
        }
    }
    return null;
}
export function writeDshPatchConfig(snippet, dshOptions = {}) {
    let patchPath;
    if (dshOptions.patchPath) {
        patchPath = path.resolve(dshOptions.patchPath);
        if (dshOptions.profile !== undefined) {
            if (dshOptions.profile.trim().length === 0) {
                throw dshError('DSH profile is required. Pass --profile <name>.', 'DSH_PROFILE_REQUIRED');
            }
            validateDshProfile(dshOptions.profile.trim());
        }
    }
    else {
        if (!dshOptions.profile || dshOptions.profile.trim().length === 0) {
            throw dshError('DSH profile is required. Pass --profile <name>.', 'DSH_PROFILE_REQUIRED');
        }
        patchPath = resolveDshPatchPath(dshOptions.profile, dshOptions.dshHome);
    }
    const { yaml, serverId } = normalizeDshSnippetToYaml(snippet, dshOptions.serverName);
    const newBlock = yaml.trim() + '\n';
    const dir = path.dirname(patchPath);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    if (!fs.existsSync(patchPath)) {
        fs.writeFileSync(patchPath, newBlock, 'utf8');
        return { configPath: patchPath, written: true };
    }
    const existing = fs.readFileSync(patchPath, 'utf8');
    if (existing.trim().length === 0) {
        fs.writeFileSync(patchPath, newBlock, 'utf8');
        return { configPath: patchPath, written: true };
    }
    const lines = existing.split('\n');
    const span = findDshEntrySpan(lines, serverId);
    if (!span) {
        let next = existing;
        if (next.endsWith('\n\n')) {
            next = next + newBlock;
        }
        else if (next.endsWith('\n')) {
            next = next + '\n' + newBlock;
        }
        else {
            next = next + '\n\n' + newBlock;
        }
        fs.writeFileSync(patchPath, next, 'utf8');
        return { configPath: patchPath, written: true };
    }
    const coreBlock = lines.slice(span.startLine, span.coreEndLine).join('\n').trim() + '\n';
    if (coreBlock.trim() === newBlock.trim()) {
        return { configPath: patchPath, written: false, alreadyConfigured: true };
    }
    // Replace exactly the entry span by byte offset so every unrelated byte
    // (including separators and trailing blank lines) is preserved verbatim.
    // Offsets are exact for both LF and CRLF inputs: split('\n') keeps '\r'
    // inside each line, and each line contributes length + 1 bytes.
    const lineOffsets = [0];
    let acc = 0;
    for (const line of lines) {
        acc += line.length + 1;
        lineOffsets.push(acc);
    }
    const startOffset = lineOffsets[span.startLine] ?? 0;
    const coreEndOffset = lineOffsets[span.coreEndLine] ?? existing.length;
    const rebuilt = existing.slice(0, startOffset) + newBlock.trim() + '\n' + existing.slice(coreEndOffset);
    fs.writeFileSync(patchPath, rebuilt, 'utf8');
    return { configPath: patchPath, written: true };
}
/** Quote one argument for a Windows `cmd.exe` command line. */
function quoteWindowsShellArg(value) {
    if (value.length > 0 && !/[\s"^&|<>()%!]/.test(value)) {
        return value;
    }
    return `"${value.replace(/"/g, '""')}"`;
}
const DSH_MANAGED_PROFILE_RE = /managed exclusively by the Electron application/i;
const DSH_CMD_NOT_RECOGNIZED_RE = /is not recognized as an internal or external command/i;
export function verifyDshPatch(profile, patchPath, serverId, spawnFn) {
    if (!profile || profile.trim().length === 0) {
        throw dshError('DSH profile is required. Pass --profile <name>.', 'DSH_PROFILE_REQUIRED');
    }
    validateDshProfile(profile.trim());
    const run = spawnFn ??
        ((cmd, args, opts) => {
            // On Windows `dsh` on PATH is a `dsh.cmd` shim, which CreateProcess cannot
            // execute directly: a shell-less spawn fails ENOENT even though the CLI is
            // installed. Run the shim through the shell there so verification works.
            const res = process.platform === 'win32'
                ? spawnSync([cmd, ...args].map(quoteWindowsShellArg).join(' '), {
                    encoding: opts.encoding,
                    timeout: opts.timeout,
                    shell: true
                })
                : spawnSync(cmd, args, { encoding: opts.encoding, timeout: opts.timeout });
            const err = res.error;
            return {
                status: res.status,
                stdout: res.stdout,
                stderr: res.stderr,
                ...(err ? { error: { code: err.code, message: err.message } } : {})
            };
        });
    let result;
    try {
        result = run('dsh', ['--profile', profile.trim(), '--patch', patchPath, '--dump-config'], {
            encoding: 'utf8',
            timeout: 15000
        });
    }
    catch (err) {
        const code = err.code;
        if (code === 'ENOENT') {
            throw dshError('DSH CLI not found. Install DeepSeek Harness 0.2 or later.', 'DSH_CLI_NOT_FOUND');
        }
        throw dshError(`DSH verification failed for profile '${profile}': ${err instanceof Error ? err.message : String(err)}`, 'DSH_VERIFY_FAILED');
    }
    const stdout = typeof result.stdout === 'string' ? result.stdout : String(result.stdout ?? '');
    const stderr = typeof result.stderr === 'string' ? result.stderr : String(result.stderr ?? '');
    // A missing CLI surfaces as ENOENT (POSIX) or as cmd.exe's "not recognized"
    // message (Windows, where the runner above goes through the shell).
    if ((result.error && result.error.code === 'ENOENT') || DSH_CMD_NOT_RECOGNIZED_RE.test(stderr)) {
        throw dshError('DSH CLI not found. Install DeepSeek Harness 0.2 or later.', 'DSH_CLI_NOT_FOUND');
    }
    if (result.error) {
        throw dshError(`DSH verification failed for profile '${profile}': ${result.error.message ?? 'spawn failed'}`, 'DSH_VERIFY_FAILED');
    }
    // Electron-managed profiles refuse CLI introspection, but their
    // cordis.patch.yml is still the app's own user layer. Report success with an
    // explicit warning instead of a false verification failure.
    if (DSH_MANAGED_PROFILE_RE.test(stderr) || DSH_MANAGED_PROFILE_RE.test(stdout)) {
        return {
            verified: false,
            skipped: true,
            warning: `profile '${profile.trim()}' is managed by the DSH desktop app, so CLI verification ` +
                `(dsh --dump-config) is unavailable; the patch was written to ${patchPath} — reload the DSH app to compose it.`
        };
    }
    const notFoundRe = new RegExp(`entry\\s+"${escapeRegExp(serverId)}"\\s+not found`);
    if (notFoundRe.test(stderr)) {
        throw dshError(`DSH verification failed: patch entry "${serverId}" not found (missing insert wrapper?).`, 'DSH_VERIFY_FAILED');
    }
    if (!stdout.includes(serverId)) {
        throw dshError(`DSH verification failed: composed config does not contain "${serverId}".`, 'DSH_VERIFY_FAILED');
    }
    if (result.status !== 0) {
        throw dshError(`DSH verification failed with exit code ${String(result.status)}.`, 'DSH_VERIFY_FAILED');
    }
    return { verified: true };
}
/**
 * Merges host snippet into existing host configuration file.
 */
export function writeHostMcpConfig(host, snippet, dshOptions = {}) {
    const normalized = host.toLowerCase();
    if (normalized === 'dsh') {
        return writeDshPatchConfig(snippet, dshOptions);
    }
    const configPath = resolveHostConfigPath(host);
    const dir = path.dirname(configPath);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    let merged = {};
    if (fs.existsSync(configPath)) {
        try {
            merged = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        }
        catch {
            merged = {};
        }
    }
    const snippetRecord = snippet;
    for (const [key, value] of Object.entries(snippetRecord)) {
        if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
            merged[key] = {
                ...(typeof merged[key] === 'object' && merged[key] !== null ? merged[key] : {}),
                ...value
            };
        }
        else {
            merged[key] = value;
        }
    }
    fs.writeFileSync(configPath, JSON.stringify(merged, null, 2), 'utf8');
    return { configPath, written: true };
}
function promptRemoteUrlLine() {
    process.stdout.write('Remote daemon URL (http://host:port): ');
    const buf = Buffer.alloc(4096);
    const bytes = fs.readSync(0, buf, 0, 4096, null);
    return buf.toString('utf8', 0, bytes).trim();
}
function resolveRemoteUrlForMode(targetMode, rawUrl, options) {
    if (targetMode !== 'hybrid' && targetMode !== 'remote') {
        if (rawUrl && rawUrl.trim().length > 0) {
            return normalizeRemoteUrl(rawUrl);
        }
        return undefined;
    }
    let resolved = rawUrl?.trim();
    if (!resolved) {
        if (options.urlPrompt) {
            resolved = options.urlPrompt()?.trim();
        }
        else {
            const isInteractive = options.interactive ?? (process.stdin.isTTY && process.stdout.isTTY);
            if (isInteractive) {
                resolved = promptRemoteUrlLine();
            }
        }
    }
    if (!resolved) {
        throw new Error(`Remote URL (--url) is required when mode is '${targetMode}'.`);
    }
    return normalizeRemoteUrl(resolved);
}
/**
 * Configure spec-memo deployment mode and remote daemon wiring.
 */
export function runSetup(options = {}) {
    let bootstrapConfigPath;
    let defaultVaultRoot;
    if (options.defaultVaultRoot && options.defaultVaultRoot.trim().length > 0) {
        defaultVaultRoot = path.resolve(options.defaultVaultRoot.trim());
        bootstrapConfigPath = writeBootstrapVaultRoot(defaultVaultRoot);
    }
    const vaultRoot = getVaultRoot(options.vaultRoot || defaultVaultRoot);
    const configPath = path.join(vaultRoot, 'config.json');
    return withVaultLockSync(vaultRoot, () => {
        const existing = ensureVaultStructure(vaultRoot);
        const targetMode = options.mode || existing.mode || 'local';
        if (!['local', 'hybrid', 'remote'].includes(targetMode)) {
            throw new Error(`Invalid mode '${targetMode}'. Supported modes: local, hybrid, remote.`);
        }
        let normalizedUrl;
        const isDshHttpLocal = String(options.host ?? '').toLowerCase() === 'dsh' &&
            String(options.transport ?? 'stdio').trim() === 'streamable-http' &&
            (options.mode || existing.mode || 'local') === 'local';
        const rawUrl = isDshHttpLocal ? existing.remote?.url : options.url || existing.remote?.url;
        try {
            normalizedUrl = resolveRemoteUrlForMode(targetMode, rawUrl, options);
        }
        catch (err) {
            if (targetMode === 'local' && rawUrl && rawUrl.trim().length > 0) {
                try {
                    normalizedUrl = normalizeRemoteUrl(rawUrl);
                }
                catch {
                    // In local mode, ignore invalid URL if not explicitly changing
                }
            }
            else {
                throw err;
            }
        }
        const updatedConfig = {
            ...existing,
            mode: targetMode
        };
        if (defaultVaultRoot) {
            updatedConfig.vaultRoot = defaultVaultRoot;
        }
        if (normalizedUrl) {
            updatedConfig.remote = { url: normalizedUrl };
        }
        else if (targetMode === 'local' && existing.remote && (!options.url || isDshHttpLocal)) {
            updatedConfig.remote = existing.remote;
        }
        // Persist configuration update (NEVER write auth tokens)
        fs.writeFileSync(configPath, JSON.stringify(updatedConfig, null, 2), 'utf8');
        const tokenConfigured = isTokenConfigured(options.authToken);
        // Host MCP snippet handling
        let hostSnippet;
        let hostConfigPath;
        let writtenMcp = false;
        let dshProfile;
        let dshPatchPath;
        let dshAlreadyConfigured = false;
        let dshWarnings;
        if (options.host) {
            const host = String(options.host).toLowerCase();
            if (!SUPPORTED_HOSTS.includes(host)) {
                throw new Error(`Unsupported host '${options.host}'. Supported hosts: ${SUPPORTED_HOSTS.join(', ')}`);
            }
            if (host === 'dsh') {
                const transportRaw = String(options.transport ?? 'stdio').trim() || 'stdio';
                validateDshTransport(transportRaw);
                const serverName = getDshServerName(options.serverName);
                const serverId = `mcp-${serverName}`;
                if (options.writeMcp) {
                    if (!options.profile || options.profile.trim().length === 0) {
                        throw dshError('DSH profile is required. Pass --profile <name>.', 'DSH_PROFILE_REQUIRED');
                    }
                    validateDshProfile(options.profile.trim());
                }
                else if (options.profile !== undefined && options.profile.trim().length > 0) {
                    validateDshProfile(options.profile.trim());
                }
                const cwdRes = resolveDshCwd({ projectRoot: options.projectRoot, cwd: options.cwd, vaultRoot });
                const warnings = [...cwdRes.warnings];
                let snippetUrl;
                if (transportRaw === 'streamable-http') {
                    const rawOpt = options.url?.trim();
                    if (rawOpt && rawOpt.length > 0) {
                        snippetUrl = rawOpt;
                    }
                    else {
                        snippetUrl = DSH_DEFAULT_HTTP_URL;
                        warnings.push(`using default URL ${DSH_DEFAULT_HTTP_URL}; pass --url <http(s)://host:port/path> to override`);
                    }
                }
                const yaml = generateHostMcpSnippet(host, 'memo', ['serve'], {
                    vaultRoot,
                    transport: transportRaw,
                    url: snippetUrl,
                    serverName,
                    projectRoot: options.projectRoot,
                    cwd: options.cwd ?? cwdRes.cwd
                });
                hostSnippet = yaml;
                if (options.profile && options.profile.trim().length > 0) {
                    dshProfile = options.profile.trim();
                    dshPatchPath = resolveDshPatchPath(dshProfile, options.dshHome);
                    hostConfigPath = dshPatchPath;
                }
                dshWarnings = warnings.length > 0 ? warnings : undefined;
                if (options.writeMcp) {
                    const profile = dshProfile;
                    const patchPath = dshPatchPath;
                    let merge;
                    try {
                        merge = writeDshPatchConfig(yaml, {
                            profile,
                            dshHome: options.dshHome,
                            patchPath,
                            serverName
                        });
                    }
                    catch (err) {
                        const code = err.code;
                        if (typeof code === 'string') {
                            throw err;
                        }
                        throw err;
                    }
                    hostConfigPath = merge.configPath;
                    dshPatchPath = merge.configPath;
                    try {
                        const verifyOutcome = verifyDshPatch(profile, merge.configPath, serverId, options.dshSpawnSync);
                        if (verifyOutcome.warning) {
                            // Verification was not possible (e.g. Electron-managed profile);
                            // surface it as a warning rather than a false failure.
                            warnings.push(verifyOutcome.warning);
                            dshWarnings = warnings;
                        }
                    }
                    catch (err) {
                        const verifyErr = err;
                        if (!verifyErr.partialResult) {
                            verifyErr.partialResult = {
                                mode: targetMode,
                                remoteUrl: normalizedUrl,
                                tokenConfigured,
                                configPath,
                                hostSnippet,
                                hostConfigPath,
                                writtenMcp: false,
                                profile,
                                patchPath: merge.configPath,
                                warnings: dshWarnings
                            };
                        }
                        throw verifyErr;
                    }
                    if (merge.alreadyConfigured) {
                        dshAlreadyConfigured = true;
                        writtenMcp = false;
                    }
                    else {
                        writtenMcp = true;
                    }
                }
            }
            else {
                hostSnippet = generateHostMcpSnippet(host, 'memo', ['serve'], { vaultRoot });
                hostConfigPath = resolveHostConfigPath(host);
                if (options.writeMcp) {
                    writeHostMcpConfig(host, hostSnippet);
                    writtenMcp = true;
                }
            }
        }
        // Check token presence after saving configuration (AC5)
        if ((targetMode === 'hybrid' || targetMode === 'remote') && !tokenConfigured) {
            const tokenError = new Error(`Bearer token not found in environment for mode '${targetMode}'. Set SPEC_MEMO_AUTH_TOKEN or SPEC_MEMO_SSE_TOKEN.`);
            tokenError.partialResult = {
                mode: targetMode,
                remoteUrl: normalizedUrl,
                tokenConfigured: false,
                configPath,
                hostSnippet,
                hostConfigPath,
                writtenMcp,
                ...(dshProfile ? { profile: dshProfile } : {}),
                ...(dshPatchPath ? { patchPath: dshPatchPath } : {}),
                ...(dshWarnings ? { warnings: dshWarnings } : {}),
                ...(dshAlreadyConfigured ? { alreadyConfigured: true } : {})
            };
            tokenError.code = 'SETUP_ERROR';
            throw tokenError;
        }
        if (dshProfile !== undefined || dshPatchPath !== undefined || dshWarnings !== undefined || dshAlreadyConfigured) {
            return {
                mode: targetMode,
                remoteUrl: normalizedUrl,
                tokenConfigured,
                configPath,
                bootstrapConfigPath,
                defaultVaultRoot,
                hostSnippet,
                hostConfigPath,
                writtenMcp,
                ...(dshProfile ? { profile: dshProfile } : {}),
                ...(dshPatchPath ? { patchPath: dshPatchPath } : {}),
                ...(dshAlreadyConfigured ? { alreadyConfigured: true } : {}),
                ...(dshWarnings ? { warnings: dshWarnings } : {}),
                message: dshAlreadyConfigured
                    ? 'spec-memo MCP already configured for DSH profile.'
                    : `spec-memo configured successfully in '${targetMode}' mode.`
            };
        }
        return {
            mode: targetMode,
            remoteUrl: normalizedUrl,
            tokenConfigured,
            configPath,
            bootstrapConfigPath,
            defaultVaultRoot,
            hostSnippet,
            hostConfigPath,
            writtenMcp,
            message: `spec-memo configured successfully in '${targetMode}' mode.`
        };
    });
}
//# sourceMappingURL=setup.js.map