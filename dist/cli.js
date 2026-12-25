#!/usr/bin/env node
import { TOOL_DEFINITIONS, executeTool } from './tools.js';
import { TOOL_NAMES } from './types.js';
import { startMcpServer } from './mcp.js';
import { runDoctor } from './doctor.js';
import { formatCheckCaptureResult } from './capture-ignore.js';
import { importWorkflowTree } from './importer.js';
import { installPreCommitHook } from './hook.js';
import { ensureVaultStructure, getVaultRoot, readVaultConfig, resolveConfiguredPorts } from './vault.js';
import { exportVault, resetVault, restoreVault, listBackups } from './backup.js';
import { serializeRecord } from './schema.js';
import { sanitizeToolOutput } from './safety.js';
import { startCanvasServer } from './canvas.js';
import { syncVaults } from './sync.js';
import { startSseServer } from './server.js';
import { startStatusServer } from './status.js';
import { createActivityBus } from './activity.js';
import { runShutdown, redactCommandForDisplay } from './shutdown.js';
import { backfillTrapRecurrence, listProjectRecords, reactivateRecord, resolveRecord } from './store.js';
import { aliasLayer, rankActiveTraps, occurrenceOf, lastSeenOf, applyTrapClassification } from './recurrence.js';
import { resolveProjectIdentity } from './identity.js';
import { runSetup } from './setup.js';
import { installHooks } from './hooks-install.js';
import { syncHybrid } from './hybrid-sync.js';
import { callRemoteTool } from './mcp-proxy.js';
import { recordTelemetry, flushTelemetrySync } from './telemetry.js';
import { runStatusCheck, formatStatusDashboard, probeHttpService } from './status-cmd.js';
import { readWikiFile, regenerateWiki, resolveWikiPolishFromVault, WikiError, wikiProjectExists, WIKI_PROJECT_REQUIRED } from './wiki.js';
import { getPackageVersion } from './version.js';
import { assertSupportedNodeRuntime } from './sqlite.js';
import { submitMemoryFeedback } from './feedback.js';
import * as path from 'node:path';
import * as os from 'node:os';
import * as readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
// Safety handlers: ignore unhandled EPIPE on stdout/stderr when daemon is unlinked
process.stdout?.on('error', (err) => {
    if (err.code === 'EPIPE')
        return;
});
process.stderr?.on('error', (err) => {
    if (err.code === 'EPIPE')
        return;
});
let isRunningStdioMcp = false;
import { getInstallPreflight, normalizeInstallHosts, normalizeConflictPolicy, runInstallWizard } from './install-wizard.js';
import { resolveHostHookPaths } from './hooks-install.js';
import { installSkills, resolveSkillInstallTargets } from './skills-install.js';
async function confirmPrompt(message) {
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });
    return new Promise((resolve) => {
        rl.question(message, (answer) => {
            rl.close();
            const normalized = answer.trim().toLowerCase();
            resolve(normalized === 'y' || normalized === 'yes');
        });
    });
}
/**
 * Parse an interactive reconcile source-of-truth choice (AC9).
 * l/local → 'local', r/remote → 'remote', anything else (m/merge/skip/empty)
 * keeps the non-interactive smart-merge default.
 */
export function parseReconcilePreference(input) {
    const v = (input || '').trim().toLowerCase();
    if (v === 'l' || v === 'local')
        return 'local';
    if (v === 'r' || v === 'remote')
        return 'remote';
    return undefined;
}
async function promptReconcilePreference(count) {
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });
    try {
        const answer = await new Promise((resolve) => {
            rl.question(`${count} conflict(s) need review. Choose source of truth: [l]ocal / [r]emote / [m]erge smart-merge (default): `, resolve);
        });
        return parseReconcilePreference(answer);
    }
    finally {
        rl.close();
    }
}
/** True when this process is a CLI invocation (dist/cli.js, src/cli.ts, or npm bin shim named memo). */
export function isCliMainEntry(argv1 = process.argv[1]) {
    if (!argv1)
        return false;
    const base = path.posix.basename(argv1.replace(/\\/g, '/')).toLowerCase();
    return base === 'cli.js' || base === 'cli.ts' || base === 'memo' || base === 'memo.cmd' || base === 'memo.ps1';
}
function printJson(payload) {
    console.log(JSON.stringify(sanitizeToolOutput(payload), null, 2));
}
function formatCheckCaptureLine(result) {
    if (result.captureCheck) {
        return `${result.captureCheck.relativePath}: ${formatCheckCaptureResult(result.captureCheck)}`;
    }
    return result.summary;
}
function setParsedOption(options, key, value) {
    if (key === 'host' && options[key] !== undefined) {
        options[key] = `${String(options[key])},${String(value)}`;
        return;
    }
    options[key] = value;
}
function parseCliArgs(args) {
    const result = {
        subcommandHelp: false,
        isJson: false,
        options: {},
        positionals: []
    };
    let i = 0;
    while (i < args.length) {
        const arg = args[i];
        if (arg === '--json') {
            result.isJson = true;
        }
        else if (arg === '--version' || arg === '-v') {
            result.options.version = true;
        }
        else if (arg === '--foreground' || arg === '-f') {
            result.options.foreground = true;
        }
        else if (arg === '--help' || arg === '-h') {
            if (result.command) {
                result.subcommandHelp = true;
            }
            else {
                result.options.help = true;
            }
        }
        else if (arg === '-o') {
            const next = args[i + 1];
            if (next && !next.startsWith('-')) {
                result.options.output = next;
                i++;
            }
        }
        else if (arg.startsWith('--')) {
            const key = arg.slice(2);
            if (key.includes('=')) {
                const [k, v] = key.split('=', 2);
                setParsedOption(result.options, k, v);
            }
            else {
                const next = args[i + 1];
                if (next && (!next.startsWith('-') || /^-\d+(\.\d+)?$/.test(next))) {
                    setParsedOption(result.options, key, next);
                    i++;
                }
                else {
                    setParsedOption(result.options, key, true);
                }
            }
        }
        else if (!result.command) {
            result.command = arg;
        }
        else {
            result.positionals.push(arg);
        }
        i++;
    }
    return result;
}
function isForegroundRequested(parsed) {
    return (parsed.options.foreground === true ||
        parsed.options.foreground === 'true' ||
        parsed.options.f === true ||
        parsed.options.f === 'true' ||
        process.env.SPEC_MEMO_START_FOREGROUND === '1');
}
function isNoStatusOption(options) {
    return (options['no-status'] === true ||
        options['no-status'] === 'true' ||
        options.noStatus === true);
}
/** Stdio `memo serve` starts the status companion only when explicitly requested. */
export function stdioServeEnablesStatus(options) {
    if (isNoStatusOption(options)) {
        return false;
    }
    if (options.status === true || options.status === 'true') {
        return true;
    }
    if (options['status-port'] != null && options['status-port'] !== false) {
        return true;
    }
    if (options.statusPort != null && options.statusPort !== false) {
        return true;
    }
    return false;
}
function printGeneralHelp() {
    console.log(`spec-memo — Local working memory for coding agents

Usage:
  memo <command> [options]
  memo serve
  memo start <service> [options]
  memo stop [service] [options]
  memo restart <service> [options]

Core Memory Commands:
  bootstrap       Bind cwd's git remote; compile a session brief
  search          Filtered retrieval across memory records
  get             Read one record by id or kind+slug
  upsert          Write or update a memory record (trap, decision, spec, etc.)
  append          Append a changelog or audit run event
  forget          Supersede or archive a memory record
  resolve         Mark a record resolved (issue fixed), retaining its history
  reactivate      Return a resolved record to active status
  gc              Apply TTL, compact shipped plans, compact logs, rebuild FTS
  promote         Copy one record into the product repository
  check_version   Compare running version to npm latest (alias: check-version)
  install_skills  Install ws-memo / ws-session-tracking into a consumer repo or --global (alias: install-skills)
  install_hooks   Install optional agent lifecycle hooks for Antigravity, OpenCode, Cursor, Codex, Claude (alias: install-hooks)
  prompt          Ingest, query, export prompt turns, stories, and derive rules
  session         Start, complete, export, or inspect session lifecycles
  activity        Generate timesheet activity and invoicing report

Services & Daemon Lifecycle:
  start         Start services: monitor (:3124), canvas (:3125), server (:3123), mcp
  stop          Stop services by name (server, monitor, canvas) or all serve instances
  restart       Restart a service (monitor, canvas, server, mcp)
  monitor       Start status monitor dashboard (shortcut for memo start monitor)
  canvas        Start interactive Canvas visualizer and graph UI server
  server        Start MCP SSE server with status companion (shortcut for memo start server)
  serve         Run the stdio or SSE MCP server for agent integration

Utility Commands:
  status        Display read-only operational status, daemon probes, and configuration (aliases: info, state)
  setup         Configure deployment mode (local, hybrid, remote) and host MCP wiring
  doctor        Diagnose vault integrity and check product tree pollution
  sync          Synchronize vault records (hybrid mode or vault-git)
  shutdown      Gracefully stop orphaned memo serve processes (alias: stop)
  rank          List traps by recurrence (occurrences)
  resume        Opt-in session continuation brief (CLI extra; not an MCP tool)
  feedback      Submit helpful/stale/wrong feedback on a memory record
  init          Create .spec-memo.json in the project root with an auto-detected project id
  import        Import legacy .agents tree into external vault
  export-vault  Export vault records into portable archive (optional AES-256-GCM)
  import-vault  Import vault archive into local vault
  restore       Restore a vault backup archive (aliases: restore-vault, import-vault)
  backups       List available timestamped backups in $SPEC_MEMO_ROOT/backups/
  reset         Reset vault database and clear records with mandatory pre-wipe backup
  wiki          Print or regenerate the vault project wiki (WIKI.md)
  vault         Manage vault projects (list, alias, merge, create, update, delete, rename)
  sync-vault    Synchronize delta changesets directly between vault instances

Global Options:
  --json        Output machine-readable JSON to stdout
  -h, --help    Show help for memo or a specific command
`);
}
function printStartHelp() {
    console.log(`Usage: memo start <service> [options]

Start a spec-memo background service or interactive server.
If the service is already running on the requested port, reports active URLs and exits cleanly.

Services:
  monitor, status       Status monitor web dashboard (default :3124)
  canvas                Visual graph canvas UI (default :3125)
  server, sse           MCP SSE server with status companion (default :3123)
  mcp                   MCP server (stdio by default, or pass --sse)

Options:
  --port <port>         Port to bind (defaults: server=3123, monitor=3124, canvas=3125)
  --host <host>         Host to bind (default 127.0.0.1)
  --status-port <port>  Override status companion port (server mode)
  --no-status           Disable status companion (server mode)
  --auth-token <token>  Bearer token for authentication
  --vaultRoot <path>    Override vault root directory
  -f, --foreground      Run in foreground instead of background daemon
  --json                Output machine-readable JSON
  -h, --help            Show this help message
`);
}
function printStopHelp() {
    console.log(`Usage: memo stop [service] [options]
       memo shutdown [options]

Gracefully stop running memo services or serve processes.

Services (optional):
  server, sse           Stop running MCP SSE / stdio server processes
  monitor, status       Stop running status monitor dashboard processes
  canvas                Stop running visual graph canvas UI processes
  (omitted)             Stops all memo serve processes (default shutdown)

Options:
  --port <port>         Filter termination to processes using this port
  --vaultRoot <path>    Scope to processes serving this vault root
  --timeout-ms <n>      Graceful wait per process in ms (default: SPEC_MEMO_SYNC_TIMEOUT_MS or 8000)
  --force               Skip graceful wait and terminate immediately
  --dry-run             Preview matching targets without stopping them
  --include-canvas      Include canvas processes when service is omitted
  --include-monitor     Include monitor processes when service is omitted
  --json                Output machine-readable JSON
  -h, --help            Show this help message
`);
}
function printRestartHelp() {
    console.log(`Usage: memo restart <service> [options]

Stop any running instance of the service and start a fresh instance.

Services:
  monitor, status       Restart status monitor web dashboard (default :3124)
  canvas                Restart visual graph canvas UI (default :3125)
  server, sse           Restart MCP SSE server with status companion (default :3123)
  mcp                   Restart MCP server (stdio by default, or pass --sse)

Options:
  --port <port>         Port to bind (defaults: server=3123, monitor=3124, canvas=3125)
  --host <host>         Host to bind (default 127.0.0.1)
  --status-port <port>  Override status companion port (server mode)
  --no-status           Disable status companion (server mode)
  --auth-token <token>  Bearer token for authentication
  --vaultRoot <path>    Override vault root directory
  -f, --foreground      Run in foreground instead of background daemon
  --json                Output machine-readable JSON
  -h, --help            Show this help message
`);
}
function printCommandHelp(cmd) {
    if (cmd === 'start') {
        printStartHelp();
        return;
    }
    if (cmd === 'restart') {
        printRestartHelp();
        return;
    }
    if (cmd === 'monitor' || cmd === 'status-monitor') {
        console.log(`Usage: memo monitor [options]

Shortcut for: memo start monitor [options]
Starts the status monitor dashboard on default port :3124 (or configured ports.status).

Options:
  --port <port>         Port to bind (default: 3124)
  --host <host>         Host to bind (default: 127.0.0.1)
  --vaultRoot <path>    Override vault root directory
  --auth-token <token>  Bearer token for authentication
  -f, --foreground      Run in foreground instead of background daemon
  --json                Output machine-readable JSON
  -h, --help            Show this help message
`);
        return;
    }
    if (cmd === 'server') {
        console.log(`Usage: memo server [options]

Shortcut for: memo start server [options]
Starts the MCP SSE server on default port :3123 with status companion on :3124.

Options:
  --port <port>         SSE port (default: 3123)
  --status-port <port>  Status companion port (default: 3124)
  --no-status           Disable status companion
  --host <host>         Host to bind (default: 127.0.0.1)
  --vaultRoot <path>    Override vault root directory
  --auth-token <token>  Bearer token for authentication
  -f, --foreground      Run in foreground instead of background daemon
  --json                Output machine-readable JSON
  -h, --help            Show this help message
`);
        return;
    }
    if (cmd === 'mcp') {
        console.log(`Usage: memo mcp [options]

Shortcut for: memo start mcp [options]
Runs the MCP server (stdio by default, or pass --sse for SSE mode).

Options:
  --sse                 Run in SSE mode instead of stdio
  --port <port>         Port to bind (SSE mode)
  --vaultRoot <path>    Override vault root directory
  --json                Output machine-readable JSON
  -h, --help            Show this help message
`);
        return;
    }
    if (cmd === 'init') {
        console.log(`Usage: memo init [options]

Create a .spec-memo.json file in the project root with an auto-detected project id.

Options:
  --project-id    Explicit project id (filesystem-safe, lowercase)
  --force         Overwrite an existing .spec-memo.json
  --cwd           Target working directory (default: current directory)
  --vaultRoot     Override vault root directory
  --json          Output result as JSON
  -h, --help      Show this help message`);
        return;
    }
    if (cmd === 'vault') {
        console.log(`Usage: memo vault <subcommand> [options]

Manage vault projects.

Subcommands:
  list [--audit]              List vault projects (add --audit for alias/fallback classification)

  alias --from <id> --to <id> Set a project alias
  unalias --from <id>         Remove a project alias
  merge --source <id> --target <id> [--copy-records] [--no-dedup] [--delete-sources]
                              Merge vaults with smart deduplication
  rename --from <id> --to <id> Rename a vault project and migrate aliases
  create --id <id>            Create a vault project
  update --id <id>            Update a vault project display name
  delete --id <id> --confirm  Delete a vault project

Options:
  --json          Output result as JSON
  -h, --help      Show this help message`);
        return;
    }
    if (cmd === 'shutdown' || cmd === 'stop') {
        printStopHelp();
        return;
    }
    if (cmd === 'status' || cmd === 'info' || cmd === 'state') {
        console.log(`Usage: memo status [options]

Display comprehensive read-only operational status, running daemon probes, configuration, and storage statistics.

Options:
  --check         Validate health and exit with non-zero code if issues exist
  --cwd           Target working directory (default: current directory)
  --vaultRoot     Override vault root directory
  --json          Output result as JSON
  -h, --help      Show this help message`);
        return;
    }
    if (cmd === 'setup' || cmd === 'config') {
        console.log(`Usage: memo setup [options]

Configure spec-memo deployment mode (local, hybrid, remote) and agent host MCP wiring.

Options:
  --mode          Deployment mode: local (default), hybrid, or remote
  --url           Remote daemon origin URL (required for hybrid and remote modes; DSH streamable-http URL when --host dsh --transport streamable-http)
  --host          Target agent host (cursor, vscode, opencode, antigravity, claude, generic, dsh)
  --print-mcp     Print host MCP configuration snippet to stdout
  --write-mcp     Write/merge host MCP configuration to host config file
  --profile       DSH profile name (required for --host dsh --write-mcp; 1-64 chars of [A-Za-z0-9_-])
  --project-root  DSH project root for cwd binding (absolute directory; defaults to resolved project root)
  --transport     DSH transport: stdio (default) or streamable-http
  --auth-token    Bearer authentication token override
  --vault-root    Persist default vault root in ~/.spec-memo/config.json (alternative to SPEC_MEMO_ROOT)
  --vaultRoot     Override vault root directory for this command only
  --json          Output result as JSON
  -h, --help      Show this help message`);
        return;
    }
    if (cmd === 'sync') {
        console.log(`Usage: memo sync [options]

Synchronize vault records against remote daemon (hybrid), git remote (vaultGit), or both sequentially (hybrid HTTP first, then vault-git) when dual-mode is enabled.

Default vault-git cadence is batched (vaultGit.atomic false): mutations do not commit until memo sync, session_end, or graceful memo serve shutdown. Set atomic true for per-mutation commit+push.

Options:
  --all           Synchronize all projects in vault (default: current project)
  --dry-run       Preview changes without modifying local records
  --vaultRoot     Override vault root directory
  --json          Output report as JSON
  -h, --help      Show this help message`);
        return;
    }
    if (cmd === 'serve') {
        console.log(`Usage: memo serve [options]

Starts the spec-memo MCP server for AI agent host integration.

Options:
  --sse           Run as HTTP / Server-Sent Events (SSE) server
  --port          Port to listen on (default 3123 for SSE, configurable via config.json)
  --host          Host address to bind (default 127.0.0.1)
  --status        Start the status monitor companion (stdio serve; off by default)
  --status-port   Status monitor companion port (default 3124, configurable via config.json)
  --no-status     Do not start the status monitor companion (--sse default-on)
  --auth-token    Bearer token for SSE/status when binding beyond loopback
  --vaultRoot     Override vault root directory
  --json          Output server URL metadata as JSON
  -h, --help      Show this help message`);
        return;
    }
    if (cmd === 'canvas' || cmd === 'serve-canvas') {
        console.log(`Usage: memo canvas [options]

Starts the embedded interactive Canvas visualizer and graph web application.

Options:
  --port          Port to listen on (default 3125, configurable via config.json)
  --host          Host address to bind (default 127.0.0.1)
  --project       Pre-select a specific project ID
  --vaultRoot     Override vault root directory
  --json          Output server URL metadata as JSON
  -h, --help      Show this help message`);
        return;
    }
    if (cmd === 'sync-vault') {
        console.log(`Usage: memo sync-vault <targetVaultPath> [options]

Synchronizes delta changesets bidirectionally between vault instances.

Options:
  --two-way       Perform bidirectional two-way synchronization
  --dry-run       Preview changes without writing to disk
  --vaultRoot     Override source vault root directory
  --json          Output synchronization report as JSON
  -h, --help      Show this help message`);
        return;
    }
    if (cmd === 'export-vault') {
        console.log(`Usage: memo export-vault [options]

Exports project vault records into a portable JSON archive with optional AES-256-GCM encryption.

Options:
  --password      Encryption password (uses AES-256-GCM + PBKDF2)
  --output, -o    Output archive file path
  --project       Specific project ID to export
  --vaultRoot     Override vault root directory
  --json          Output result as JSON
  -h, --help      Show this help message`);
        return;
    }
    if (cmd === 'import-vault' || cmd === 'restore' || cmd === 'restore-vault') {
        console.log(`Usage: memo restore [archiveFile] [options]

Restores a vault archive into the local vault with automatic index rebuilding.

Options:
  --backup        Path or filename of backup archive to restore
  --latest        Restore the most recent backup from $SPEC_MEMO_ROOT/backups/
  --password      Decryption password (required if archive is encrypted)
  --vaultRoot     Override vault root directory
  --json          Output result as JSON
  -h, --help      Show this help message`);
        return;
    }
    if (cmd === 'backups') {
        console.log(`Usage: memo backups [options]

Lists all saved backup archives stored in $SPEC_MEMO_ROOT/backups/.

Options:
  --vaultRoot     Override vault root directory
  --json          Output list as JSON
  -h, --help      Show this help message`);
        return;
    }
    if (cmd === 'reset' || cmd === 'reset-vault') {
        console.log(`Usage: memo reset [options]

Completely wipes vault records and SQLite databases after generating a mandatory pre-wipe backup snapshot.

Options:
  --all           Wipe all projects in the vault (default when no project is specified)
  --project       Specific project ID to wipe
  --force         Bypass interactive confirmation prompt
  --password      Optional encryption password for pre-wipe backup
  --vaultRoot     Override vault root directory
  --json          Output result as JSON
  -h, --help      Show this help message`);
        return;
    }
    if (cmd === 'rank') {
        console.log(`Usage: memo rank [options]

List active traps ordered by occurrences, then lastSeen, then severity.

Options:
  --layer         Filter by closed layer enum
  --limit         Maximum traps to list (default 10)
  --backfill      Write layer, module, occurrences, lastSeen onto existing traps
  --cwd           Product repository working directory
  --vaultRoot     Override vault root directory
  --json          Output result as JSON
  -h, --help      Show this help message`);
        return;
    }
    if (cmd === 'resolve') {
        console.log(`Usage: memo resolve <id> [options]

Mark a record resolved (the underlying issue is fixed), retaining its file
and resolution proof in frontmatter without writing a tombstone. Not an MCP tool.

Options:
  --id            Record unique ID (or positional <id>)
  --kind, --slug  Address the record by kind and slug instead of id
  --reason        Why the issue is fixed (resolutionReason)
  --pr            Proof pull request URL (resolutionPr)
  --commit        Fix commit SHA (verifiedAtSha)
  --cwd           Product repository working directory
  --vaultRoot     Override vault root directory
  --json          Output result as JSON
  -h, --help      Show this help message`);
        return;
    }
    if (cmd === 'reactivate') {
        console.log(`Usage: memo reactivate <id> [options]

Return a resolved record to active status, clearing its active resolution
fields while retaining the cycle in resolutionHistory. Not an MCP tool.

Options:
  --id            Record unique ID (or positional <id>)
  --kind, --slug  Address the record by kind and slug instead of id
  --cwd           Product repository working directory
  --vaultRoot     Override vault root directory
  --json          Output result as JSON
  -h, --help      Show this help message`);
        return;
    }
    if (cmd === 'resume') {
        console.log(`Usage: memo resume [query] [options]

Opt-in continuation brief: latest session summary, eligible handoff, and at most 3 durable traps.
Ordinary memo bootstrap remains dump-free (no sessionResume unless continuation is requested).

Options:
  --cwd           Product repository working directory
  --slug          Active feature spec/plan slug identifier
  --path          Focus file path to prioritize matching traps
  --max-bytes     Maximum UTF-8 payload byte budget
  --session-id    Optional session id for hit de-dupe
  --explain       Include budget allocation diagnostics on stderr
  --vaultRoot     Override vault root directory
  --json          Output result as JSON
  -h, --help      Show this help message`);
        return;
    }
    if (cmd === 'wiki') {
        console.log(`Usage: memo wiki [options]

Print or regenerate the per-project vault wiki (projects/{projectId}/WIKI.md). Not an MCP tool.

Options:
  --project       Vault project id (defaults to cwd-bound identity when that project exists)
  --regenerate    Collect vault memory, fill template.md, persist WIKI.md
  --cwd           Product repository working directory
  --vaultRoot     Override vault root directory
  --json          Output result as JSON
  -h, --help      Show this help message`);
        return;
    }
    if (cmd === 'install-skills' || cmd === 'install_skills') {
        console.log(`Usage: memo install-skills [productRoot] [options]

Install packaged ws-memo and ws-session-tracking skills into a local or global host root.
Interactive TTY sessions use a shared scope, host, policy, and confirmation wizard.

Options:
  --scope         Install scope: local or global (required for non-TTY writes)
  --host          Target host(s), repeatable or CSV: cursor, antigravity, codex, opencode, claude, or all
  --global        Legacy alias for --scope global
  --skills        Comma-separated skill ids
  --skills-root   Relative local destination (default: .agents/skills)
  --conflictPolicy Existing-file policy: skip, update, or force
  --yes, --confirm Explicit permission for non-TTY writes
  --dry-run       Preview without writing files
  --force         Alias for --conflictPolicy force
  --json          Output machine-readable JSON
  -h, --help      Show this help message`);
        return;
    }
    if (cmd === 'install-hooks' || cmd === 'install_hooks') {
        console.log(`Usage: memo install-hooks [options]

Install optional agent lifecycle hooks for Antigravity, OpenCode, Cursor, Codex, and Claude Code.
Interactive TTY sessions use a shared scope, host, policy, and confirmation wizard.
Default is dry-run preview; pass --apply with --yes to write files.

Options:
  --scope         Install scope: local or global (required for non-TTY writes)
  --host          Target host(s), repeatable or CSV: antigravity, opencode, cursor, codex, claude, or all
  --global        Legacy alias for --scope global
  --conflictPolicy Existing-file policy: skip, update, or force
  --yes, --confirm Explicit permission for non-TTY writes
  --apply         Write hook files (default: preview only)
  --dry-run       Force preview mode (default when --apply omitted)
  --force         Overwrite differing targets (creates timestamped .bak backups)
  --remove        Remove spec-memo hooks (alias: --uninstall)
  --uninstall     Alias for --remove
  --cwd           Product repository working directory
  --product-root  Explicit product root for workspace-local installs
  --json          Output machine-readable JSON
  -h, --help      Show this help message`);
        return;
    }
    if (cmd === 'doctor') {
        console.log(`Usage: memo doctor [productRoot] [options]

Inspects local vault status, SQLite FTS index integrity, and detects workflow pollution in the product repository.

Options:
  --cwd           Product repository working directory
  --vaultRoot     Override vault root directory
  --productRoot   Path to product repository root
  --check-capture Evaluate whether a path is CAPTURED or IGNORED by exclusion rules
  --fix          Delete in-repo workflow residue (skips git-tracked files by default)
  --include-tracked Also delete git-tracked residue when used with --fix
  --rebuild       Rebuild the SQLite FTS index
  --json          Output result as JSON
  -h, --help      Show this help message`);
        return;
    }
    if (cmd === 'import') {
        console.log(`Usage: memo import [productRoot] [options]

Imports legacy .agents/ directory (specs, memory, plans) from product repository into external vault.

Options:
  --from          Source repository or .agents directory path
  --cwd           Product repository working directory
  --vaultRoot     Override vault root directory
  --json          Output result as JSON
  -h, --help      Show this help message`);
        return;
    }
    if (cmd === 'prompt' || cmd === 'prompts' || cmd === 'session' || cmd === 'activity') {
        console.log(`Usage:
  memo prompt <action> [options]
  memo prompts <action> [options]     (alias)
  memo session start|end|handoff|show|export [sessionId] [options]
  memo activity [options]

Actions (prompt):
  record              Ingest a prompt turn (--body required)
  list                List prompts (metadata filters; no FTS)
  search <query>      FTS5 search over prompt body/title/tags
  show|get <id>       Fetch one prompt or session by id
  session <id>        List chronological turns for a session
  session-start|start Start a work session
  session-end|end     Complete a session (--summary, --pr, --deliverables)
  export|export-story Export session intent story (--output path outside product tree)
  derive-rules        Scan prompts for AI rule candidates (--save-traps, --promote)
  resolve <id>        Mark a record resolved (--reason, --pr, --commit proof; mirrors memo resolve)
  reactivate <id>     Return a resolved record to active (mirrors memo reactivate)
  activity|activity-report  Timesheet / invoicing report

Preferred IDE vocabulary (free string): cursor, vscode, claude, gemini, antigravity, opencode, codex, pi, terminal, generic

Key options:
  --body, --session-id, --turn, --task-slug|--slug, --client, --billable
  --ide, --model, --agent, --branch, --git-sha, --tags, --since, --until
  --query, --limit, --offset, --cross-project|--all
  --output|-o         Export story path (refused inside product tree)
  --summary           Session-end summary body
  --pr <url>          Append a PR deliverable on session-end
  --handoff-steps     Comma-separated next steps for session handoff baton
  --handoff-failed    Comma-separated failed approaches for handoff
  --handoff-questions Comma-separated open questions for handoff
  --objective         Session in-flight focus (session start)
  --shared            Project-wide shared handoff (session end)
  --cancel            Cancel pending handoff (with session handoff)
  --promote <path>    Allowlisted IDE rule dest (.cursor/rules/*, CLAUDE.md, GEMINI.md, .github/copilot-instructions.md)
  --save-traps        Persist high-confidence derived rules as vault traps
  --format            cursor|copilot|claude|gemini|markdown
  --json              Machine-readable output
  -h, --help          Show this help
`);
        return;
    }
    const tool = TOOL_DEFINITIONS[cmd];
    if (tool) {
        console.log(`Usage: memo ${cmd} [options]

${tool.description}

Properties:
${Object.entries(tool.inputSchema.properties)
            .map(([prop, val]) => {
            // AC11: document the kebab-case CLI spelling for the search inactive opt-in.
            const flag = prop === 'includeInactive' ? 'include-inactive' : prop;
            return `  --${flag.padEnd(14)} ${val.description || ''}`;
        })
            .join('\n')}

Options:
  --json         Output result as JSON
  -h, --help     Show this help message
`);
        return;
    }
    console.error(`Unknown command: ${cmd}`);
    printGeneralHelp();
}
/** Map CLI kebab aliases to MCP tool names. */
const CLI_TOOL_ALIASES = {
    'check-version': 'check_version',
    'install-skills': 'install_skills',
    prompts: 'prompt',
    session: 'prompt',
    activity: 'prompt'
};
function resolveCliCommand(command) {
    if (!command)
        return command;
    return CLI_TOOL_ALIASES[command] || command;
}
function isReadOnlyWikiGet(parsed) {
    return (parsed.command === 'wiki' &&
        parsed.options.regenerate !== true &&
        parsed.options.regenerate !== 'true');
}
function optionIsTrue(options, ...keys) {
    return keys.some((key) => options[key] === true || options[key] === 'true');
}
function parseInstallScope(options) {
    const raw = options.scope;
    if (typeof raw !== 'string') {
        return optionIsTrue(options, 'global') ? 'global' : undefined;
    }
    const normalized = raw.trim().toLowerCase();
    if (normalized !== 'local' && normalized !== 'global') {
        throw new Error(`Unknown install scope '${raw}'. Supported scopes: local, global.`);
    }
    if (optionIsTrue(options, 'global') && normalized !== 'global') {
        throw new Error('Do not combine --global with --scope local.');
    }
    return normalized;
}
function installProductRoot(scope, options, cwd) {
    if (scope === 'global')
        return path.resolve(os.homedir());
    const explicit = options['product-root'] || options.productRoot;
    return explicit ? path.resolve(explicit) : resolveProjectIdentity(cwd).rootPath;
}
function parseInstallSkills(options) {
    if (typeof options.skill === 'string')
        return [options.skill];
    if (typeof options.skills === 'string') {
        return options.skills.split(',').map((skill) => skill.trim()).filter(Boolean);
    }
    return undefined;
}
function previewHookPaths(scope, hosts, productRoot, homeDir) {
    return hosts.flatMap((host) => resolveHostHookPaths(host, {
        global: scope === 'global',
        productRoot,
        homeDir
    }).map((target) => target.path.replace(/\\/g, '/')));
}
function previewSkillPaths(scope, hosts, productRoot, homeDir, skillsRoot, skills) {
    const targets = resolveSkillInstallTargets({
        scope,
        productRoot,
        homeDir,
        skillsRoot,
        hosts
    });
    const ids = skills?.length ? skills : ['ws-memo', 'ws-session-tracking'];
    return targets.flatMap((target) => ids.map((skill) => path.join(target.root, skill).replace(/\\/g, '/')));
}
function installSelectionMissing(scope, hosts, conflictPolicy) {
    const missing = [];
    if (!scope)
        missing.push('--scope local|global');
    if (!hosts || hosts.length === 0)
        missing.push('--host <host>');
    if (!conflictPolicy)
        missing.push('--conflictPolicy skip|update|force');
    return missing;
}
async function runInstallHooksCommand(parsed) {
    const options = parsed.options;
    const json = parsed.isJson;
    const cwd = options.cwd || process.cwd();
    const homeDir = path.resolve(os.homedir());
    const applyFlag = optionIsTrue(options, 'apply');
    const dryRunFlag = optionIsTrue(options, 'dry-run', 'dryRun');
    const remove = optionIsTrue(options, 'remove', 'uninstall');
    const confirmed = optionIsTrue(options, 'yes', 'confirm');
    const preflight = getInstallPreflight();
    let scope = parseInstallScope(options);
    let hosts = typeof options.host === 'string'
        ? normalizeInstallHosts(options.host, { allowAll: true })
        : undefined;
    let conflictPolicy = normalizeConflictPolicy(typeof options.conflictPolicy === 'string'
        ? options.conflictPolicy
        : typeof options['conflict-policy'] === 'string'
            ? options['conflict-policy']
            : undefined, {
        force: optionIsTrue(options, 'force'),
        skipExisting: optionIsTrue(options, 'skip-existing', 'skipExisting'),
        update: optionIsTrue(options, 'update')
    });
    let yes = confirmed;
    let apply = applyFlag && confirmed;
    const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY) && !json;
    const needsWizard = interactive && (!scope || !hosts?.length || !conflictPolicy || !confirmed);
    if (needsWizard) {
        const productRoot = scope ? installProductRoot(scope, options, cwd) : resolveProjectIdentity(cwd).rootPath;
        const selection = await runInstallWizard({
            productRoot,
            homeDir,
            commandName: 'install-hooks',
            defaultScope: scope,
            defaultPolicy: conflictPolicy,
            preflight,
            previewPaths: ({ scope: selectedScope, hosts: selectedHosts }) => previewHookPaths(selectedScope, selectedHosts, installProductRoot(selectedScope, options, cwd), homeDir)
        });
        if (!selection) {
            console.log('Install hooks cancelled. No files were changed.');
            return 0;
        }
        scope = selection.scope;
        hosts = selection.hosts;
        conflictPolicy = selection.conflictPolicy;
        yes = true;
        apply = !dryRunFlag;
    }
    const missing = installSelectionMissing(scope, hosts, conflictPolicy);
    if (missing.length > 0) {
        const message = `Install hooks requires ${missing.join(', ')}.`;
        if (json)
            printJson({ isError: true, error: message, code: 'INSTALL_HOOKS_FLAGS_REQUIRED' });
        else
            console.error(message);
        return 1;
    }
    if (!scope || !hosts)
        return 1;
    if (hosts?.length && typeof options.host === 'string' && options.host.toLowerCase().includes('all') && !yes) {
        const message = "Host 'all' requires explicit confirmation (--yes/--confirm).";
        if (json)
            printJson({ isError: true, error: message, code: 'INSTALL_HOOKS_CONFIRM_REQUIRED' });
        else
            console.error(message);
        return 1;
    }
    if (!interactive && !json && (applyFlag || remove) && !yes) {
        const message = 'Non-interactive hook writes require --yes (or --confirm).';
        console.error(message);
        return 1;
    }
    if (json && !yes) {
        apply = false;
    }
    if (!yes && !dryRunFlag && !json && (applyFlag || remove)) {
        console.error('Hook installation requires explicit confirmation (--yes or --confirm).');
        return 1;
    }
    try {
        const result = await installHooks({
            scope,
            global: scope === 'global',
            host: hosts.join(','),
            apply,
            dryRun: dryRunFlag || !apply,
            force: conflictPolicy === 'force',
            conflictPolicy,
            remove,
            confirm: yes,
            cwd,
            productRoot: scope === 'local'
                ? (options['product-root'] || options.productRoot || undefined)
                : undefined,
            homeDir,
            preflight
        });
        if (json) {
            printJson(result);
        }
        else {
            console.log(`spec-memo — Install Hooks (${result.mode})\n`);
            console.log(`Product root: ${result.productRoot}`);
            console.log(`Scope: ${result.scope}; hosts: ${result.hosts?.join(', ')}; policy: ${result.conflictPolicy}`);
            console.log(`Preflight: platform=${result.preflight.platform}, memo=${result.preflight.memoCommand || 'unresolved'}, shell=${result.preflight.shellHookPrefix || 'native'}, chmod=${result.preflight.chmodAttempted ? 'attempted' : 'not required'}`);
            for (const row of result.results) {
                console.log(`  [${row.status}] ${row.host}: ${row.path}`);
                if (row.diff) {
                    console.log(row.diff.split('\n').map((line) => `    ${line}`).join('\n'));
                }
            }
            if (result.status === 'preview') {
                console.log('\nPreview only. Re-run with explicit confirmation and --apply to write files.');
            }
        }
        return 0;
    }
    catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (json)
            printJson({ isError: true, error: msg, code: 'INSTALL_HOOKS_FAILED' });
        else
            console.error(`Install hooks failed: ${msg}`);
        return 1;
    }
}
async function runInstallSkillsCommand(parsed) {
    const options = parsed.options;
    const json = parsed.isJson;
    const cwd = options.cwd || process.cwd();
    const positionalProductRoot = parsed.positionals[0];
    const productRootOption = options['product-root'] ||
        options.productRoot ||
        positionalProductRoot;
    const homeDir = path.resolve(os.homedir());
    const confirmed = optionIsTrue(options, 'yes', 'confirm');
    const dryRunFlag = optionIsTrue(options, 'dry-run', 'dryRun');
    let scope = parseInstallScope(options);
    let hosts = typeof options.host === 'string'
        ? normalizeInstallHosts(options.host, { allowAll: true })
        : undefined;
    let conflictPolicy = normalizeConflictPolicy(typeof options.conflictPolicy === 'string'
        ? options.conflictPolicy
        : typeof options['conflict-policy'] === 'string'
            ? options['conflict-policy']
            : undefined, {
        force: optionIsTrue(options, 'force'),
        skipExisting: optionIsTrue(options, 'skip-existing', 'skipExisting'),
        update: optionIsTrue(options, 'update')
    });
    let yes = confirmed;
    let dryRun = dryRunFlag || (json && !confirmed);
    const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY) && !json;
    const needsWizard = interactive && (!scope || !hosts?.length || !conflictPolicy || !confirmed);
    const skills = parseInstallSkills(options);
    const skillsRoot = typeof options['skills-root'] === 'string'
        ? options['skills-root']
        : typeof options.skillsRoot === 'string'
            ? options.skillsRoot
            : undefined;
    if (needsWizard) {
        const productRoot = scope
            ? (scope === 'local' && productRootOption ? path.resolve(productRootOption) : installProductRoot(scope, options, cwd))
            : resolveProjectIdentity(cwd).rootPath;
        const selection = await runInstallWizard({
            productRoot,
            homeDir,
            commandName: 'install-skills',
            defaultScope: scope,
            defaultPolicy: conflictPolicy,
            preflight: getInstallPreflight(),
            previewPaths: ({ scope: selectedScope, hosts: selectedHosts }) => previewSkillPaths(selectedScope, selectedHosts, selectedScope === 'local' && productRootOption
                ? path.resolve(productRootOption)
                : installProductRoot(selectedScope, options, cwd), homeDir, skillsRoot, skills)
        });
        if (!selection) {
            console.log('Install skills cancelled. No files were changed.');
            return 0;
        }
        scope = selection.scope;
        hosts = selection.hosts;
        conflictPolicy = selection.conflictPolicy;
        yes = true;
        dryRun = dryRunFlag;
    }
    const missing = installSelectionMissing(scope, hosts, conflictPolicy);
    if (missing.length > 0) {
        const message = `Install skills requires ${missing.join(', ')}.`;
        if (json)
            printJson({ isError: true, error: message, code: 'INSTALL_SKILLS_FLAGS_REQUIRED' });
        else
            console.error(message);
        return 1;
    }
    if (!scope || !hosts)
        return 1;
    if (typeof options.host === 'string' && options.host.toLowerCase().includes('all') && !yes) {
        const message = "Host 'all' requires explicit confirmation (--yes/--confirm).";
        if (json)
            printJson({ isError: true, error: message, code: 'INSTALL_SKILLS_CONFIRM_REQUIRED' });
        else
            console.error(message);
        return 1;
    }
    if (!interactive && !json && !yes && !dryRun) {
        console.error('Non-interactive skill writes require --yes (or --confirm).');
        return 1;
    }
    if (json && !yes)
        dryRun = true;
    try {
        const result = await installSkills({
            productRoot: scope === 'local'
                ? (productRootOption || undefined)
                : undefined,
            cwd,
            skills,
            skillsRoot,
            scope,
            global: scope === 'global',
            hosts,
            conflictPolicy,
            force: conflictPolicy === 'force',
            confirm: yes,
            dryRun,
            homeDir,
            vaultRoot: options.vaultRoot
        });
        if (json)
            printJson(result);
        else {
            console.log(`spec-memo — Install Skills (${result.mode})\n`);
            console.log(`Scope: ${result.scope}; hosts: ${result.hosts?.join(', ')}; policy: ${result.conflictPolicy}`);
            console.log(`Preflight: platform=${result.preflight?.platform}, memo=${result.preflight?.memoCommand || 'unresolved'}`);
            for (const row of result.installed) {
                console.log(`  [${row.status || (row.identical ? 'unchanged' : 'installed')}] ${row.skill} → ${row.destination}${row.target ? ` [${row.target}]` : ''}`);
            }
            if (result.skippedTargets?.length) {
                for (const skipped of result.skippedTargets) {
                    console.log(`  (skipped ${skipped.kind}: ${skipped.reason})`);
                }
            }
            if (result.status === 'preview')
                console.log('\nPreview only. Re-run with explicit confirmation to write files.');
        }
        return 0;
    }
    catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (json)
            printJson({ isError: true, error: msg, code: 'INSTALL_SKILLS_FAILED' });
        else
            console.error(`Install skills failed: ${msg}`);
        return 1;
    }
}
export const BACKGROUND_DAEMON_PROBE_TIMEOUT_MS = 1500;
export function parseServicePort(raw, fallback, flagName = 'port') {
    if (raw === undefined || raw === null)
        return fallback;
    if (typeof raw === 'boolean' || typeof raw === 'object') {
        throw new Error(`Invalid --${flagName} value: ${String(raw)}. Expected an integer 1-65535.`);
    }
    const str = String(raw).trim();
    if (!/^\d+$/.test(str)) {
        throw new Error(`Invalid --${flagName} value: ${String(raw)}. Expected an integer 1-65535.`);
    }
    const n = Number(str);
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
        throw new Error(`Invalid --${flagName} value: ${String(raw)}. Expected an integer 1-65535.`);
    }
    return n;
}
function buildChildStartArgs(target, parsed, port, host, extra) {
    const args = ['start', target, '--foreground', '--port', String(port), '--host', host];
    if (extra?.statusPort !== undefined) {
        args.push('--status-port', String(extra.statusPort));
    }
    if (extra?.noStatus) {
        args.push('--no-status');
    }
    if (extra?.project) {
        args.push('--project', extra.project);
    }
    const vaultRootArg = parsed.options.vaultRoot || undefined;
    if (vaultRootArg) {
        args.push('--vaultRoot', vaultRootArg);
    }
    if (parsed.isJson) {
        args.push('--json');
    }
    return args;
}
async function startBackgroundDaemon(target, parsed, details) {
    const childArgs = buildChildStartArgs(target, parsed, details.port, details.host, details.extraArgs);
    const cliScript = fileURLToPath(import.meta.url);
    const childEnv = { ...process.env };
    if (details.authToken) {
        childEnv.SPEC_MEMO_AUTH_TOKEN = details.authToken;
    }
    let child;
    try {
        child = spawn(process.execPath, [cliScript, ...childArgs], {
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            env: childEnv
        });
    }
    catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (parsed.isJson) {
            printJson({ isError: true, error: msg, code: 'SPAWN_ERROR' });
        }
        else {
            console.error(`Failed to spawn background daemon for ${target}: ${msg}`);
        }
        return 1;
    }
    let childStdout = '';
    let childStderr = '';
    let childExited = false;
    let childExitCode = null;
    let childSpawnError;
    child.stdout?.on('data', (chunk) => {
        childStdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk) => {
        childStderr += chunk.toString();
    });
    child.on('error', (err) => {
        childSpawnError = err;
        childExited = true;
    });
    child.on('close', (code) => {
        childExited = true;
        childExitCode = code;
    });
    const startTime = Date.now();
    const timeoutMs = 8000;
    const probeTimeoutMs = BACKGROUND_DAEMON_PROBE_TIMEOUT_MS;
    let running = false;
    while (Date.now() - startTime < timeoutMs) {
        if (childExited) {
            break;
        }
        const probe = await probeHttpService(details.probeUrl, probeTimeoutMs, details.authToken);
        if (probe.statusCode === 200 || probe.statusCode === 401 || probe.statusCode === 403) {
            running = true;
            break;
        }
        await new Promise((r) => setTimeout(r, 100));
    }
    if (running) {
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        const url = `http://${details.host}:${details.port}`;
        details.onSuccess(url);
        return 0;
    }
    if (childExited) {
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        const raw = (childStdout + '\n' + childStderr).trim();
        if (parsed.isJson) {
            try {
                const parsedJson = JSON.parse(raw);
                printJson(parsedJson);
            }
            catch {
                printJson({
                    isError: true,
                    error: raw ||
                        childSpawnError?.message ||
                        `Service '${target}' exited unexpectedly with code ${childExitCode}`,
                    code: `${target.toUpperCase().replace(/-/g, '_')}_ERROR`
                });
            }
        }
        else {
            console.error(raw ||
                childSpawnError?.message ||
                `Service '${target}' failed to start (exit code ${childExitCode}).`);
        }
        return 1;
    }
    try {
        child.kill('SIGKILL');
    }
    catch { }
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.unref();
    const errorMsg = `Service '${target}' did not become reachable at ${details.probeUrl} within ${timeoutMs}ms.`;
    if (parsed.isJson) {
        printJson({ isError: true, error: errorMsg, code: 'START_TIMEOUT' });
    }
    else {
        console.error(errorMsg);
    }
    return 1;
}
async function runStartCommand(parsed) {
    const target = parsed.positionals[0]?.toLowerCase();
    if (!target || target === 'help') {
        printStartHelp();
        return target ? 0 : 1;
    }
    const validTargets = ['monitor', 'status', 'status-monitor', 'canvas', 'server', 'sse', 'mcp'];
    if (!validTargets.includes(target)) {
        const msg = `Unknown service '${target}' for 'memo start'. Available services: monitor, canvas, server, mcp.`;
        if (parsed.isJson) {
            printJson({ isError: true, error: msg, code: 'UNKNOWN_SERVICE' });
        }
        else {
            console.error(msg);
            printStartHelp();
        }
        return 1;
    }
    const vaultRootArg = parsed.options.vaultRoot || undefined;
    const resolvedVaultRoot = getVaultRoot(vaultRootArg);
    const config = ensureVaultStructure(resolvedVaultRoot);
    const configuredPorts = resolveConfiguredPorts(resolvedVaultRoot, config);
    const host = parsed.options.host || '127.0.0.1';
    // 1. MONITOR
    if (target === 'monitor' || target === 'status' || target === 'status-monitor') {
        try {
            const port = parseServicePort(parsed.options.port, configuredPorts.status, 'port');
            const authToken = parsed.options['auth-token'] ||
                parsed.options.authToken ||
                process.env.SPEC_MEMO_AUTH_TOKEN ||
                process.env.SPEC_MEMO_STATUS_TOKEN ||
                process.env.SPEC_MEMO_SSE_TOKEN;
            // Idempotent check: if already running, inform user and exit 0
            const probe = await probeHttpService(`http://${host}:${port}/api/status`, 1500, authToken);
            if (probe.statusCode === 200 || probe.statusCode === 401 || probe.statusCode === 403) {
                const url = `http://${host}:${port}`;
                if (parsed.isJson) {
                    printJson({
                        status: 'already-running',
                        service: 'status-monitor',
                        url,
                        port,
                        host
                    });
                }
                else {
                    console.log(`spec-memo — Status Monitor is already running at: ${url}`);
                    console.log(`  Dashboard:     ${url}/`);
                    console.log(`  Health check:  ${url}/health`);
                    console.log(`  Events stream: ${url}/api/events/stream`);
                    console.log(`  (To restart, run: memo restart monitor)`);
                }
                return 0;
            }
            if (!isForegroundRequested(parsed)) {
                return await startBackgroundDaemon('monitor', parsed, {
                    port,
                    host,
                    probeUrl: `http://${host}:${port}/api/status`,
                    authToken,
                    onSuccess: (url) => {
                        if (parsed.isJson) {
                            printJson({
                                status: 'running',
                                service: 'status-monitor',
                                url,
                                port,
                                host
                            });
                        }
                        else {
                            console.log(`spec-memo — Status Monitor running at: ${url}`);
                            console.log(`  Dashboard:     ${url}/`);
                            console.log(`  Health check:  ${url}/health`);
                            console.log(`  Events stream: ${url}/api/events/stream`);
                        }
                    }
                });
            }
            const activityBus = createActivityBus();
            const instance = await startStatusServer({
                port,
                host,
                vaultRoot: resolvedVaultRoot,
                authToken,
                activityBus
            });
            if (parsed.isJson) {
                printJson({
                    status: 'running',
                    service: 'status-monitor',
                    url: instance.url,
                    port: instance.port,
                    host: instance.host
                });
            }
            else {
                console.log(`spec-memo — Status Monitor running at: ${instance.url}`);
                console.log(`  Dashboard:     ${instance.url}/`);
                console.log(`  Health check:  ${instance.url}/health`);
                console.log(`  Events stream: ${instance.url}/api/events/stream`);
            }
            const shutdown = async (signal) => {
                try {
                    await instance.close();
                }
                finally {
                    flushTelemetrySync(resolvedVaultRoot);
                    process.exit(signal === 'SIGTERM' ? 0 : 130);
                }
            };
            process.once('SIGINT', () => void shutdown('SIGINT'));
            process.once('SIGTERM', () => void shutdown('SIGTERM'));
            return new Promise(() => { });
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (parsed.isJson) {
                printJson({ isError: true, error: msg, code: 'STATUS_SERVER_ERROR' });
            }
            else {
                console.error(`Status monitor failed: ${msg}`);
            }
            return 1;
        }
    }
    // 2. CANVAS
    if (target === 'canvas') {
        try {
            const port = parseServicePort(parsed.options.port, configuredPorts.canvas, 'port');
            const project = parsed.options.project || undefined;
            const authToken = parsed.options['auth-token'] ||
                parsed.options.authToken;
            // Idempotent check: if already running, inform user and exit 0
            const probe = await probeHttpService(`http://${host}:${port}/api/graph`, 1500, authToken);
            if (probe.statusCode === 200 || probe.statusCode === 401 || probe.statusCode === 403) {
                const url = `http://${host}:${port}`;
                if (parsed.isJson) {
                    printJson({
                        status: 'already-running',
                        service: 'canvas',
                        url,
                        port,
                        host
                    });
                }
                else {
                    console.log(`spec-memo — Visual Graph Canvas is already running at: ${url}`);
                    console.log(`  (To restart, run: memo restart canvas)`);
                }
                return 0;
            }
            if (!isForegroundRequested(parsed)) {
                return await startBackgroundDaemon('canvas', parsed, {
                    port,
                    host,
                    probeUrl: `http://${host}:${port}/api/graph`,
                    authToken,
                    extraArgs: { project },
                    onSuccess: (url) => {
                        if (parsed.isJson) {
                            printJson({ status: 'running', service: 'canvas', url, port, host });
                        }
                        else {
                            console.log(`spec-memo — Visual Graph Canvas running at: ${url}`);
                        }
                    }
                });
            }
            const instance = await startCanvasServer({ port, host, vaultRoot: resolvedVaultRoot, project, authToken });
            if (parsed.isJson) {
                printJson({ status: 'running', service: 'canvas', url: instance.url, port: instance.port, host: instance.host });
            }
            else {
                console.log(`spec-memo — Visual Graph Canvas running at: ${instance.url}`);
            }
            const shutdown = async (signal) => {
                try {
                    await instance.close();
                }
                finally {
                    flushTelemetrySync(resolvedVaultRoot);
                    process.exit(signal === 'SIGTERM' ? 0 : 130);
                }
            };
            process.once('SIGINT', () => void shutdown('SIGINT'));
            process.once('SIGTERM', () => void shutdown('SIGTERM'));
            return new Promise(() => { });
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (parsed.isJson) {
                printJson({ isError: true, error: msg, code: 'CANVAS_ERROR' });
            }
            else {
                console.error(`Canvas server failed: ${msg}`);
            }
            return 1;
        }
    }
    // 3. SERVER (SSE)
    if (target === 'server' || target === 'sse') {
        try {
            const port = parseServicePort(parsed.options.port, configuredPorts.sse, 'port');
            const authToken = parsed.options['auth-token'] ||
                parsed.options.authToken;
            const noStatus = isNoStatusOption(parsed.options);
            const rawStatusPort = parsed.options['status-port'] ??
                parsed.options.statusPort;
            const statusPort = parseServicePort(rawStatusPort, undefined, 'status-port');
            // Idempotent check: if already running, inform user and exit 0
            const probe = await probeHttpService(`http://${host}:${port}/health`, 1500, authToken);
            if (probe.statusCode === 200 || probe.statusCode === 401 || probe.statusCode === 403) {
                const url = `http://${host}:${port}`;
                if (parsed.isJson) {
                    printJson({
                        status: 'already-running',
                        service: 'mcp-sse',
                        url,
                        port,
                        host
                    });
                }
                else {
                    console.log(`spec-memo — MCP SSE Server is already running at: ${url}`);
                    console.log(`  SSE endpoint:     ${url}/sse`);
                    console.log(`  Message endpoint: ${url}/message`);
                    console.log(`  Health check:     ${url}/health`);
                    console.log(`  (To restart, run: memo restart server)`);
                }
                return 0;
            }
            if (!isForegroundRequested(parsed)) {
                const effectiveStatusPort = statusPort ?? configuredPorts.status;
                const statusUrl = !noStatus ? `http://${host}:${effectiveStatusPort}` : undefined;
                return await startBackgroundDaemon('server', parsed, {
                    port,
                    host,
                    probeUrl: `http://${host}:${port}/health`,
                    authToken,
                    extraArgs: { statusPort: effectiveStatusPort, noStatus },
                    onSuccess: (url) => {
                        if (parsed.isJson) {
                            const payload = {
                                status: 'running',
                                service: 'mcp-sse',
                                url,
                                port,
                                host
                            };
                            if (statusUrl) {
                                payload.statusUrl = statusUrl;
                                payload.statusPort = effectiveStatusPort;
                            }
                            printJson(payload);
                        }
                        else {
                            console.log(`spec-memo — MCP SSE Server running at: ${url}`);
                            console.log(`  SSE endpoint:     ${url}/sse`);
                            console.log(`  Message endpoint: ${url}/message`);
                            console.log(`  Health check:     ${url}/health`);
                            if (statusUrl) {
                                console.log(`  Status monitor:   ${statusUrl}`);
                            }
                        }
                    }
                });
            }
            const instance = await startSseServer({
                port,
                host,
                vaultRoot: resolvedVaultRoot,
                authToken,
                enableStatus: !noStatus,
                statusPort
            });
            if (parsed.isJson) {
                const payload = {
                    status: 'running',
                    service: 'mcp-sse',
                    url: instance.url,
                    port: instance.port,
                    host: instance.host
                };
                if (instance.statusUrl) {
                    payload.statusUrl = instance.statusUrl;
                    payload.statusPort = instance.statusPort;
                }
                printJson(payload);
            }
            else {
                console.log(`spec-memo — MCP SSE Server running at: ${instance.url}`);
                console.log(`  SSE endpoint:     ${instance.url}/sse`);
                console.log(`  Message endpoint: ${instance.url}/message`);
                console.log(`  Health check:     ${instance.url}/health`);
                if (instance.statusUrl) {
                    console.log(`  Status monitor:   ${instance.statusUrl}`);
                }
            }
            const shutdown = async (signal) => {
                try {
                    await instance.close();
                }
                finally {
                    flushTelemetrySync(resolvedVaultRoot);
                    process.exit(signal === 'SIGTERM' ? 0 : 130);
                }
            };
            process.once('SIGINT', () => void shutdown('SIGINT'));
            process.once('SIGTERM', () => void shutdown('SIGTERM'));
            return new Promise(() => { });
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (parsed.isJson) {
                printJson({ isError: true, error: msg, code: 'SSE_ERROR' });
            }
            else {
                console.error(`SSE server failed: ${msg}`);
            }
            return 1;
        }
    }
    // 4. MCP
    if (target === 'mcp') {
        if (parsed.options.sse) {
            parsed.positionals[0] = 'server';
            return runStartCommand(parsed);
        }
        try {
            const rawStatusPort = parsed.options['status-port'] ??
                parsed.options.statusPort;
            const statusPort = parseServicePort(rawStatusPort, undefined, 'status-port');
            const statusHost = parsed.options['status-host'] || parsed.options.host || '127.0.0.1';
            const statusAuthToken = parsed.options['auth-token'] ||
                parsed.options.authToken;
            isRunningStdioMcp = true;
            await startMcpServer({
                vaultRoot: resolvedVaultRoot,
                enableStatus: stdioServeEnablesStatus(parsed.options),
                statusPort,
                statusHost,
                statusAuthToken
            });
            return 0;
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (parsed.isJson) {
                printJson({ isError: true, error: msg, code: 'MCP_ERROR' });
            }
            else {
                console.error(`MCP server failed: ${msg}`);
            }
            return 1;
        }
    }
    return 1;
}
async function runRestartCommand(parsed) {
    const target = parsed.positionals[0]?.toLowerCase();
    if (!target || target === 'help') {
        printRestartHelp();
        return target ? 0 : 1;
    }
    const validTargets = ['monitor', 'status', 'status-monitor', 'canvas', 'server', 'sse', 'mcp'];
    if (!validTargets.includes(target)) {
        const msg = `Unknown service '${target}' for 'memo restart'. Available services: monitor, canvas, server, mcp.`;
        if (parsed.isJson) {
            printJson({ isError: true, error: msg, code: 'UNKNOWN_SERVICE' });
        }
        else {
            console.error(msg);
            printRestartHelp();
        }
        return 1;
    }
    try {
        const vaultRootArg = parsed.options.vaultRoot || undefined;
        const resolvedVaultRoot = getVaultRoot(vaultRootArg);
        const config = ensureVaultStructure(resolvedVaultRoot);
        const configuredPorts = resolveConfiguredPorts(resolvedVaultRoot, config);
        const host = parsed.options.host || '127.0.0.1';
        let scope = 'serve';
        let port = configuredPorts.sse;
        let probePath = '/health';
        if (target === 'monitor' || target === 'status' || target === 'status-monitor') {
            scope = 'monitor';
            port = parseServicePort(parsed.options.port, configuredPorts.status, 'port');
            probePath = '/api/status';
        }
        else if (target === 'canvas') {
            scope = 'canvas';
            port = parseServicePort(parsed.options.port, configuredPorts.canvas, 'port');
            probePath = '/api/graph';
        }
        else if (target === 'server' || target === 'sse') {
            scope = 'serve';
            port = parseServicePort(parsed.options.port, configuredPorts.sse, 'port');
            probePath = '/health';
        }
        else if (target === 'mcp') {
            scope = 'serve';
        }
        // 1. Stop existing instances of that service
        await runShutdown({
            scope,
            port,
            vaultRoot: vaultRootArg,
            force: true,
            includeCanvas: true,
            includeMonitor: true
        });
        // 2. Poll until port is released (up to 2000 ms)
        if (target !== 'mcp' || parsed.options.sse) {
            const probeUrl = `http://${host}:${port}${probePath}`;
            for (let i = 0; i < 20; i++) {
                const p = await probeHttpService(probeUrl, 100);
                if (!p.running && p.statusCode === undefined)
                    break;
                await new Promise((r) => setTimeout(r, 100));
            }
        }
        // 3. Delegate to start
        parsed.command = 'start';
        return runStartCommand(parsed);
    }
    catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (parsed.isJson) {
            printJson({ isError: true, error: msg, code: 'RESTART_ERROR' });
        }
        else {
            console.error(`Restart failed: ${msg}`);
        }
        return 1;
    }
}
async function runStopCommand(parsed) {
    try {
        const cmdName = parsed.command === 'shutdown' ? 'shutdown' : 'stop';
        const allowedShutdownFlags = new Set([
            'vaultRoot',
            'timeout-ms',
            'timeoutMs',
            'force',
            'dry-run',
            'dryRun',
            'include-canvas',
            'includeCanvas',
            'include-monitor',
            'includeMonitor',
            'port',
            'scope'
        ]);
        for (const key of Object.keys(parsed.options)) {
            if (!allowedShutdownFlags.has(key)) {
                throw new Error(`Unknown flag --${key} for memo ${cmdName}. Usage: memo ${cmdName} [server|monitor|canvas] [--port <port>] [--vaultRoot <path>] [--timeout-ms <n>] [--force] [--dry-run] [--include-canvas] [--include-monitor] [--json]`);
            }
        }
        const scopeRoot = parsed.options.vaultRoot || undefined;
        const timeoutRaw = parsed.options['timeout-ms'] ??
            parsed.options.timeoutMs;
        let timeoutMs;
        if (timeoutRaw !== undefined) {
            const parsedTimeout = Number(timeoutRaw);
            if (!Number.isFinite(parsedTimeout) || parsedTimeout <= 0) {
                throw new Error(`Invalid --timeout-ms value: ${String(timeoutRaw)}. Expected a positive number of milliseconds.`);
            }
            timeoutMs = Math.floor(parsedTimeout);
        }
        const force = parsed.options.force === true || parsed.options.force === 'true';
        const dryRun = parsed.options['dry-run'] === true ||
            parsed.options['dry-run'] === 'true' ||
            parsed.options.dryRun === true;
        const target = parsed.positionals[0]?.toLowerCase() ??
            (parsed.options.scope ? String(parsed.options.scope).toLowerCase() : undefined);
        let explicitScope;
        let includeCanvas = parsed.options['include-canvas'] === true ||
            parsed.options['include-canvas'] === 'true' ||
            parsed.options.includeCanvas === true;
        let includeMonitor = parsed.options['include-monitor'] === true ||
            parsed.options['include-monitor'] === 'true' ||
            parsed.options.includeMonitor === true;
        if (target === 'server' || target === 'sse' || target === 'mcp') {
            explicitScope = 'serve';
        }
        else if (target === 'monitor' || target === 'status' || target === 'status-monitor') {
            explicitScope = 'monitor';
            includeMonitor = true;
        }
        else if (target === 'canvas') {
            explicitScope = 'canvas';
            includeCanvas = true;
        }
        else if (target && target !== 'all') {
            const msg = `Unknown stop service '${target}'. Available services: server, monitor, canvas.`;
            if (parsed.isJson) {
                printJson({ isError: true, error: msg, code: 'UNKNOWN_SERVICE' });
            }
            else {
                console.error(msg);
                printStopHelp();
            }
            return 1;
        }
        const port = parseServicePort(parsed.options.port, undefined, 'port');
        const { report, exitCode } = await runShutdown({
            vaultRoot: scopeRoot,
            timeoutMs,
            force,
            dryRun,
            includeCanvas,
            includeMonitor,
            scope: explicitScope,
            port
        });
        const displayTargets = report.targets.map((t) => ({
            ...t,
            command: redactCommandForDisplay(t.command)
        }));
        if (parsed.isJson) {
            printJson({ ...report, targets: displayTargets });
        }
        else if (displayTargets.length === 0) {
            const scopeLabel = explicitScope ? ` ${explicitScope}` : '';
            const portLabel = port ? ` on port ${port}` : '';
            console.log(`No running memo${scopeLabel} processes found${portLabel}.`);
        }
        else {
            console.log(`spec-memo — Stopped (${report.summary.total} target(s), timeout ${report.timeoutMs} ms)\n`);
            for (const t of displayTargets) {
                const reason = t.reason ? ` — ${t.reason}` : '';
                console.log(`  [${t.result}] PID ${t.pid} (${t.scope}): ${t.command}${reason}`);
            }
            console.log(`Summary: graceful=${report.summary.stoppedGraceful}, forced=${report.summary.stoppedForced}, already-exited=${report.summary.alreadyExited}, skipped=${report.summary.skipped}, failed=${report.summary.failed}`);
        }
        return exitCode;
    }
    catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (parsed.isJson) {
            printJson({ isError: true, error: msg, code: 'SHUTDOWN_ERROR' });
        }
        else {
            const prefix = parsed.command === 'shutdown' ? 'Shutdown' : 'Stop';
            console.error(`${prefix} failed: ${msg}`);
        }
        return 1;
    }
}
function isReadOnlyStatusCommand(parsed) {
    return (parsed.command === 'status' ||
        parsed.command === 'info' ||
        parsed.command === 'state' ||
        ((parsed.command === 'setup' || parsed.command === 'config') &&
            (parsed.options.check === true ||
                parsed.options.check === 'true' ||
                parsed.options.status === true ||
                parsed.options.status === 'true' ||
                parsed.options.info === true ||
                parsed.options.info === 'true')));
}
export async function runCli(argv = process.argv.slice(2)) {
    const started = performance.now();
    const parsed = parseCliArgs(argv);
    const command = resolveCliCommand(parsed.command);
    const vaultRootArg = parsed.options.vaultRoot || undefined;
    let exitCode = 1;
    try {
        exitCode = await runCliInner(argv, parsed, command, vaultRootArg);
        return exitCode;
    }
    finally {
        if (!isReadOnlyStatusCommand({ ...parsed, command }) && !isReadOnlyWikiGet({ ...parsed, command })) {
            const durationMs = Math.max(0, Math.round((performance.now() - started) * 10) / 10);
            recordTelemetry({
                category: 'cli_command',
                operation: command || (parsed.options.help ? 'help' : 'unknown'),
                durationMs,
                success: exitCode === 0,
                errorCode: exitCode !== 0 ? `EXIT_${exitCode}` : undefined,
                vaultRoot: vaultRootArg,
                metadata: {
                    isJson: parsed.isJson,
                    subcommandHelp: parsed.subcommandHelp
                }
            });
            flushTelemetrySync(vaultRootArg);
        }
    }
}
async function runCliInner(argv, parsed, command, vaultRootArg) {
    parsed.command = command;
    if (parsed.options.version && !parsed.command) {
        if (parsed.isJson) {
            printJson({ version: getPackageVersion() });
        }
        else {
            console.log(getPackageVersion());
        }
        return 0;
    }
    if (!parsed.command || (parsed.options.help && !parsed.command)) {
        printGeneralHelp();
        return 0;
    }
    if (parsed.subcommandHelp) {
        printCommandHelp(parsed.command);
        return 0;
    }
    try {
        assertSupportedNodeRuntime();
    }
    catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (parsed.isJson) {
            printJson({ isError: true, error: message, code: 'UNSUPPORTED_NODE' });
        }
        else {
            console.error(message);
        }
        return 1;
    }
    vaultRootArg = parsed.options.vaultRoot || vaultRootArg;
    // Read-only status must run before ensureVaultStructure (AC10).
    if (isReadOnlyStatusCommand(parsed)) {
        try {
            const vaultRoot = parsed.options.vaultRoot || undefined;
            const cwd = parsed.options.cwd || process.cwd();
            const check = parsed.options.check === true || parsed.options.check === 'true';
            const verbose = parsed.options.verbose === true ||
                parsed.options.verbose === 'true' ||
                parsed.options.v === true;
            const result = await runStatusCheck({
                vaultRoot,
                cwd,
                check,
                verbose
            });
            if (parsed.isJson) {
                printJson(result);
            }
            else {
                console.log(formatStatusDashboard(result, { verbose }));
            }
            return check ? (result.ok ? 0 : 1) : 0;
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (parsed.isJson) {
                printJson({ isError: true, error: msg, code: 'STATUS_ERROR' });
            }
            else {
                console.error(`Status check failed: ${msg}`);
            }
            return 1;
        }
    }
    if (parsed.command === 'init') {
        try {
            const { runInitCommand } = await import('./init-cmd.js');
            const cwd = parsed.options.cwd || process.cwd();
            const projectId = parsed.options['project-id'] ||
                parsed.options.projectId ||
                parsed.options.project ||
                undefined;
            const force = parsed.options.force === true || parsed.options.force === 'true';
            const vaultRoot = parsed.options.vaultRoot || undefined;
            const result = await runInitCommand({ cwd, projectId, force, vaultRoot });
            if (parsed.isJson) {
                printJson(result);
            }
            else {
                console.log(`Created ${result.path} with projectId ${result.projectId}`);
            }
            return 0;
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (parsed.isJson) {
                printJson({ isError: true, error: msg, code: 'INIT_ERROR' });
            }
            else {
                console.error(msg);
            }
            return 1;
        }
    }
    if (isReadOnlyWikiGet(parsed)) {
        try {
            const vaultRoot = getVaultRoot(vaultRootArg);
            const { config } = readVaultConfig(vaultRoot);
            if (config.mode === 'remote') {
                const msg = `Command 'wiki' is not available in remote mode (data resides on remote daemon).`;
                if (parsed.isJson) {
                    printJson({ isError: true, error: msg, code: 'REMOTE_MODE_RESTRICTION' });
                }
                else {
                    console.error(msg);
                }
                return 1;
            }
            const cwd = parsed.options.cwd || process.cwd();
            const requested = parsed.options.project || undefined;
            let projectId = requested;
            if (!projectId) {
                const identity = resolveProjectIdentity(cwd, { vaultRoot });
                projectId = identity.projectId;
                if (!wikiProjectExists(projectId, vaultRoot)) {
                    const msg = `${WIKI_PROJECT_REQUIRED} (pass --project or run from a bound cwd)`;
                    if (parsed.isJson) {
                        printJson({ isError: true, error: msg, code: 'PROJECT_REQUIRED' });
                    }
                    else {
                        console.error(msg);
                    }
                    return 1;
                }
            }
            const payload = readWikiFile(projectId, vaultRoot);
            if (parsed.isJson) {
                printJson(payload);
            }
            else if (payload.exists) {
                const safe = sanitizeToolOutput({ markdown: payload.markdown });
                console.log(safe.markdown);
            }
            else {
                console.error(`No WIKI.md for project ${payload.projectId}. Run memo wiki --regenerate.`);
            }
            return 0;
        }
        catch (err) {
            const msg = err instanceof WikiError ? err.message : err instanceof Error ? err.message : String(err);
            const code = err instanceof WikiError ? err.code : 'WIKI_ERROR';
            if (parsed.isJson) {
                printJson({ isError: true, error: msg, code });
            }
            else {
                console.error(msg);
            }
            return 1;
        }
    }
    const activeVaultConfig = ensureVaultStructure(getVaultRoot(vaultRootArg));
    const isRemoteMode = activeVaultConfig.mode === 'remote';
    // Remote mode command restrictions (AC29)
    if (isRemoteMode &&
        ['canvas', 'serve-canvas', 'sync-vault', 'export-vault', 'import-vault', 'hook', 'wiki'].includes(parsed.command || '')) {
        const msg = `Command '${parsed.command}' is not available in remote mode (data resides on remote daemon).`;
        if (parsed.isJson) {
            printJson({ isError: true, error: msg, code: 'REMOTE_MODE_RESTRICTION' });
        }
        else {
            console.error(msg);
        }
        return 1;
    }
    if (parsed.command === 'wiki') {
        try {
            const vaultRoot = getVaultRoot(vaultRootArg);
            const cwd = parsed.options.cwd || process.cwd();
            const requested = parsed.options.project || undefined;
            let projectId = requested;
            if (!projectId) {
                const identity = resolveProjectIdentity(cwd, { vaultRoot });
                projectId = identity.projectId;
                if (!wikiProjectExists(projectId, vaultRoot)) {
                    const msg = `${WIKI_PROJECT_REQUIRED} (pass --project or run from a bound cwd)`;
                    if (parsed.isJson) {
                        printJson({ isError: true, error: msg, code: 'PROJECT_REQUIRED' });
                    }
                    else {
                        console.error(msg);
                    }
                    return 1;
                }
            }
            const result = await regenerateWiki({
                projectId,
                vaultRoot,
                polishWikiMarkdown: resolveWikiPolishFromVault(vaultRoot)
            });
            if (parsed.isJson) {
                printJson(result);
            }
            else {
                console.log(`Wrote WIKI.md for ${result.projectId} (${result.lastGenerated})`);
            }
            return 0;
        }
        catch (err) {
            const msg = err instanceof WikiError ? err.message : err instanceof Error ? err.message : String(err);
            const code = err instanceof WikiError ? err.code : 'WIKI_ERROR';
            if (parsed.isJson) {
                printJson({ isError: true, error: msg, code });
            }
            else {
                console.error(msg);
            }
            return 1;
        }
    }
    if (parsed.command === 'vault') {
        const { VaultManagerError, getVaultProjectListEnriched, auditVaultProjects, setProjectAlias, removeProjectAlias, mergeVaultProjects, createVaultProject, updateVaultProject, deleteVaultProject, renameVaultProject } = await import('./vault-manager.js');
        const vaultRoot = getVaultRoot(vaultRootArg);
        const sub = parsed.positionals[0] || 'list';
        const collectSources = () => {
            const sources = [];
            for (let i = 0; i < argv.length; i++) {
                if (argv[i] === '--source' && argv[i + 1]) {
                    sources.push(argv[i + 1]);
                    i++;
                }
            }
            return sources;
        };
        try {
            if (sub === 'list') {
                const audit = parsed.options.audit === true || parsed.options.audit === 'true';
                const projects = audit ? auditVaultProjects(vaultRoot) : getVaultProjectListEnriched(vaultRoot);
                if (parsed.isJson) {
                    printJson(projects);
                }
                else {
                    for (const p of projects) {
                        const alias = p.aliasOf ? ` aliasOf=${p.aliasOf}` : '';
                        const extra = 'notes' in p && Array.isArray(p.notes) && p.notes.length
                            ? ` notes=${p.notes.join('; ')}`
                            : '';
                        console.log(`${p.id}\t${p.displayName || p.id}\trecords=${p.recordCount}${alias}${extra}`);
                    }
                }
                return 0;
            }
            if (sub === 'alias') {
                const from = String(parsed.options.from || '');
                const to = String(parsed.options.to || '');
                const result = await setProjectAlias(from, to, vaultRoot);
                if (parsed.isJson)
                    printJson({ ok: true, ...result });
                else
                    console.log(`Alias set: ${result.from} -> ${result.to}`);
                return 0;
            }
            if (sub === 'unalias' || sub === 'remove-alias') {
                const from = String(parsed.options.from || parsed.positionals[1] || '');
                const result = await removeProjectAlias(from, vaultRoot);
                if (parsed.isJson)
                    printJson({ ok: true, ...result });
                else
                    console.log(`Alias removed: ${result.from}`);
                return 0;
            }
            if (sub === 'merge') {
                const sources = collectSources();
                const target = String(parsed.options.target || '');
                const copyRecords = parsed.options['copy-records'] === true ||
                    parsed.options['copy-records'] === 'true' ||
                    parsed.options.copyRecords === true;
                const dedup = !(parsed.options['no-dedup'] === true ||
                    parsed.options['no-dedup'] === 'true' ||
                    parsed.options.noDedup === true);
                const deleteSources = parsed.options['delete-sources'] === true ||
                    parsed.options['delete-sources'] === 'true' ||
                    parsed.options.deleteSources === true;
                const confirm = parsed.options['confirm'] === true ||
                    parsed.options['confirm'] === 'true';
                const backupId = parsed.options['backup-id'] !== undefined
                    ? String(parsed.options['backup-id'])
                    : parsed.options.backupId !== undefined
                        ? String(parsed.options.backupId)
                        : undefined;
                const manifestReviewed = parsed.options['manifest-reviewed'] === true ||
                    parsed.options['manifest-reviewed'] === 'true' ||
                    parsed.options.manifestReviewed === true;
                const result = await mergeVaultProjects({ sources, target, copyRecords, dedup, deleteSources, vaultRoot, confirm, backupId, manifestReviewed });
                if (parsed.isJson)
                    printJson(result);
                else {
                    console.log(`Merged ${result.sources.join(', ')} -> ${result.target} (copied=${result.copied}, deduplicated=${result.deduplicated}, skipped=${result.skipped})`);
                }
                return 0;
            }
            if (sub === 'rename') {
                const from = String(parsed.options.from || '');
                const to = String(parsed.options.to || '');
                const result = await renameVaultProject(from, to, vaultRoot);
                if (parsed.isJson)
                    printJson(result);
                else
                    console.log(`Renamed ${result.from} -> ${result.to}`);
                return 0;
            }
            if (sub === 'create') {
                const id = String(parsed.options.id || parsed.positionals[1] || '');
                const displayName = String(parsed.options['display-name'] || parsed.options.displayName || id);
                const result = await createVaultProject(id, displayName, vaultRoot);
                if (parsed.isJson)
                    printJson({ ok: true, ...result });
                else
                    console.log(`Created project ${result.id}`);
                return 0;
            }
            if (sub === 'update') {
                const id = String(parsed.options.id || parsed.positionals[1] || '');
                const displayName = String(parsed.options['display-name'] || parsed.options.displayName || '');
                const result = await updateVaultProject(id, displayName, vaultRoot);
                if (parsed.isJson)
                    printJson({ ok: true, ...result });
                else
                    console.log(`Updated ${result.id} displayName=${result.displayName}`);
                return 0;
            }
            if (sub === 'delete') {
                const id = String(parsed.options.id || parsed.positionals[1] || '');
                const confirm = parsed.options.confirm === true || parsed.options.confirm === 'true';
                const force = parsed.options.force === true || parsed.options.force === 'true';
                const result = await deleteVaultProject({ id, confirm, force, vaultRoot });
                if (parsed.isJson)
                    printJson(result);
                else
                    console.log(`Deleted project ${result.id}`);
                return 0;
            }
            const msg = `Unknown vault subcommand: ${sub}`;
            if (parsed.isJson)
                printJson({ isError: true, error: msg });
            else
                console.error(msg);
            return 1;
        }
        catch (err) {
            const msg = err instanceof VaultManagerError ? err.message : err instanceof Error ? err.message : String(err);
            if (parsed.isJson) {
                printJson({ isError: true, error: msg });
            }
            else {
                console.error(msg);
            }
            return 1;
        }
    }
    // Handle memo setup / memo config command
    if (parsed.command === 'setup' || parsed.command === 'config') {
        try {
            const mode = parsed.options.mode || undefined;
            const url = parsed.options.url || undefined;
            const host = parsed.options.host || undefined;
            const printMcp = parsed.options['print-mcp'] === true ||
                parsed.options['print-mcp'] === 'true' ||
                parsed.options.printMcp === true;
            const writeMcp = parsed.options['write-mcp'] === true ||
                parsed.options['write-mcp'] === 'true' ||
                parsed.options.writeMcp === true;
            const vaultRoot = parsed.options.vaultRoot || undefined;
            const defaultVaultRoot = parsed.options['vault-root'] || undefined;
            const authToken = parsed.options['auth-token'] ||
                parsed.options.authToken ||
                undefined;
            const profile = parsed.options.profile ||
                undefined;
            const projectRoot = parsed.options['project-root'] ||
                parsed.options.projectRoot ||
                undefined;
            const transport = parsed.options.transport ||
                undefined;
            const cwdOpt = parsed.options.cwd || undefined;
            const result = runSetup({
                mode,
                url,
                host,
                printMcp,
                writeMcp,
                vaultRoot,
                defaultVaultRoot,
                authToken,
                profile,
                projectRoot,
                transport,
                cwd: cwdOpt,
                interactive: process.stdin.isTTY && process.stdout.isTTY
            });
            const isDsh = typeof host === 'string' && host.toLowerCase() === 'dsh';
            if (parsed.isJson) {
                if (isDsh && typeof result.hostSnippet === 'string') {
                    printJson({ ...result, hostSnippet: { format: 'yaml', patch: result.hostSnippet } });
                }
                else {
                    printJson(result);
                }
            }
            else {
                if (isDsh && result.warnings && result.warnings.length > 0) {
                    for (const w of result.warnings) {
                        console.error(`Warning: ${w}`);
                    }
                }
                if (isDsh && result.alreadyConfigured) {
                    console.log(`spec-memo — Already configured\n`);
                    if (result.hostConfigPath) {
                        console.log(`  Patch file:       ${result.hostConfigPath}`);
                    }
                    console.log(`  Status:           already configured`);
                }
                else {
                    console.log(`spec-memo — Setup Complete\n`);
                    console.log(`  Mode:             ${result.mode}`);
                    if (result.remoteUrl) {
                        console.log(`  Remote URL:       ${result.remoteUrl}`);
                    }
                    console.log(`  Token Configured: ${result.tokenConfigured ? 'Yes' : 'No (set SPEC_MEMO_AUTH_TOKEN)'}`);
                    console.log(`  Vault Config:     ${result.configPath}`);
                    if (result.defaultVaultRoot) {
                        console.log(`  Default Vault:    ${result.defaultVaultRoot}`);
                        console.log(`  Bootstrap Config: ${result.bootstrapConfigPath}`);
                    }
                    if (isDsh && result.profile) {
                        console.log(`  DSH Profile:      ${result.profile}`);
                    }
                    if (isDsh && (result.patchPath || result.hostConfigPath)) {
                        console.log(`  Patch file:       ${result.patchPath ?? result.hostConfigPath}`);
                    }
                }
                if (result.hostSnippet) {
                    if (isDsh) {
                        if (!(result.alreadyConfigured) || !result.hostConfigPath) {
                            if (result.writtenMcp && result.hostConfigPath) {
                                console.log(`\nHost MCP Configuration (${parsed.options.host}):`);
                                console.log(`  Written to:       ${result.hostConfigPath}`);
                            }
                            else if (typeof result.hostSnippet === 'string') {
                                console.log(result.hostSnippet.trimEnd());
                            }
                            else {
                                console.log(JSON.stringify(result.hostSnippet, null, 2));
                            }
                        }
                        else if (typeof result.hostSnippet === 'string' && !result.writtenMcp) {
                            // alreadyConfigured no-op: snippet already on disk; do not reprint by default
                        }
                    }
                    else {
                        console.log(`\nHost MCP Configuration (${parsed.options.host}):`);
                        if (result.writtenMcp && result.hostConfigPath) {
                            console.log(`  Written to:       ${result.hostConfigPath}`);
                        }
                        else {
                            console.log(JSON.stringify(result.hostSnippet, null, 2));
                        }
                    }
                }
            }
            return 0;
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const code = err.code;
            const partial = err.partialResult;
            const isDsh = typeof parsed.options.host === 'string' && String(parsed.options.host).toLowerCase() === 'dsh';
            if (parsed.isJson) {
                printJson({ isError: true, error: msg, code: code ?? 'SETUP_ERROR', ...(partial ? { data: partial } : {}) });
            }
            else {
                if (code) {
                    console.error(`Setup failed: [${code}] ${msg}`);
                }
                else {
                    console.error(`Setup failed: ${msg}`);
                }
                if (partial?.warnings && partial.warnings.length > 0) {
                    for (const w of partial.warnings) {
                        console.error(`Warning: ${w}`);
                    }
                }
                if (partial?.hostSnippet) {
                    console.log(`\nHost MCP Configuration (${parsed.options.host}):`);
                    if (typeof partial.hostSnippet === 'string' && isDsh) {
                        console.log(partial.hostSnippet.trimEnd());
                    }
                    else {
                        console.log(JSON.stringify(partial.hostSnippet, null, 2));
                    }
                }
            }
            return 1;
        }
    }
    if (parsed.command === 'install-hooks' || parsed.command === 'install_hooks') {
        return runInstallHooksCommand(parsed);
    }
    if (parsed.command === 'serve') {
        if (parsed.options.sse) {
            try {
                const port = parseServicePort(parsed.options.port, undefined, 'port');
                const host = parsed.options.host || '127.0.0.1';
                const vaultRoot = parsed.options.vaultRoot;
                const authToken = parsed.options['auth-token'] ||
                    parsed.options.authToken;
                const noStatus = isNoStatusOption(parsed.options);
                const rawStatusPort = parsed.options['status-port'] ??
                    parsed.options.statusPort;
                const statusPort = parseServicePort(rawStatusPort, undefined, 'status-port');
                const instance = await startSseServer({
                    port,
                    host,
                    vaultRoot,
                    authToken,
                    enableStatus: !noStatus,
                    statusPort
                });
                if (parsed.isJson) {
                    const payload = {
                        status: 'running',
                        service: 'mcp-sse',
                        url: instance.url,
                        port: instance.port,
                        host: instance.host
                    };
                    if (instance.statusUrl) {
                        payload.statusUrl = instance.statusUrl;
                        payload.statusPort = instance.statusPort;
                    }
                    printJson(payload);
                }
                else {
                    console.log(`spec-memo — MCP SSE Server running at: ${instance.url}`);
                    console.log(`  SSE endpoint:     ${instance.url}/sse`);
                    console.log(`  Message endpoint: ${instance.url}/message`);
                    console.log(`  Health check:     ${instance.url}/health`);
                    if (instance.statusUrl) {
                        console.log(`  Status monitor:   ${instance.statusUrl}`);
                    }
                }
                const shutdown = async (signal) => {
                    try {
                        await instance.close();
                    }
                    finally {
                        flushTelemetrySync(vaultRoot);
                        process.exit(signal === 'SIGTERM' ? 0 : 130);
                    }
                };
                process.once('SIGINT', () => void shutdown('SIGINT'));
                process.once('SIGTERM', () => void shutdown('SIGTERM'));
                return new Promise(() => { });
            }
            catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                if (parsed.isJson) {
                    printJson({ isError: true, error: msg, code: 'SSE_ERROR' });
                }
                else {
                    console.error(`SSE server failed: ${msg}`);
                }
                return 1;
            }
        }
        try {
            const vaultRoot = parsed.options.vaultRoot;
            const rawStatusPort = parsed.options['status-port'] ??
                parsed.options.statusPort;
            const statusPort = parseServicePort(rawStatusPort, undefined, 'status-port');
            const statusHost = parsed.options['status-host'] || parsed.options.host || '127.0.0.1';
            const statusAuthToken = parsed.options['auth-token'] ||
                parsed.options.authToken;
            isRunningStdioMcp = true;
            await startMcpServer({
                vaultRoot,
                enableStatus: stdioServeEnablesStatus(parsed.options),
                statusPort,
                statusHost,
                statusAuthToken
            });
            return 0;
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (parsed.isJson) {
                printJson({ isError: true, error: msg, code: 'MCP_ERROR' });
            }
            else {
                console.error(`MCP server failed: ${msg}`);
            }
            return 1;
        }
    }
    if (parsed.command === 'monitor' || parsed.command === 'status-monitor') {
        parsed.command = 'start';
        parsed.positionals.unshift('monitor');
        return runStartCommand(parsed);
    }
    if (parsed.command === 'server') {
        parsed.command = 'start';
        parsed.positionals.unshift('server');
        return runStartCommand(parsed);
    }
    if (parsed.command === 'mcp') {
        parsed.command = 'start';
        parsed.positionals.unshift('mcp');
        return runStartCommand(parsed);
    }
    if (parsed.command === 'canvas' || parsed.command === 'serve-canvas') {
        parsed.command = 'start';
        parsed.positionals.unshift('canvas');
        return runStartCommand(parsed);
    }
    if (parsed.command === 'start') {
        return runStartCommand(parsed);
    }
    if (parsed.command === 'restart') {
        return runRestartCommand(parsed);
    }
    // Handle memo shutdown command (alias: stop) — issue #56, spec 0053-memo-shutdown
    if (parsed.command === 'shutdown' || parsed.command === 'stop') {
        return runStopCommand(parsed);
    }
    // Handle memo sync-vault command
    if (parsed.command === 'sync-vault') {
        try {
            const targetPath = parsed.options.target ||
                parsed.options.to ||
                parsed.positionals[0];
            if (!targetPath) {
                throw new Error('Target vault path is required for sync-vault.');
            }
            const sourceVault = parsed.options.source ||
                parsed.options.from ||
                parsed.options.vaultRoot ||
                undefined;
            const twoWay = parsed.options['two-way'] === true || parsed.options.twoWay === true;
            const dryRun = parsed.options['dry-run'] === true || parsed.options.dryRun === true;
            const since = parsed.options.since || undefined;
            const result = await syncVaults(sourceVault || '', targetPath, { twoWay, dryRun, since });
            if (parsed.isJson) {
                printJson(result);
            }
            else {
                console.log(`spec-memo — Vault Synchronization Complete\n`);
                console.log(`Forward Sync (Source -> Target):`);
                console.log(`  Applied:   ${result.forward.applied}`);
                console.log(`  Skipped:   ${result.forward.skipped}`);
                console.log(`  Conflicts: ${result.forward.conflicts}`);
                if (result.backward) {
                    console.log(`\nBackward Sync (Target -> Source):`);
                    console.log(`  Applied:   ${result.backward.applied}`);
                    console.log(`  Skipped:   ${result.backward.skipped}`);
                    console.log(`  Conflicts: ${result.backward.conflicts}`);
                }
            }
            return 0;
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (parsed.isJson) {
                printJson({ isError: true, error: msg, code: 'SYNC_VAULT_ERROR' });
            }
            else {
                console.error(`Sync vault failed: ${msg}`);
            }
            return 1;
        }
    }
    // Handle memo feedback command
    if (parsed.command === 'feedback') {
        try {
            const recordId = parsed.positionals[0];
            if (!recordId) {
                throw new Error('Usage: memo feedback <id> --helpful|--not-helpful|--stale|--wrong [--comment "reason"]');
            }
            let feedback;
            if (parsed.options.helpful === true || parsed.options.helpful === 'true') {
                feedback = 'helpful';
            }
            else if (parsed.options['not-helpful'] === true || parsed.options['not-helpful'] === 'true') {
                feedback = 'not_helpful';
            }
            else if (parsed.options.stale === true || parsed.options.stale === 'true') {
                feedback = 'stale';
            }
            else if (parsed.options.wrong === true || parsed.options.wrong === 'true') {
                feedback = 'wrong';
            }
            if (!feedback) {
                throw new Error('Specify one of --helpful, --not-helpful, --stale, or --wrong');
            }
            const vaultRoot = parsed.options.vaultRoot;
            const cwd = parsed.options.cwd || process.cwd();
            const comment = parsed.options.comment || undefined;
            const result = await submitMemoryFeedback({
                id: recordId,
                feedback,
                comment,
                cwd,
                vaultRoot
            });
            if (parsed.isJson) {
                printJson(result);
            }
            else {
                console.log(`Feedback recorded for '${result.id}': ${result.feedback} (helpful=${result.helpfulCount}, stale=${result.staleCount})`);
            }
            return 0;
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (parsed.isJson) {
                printJson({ isError: true, error: msg, code: 'FEEDBACK_ERROR' });
            }
            else {
                console.error(msg);
            }
            return 1;
        }
    }
    // Handle memo rank command (CLI-only; not an MCP tool)
    if (parsed.command === 'rank') {
        try {
            const vaultRoot = parsed.options.vaultRoot;
            const cwd = parsed.options.cwd || process.cwd();
            const layerRaw = parsed.options.layer ? String(parsed.options.layer) : undefined;
            const layer = layerRaw ? aliasLayer(layerRaw) ?? layerRaw : undefined;
            const limitRaw = parsed.options.limit;
            const limit = typeof limitRaw === 'string' ? parseInt(limitRaw, 10) : 10;
            const doBackfill = parsed.options.backfill === true || parsed.options.backfill === 'true';
            if (isRemoteMode) {
                if (doBackfill) {
                    throw new Error('memo rank --backfill is not available in remote mode (trap backfill requires local vault access).');
                }
                const remoteRes = await callRemoteTool('search', {
                    query: '',
                    kinds: ['trap'],
                    status: 'active',
                    sort: 'occurrences',
                    limit: Number.isFinite(limit) && limit > 0 ? limit : 10,
                    cwd
                }, { vaultRoot });
                if (remoteRes.isError) {
                    throw new Error(remoteRes.error);
                }
                const rawHits = (Array.isArray(remoteRes.data) ? remoteRes.data : []);
                let hits = rawHits.map((h) => ({
                    id: h.id,
                    projectId: h.projectId,
                    kind: h.kind,
                    status: h.status,
                    title: h.title,
                    filepath: h.filepath || '',
                    occurrences: h.occurrences || 1,
                    lastSeen: h.lastSeen,
                    layer: h.layer || 'other',
                    severity: h.severity
                }));
                if (layer) {
                    hits = hits.filter((h) => h.layer === layer);
                }
                if (parsed.isJson) {
                    printJson(hits);
                }
                else {
                    console.log(`spec-memo — Recurring traps (${hits.length})\n`);
                    if (hits.length === 0) {
                        console.log('No active traps.');
                    }
                    else {
                        for (const hit of hits) {
                            const occ = hit.occurrences || 1;
                            const layerLabel = hit.layer || 'other';
                            const lastSeenStr = hit.lastSeen ? ` (lastSeen: ${hit.lastSeen})` : '';
                            console.log(`[${occ}x] [${layerLabel}] ${hit.title || hit.id}${lastSeenStr}`);
                        }
                    }
                }
                return 0;
            }
            if (doBackfill) {
                backfillTrapRecurrence({ cwd, vaultRoot });
            }
            const root = getVaultRoot(vaultRoot);
            const identity = resolveProjectIdentity(cwd, { vaultRoot: root });
            const ranked = rankActiveTraps(listProjectRecords(root, identity.projectId), {
                layer,
                limit: Number.isFinite(limit) && limit > 0 ? limit : 10
            });
            const hits = ranked.map((record) => {
                const classified = applyTrapClassification(record.frontmatter, record.body);
                return {
                    id: record.frontmatter.id,
                    projectId: record.frontmatter.project,
                    kind: record.frontmatter.kind,
                    status: record.frontmatter.status,
                    title: record.frontmatter.title,
                    filepath: record.path || '',
                    occurrences: occurrenceOf(record.frontmatter),
                    lastSeen: lastSeenOf(record.frontmatter),
                    layer: record.frontmatter.layer || classified.layer,
                    severity: record.frontmatter.severity
                };
            });
            if (parsed.isJson) {
                printJson(hits);
            }
            else {
                console.log(`spec-memo — Recurring traps (${hits.length})\n`);
                if (hits.length === 0) {
                    console.log('No active traps.');
                }
                else {
                    for (const hit of hits) {
                        const occ = hit.occurrences || 1;
                        const layerLabel = hit.layer || 'other';
                        const lastSeenStr = hit.lastSeen ? ` (lastSeen: ${hit.lastSeen})` : '';
                        console.log(`[${occ}x] [${layerLabel}] ${hit.title || hit.id}${lastSeenStr}`);
                    }
                }
            }
            return 0;
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (parsed.isJson) {
                printJson({ isError: true, error: msg, code: 'RANK_ERROR' });
            }
            else {
                console.error(`Rank failed: ${msg}`);
            }
            return 1;
        }
    }
    // Handle memo resume command (CLI-only; not an MCP tool)
    if (parsed.command === 'resume') {
        try {
            const payload = { ...parsed.options, continuation: true };
            delete payload.help;
            delete payload.json;
            if (parsed.positionals.length > 0 && !payload.query) {
                payload.query = parsed.positionals.join(' ');
            }
            if (payload['max-bytes']) {
                payload.maxBytes = parseInt(String(payload['max-bytes']), 10);
                delete payload['max-bytes'];
            }
            if (typeof payload.maxBytes === 'string') {
                payload.maxBytes = parseInt(payload.maxBytes, 10);
            }
            if (payload['session-id'] && !payload.sessionId) {
                payload.sessionId = String(payload['session-id']);
                delete payload['session-id'];
            }
            if (payload.explain === 'true')
                payload.explain = true;
            if (payload.explain === 'false')
                payload.explain = false;
            const response = await executeTool('bootstrap', payload);
            if (response.isError) {
                throw new Error(response.error);
            }
            if (parsed.isJson) {
                printJson(response.data);
            }
            else {
                const b = response.data;
                if (b.budgetReport && parsed.options.explain) {
                    const { formatBootstrapBudgetTable } = await import('./bootstrap.js');
                    console.error(formatBootstrapBudgetTable(b.budgetReport));
                }
                console.log(`spec-memo — Resume Context Brief (${b.byteLength} / ${b.budgetBytes} bytes)\n`);
                console.log(`Project: ${b.projectId} (remote: ${b.gitRemote || 'local-only'})`);
                if (b.sessionResume) {
                    console.log(`\nSession resume: ${b.sessionResume.summary || b.sessionResume.body || b.sessionResume.id}`);
                }
                if (b.handoffMarkdown) {
                    console.log(`\n${b.handoffMarkdown}`);
                }
                console.log(`\nTraps (${b.traps.length}/${b.totalTrapsCount}):`);
                for (const trap of b.traps) {
                    console.log(`  - [${trap.frontmatter.severity || 'medium'}] ${trap.frontmatter.title || trap.frontmatter.id}`);
                }
                console.log(`\nDecisions (${b.decisions.length}/${b.totalDecisionsCount}):`);
                for (const decision of b.decisions) {
                    console.log(`  - ${decision.frontmatter.title || decision.frontmatter.id}`);
                }
                if (b.truncated) {
                    console.log(`\n(truncated to fit ${b.budgetBytes} byte budget)`);
                }
            }
            return 0;
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (parsed.isJson) {
                printJson({ isError: true, error: msg, code: 'RESUME_ERROR' });
            }
            else {
                console.error(`Resume failed: ${msg}`);
            }
            return 1;
        }
    }
    // Handle memo doctor command
    if (parsed.command === 'doctor') {
        try {
            const productRoot = parsed.options.productRoot ||
                parsed.options.from ||
                parsed.options.cwd ||
                parsed.positionals[0];
            const vaultRoot = parsed.options.vaultRoot;
            const cwd = parsed.options.cwd || productRoot;
            const rebuild = parsed.options.rebuild === true || parsed.options.rebuild === 'true';
            const fix = parsed.options.fix === true || parsed.options.fix === 'true';
            const includeTracked = parsed.options['include-tracked'] === true ||
                parsed.options['include-tracked'] === 'true' ||
                parsed.options.includeTracked === true ||
                parsed.options.includeTracked === 'true';
            const checkCapture = parsed.options['check-capture'] ||
                parsed.options.checkCapture ||
                parsed.positionals[1];
            const result = await runDoctor({
                cwd,
                productRoot,
                vaultRoot,
                rebuild,
                fix,
                includeTracked,
                checkCapture
            });
            if (checkCapture && !parsed.isJson) {
                console.log(formatCheckCaptureLine(result));
                return result.healthy ? 0 : 1;
            }
            if (parsed.isJson) {
                printJson(result);
            }
            else {
                console.log(`spec-memo — Doctor Diagnostic Report\n`);
                console.log(`Deployment Mode: ${result.mode || 'local'}`);
                if (result.remoteUrl) {
                    console.log(`Remote Origin:   ${result.remoteUrl}`);
                    console.log(`Token Present:   ${result.tokenConfigured ? 'Yes' : 'No'}`);
                    if (result.remoteHealth) {
                        console.log(`Remote Health:   ${result.remoteHealth.reachable ? 'Reachable' : `Unreachable (${result.remoteHealth.message || 'error'})`}`);
                    }
                }
                if (result.hybridState) {
                    console.log(`Hybrid State:    dirty=${result.hybridState.dirty}, lastSync=${result.hybridState.lastSyncAt || 'never'}${result.hybridState.lastError ? `, lastError=${result.hybridState.lastError}` : ''}`);
                }
                console.log(`Vault Location:  ${result.vaultRoot} (exists: ${result.vaultExists})`);
                console.log(`Project ID:      ${result.project.projectId} (remote: ${result.project.gitRemote || 'local-fallback'})`);
                console.log(`Product Root:    ${result.project.rootPath} (git: ${result.project.isGit})`);
                console.log(`SQLite FTS:      Indexed ${result.fts.indexedRecordsCount} records (healthy: ${result.fts.healthy})\n`);
                if (result.agentHooks) {
                    console.log(result.agentHooks.summary);
                }
                if (result.exclusionBoundary) {
                    console.log(`\nExclusion Boundary: Active (${result.exclusionBoundary.activeRuleCount} rules loaded)`);
                    if (result.exclusionBoundary.invalidLineCount > 0) {
                        console.log(`  Invalid glob syntax warnings: ${result.exclusionBoundary.invalidLineCount}`);
                    }
                }
                console.log(`\nRepository Pollution Scan:`);
                if ((result.pollution.gitignoredCount || 0) > 0 || (result.pollution.classifiedResidue || []).length > 0) {
                    console.log(`  Classified gitignored residue: ${result.pollution.gitignoredCount || (result.pollution.classifiedResidue || []).length} file(s) (not deleted).`);
                }
                if (!result.pollution.detected) {
                    console.log(`  [CLEAN] No in-repo workflow residue found.`);
                }
                else {
                    console.log(`  [POLLUTION DETECTED] ${result.pollution.items.length} item(s) found:`);
                    for (const item of result.pollution.items) {
                        console.log(`    - [${item.type}] ${item.path}`);
                    }
                }
                if ((result.pollution.excludedByIgnoreCount || 0) > 0) {
                    console.log(`  Excluded by ignore boundary: ${result.pollution.excludedByIgnoreCount} candidate(s) matched .spec-memo-ignore / config.json ignorePaths.`);
                }
                if ((result.pollution.skippedTracked || []).length > 0) {
                    console.log(`  Skipped git-tracked: ${(result.pollution.skippedTracked || []).length} file(s) (use --include-tracked to delete):`);
                    for (const skipped of result.pollution.skippedTracked || []) {
                        console.log(`    - ${skipped}`);
                    }
                }
                if (result.warnings.length > 0) {
                    console.log(`\nWarnings:`);
                    for (const w of result.warnings) {
                        console.log(`  - ${w}`);
                    }
                }
                if (result.semanticContradictions && result.semanticContradictions.length > 0) {
                    console.log(`\nActive Semantic Contradictions:`);
                    for (const c of result.semanticContradictions) {
                        const src = c.sourceTitle ? `${c.sourceId} (${c.sourceTitle})` : c.sourceId;
                        const tgt = c.targetTitle ? `${c.targetId} (${c.targetTitle})` : c.targetId;
                        console.log(`  - ${src} contradicts ${tgt} (both active)`);
                    }
                    console.log(`  Recommendation: archive or supersede one of the conflicting records.`);
                }
                if (result.potentiallyObsolete && result.potentiallyObsolete.length > 0) {
                    console.log(`\nPotentially Obsolete Traps & Decisions:`);
                    for (const o of result.potentiallyObsolete) {
                        console.log(`  - ${o.id}${o.title ? ` (${o.title})` : ''} [stale=${o.staleCount}, helpful=${o.helpfulCount}]`);
                    }
                }
                console.log(`\nSummary: ${result.summary}`);
            }
            return result.healthy ? 0 : 1;
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (parsed.isJson) {
                printJson({ isError: true, error: msg, code: 'DOCTOR_ERROR' });
            }
            else {
                console.error(`Doctor failed: ${msg}`);
            }
            return 1;
        }
    }
    // Handle memo import command
    if (parsed.command === 'import') {
        try {
            const fromPath = parsed.options.from ||
                parsed.options.productRoot ||
                parsed.positionals[0] ||
                parsed.options.cwd ||
                process.cwd();
            const vaultRoot = parsed.options.vaultRoot;
            const cwd = parsed.options.cwd || fromPath;
            const result = await importWorkflowTree({
                from: fromPath,
                cwd,
                vaultRoot
            });
            if (parsed.isJson) {
                printJson(result);
            }
            else {
                console.log(`spec-memo — Imported Legacy Workflow Tree into Vault\n`);
                console.log(`Project ID: ${result.projectId}`);
                console.log(`Vault Root: ${result.vaultRoot}\n`);
                console.log(`Imported Records:`);
                console.log(`  Specs:     ${result.importedSpecsCount}`);
                console.log(`  Traps:     ${result.importedTrapsCount}`);
                console.log(`  Decisions: ${result.importedDecisionsCount}`);
                console.log(`  Plans:     ${result.importedPlansCount}`);
                console.log(`  State:     ${result.importedStateCount}`);
                console.log(`  Logs:      ${result.importedLogsCount}`);
                console.log(`  Total:     ${result.totalImported} (skipped files: ${result.skippedFilesCount}, identical: ${result.skippedIdenticalCount})`);
            }
            return 0;
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (parsed.isJson) {
                printJson({ isError: true, error: msg, code: 'IMPORT_ERROR' });
            }
            else {
                console.error(`Import failed: ${msg}`);
            }
            return 1;
        }
    }
    // Handle memo hook command
    if (parsed.command === 'hook') {
        try {
            const sub = parsed.positionals[0] || 'install';
            if (sub === 'install') {
                const targetRepo = parsed.options.productRoot || parsed.options.cwd || process.cwd();
                const res = installPreCommitHook(targetRepo);
                if (parsed.isJson) {
                    printJson(res);
                }
                else {
                    console.log(`[HOOK] Pre-commit write-block hook installed at: ${res.path}`);
                }
                return 0;
            }
            throw new Error(`Unknown hook subcommand: ${sub}`);
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (parsed.isJson) {
                printJson({ isError: true, error: msg, code: 'HOOK_ERROR' });
            }
            else {
                console.error(`Hook installation failed: ${msg}`);
            }
            return 1;
        }
    }
    // Handle memo sync command (hybrid HTTP sync per AC21 or vault git remote sync per AC3)
    if (parsed.command === 'sync') {
        try {
            const vaultRoot = parsed.options.vaultRoot || undefined;
            const config = ensureVaultStructure(getVaultRoot(vaultRoot));
            const all = parsed.options.all === true || parsed.options.all === 'true';
            const dryRun = parsed.options['dry-run'] === true ||
                parsed.options['dry-run'] === 'true' ||
                parsed.options.dryRun === true;
            const cwd = parsed.options.cwd || process.cwd();
            const identity = resolveProjectIdentity(cwd, { vaultRoot: getVaultRoot(vaultRoot) });
            const prefer = parsed.options.prefer || undefined;
            const strategy = parsed.options.strategy || undefined;
            const cleanSidecars = parsed.options['clean-sidecars'] === true ||
                parsed.options['clean-sidecars'] === 'true' ||
                parsed.options.cleanSidecars === true;
            const force = parsed.options.force === true || parsed.options.force === 'true';
            if (config.mode === 'remote') {
                throw new Error('memo sync is not available in remote mode (data resides on remote daemon).');
            }
            const gitEnabled = Boolean(config.vaultGit?.enabled);
            const hybridEnabled = config.mode === 'hybrid';
            if (hybridEnabled && gitEnabled) {
                const { syncDual } = await import('./dual-sync.js');
                const report = await syncDual({
                    vaultRoot,
                    projectId: identity.projectId,
                    all,
                    dryRun,
                    trigger: 'sync',
                    force,
                    prefer,
                    strategy,
                    cleanSidecars
                });
                if (parsed.isJson) {
                    printJson(report);
                }
                else {
                    console.log(`spec-memo — Dual Synchronization (${report.ok ? 'ok' : 'partial failure'})\n`);
                    if (report.hybrid?.report) {
                        const h = report.hybrid.report;
                        console.log(`  Hybrid:   pulled applied=${h.pulled.applied} skipped=${h.pulled.skipped} conflicts=${h.pulled.conflicts}`);
                        if (h.pulled.autoMerged)
                            console.log(`            pulled auto-merged=${h.pulled.autoMerged}`);
                        console.log(`            pushed applied=${h.pushed.applied} skipped=${h.pushed.skipped} conflicts=${h.pushed.conflicts}`);
                        if (h.pushed.autoMerged)
                            console.log(`            pushed auto-merged=${h.pushed.autoMerged}`);
                        if (report.hybrid.error)
                            console.log(`            error: ${report.hybrid.error}`);
                    }
                    if (report.vaultGit) {
                        console.log(`  Vault Git: committed=${report.vaultGit.committed} pulled=${report.vaultGit.pulled} pushed=${report.vaultGit.pushed}`);
                        console.log(`            ${report.vaultGit.message}`);
                        if (report.vaultGit.error)
                            console.log(`            error: ${report.vaultGit.error}`);
                    }
                }
                return report.ok ? 0 : 1;
            }
            if (hybridEnabled) {
                const report = await syncHybrid({
                    vaultRoot,
                    projectId: identity.projectId,
                    all,
                    dryRun,
                    force,
                    prefer,
                    strategy,
                    cleanSidecars
                });
                if (parsed.isJson) {
                    printJson(report);
                }
                else {
                    console.log(`spec-memo — Hybrid Synchronization Complete\n`);
                    console.log(`  Scope:    ${report.all ? 'All Projects' : `Project ${report.projectId}`}`);
                    console.log(`  Pulled:   applied=${report.pulled.applied}, skipped=${report.pulled.skipped}, conflicts=${report.pulled.conflicts}${report.pulled.autoMerged ? `, auto-merged=${report.pulled.autoMerged}` : ''}`);
                    console.log(`  Pushed:   applied=${report.pushed.applied}, skipped=${report.pushed.skipped}, conflicts=${report.pushed.conflicts}${report.pushed.autoMerged ? `, auto-merged=${report.pushed.autoMerged}` : ''}`);
                }
                const { readHybridState } = await import('./hybrid-state.js');
                const state = readHybridState(getVaultRoot(vaultRoot));
                const hasConflicts = report.pulled.conflicts > 0 || report.pushed.conflicts > 0;
                return hasConflicts || state.dirty ? 1 : 0;
            }
            if (gitEnabled) {
                const { flushVaultGit } = await import('./vault.js');
                const res = await flushVaultGit(getVaultRoot(vaultRoot), { dryRun, trigger: 'sync' });
                if (parsed.isJson) {
                    printJson(res);
                }
                else {
                    console.log(`[SYNC] ${res.message}`);
                }
                return res.ok ? 0 : 1;
            }
            throw new Error(`memo sync requires hybrid mode or vaultGit.enabled in config.json (current mode: ${config.mode || 'local'}).`);
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (parsed.isJson) {
                printJson({ isError: true, error: msg, code: 'SYNC_ERROR' });
            }
            else {
                console.error(`Sync failed: ${msg}`);
            }
            return 1;
        }
    }
    // Handle memo reconcile command (AC12, AC13, AC14, AC15)
    if (parsed.command === 'reconcile') {
        try {
            const vaultRoot = parsed.options.vaultRoot || undefined;
            const root = getVaultRoot(vaultRoot);
            const config = ensureVaultStructure(root);
            const all = parsed.options.all === true || parsed.options.all === 'true';
            const dryRun = parsed.options['dry-run'] === true ||
                parsed.options['dry-run'] === 'true' ||
                parsed.options.dryRun === true;
            const cwd = parsed.options.cwd || process.cwd();
            const identity = resolveProjectIdentity(cwd, { vaultRoot: root });
            const prefer = parsed.options.prefer || undefined;
            const strategy = parsed.options.strategy || 'smart-merge';
            const cleanSidecars = parsed.options['clean-sidecars'] !== false && parsed.options['clean-sidecars'] !== 'false';
            const reconcileStarted = performance.now();
            // 1. Clean conflict sidecars (serialized under vault lock vs daemon auto-sync)
            const { withVaultLock } = await import('./vault.js');
            const { cleanConflictSidecars } = await import('./sync.js');
            const cleanAndRebuild = async (selected) => {
                const res = await withVaultLock(root, async () => cleanConflictSidecars(root, {
                    prefer: selected,
                    dryRun,
                    projectId: all ? undefined : identity.projectId
                }));
                if (!dryRun && res.cleaned > 0) {
                    await withVaultLock(root, async () => {
                        const { rebuildIndex } = await import('./indexer.js');
                        const { rebuildCompiledViews } = await import('./compiler.js');
                        await rebuildIndex(root);
                        for (const pid of new Set(res.filesCleaned.map((f) => f.split('/')[0]))) {
                            if (pid)
                                rebuildCompiledViews(pid, root);
                        }
                    });
                }
                return res;
            };
            let activePrefer = prefer;
            let cleanResult = await cleanAndRebuild(activePrefer);
            // AC9: interactive mode — TTY only, skipped in scripts/CI/dry-run
            // and when the operator already passed --prefer.
            if (!dryRun &&
                cleanResult.retained > 0 &&
                !activePrefer &&
                process.stdin.isTTY &&
                process.stdout.isTTY) {
                if (!parsed.isJson) {
                    console.log(`\n  Retained conflicts (${cleanResult.retained}):`);
                    for (const f of cleanResult.filesRetained.slice(0, 10)) {
                        console.log(`    - ${f}`);
                    }
                    if (cleanResult.filesRetained.length > 10) {
                        console.log(`    ... (${cleanResult.filesRetained.length - 10} more)`);
                    }
                }
                const choice = await promptReconcilePreference(cleanResult.retained);
                if (choice) {
                    activePrefer = choice;
                    cleanResult = await cleanAndRebuild(activePrefer);
                }
            }
            // 2. Perform synchronization when a sync channel is configured
            // (hybrid and/or vault-git; mirrors memo sync channel selection so
            // local+vaultGit deployments also flush sidecar-cleaned mutations).
            const gitEnabled = Boolean(config.vaultGit?.enabled) && config.mode !== 'remote';
            let syncResult = null;
            if (config.mode === 'hybrid' || gitEnabled) {
                const { syncDual } = await import('./dual-sync.js');
                syncResult = await syncDual({
                    vaultRoot: root,
                    projectId: identity.projectId,
                    all,
                    dryRun,
                    trigger: 'sync',
                    prefer: activePrefer,
                    strategy,
                    cleanSidecars
                });
            }
            const report = {
                command: 'reconcile',
                prefer: activePrefer || 'none',
                strategy,
                dryRun,
                sidecarsCleaned: cleanResult.cleaned,
                sidecarsRetained: cleanResult.retained,
                filesCleaned: cleanResult.filesCleaned,
                sync: syncResult
            };
            if (parsed.isJson) {
                printJson(report);
            }
            else {
                console.log(`spec-memo — Vault Conflict Reconciliation Complete\n`);
                console.log(`  Source of Truth:  ${activePrefer ? `Prefer ${activePrefer.toUpperCase()}` : 'None (Smart-Merge)'}`);
                console.log(`  Strategy:         ${strategy}`);
                console.log(`  Sidecars Cleaned: ${cleanResult.cleaned} (retained: ${cleanResult.retained})`);
                if (cleanResult.filesCleaned.length > 0 && cleanResult.filesCleaned.length <= 10) {
                    for (const f of cleanResult.filesCleaned) {
                        console.log(`    - ${f}`);
                    }
                }
                else if (cleanResult.filesCleaned.length > 10) {
                    console.log(`    - ${cleanResult.filesCleaned.slice(0, 5).join(', ')} ... (${cleanResult.filesCleaned.length} total)`);
                }
                if (syncResult?.hybrid?.report) {
                    const h = syncResult.hybrid.report;
                    console.log(`\n  Hybrid Sync:`);
                    console.log(`    Pulled: applied=${h.pulled.applied} auto-merged=${h.pulled.autoMerged || 0} conflicts=${h.pulled.conflicts}`);
                    console.log(`    Pushed: applied=${h.pushed.applied} auto-merged=${h.pushed.autoMerged || 0} conflicts=${h.pushed.conflicts}`);
                    if (syncResult.hybrid.error) {
                        console.log(`    Error:  ${syncResult.hybrid.error}`);
                    }
                }
                if (syncResult?.vaultGit && !syncResult.vaultGit.skipped) {
                    console.log(`\n  Vault Git:`);
                    console.log(`    committed=${syncResult.vaultGit.committed} pulled=${syncResult.vaultGit.pulled} pushed=${syncResult.vaultGit.pushed}`);
                    console.log(`    ${syncResult.vaultGit.message}`);
                }
            }
            const syncFailed = Boolean(syncResult && !syncResult.ok);
            const hasRetainedSidecars = cleanResult.retained > 0;
            // AC21: dedicated reconcile telemetry (conflicts, auto-merged, strategy).
            recordTelemetry({
                category: 'sync_operation',
                operation: 'sync_reconcile',
                durationMs: Math.max(0, Math.round((performance.now() - reconcileStarted) * 10) / 10),
                success: !(syncFailed || hasRetainedSidecars),
                errorCode: syncFailed ? 'RECONCILE_SYNC_FAILED' : hasRetainedSidecars ? 'SIDECARS_RETAINED' : undefined,
                projectId: all ? undefined : identity.projectId,
                vaultRoot: root,
                metadata: {
                    prefer: activePrefer || 'none',
                    strategy,
                    dryRun,
                    sidecarsCleaned: cleanResult.cleaned,
                    sidecarsRetained: cleanResult.retained,
                    pulledConflicts: syncResult?.hybrid?.report?.pulled?.conflicts ?? 0,
                    pushedConflicts: syncResult?.hybrid?.report?.pushed?.conflicts ?? 0,
                    pulledAutoMerged: syncResult?.hybrid?.report?.pulled?.autoMerged ?? 0,
                    pushedAutoMerged: syncResult?.hybrid?.report?.pushed?.autoMerged ?? 0
                }
            });
            return syncFailed || hasRetainedSidecars ? 1 : 0;
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (parsed.isJson) {
                printJson({ isError: true, error: msg, code: 'RECONCILE_ERROR' });
            }
            else {
                console.error(`Error reconciling vault: ${msg}`);
            }
            return 1;
        }
    }
    // Handle memo export-vault command
    if (parsed.command === 'export-vault') {
        try {
            if (parsed.options.password) {
                console.error('Warning: --password is visible in process listings; prefer SPEC_MEMO_VAULT_PASSWORD or stdin.');
            }
            const password = process.env.SPEC_MEMO_VAULT_PASSWORD ||
                parsed.options.password ||
                undefined;
            const outputPath = parsed.options.output ||
                parsed.options.o ||
                parsed.positionals[0] ||
                undefined;
            const projectId = parsed.options.project || undefined;
            const vaultRoot = parsed.options.vaultRoot || undefined;
            const result = await exportVault({
                vaultRoot,
                projectId,
                outputPath,
                password
            });
            if (parsed.isJson) {
                printJson(result);
            }
            else {
                const encStr = result.encrypted ? ' (AES-256-GCM Encrypted)' : ' (Plaintext)';
                console.log(`spec-memo — Exported Vault Archive${encStr}\n`);
                console.log(`  Vault Root:        ${result.vaultRoot}`);
                console.log(`  Projects exported: ${result.projectsCount}`);
                console.log(`  Records exported:  ${result.recordsCount}`);
                if (result.outputPath) {
                    console.log(`  Saved archive to:  ${result.outputPath}`);
                }
                else if (result.payload) {
                    console.log(`\n${result.payload}`);
                }
            }
            return 0;
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (parsed.isJson) {
                printJson({ isError: true, error: msg, code: 'EXPORT_VAULT_ERROR' });
            }
            else {
                console.error(`Export vault failed: ${msg}`);
            }
            return 1;
        }
    }
    // Handle memo restore / import-vault command
    if (parsed.command === 'restore' || parsed.command === 'restore-vault' || parsed.command === 'import-vault') {
        try {
            const vaultRoot = parsed.options.vaultRoot || undefined;
            const isLatest = parsed.options.latest === true || parsed.options.latest === 'true';
            let archivePath = parsed.options.backup ||
                parsed.options.file ||
                parsed.options.archive ||
                parsed.positionals[0];
            if (isLatest) {
                const backups = listBackups(vaultRoot);
                if (backups.length === 0) {
                    throw new Error('No backup archives found in vault backups/ directory.');
                }
                archivePath = backups[0].path;
            }
            if (!archivePath) {
                throw new Error('Archive file path or --latest flag is required to restore vault.');
            }
            if (parsed.options.password) {
                console.error('Warning: --password is visible in process listings; prefer SPEC_MEMO_VAULT_PASSWORD or stdin.');
            }
            const password = process.env.SPEC_MEMO_VAULT_PASSWORD ||
                parsed.options.password ||
                undefined;
            const overwrite = parsed.options.overwrite !== false && parsed.options.overwrite !== 'false';
            const result = await restoreVault({
                vaultRoot,
                archivePath,
                password,
                overwrite
            });
            if (parsed.isJson) {
                printJson(result);
            }
            else {
                console.log(`spec-memo — Restored Vault Archive\n`);
                console.log(`  Vault Root:        ${result.vaultRoot}`);
                console.log(`  Source archive:    ${archivePath}`);
                console.log(`  Projects restored: ${result.restoredProjectsCount} (${result.restoredProjects.join(', ')})`);
                console.log(`  Records restored:  ${result.restoredRecordsCount}`);
                console.log(`  Rebuilt FTS index: ${result.rebuiltFts}`);
            }
            return 0;
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (parsed.isJson) {
                printJson({ isError: true, error: msg, code: 'RESTORE_VAULT_ERROR' });
            }
            else {
                console.error(`Restore vault failed: ${msg}`);
            }
            return 1;
        }
    }
    // Handle memo backups command
    if (parsed.command === 'backups' || parsed.command === 'list-backups') {
        try {
            const vaultRoot = parsed.options.vaultRoot || undefined;
            const backups = listBackups(vaultRoot);
            if (parsed.isJson) {
                printJson({ ok: true, backups });
            }
            else {
                const root = getVaultRoot(vaultRoot);
                console.log(`spec-memo — Vault Backups (${path.join(root, 'backups')})\n`);
                if (backups.length === 0) {
                    console.log('  (No backups found)');
                }
                else {
                    for (const b of backups) {
                        const sizeKb = Math.max(1, Math.round(b.size / 1024));
                        const dateStr = b.createdAt ? b.createdAt.slice(0, 19).replace('T', ' ') : '';
                        console.log(`  - ${b.filename} (${sizeKb} KB, ${dateStr})`);
                    }
                }
            }
            return 0;
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (parsed.isJson) {
                printJson({ isError: true, error: msg, code: 'BACKUPS_ERROR' });
            }
            else {
                console.error(`List backups failed: ${msg}`);
            }
            return 1;
        }
    }
    // Handle memo reset command
    if (parsed.command === 'reset' || parsed.command === 'reset-vault') {
        try {
            const vaultRoot = parsed.options.vaultRoot || undefined;
            const projectId = parsed.options.project || undefined;
            const all = parsed.options.all === true || parsed.options.all === 'true' || !projectId;
            const force = parsed.options.force === true || parsed.options.force === 'true' || parsed.options.y === true;
            const password = process.env.SPEC_MEMO_VAULT_PASSWORD ||
                parsed.options.password ||
                undefined;
            if (!force) {
                if (!process.stdin.isTTY) {
                    throw new Error('Vault reset requires explicit confirmation (--force) in non-interactive environments.');
                }
                const resolvedRoot = getVaultRoot(vaultRoot);
                const targetDesc = projectId && !all ? `project '${projectId}'` : 'ALL projects and databases in the entire vault';
                console.log(`\n[WARNING] You are about to reset ${targetDesc}.`);
                console.log(`Vault root: ${resolvedRoot}`);
                console.log(`A mandatory timestamped pre-wipe backup snapshot will be saved in ${path.join(resolvedRoot, 'backups')} before deletion.`);
                const confirmed = await confirmPrompt('Are you sure you want to proceed? (y/N): ');
                if (!confirmed) {
                    console.log('Vault reset aborted.');
                    return 0;
                }
            }
            const result = await resetVault({
                vaultRoot,
                projectId,
                all,
                password
            });
            if (parsed.isJson) {
                printJson(result);
            }
            else {
                console.log(`spec-memo — Vault Reset Complete\n`);
                console.log(`  Vault Root:        ${result.vaultRoot}`);
                console.log(`  Pre-wipe backup:  ${result.backupPath}`);
                console.log(`  Projects wiped:   ${result.wipedProjectsCount}`);
                console.log(`  Records wiped:    ${result.wipedRecordsCount}`);
                console.log(`  Rebuilt FTS DB:   ${result.rebuiltFts}`);
            }
            return 0;
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (parsed.isJson) {
                printJson({ isError: true, error: msg, code: 'RESET_VAULT_ERROR' });
            }
            else {
                console.error(`Vault reset failed: ${msg}`);
            }
            return 1;
        }
    }
    if (parsed.command === 'install_skills') {
        return runInstallSkillsCommand(parsed);
    }
    // Handle memo resolve command (CLI-only; delegates to the store lifecycle)
    if (parsed.command === 'resolve') {
        try {
            if (isRemoteMode) {
                throw new Error("Command 'resolve' is not available in remote mode (data resides on remote daemon).");
            }
            const id = (typeof parsed.options.id === 'string' ? parsed.options.id : undefined) ||
                parsed.positionals[0];
            const kind = parsed.options.kind || undefined;
            const slug = parsed.options.slug || undefined;
            if (!id && !(kind && slug)) {
                throw new Error("Either 'id' or both 'kind' and 'slug' must be provided for resolve");
            }
            const reason = (typeof parsed.options.reason === 'string' ? parsed.options.reason : undefined) ??
                (typeof parsed.options.resolutionReason === 'string'
                    ? parsed.options.resolutionReason
                    : undefined);
            const pr = (typeof parsed.options.pr === 'string' ? parsed.options.pr : undefined) ??
                (typeof parsed.options.resolutionPr === 'string' ? parsed.options.resolutionPr : undefined);
            const commit = (typeof parsed.options.commit === 'string' ? parsed.options.commit : undefined) ??
                (typeof parsed.options.verifiedAtSha === 'string' ? parsed.options.verifiedAtSha : undefined);
            const result = await resolveRecord({
                cwd: parsed.options.cwd || process.cwd(),
                vaultRoot: parsed.options.vaultRoot || undefined,
                projectId: parsed.options.projectId || parsed.options.project || undefined,
                id,
                kind: kind,
                slug,
                reason,
                pr,
                commit
            });
            if (parsed.isJson) {
                printJson(result);
            }
            else if (result.alreadyResolved && result.message) {
                console.log(`[RESOLVE] ${result.message}`);
            }
            else {
                console.log(`[RESOLVE] Record ${result.id} resolved`);
            }
            return 0;
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (parsed.isJson) {
                printJson({ isError: true, error: msg, code: 'RESOLVE_ERROR' });
            }
            else {
                console.error(`Resolve failed: ${msg}`);
            }
            return 1;
        }
    }
    // Handle memo reactivate command (CLI-only; delegates to the store lifecycle)
    if (parsed.command === 'reactivate') {
        try {
            if (isRemoteMode) {
                throw new Error("Command 'reactivate' is not available in remote mode (data resides on remote daemon).");
            }
            const id = (typeof parsed.options.id === 'string' ? parsed.options.id : undefined) ||
                parsed.positionals[0];
            const kind = parsed.options.kind || undefined;
            const slug = parsed.options.slug || undefined;
            if (!id && !(kind && slug)) {
                throw new Error("Either 'id' or both 'kind' and 'slug' must be provided for reactivate");
            }
            const result = await reactivateRecord({
                cwd: parsed.options.cwd || process.cwd(),
                vaultRoot: parsed.options.vaultRoot || undefined,
                projectId: parsed.options.projectId || parsed.options.project || undefined,
                id,
                kind: kind,
                slug
            });
            if (parsed.isJson) {
                printJson(result);
            }
            else if (result.alreadyActive && result.message) {
                console.log(`[REACTIVATE] ${result.message}`);
            }
            else {
                console.log(`[REACTIVATE] Record ${result.id} reactivated`);
            }
            return 0;
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (parsed.isJson) {
                printJson({ isError: true, error: msg, code: 'REACTIVATE_ERROR' });
            }
            else {
                console.error(`Reactivate failed: ${msg}`);
            }
            return 1;
        }
    }
    if (TOOL_NAMES.includes(parsed.command)) {
        const payload = { ...parsed.options };
        delete payload.help;
        delete payload.json;
        // Normalization for bootstrap command
        if (parsed.command === 'bootstrap') {
            if (payload['max-bytes']) {
                payload.maxBytes = parseInt(String(payload['max-bytes']), 10);
                delete payload['max-bytes'];
            }
            if (typeof payload.maxBytes === 'string') {
                payload.maxBytes = parseInt(payload.maxBytes, 10);
            }
            if (payload['session-id'] && !payload.sessionId) {
                payload.sessionId = String(payload['session-id']);
                delete payload['session-id'];
            }
        }
        // Normalization for search command
        if (parsed.command === 'search') {
            if (parsed.positionals.length > 0 && !payload.query) {
                payload.query = parsed.positionals.join(' ');
            }
            if (payload.kind) {
                payload.kinds = [String(payload.kind)];
                delete payload.kind;
            }
            else if (typeof payload.kinds === 'string') {
                payload.kinds = payload.kinds.split(',').map((s) => s.trim());
            }
            if (payload.tag) {
                payload.tags = [String(payload.tag)];
                delete payload.tag;
            }
            else if (typeof payload.tags === 'string') {
                payload.tags = payload.tags.split(',').map((s) => s.trim());
            }
            if (payload.scratch === true) {
                payload.includeScratch = true;
                delete payload.scratch;
            }
            if (payload.all === true) {
                payload.crossProject = true;
                delete payload.all;
            }
            if (typeof payload.limit === 'string') {
                payload.limit = parseInt(payload.limit, 10);
            }
            if (payload.sort) {
                payload.sort = String(payload.sort);
            }
            if (payload['hit-ids'] && !payload.hitIds) {
                payload.hitIds = String(payload['hit-ids'])
                    .split(',')
                    .map((s) => s.trim())
                    .filter(Boolean);
                delete payload['hit-ids'];
            }
            else if (typeof payload.hitIds === 'string') {
                payload.hitIds = String(payload.hitIds)
                    .split(',')
                    .map((s) => s.trim())
                    .filter(Boolean);
            }
            if (payload['session-id'] && !payload.sessionId) {
                payload.sessionId = String(payload['session-id']);
                delete payload['session-id'];
            }
            if (payload['include-expired'] === true || payload['include-expired'] === 'true') {
                payload.includeExpired = true;
                delete payload['include-expired'];
            }
            if (payload['include-inactive'] === true || payload['include-inactive'] === 'true') {
                payload.includeInactive = true;
            }
            if (payload['include-inactive'] !== undefined) {
                delete payload['include-inactive'];
            }
            if (payload.includeInactive === 'true') {
                payload.includeInactive = true;
            }
            if (payload['as-of'] && !payload.asOf) {
                payload.asOf = String(payload['as-of']);
                delete payload['as-of'];
            }
        }
        // Normalization for get command
        if (parsed.command === 'get') {
            if (parsed.positionals.length > 0 && !payload.id && !payload.slug) {
                payload.id = parsed.positionals[0];
            }
            if (payload['session-id'] && !payload.sessionId) {
                payload.sessionId = String(payload['session-id']);
                delete payload['session-id'];
            }
        }
        // Normalization for upsert command
        if (parsed.command === 'upsert') {
            const fm = typeof payload.frontmatter === 'object' && payload.frontmatter
                ? { ...payload.frontmatter }
                : {};
            if (payload.title) {
                fm.title = payload.title;
                delete payload.title;
            }
            if (payload.severity) {
                fm.severity = payload.severity;
                delete payload.severity;
            }
            if (payload['path-patterns']) {
                fm.pathPatterns = String(payload['path-patterns']).split(',').map((s) => s.trim());
                delete payload['path-patterns'];
            }
            if (payload.pathPatterns) {
                fm.pathPatterns = Array.isArray(payload.pathPatterns)
                    ? payload.pathPatterns
                    : String(payload.pathPatterns).split(',').map((s) => s.trim());
                delete payload.pathPatterns;
            }
            if (payload.tags) {
                fm.tags = Array.isArray(payload.tags)
                    ? payload.tags
                    : String(payload.tags).split(',').map((s) => s.trim());
                delete payload.tags;
            }
            if (payload.tag) {
                fm.tags = [String(payload.tag)];
                delete payload.tag;
            }
            if (payload.supersedes) {
                fm.supersedes = payload.supersedes;
                delete payload.supersedes;
            }
            if (payload.rationale) {
                fm.rationale = payload.rationale;
                delete payload.rationale;
            }
            if (payload.ttl) {
                fm.ttl = String(payload.ttl);
                delete payload.ttl;
            }
            if (payload['expires-at']) {
                fm.expires_at = String(payload['expires-at']);
                delete payload['expires-at'];
            }
            else if (payload.expires_at) {
                fm.expires_at = String(payload.expires_at);
                delete payload.expires_at;
            }
            if (Object.keys(fm).length > 0) {
                payload.frontmatter = fm;
            }
            if (parsed.positionals.length > 0 && !payload.body) {
                payload.body = parsed.positionals.join(' ');
            }
        }
        // Normalization for append command
        if (parsed.command === 'append') {
            if (parsed.positionals.length > 0 && !payload.event) {
                payload.event = parsed.positionals.join(' ');
            }
            if (typeof payload.details === 'string') {
                try {
                    payload.details = JSON.parse(payload.details);
                }
                catch {
                    // Keep as string or ignore
                }
            }
        }
        // Normalization for forget command
        if (parsed.command === 'forget') {
            if (parsed.positionals.length > 0 && !payload.id) {
                payload.id = parsed.positionals[0];
            }
            if (payload.purge === true || payload.purge === 'true') {
                payload.purge = true;
            }
        }
        // Normalization for gc command
        if (parsed.command === 'gc') {
            if (payload['dry-run'] === true ||
                payload['dry-run'] === 'true' ||
                payload.dryRun === true ||
                payload.dryRun === 'true') {
                payload.dryRun = true;
                delete payload['dry-run'];
            }
            if (payload.project) {
                payload.projectId = String(payload.project);
                delete payload.project;
            }
            if (payload.purge === true || payload.purge === 'true') {
                payload.purge = true;
            }
        }
        // Normalization for promote command
        if (parsed.command === 'promote') {
            if (parsed.positionals.length > 0 && !payload.id && !payload.slug) {
                payload.id = parsed.positionals[0];
            }
            if (parsed.positionals.length > 1 && !payload.destination && !payload.to) {
                payload.destination = parsed.positionals[1];
            }
            if (payload.to && !payload.destination) {
                payload.destination = payload.to;
                delete payload.to;
            }
            if (payload.force === true || payload.force === 'true') {
                payload.force = true;
            }
            if (payload.format) {
                payload.format = String(payload.format);
            }
            if (typeof payload.limit === 'string') {
                payload.limit = parseInt(payload.limit, 10);
            }
        }
        // Normalization for install_skills / install-skills
        if (parsed.command === 'install_skills') {
            if (payload['product-root'] && !payload.productRoot) {
                payload.productRoot = String(payload['product-root']);
                delete payload['product-root'];
            }
            if (typeof payload.productRoot !== 'string') {
                delete payload.productRoot;
            }
            if (payload['skills-root'] && !payload.skillsRoot) {
                payload.skillsRoot = String(payload['skills-root']);
                delete payload['skills-root'];
            }
            if (typeof payload.skillsRoot !== 'string') {
                delete payload.skillsRoot;
            }
            if (payload.skill && !payload.skills) {
                payload.skills = [String(payload.skill)];
                delete payload.skill;
            }
            else if (typeof payload.skills === 'string') {
                payload.skills = payload.skills.split(',').map((s) => s.trim());
            }
            if (parsed.positionals.length > 0 && !payload.productRoot && !payload.global) {
                payload.productRoot = parsed.positionals[0];
            }
            if (payload.force === true || payload.force === 'true') {
                payload.force = true;
            }
            if (payload.global === true || payload.global === 'true') {
                payload.global = true;
            }
        }
        // Normalization for prompt / session / activity commands
        if (parsed.command === 'prompt') {
            const origCmd = argv[0];
            const pos0 = parsed.positionals[0];
            if (origCmd === 'session') {
                if (pos0 === 'start') {
                    payload.action = 'session_start';
                    if (parsed.positionals[1])
                        payload.sessionId = parsed.positionals[1];
                }
                else if (pos0 === 'end') {
                    payload.action = 'session_end';
                    if (parsed.positionals[1])
                        payload.sessionId = parsed.positionals[1];
                }
                else if (pos0 === 'handoff') {
                    if (parsed.options.cancel === true || parsed.options.cancel === 'true') {
                        payload.action = 'cancel_handoff';
                    }
                    else if (parsed.options.all === true || parsed.options.all === 'true') {
                        payload.action = 'handoff_list';
                        payload.crossProject = false;
                    }
                    else {
                        payload.action = 'handoff_show';
                    }
                }
                else if (pos0 === 'export') {
                    payload.action = 'export_story';
                    if (parsed.positionals[1])
                        payload.sessionId = parsed.positionals[1];
                }
                else if (pos0 === 'show' || pos0 === 'get') {
                    payload.action = 'session';
                    if (parsed.positionals[1])
                        payload.sessionId = parsed.positionals[1];
                }
                else if (pos0 === 'list') {
                    payload.action = 'list';
                }
                else if (pos0 && !payload.sessionId) {
                    payload.action = 'session';
                    payload.sessionId = pos0;
                }
                else if (!payload.action) {
                    payload.action = 'list';
                }
            }
            else if (origCmd === 'activity') {
                payload.action = 'activity_report';
            }
            else {
                // memo prompt <action>
                const ACTION_MAP = {
                    record: 'record',
                    list: 'list',
                    get: 'get',
                    show: 'get',
                    search: 'search',
                    session: 'session',
                    session_start: 'session_start',
                    'session-start': 'session_start',
                    start: 'session_start',
                    session_end: 'session_end',
                    'session-end': 'session_end',
                    end: 'session_end',
                    activity: 'activity_report',
                    activity_report: 'activity_report',
                    'activity-report': 'activity_report',
                    derive_rules: 'derive_rules',
                    'derive-rules': 'derive_rules',
                    export_story: 'export_story',
                    'export-story': 'export_story',
                    export: 'export_story',
                    feedback: 'feedback',
                    resolve: 'resolve',
                    reactivate: 'reactivate'
                };
                if (pos0 && ACTION_MAP[pos0]) {
                    payload.action = ACTION_MAP[pos0];
                    const rest = parsed.positionals.slice(1);
                    if (rest.length > 0) {
                        if (payload.action === 'get' || payload.action === 'resolve' || payload.action === 'reactivate') {
                            payload.id = rest[0];
                        }
                        else if (payload.action === 'search' && !payload.query) {
                            payload.query = rest.join(' ');
                        }
                        else if (payload.action === 'session' || payload.action === 'export_story') {
                            payload.sessionId = rest[0];
                        }
                        else if (payload.action === 'record' && !payload.body) {
                            payload.body = rest.join(' ');
                        }
                    }
                }
                else if (parsed.positionals.length > 0 && !payload.body) {
                    payload.body = parsed.positionals.join(' ');
                    if (!payload.action)
                        payload.action = 'record';
                }
            }
            if (!payload.action) {
                payload.action = payload.body ? 'record' : 'list';
            }
            if (payload['session-id'] && !payload.sessionId) {
                payload.sessionId = String(payload['session-id']);
                delete payload['session-id'];
            }
            if (payload['task-slug'] && !payload.taskSlug) {
                payload.taskSlug = String(payload['task-slug']);
                delete payload['task-slug'];
            }
            if (payload.slug && !payload.taskSlug && payload.action !== 'resolve' && payload.action !== 'reactivate') {
                payload.taskSlug = String(payload.slug);
                delete payload.slug;
            }
            if ((payload.output || payload.o) && !payload.promote) {
                payload.promote = String(payload.output || payload.o);
                delete payload.output;
                delete payload.o;
            }
            if (payload.summary && !payload.body) {
                payload.body = String(payload.summary);
                delete payload.summary;
            }
            if (payload.pr && payload.action !== 'resolve') {
                const prUrl = String(payload.pr);
                const existing = Array.isArray(payload.deliverables) ? payload.deliverables : [];
                payload.deliverables = [...existing, { type: 'pr', url: prUrl, title: prUrl }];
                delete payload.pr;
            }
            if (payload['save-traps'] === true || payload['save-traps'] === 'true' || payload.saveTraps === true || payload.saveTraps === 'true') {
                payload.saveTraps = true;
                delete payload['save-traps'];
            }
            if (payload['cross-project'] === true || payload['cross-project'] === 'true' || payload.all === true || payload.all === 'true') {
                payload.crossProject = true;
                delete payload['cross-project'];
            }
            if (payload.billable === 'false' || payload.billable === false) {
                payload.billable = false;
            }
            else if (payload.billable === 'true' || payload.billable === true) {
                payload.billable = true;
            }
            if (typeof payload.turn === 'string') {
                payload.turn = parseInt(payload.turn, 10);
            }
            if (typeof payload.limit === 'string') {
                payload.limit = parseInt(payload.limit, 10);
            }
            if (typeof payload.offset === 'string') {
                payload.offset = parseInt(payload.offset, 10);
            }
            if (typeof payload.deliverables === 'string') {
                try {
                    payload.deliverables = JSON.parse(payload.deliverables);
                }
                catch {
                    throw new Error('Invalid JSON for --deliverables; expected an array of {type,url,sha,title} objects.');
                }
            }
            if (payload.deliverables != null && !Array.isArray(payload.deliverables)) {
                throw new Error('--deliverables must be a JSON array.');
            }
            const handoffSteps = payload['handoff-steps'] ||
                payload.handoffSteps;
            if (handoffSteps) {
                const nextSteps = String(handoffSteps)
                    .split(',')
                    .map((s) => s.trim())
                    .filter(Boolean);
                const failedRaw = payload['handoff-failed'] || payload.handoffFailed;
                const questionsRaw = payload['handoff-questions'] || payload.handoffQuestions;
                payload.handoff = {
                    nextSteps,
                    failedApproaches: failedRaw
                        ? String(failedRaw).split(',').map((s) => s.trim()).filter(Boolean)
                        : undefined,
                    openQuestions: questionsRaw
                        ? String(questionsRaw).split(',').map((s) => s.trim()).filter(Boolean)
                        : undefined,
                    shared: payload.shared === true || payload.shared === 'true'
                };
                delete payload['handoff-steps'];
                delete payload.handoffSteps;
                delete payload['handoff-failed'];
                delete payload.handoffFailed;
                delete payload['handoff-questions'];
                delete payload.handoffQuestions;
            }
            if (payload.objective && payload.action === 'session_start') {
                payload.objective = String(payload.objective);
            }
        }
        // Session handoff display (not routed through generic prompt tool enum)
        if (parsed.command === 'prompt' && (payload.action === 'handoff_show' || payload.action === 'handoff_list')) {
            const vaultRoot = parsed.options.vaultRoot || undefined;
            const cwd = parsed.options.cwd || process.cwd();
            const { showHandoffRecord } = await import('./prompt.js');
            const result = showHandoffRecord({
                cwd,
                vaultRoot,
                crossProject: payload.action === 'handoff_list'
            });
            if (parsed.isJson) {
                printJson(result);
            }
            else if (payload.action === 'handoff_list') {
                const items = result.handoffs || [];
                if (items.length === 0) {
                    console.log('No pending handoffs.');
                }
                else {
                    for (const h of items) {
                        console.log(`${h.id}\t${h.owner}\t${h.branch}${h.shared ? ' (shared)' : ''}\t${h.nextSteps.join('; ')}`);
                    }
                }
            }
            else if (result.handoff) {
                const { renderHandoffMarkdown } = await import('./handoff.js');
                console.log(renderHandoffMarkdown(result.handoff));
            }
            else {
                console.log('No pending handoff for current repository, user, and branch.');
            }
            return 0;
        }
        const vaultRoot = parsed.options.vaultRoot || undefined;
        const response = isRemoteMode
            ? await callRemoteTool(parsed.command, payload, { vaultRoot })
            : await executeTool(parsed.command, payload);
        if (parsed.isJson) {
            if (response.isError) {
                printJson(response);
            }
            else if (!response.isError && response.ioGuard && Array.isArray(response.data)) {
                // Spec 0059 AC15: CLI --json carries the same I/O guard wrap as
                // MCP. Array payloads (search hits) cannot hold the envelope, so
                // they print as { hits, ioGuard }; object payloads (bootstrap/get)
                // already embed ioGuard inside data.
                printJson({ hits: response.data, ioGuard: response.ioGuard });
            }
            else {
                printJson(response.data);
            }
        }
        else {
            if (response.isError) {
                console.error(`Error [${response.code}]: ${response.error}`);
            }
            else if (parsed.command === 'bootstrap' && response.data) {
                const b = response.data;
                if (b.budgetReport && parsed.options.explain) {
                    const { formatBootstrapBudgetTable } = await import('./bootstrap.js');
                    console.error(formatBootstrapBudgetTable(b.budgetReport));
                }
                console.log(`spec-memo — Bootstrap Context Brief (${b.byteLength} / ${b.budgetBytes} bytes)\n`);
                console.log(`Project: ${b.projectId} (remote: ${b.gitRemote || 'local-only'})`);
                if (b.handoffMarkdown) {
                    console.log(`\n${b.handoffMarkdown}`);
                }
                if (b.sessionObjective?.objective) {
                    console.log(`\nSession objective: ${b.sessionObjective.objective}`);
                }
                if (b.activeSlice) {
                    console.log(`\nActive Feature Slice: ${b.activeSlice.slug}`);
                    if (b.activeSlice.spec)
                        console.log(`  Spec: ${b.activeSlice.spec.frontmatter.title || b.activeSlice.spec.frontmatter.id}`);
                    if (b.activeSlice.plan)
                        console.log(`  Plan: ${b.activeSlice.plan.frontmatter.title || b.activeSlice.plan.frontmatter.id}`);
                }
                console.log(`\nActive Traps (${b.traps.length} of ${b.totalTrapsCount}):`);
                if (b.traps.length === 0) {
                    console.log(`  (None)`);
                }
                else {
                    for (const t of b.traps) {
                        const sev = (t.frontmatter.severity || 'medium').toUpperCase();
                        const timeStr = t.frontmatter.updated || t.frontmatter.created ? ` (${t.frontmatter.updated || t.frontmatter.created})` : '';
                        console.log(`  - [${sev}] ${t.frontmatter.id}: ${t.frontmatter.title || ''}${timeStr}`);
                    }
                }
                console.log(`\nActive Decisions (${b.decisions.length} of ${b.totalDecisionsCount}):`);
                if (b.decisions.length === 0) {
                    console.log(`  (None)`);
                }
                else {
                    for (const d of b.decisions) {
                        const timeStr = d.frontmatter.updated || d.frontmatter.created ? ` (${d.frontmatter.updated || d.frontmatter.created})` : '';
                        console.log(`  - ${d.frontmatter.id}: ${d.frontmatter.title || ''}${timeStr}`);
                    }
                }
                if (b.truncated) {
                    console.log(`\n[WARNING] Context truncated:`);
                    for (const n of b.notices) {
                        console.log(`  ${n}`);
                    }
                }
            }
            else if (parsed.command === 'search' && Array.isArray(response.data)) {
                const hits = response.data;
                if (hits.length === 0) {
                    console.log('No matching records found.');
                }
                else {
                    console.log(`Found ${hits.length} record${hits.length === 1 ? '' : 's'}:\n`);
                    const { formatSearchExplainTree } = await import('./ranking-explain.js');
                    for (const hit of hits) {
                        const statusStr = hit.status ? `:${hit.status.toUpperCase()}` : '';
                        const kindStr = `[${hit.kind.toUpperCase()}${statusStr}]`;
                        const titleStr = hit.title ? `: ${hit.title}` : '';
                        const patternsStr = hit.pathPatterns ? ` (paths: ${hit.pathPatterns.join(', ')})` : '';
                        const timeStr = hit.updated ? ` [${hit.updated}]` : (hit.lastSeen ? ` [${hit.lastSeen}]` : '');
                        const expiredStr = hit.expired ? ' [EXPIRED]' : '';
                        console.log(`${kindStr} ${hit.id}${titleStr}${patternsStr}${timeStr}${expiredStr}`);
                        if (hit.snippet) {
                            console.log(`  ${hit.snippet.trim()}`);
                        }
                        if (hit.explain) {
                            console.log(formatSearchExplainTree(hit.explain));
                        }
                    }
                }
            }
            else if (parsed.command === 'get' && response.data) {
                const rec = response.data;
                console.log(serializeRecord(rec));
            }
            else if (parsed.command === 'append' && response.data) {
                const res = response.data;
                console.log(`[APPEND] Recorded event ${res.id}`);
            }
            else if (parsed.command === 'forget' && response.data) {
                const res = response.data;
                console.log(`[FORGET] Record ${res.id} ${res.purged ? 'permanently purged' : 'archived'}`);
            }
            else if (parsed.command === 'gc' && response.data) {
                const g = response.data;
                const dryNotice = g.dryRun ? ' (Dry Run — no files modified)' : '';
                console.log(`spec-memo — Curator GC completed for project: ${g.projectId}${dryNotice}\n`);
                console.log(`  Purged expired scratch records: ${g.purgedScratchCount}`);
                console.log(`  Purged stale review records:   ${g.purgedReviewCount}`);
                if (g.trapsArchivedCount != null && g.trapsArchivedCount > 0) {
                    console.log(`  Archived expired traps:        ${g.trapsArchivedCount}`);
                }
                if (g.decisionsArchivedCount != null && g.decisionsArchivedCount > 0) {
                    console.log(`  Archived expired decisions:    ${g.decisionsArchivedCount}`);
                }
                if (g.plansArchivedCount != null && g.plansArchivedCount > 0) {
                    console.log(`  Archived expired plans:        ${g.plansArchivedCount}`);
                }
                if ((g.resolvedRetainedCount || 0) > 0) {
                    const retainedIds = g.details?.resolvedRetainedIds || [];
                    console.log(`  Resolved records retained as history: ${g.resolvedRetainedCount}${retainedIds.length ? ` (${retainedIds.join(', ')})` : ''}`);
                }
                console.log(`  Compacted shipped plans:       ${g.compactedPlansCount}`);
                console.log(`  Compacted historical logs:     ${g.compactedLogsCount || 0}`);
                console.log(`  Rebuilt FTS index:             ${g.rebuiltFts}`);
                console.log(`  Rebuilt compiled views:        ${g.rebuiltViews}`);
            }
            else if (parsed.command === 'promote' && response.data) {
                const p = response.data;
                const fmtStr = p.format ? ` (format: ${p.format})` : '';
                console.log(`[PROMOTE] Record ${p.id} (${p.kind})${fmtStr} exported to ${p.destination} (${p.bytesWritten} bytes)`);
            }
            else if (parsed.command === 'check_version' && response.data) {
                const v = response.data;
                console.log(`spec-memo — Version\n`);
                console.log(`  Current:          ${v.current}`);
                console.log(`  Latest:           ${v.latest ?? '(unavailable)'}`);
                console.log(`  Update available: ${String(v.updateAvailable)}`);
                console.log(`  Source:           ${v.source}`);
            }
            else if (parsed.command === 'install_skills' && response.data) {
                const i = response.data;
                const where = i.mode === 'global'
                    ? `global skills roots (home ${i.productRoot})`
                    : i.productRoot;
                console.log(`spec-memo — Installed skills into ${where}\n`);
                for (const row of i.installed) {
                    const note = row.identical ? ' (already identical)' : ` (${row.bytesWritten} bytes)`;
                    const target = row.target ? ` [${row.target}]` : '';
                    console.log(`  - ${row.skill} → ${row.destination}${target}${note}`);
                }
                if (i.skippedTargets?.length) {
                    console.log('');
                    for (const s of i.skippedTargets) {
                        console.log(`  (skipped ${s.kind}: ${s.reason})`);
                    }
                }
            }
            else if (parsed.command === 'prompt' && response.data) {
                const data = response.data;
                if (data.markdown) {
                    console.log(data.markdown);
                }
                else if (data.turn != null && data.sessionId) {
                    console.log(`[PROMPT] Recorded turn ${data.turn} in session ${data.sessionId} (${data.id})`);
                }
                else if (data.sessionId && Array.isArray(data.deliverables) && data.endTime) {
                    console.log(`[SESSION] Completed session ${data.sessionId} (${data.durationMinutes ?? 0} min, ${data.deliverables.length} deliverables)`);
                }
                else if (data.sessionId && data.startTime && !data.turns && !data.endTime) {
                    console.log(`[SESSION] Started session ${data.sessionId} (${data.id})`);
                }
                else if (data.turns && Array.isArray(data.turns)) {
                    console.log(`spec-memo — Session ${data.sessionId} (${data.turns.length} turns)\n`);
                    for (const t of data.turns) {
                        console.log(`Turn ${t.frontmatter.turn} [${t.frontmatter.created}]:\n${t.body}\n`);
                    }
                }
                else if (data.items && Array.isArray(data.items)) {
                    console.log(`spec-memo — Prompt Records (${data.total} total)\n`);
                    for (const p of data.items) {
                        const ide = p.frontmatter.ide || 'generic';
                        const sess = p.frontmatter.sessionId ? ` [${p.frontmatter.sessionId}]` : '';
                        const snippet = p.body.replace(/\n+/g, ' ').slice(0, 70);
                        console.log(`  - [${ide}] ${p.frontmatter.id}${sess} (turn ${p.frontmatter.turn ?? 1}): ${snippet}…`);
                    }
                }
                else if (data.totalBillableHours != null) {
                    console.log(`spec-memo — Activity & Invoicing Report\n`);
                    console.log(`  Total Billable Hours:  ${data.totalBillableHours} hrs`);
                    console.log(`  Total Work Sessions:   ${data.totalSessions}`);
                    console.log(`  Total Ingested Prompts:${data.totalPrompts}`);
                    console.log(`  Total Work Duration:   ${data.totalDurationMinutes} min\n`);
                    if (data.byClient && Object.keys(data.byClient).length > 0) {
                        console.log(`Breakdown by Client:`);
                        for (const [cl, m] of Object.entries(data.byClient)) {
                            console.log(`  - ${cl}: ${m.totalHours} hrs (${m.sessionCount} sessions)`);
                        }
                    }
                    if (data.byProject && Object.keys(data.byProject).length > 0) {
                        console.log(`Breakdown by Project:`);
                        for (const [pid, m] of Object.entries(data.byProject)) {
                            console.log(`  - ${pid}: ${m.totalHours} hrs (${m.sessionCount} sessions)`);
                        }
                    }
                }
                else if (data.rules && Array.isArray(data.rules)) {
                    console.log(`spec-memo — Derived Rules (${data.rules.length} candidates from ${data.scannedPromptsCount} prompts)\n`);
                    for (const r of data.rules) {
                        console.log(`  - [${Math.round(r.confidence * 100)}%] ${r.ruleTitle} (${r.category})`);
                        console.log(`    Pattern: ${r.pattern}`);
                    }
                    if (data.savedTraps && data.savedTraps.length > 0) {
                        console.log(`\nSaved ${data.savedTraps.length} trap(s) to vault:`);
                        for (const st of data.savedTraps) {
                            console.log(`  - ${st.id}: ${st.title}`);
                        }
                    }
                }
                else {
                    console.log(typeof response.data === 'string' ? response.data : JSON.stringify(response.data, null, 2));
                }
            }
            else {
                console.log(typeof response.data === 'string' ? response.data : JSON.stringify(response.data, null, 2));
            }
        }
        return response.isError ? 1 : 0;
    }
    console.error(`Unknown command: ${parsed.command}`);
    printGeneralHelp();
    return 1;
}
if (isCliMainEntry()) {
    runCli()
        .then((exitCode) => {
        if (!isRunningStdioMcp || exitCode !== 0) {
            process.exit(exitCode);
        }
    })
        .catch((err) => {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
    });
}
else if (process.env.SPEC_MEMO_DEBUG === '1' && process.argv[1]) {
    console.error(`spec-memo: skipped CLI entry (argv[1]=${process.argv[1]})`);
}
//# sourceMappingURL=cli.js.map