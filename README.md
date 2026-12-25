# spec-memo

**Local working memory for coding agents outside the product repository.** Version **0.38.1**.

[Documentation Website](https://jpolvora.github.io/spec-memo/) · [Living Feature Wiki](https://jpolvora.github.io/spec-memo/wiki/) · [Architecture & Specs](.agents/specs/index.PRD) · [Changelog](PLAN.md)

Product git repositories should contain product code: source, tests, and shipped documentation. Agent working state—anti-regression traps, architecture decisions, feature specifications, implementation plans, execution state, and changelogs—belongs in a curated vault **outside** the product repository, queried through an MCP server and matching CLI.

---

## ⚡ Simplified Quick Start

### 1. Installation & CLI Setup

`spec-memo` includes both the Model Context Protocol (MCP) server for AI coding environments and the `memo` CLI for interactive terminal usage and agent execution.

#### Quick Install

```bash
# Global install via npm from GitHub (adds `memo` to your npm global bin)
npm install -g github:jpolvora/spec-memo

# Or build from source clone
git clone https://github.com/jpolvora/spec-memo.git
cd spec-memo
npm install
npm run compile
npm link
```

---

#### Making `memo` Available Globally on PATH (Windows, Linux, macOS)

The `package.json` declares `"bin": { "memo": "./dist/cli.js" }` and `dist/cli.js` includes the `#!/usr/bin/env node` shebang. Choose the method that best matches your workflow:

##### Option 1: Global Link from Clone (`npm link` — Recommended for Local Development)
When actively developing `spec-memo` or working from a local clone:
```bash
cd /path/to/spec-memo
npm install
npm run compile
npm link
```
* **How it works:** npm creates a global symlink/shim (`memo` on Unix; `memo`, `memo.cmd`, `memo.ps1` on Windows) in your global npm prefix directory (e.g., `%AppData%\Roaming\npm` on Windows, `/usr/local/bin` or `~/.nvm/versions/node/<ver>/bin` on Linux/macOS).
* **Live Rebuild Invariant:** The link points directly to `dist/cli.js`. Whenever you compile changes with `npm run compile`, your global `memo` command reflects the latest code immediately without needing to re-link or re-install.

##### Option 2: Global Install from Local Path
```bash
# Point npm install directly to your local clone directory
npm install -g "/path/to/spec-memo"
```
* Installs a packaged copy to your npm global directory. Re-run this command after major rebuilds to refresh the global binary.

##### Option 3: Manual Executable Shim (Without `npm link`)
If you prefer not using npm global link or want a standalone wrapper script:

* **Linux / macOS:** Create `~/.local/bin/memo` (or `/usr/local/bin/memo`):
  ```bash
  #!/usr/bin/env bash
  exec node "/path/to/spec-memo/dist/cli.js" "$@"
  ```
  Make it executable: `chmod +x ~/.local/bin/memo`

* **Windows (Command Prompt / PowerShell):** Create `memo.cmd` in a folder that is in your system or user `PATH` (e.g. `C:\bin\memo.cmd` or `%USERPROFILE%\bin\memo.cmd`):
  ```cmd
  @echo off
  node "C:\path\to\spec-memo\dist\cli.js" %*
  ```
  *(Optionally create `memo.ps1` for PowerShell: `& node "C:\path\to\spec-memo\dist\cli.js" @args`)*

---

#### PATH Verification & Troubleshooting

1. **Verify Binary Resolution:**
   ```bash
   # Open a new shell/terminal session and run:
   memo --help
   memo check-version
   ```
2. **If `memo: command not found` persists:**
   * **Restart terminal:** Fresh environment variables (like PATH changes) require a new shell or terminal window.
   * **Check global npm PATH on Windows:** Ensure `%AppData%\Roaming\npm` (or your custom `npm config get prefix`) is in your User or System `PATH` variable.
   * **Check global npm PATH on Linux/macOS:** Ensure `~/.local/bin` or `$(npm config get prefix)/bin` is in your shell profile (`~/.bashrc`, `~/.zshrc`).
3. **IDE MCP vs Terminal CLI:**
   * Your AI editor (Cursor, VS Code, Claude Desktop, Antigravity) configures stdio MCP via `memo setup --write-mcp` or `node /path/to/dist/cli.js serve`.
   * Putting `memo` on your system `PATH` ensures that interactive terminal commands and AI agents executing shell scripts can call `memo bootstrap`, `memo doctor --fix`, `memo search`, etc. anywhere on your machine.

4. **After upgrading Node.js (FTS empty / `GC_FAILED` / ABI mismatch):**
   `better-sqlite3` is a native addon. A Node upgrade (for example 22 → 24) leaves the old `NODE_MODULE_VERSION` binding in place. Search may error or look empty, `gc` returns `GC_FAILED`, and `doctor` must report **unhealthy** with rebuild steps rather than a stale healthy count.
   ```bash
   # Debian/Ubuntu (needed when no prebuild exists for your Node version)
   sudo apt install build-essential
   npm rebuild better-sqlite3
   memo doctor --rebuild
   ```
   spec-memo requires **Node.js 22+** (`package.json` `engines.node`). CI runs the test suite on Node 22 and Node 24. FTS still uses `better-sqlite3` (not `node:sqlite`); rebuild after every Node upgrade.


### 2. Deployment Modes & Agent Host Setup

`spec-memo` supports **three operational deployment modes** configured via `memo setup`:

1. **Local Mode (Default):** All memory records, indexing, and queries run directly on the local machine in `~/.spec-memo/`. Zero network dependencies.
2. **Hybrid Mode:** Local vault remains the primary low-latency cache; transparently pulls updates from a shared daemon during `bootstrap` and debounces pushes on mutating operations (`upsert`, `append`, `forget`, `gc`). Manual sync via `memo sync`. Works offline seamlessly (fails open). When `vaultGit.enabled` is also set, `memo sync` runs hybrid HTTP first, then vault-git sequentially in one run.
3. **Remote Mode:** Agent hosts run a local stdio MCP proxy (`memo serve`) that forwards all 11 tools to a central remote daemon. Zero memory records stored on local disk. Fails closed with structured errors when unreachable.

#### Configure with `memo setup`

```bash
# Configure Local mode (default)
memo setup --mode local

# Configure Hybrid mode with a remote SSE daemon
memo setup --mode hybrid --url http://daemon.internal:3000

# Configure Remote mode with a remote SSE daemon
memo setup --mode remote --url http://daemon.internal:3000
```

> **Note on Authentication:** Bearer tokens are read exclusively from environment variables (`SPEC_MEMO_AUTH_TOKEN` or `SPEC_MEMO_SSE_TOKEN`). `memo setup` verifies token presence in your environment without storing secrets in plain text on disk.

#### Generate or Write Host MCP Configuration

All agent hosts (Cursor, VS Code, OpenCode, Antigravity, Claude Desktop) use the same **uniform stdio MCP wiring** (`memo serve`). Mode switching is controlled entirely via `~/.spec-memo/config.json`.

| Host | Snippet shape | Config path |
|---|---|---|
| cursor | JSON `mcpServers` | `~/.cursor/mcp.json` |
| vscode | JSON `servers` | `~/.vscode/mcp.json` |
| opencode | JSON `mcp` (`type: local`) | `~/.config/opencode/config.json` |
| antigravity | JSON `mcpServers` | `~/.gemini/antigravity/mcp_config.json` |
| claude | JSON `mcpServers` | OS-specific `claude_desktop_config.json` |
| generic | JSON `mcpServers` | `~/.mcp/mcp_config.json` |
| dsh | YAML `insert` patch (`@deepseek-ai/dsh-mcp-client`) | `$DSH_HOME/profiles/<profile>/cordis.patch.yml` (default `~/.dsh`) |

```bash
# Print MCP configuration snippet for your editor
memo setup --host cursor --print-mcp
memo setup --host vscode --print-mcp
memo setup --host opencode --print-mcp
memo setup --host claude --print-mcp
memo setup --host dsh --print-mcp --project-root /absolute/path/to/project

# Automatically write/merge MCP configuration directly to your editor's config file
memo setup --host cursor --write-mcp
memo setup --host vscode --write-mcp
memo setup --host dsh --profile <name> --project-root /absolute/path/to/project --write-mcp
```

#### Manual Host Configuration Snippets

#### Claude Desktop
Add to `claude_desktop_config.json`:
```json
{
  "mcpServers": {
    "spec-memo": {
      "command": "memo",
      "args": ["serve"]
    }
  }
}
```

#### Cursor
Add to `~/.cursor/mcp.json` or open **Cursor Settings > MCP**:
```json
{
  "mcpServers": {
    "spec-memo": {
      "command": "memo",
      "args": ["serve"]
    }
  }
}
```
> Do **not** add `--status` / `--status-port` to stdio host args. Every editor window spawns its own `memo serve`, so a fixed status port collides (`EADDRINUSE`). The `:3124` companion is opt-in via `memo serve --sse` (or a single explicit `memo serve --status`), not per-window MCP config. `memo setup` strips these flags automatically.

#### Antigravity / Gemini IDE
Add to `~/.gemini/config/mcp_config.json` or active workspace config:
```json
{
  "mcpServers": {
    "spec-memo": {
      "command": "memo",
      "args": ["serve"]
    }
  }
}
```

#### VS Code / Cline / Roo Code / Windsurf
Add to your extension's MCP configuration settings:
```json
{
  "mcpServers": {
    "spec-memo": {
      "command": "memo",
      "args": ["serve"]
    }
  }
}
```

#### OpenCode
Add to `~/.config/opencode/config.json` (`type` is `local`, `command` is an array — `args` is not valid here):
```json
{
  "mcp": {
    "spec-memo": {
      "type": "local",
      "command": ["memo", "serve"],
      "enabled": true
    }
  }
}
```

#### DeepSeek Harness (DSH 0.2+)
No package install is required: `@deepseek-ai/dsh-mcp-client` ships inside DSH 0.2 or later. DSH composes its plugin tree from YAML loader patch entries, so `memo setup --host dsh` emits a one-entry `insert` patch (not a JSON `mcpServers` block). Merge target is `$DSH_HOME/profiles/<profile>/cordis.patch.yml` (default `~/.dsh`); `cordis.yml` and `package.json` are never modified.

```bash
# Print the YAML patch (paste into cordis.patch.yml)
memo setup --host dsh --project-root /absolute/path/to/project --print-mcp

# Merge into a DSH profile and verify via dump-config
memo setup --host dsh --profile <name> --project-root /absolute/path/to/project --write-mcp
```

Stdio entry (`cwd` binds the spawned server to the resolved project root). The `env` layer is required: DSH scrubs credential-shaped names (`/KEY|PASSWORD|SECRET|TOKEN/i`) from every child environment before the explicit layer merges, so without it a hybrid `memo serve` would lose its bearer token and degrade remote sync to HTTP 401. `!!js` is resolved by the DSH loader at load time:

```yaml
- insert:
    - id: mcp-spec-memo
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: spec-memo
        transport: stdio
        command: memo
        args: ['serve']
        env:
          SPEC_MEMO_AUTH_TOKEN: !!js process.env.SPEC_MEMO_AUTH_TOKEN
          SPEC_MEMO_SSE_TOKEN: !!js process.env.SPEC_MEMO_SSE_TOKEN
        cwd: /absolute/path/to/the/project
```

HTTP entry (`--transport streamable-http`; the token is never written to disk — DSH resolves the `!!js` expression at load time):

```yaml
- insert:
    - id: mcp-spec-memo
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: spec-memo
        transport: streamable-http
        url: http://127.0.0.1:3123/sse
        headers:
          Authorization: !!js process.env.SPEC_MEMO_AUTH_TOKEN
```

Writes are idempotent (a second identical `--write-mcp` reports `already configured`) and verified with `dsh --profile <p> --patch <file> --dump-config`. Verification skips with a warning — instead of failing — for Electron-managed profiles (for example the DSH desktop app's own profile), which the CLI refuses to introspect; reload the app to compose the patch. On Windows the `dsh.cmd` / `memo.cmd` shims are spawned through the shell, and the plain `command: memo` relies on the MCP SDK's `cross-spawn` shim resolution; hosts that spawn without it need an absolute path fallback.

### Agent skill (`ws-memo`)

Day-to-day vault ops (all **11** MCP tools + CLI extras) are documented as a project skill:

- [`skills/ws-memo/SKILL.md`](skills/ws-memo/SKILL.md) (canonical source in this repo; installed into consumers under `.agents/skills/ws-memo/`)

**Preferred install into a consumer repo:**

```bash
# TTY: choose local/global scope, hosts, conflict policy, and confirmation in the wizard.
# Non-TTY/CI: provide every write permission explicitly.
memo install-skills --product-root /path/to/consumer \
  --scope local --host cursor --conflictPolicy update --yes
memo install-skills --scope global --host cursor,antigravity \
  --conflictPolicy force --yes
# or MCP tool:
# install_skills {
#   "productRoot": "/path/to/consumer",
#   "scope": "local",
#   "hosts": ["cursor"],
#   "conflictPolicy": "update",
#   "confirm": true
# }
```

`--host` is repeatable or CSV and supports Cursor, Antigravity/Gemini, Codex, OpenCode, and Claude Code. `--dry-run` or JSON without confirmation previews paths without writing. `skip`, `update`, and `force` control differing destinations; `update` refuses consumer-owned files. Manual copy/symlink of `skills/ws-memo/` into the consumer's `.agents/skills/ws-memo/` remains a fallback. **Setup** of the memory backend in SDW consumers remains `.sdw/config.json` `memory.backends.wsMemo` via `sdw-memory` — do not duplicate that bridge here.

#### Optional agent lifecycle hooks

Hooks are opt-in and independent from skill-only operation. The same wizard is shared with `install-skills`; Codex writes a managed block to `.codex/AGENTS.md` locally or `$HOME/.codex/AGENTS.md` globally.

```bash
# Preview without writing
memo install-hooks --scope local --host cursor,codex \
  --conflictPolicy update --json

# Apply a confirmed plan in CI
memo install-hooks --scope global --host cursor,claude,codex \
  --conflictPolicy force --yes --apply
```

Global Cursor and Claude hooks use `bash ./hooks/spec-memo-*.sh` from their user-level host directory; local hooks retain `.cursor/hooks/` or `.claude/hooks/` paths. Generated shell bridges are fail-open and bounded to 1500ms. The generated OpenCode plugin is a dual v1/v2 entrypoint (`{ id, setup, server }`): it loads under OpenCode v2 (`{ id, setup }` schema) and v1 object entrypoints (`server()`, `>= 1.18.29`), records prompt turns via the session prompt hook, and tears down via the cleanup function (`session_end` + sync + session-id unlink). Regenerate with `memo install-hooks --host opencode --apply --force` to replace pre-0.37.6 artifacts.

---

## 🖥️ Run, serve, status monitor & autoboot

**Audience:** operators and humans. Agents: see [`AGENTS.md`](AGENTS.md).

### Default ports & Configuration

All daemon ports are fully configurable via `~/.spec-memo/config.json` under the `"ports"` section (with aliases `mcp` for `sse`, `ui` for `status`):

```json
{
  "ports": {
    "sse": 3123,
    "status": 3124,
    "canvas": 3125
  }
}
```

| Service | Default URL | Shortcut | Full Command |
|---------|-------------|----------|--------------|
| MCP SSE transport | `http://127.0.0.1:3123` (`/sse`, `/message`, `/health`) | `memo server` | `memo start server` (or `memo serve --sse`) |
| Status monitor | `http://127.0.0.1:3124/` (`/`, `/api/*`, `/health`) | `memo monitor` | `memo start monitor` (or co-starts with `memo server`) |
| Canvas graph viewer | `http://127.0.0.1:3125` | `memo canvas` | `memo start canvas` |
| MCP stdio server | Stdio transport | `memo mcp` | `memo start mcp` (or `memo serve`) |

### How to run (local CLI)

```bash
# After global install or npm link
memo bootstrap
memo search "database lock" --kind trap
memo doctor
```

From a source checkout:

```bash
npm install
npm run compile
node dist/cli.js bootstrap
# or: npm link  →  memo …
```

Vault root defaults to `~/.spec-memo/` (`$SPEC_MEMO_ROOT` to override). You can also persist a default vault path in bootstrap `~/.spec-memo/config.json`:

```json
{
  "vaultRoot": "/var/lib/spec-memo"
}
```

Resolution order: `--vaultRoot` flag → `$SPEC_MEMO_ROOT` → bootstrap `config.json` `vaultRoot` → current directory when it contains `config.json` + `projects/` → `~/.spec-memo/`.

Unusable candidates (not a directory, missing read/write permission, or not creatable) are skipped. Export, import/restore, backups, and reset always resolve through this same path and print the vault root they used.

One-time setup:

```bash
memo setup --vault-root /var/lib/spec-memo
```

### How to serve (MCP)

| Mode | Command | When to use |
|------|---------|-------------|
| **Stdio** (default) | `memo serve` | Cursor / Claude Desktop / Gemini host spawns the process (see MCP configs above) |
| **HTTP / SSE** | `memo serve --sse` | Shared lab daemon, remote MCP URL, or bookmarkable status page |

```bash
# Loopback SSE + status monitor
memo serve --sse
# → MCP SSE:     http://127.0.0.1:3123/sse
# → Health:      http://127.0.0.1:3123/health
# → Status UI:   http://127.0.0.1:3124/

memo serve --sse --port 3123 --status-port 3124
memo serve --sse --no-status          # MCP only
memo serve --sse --json               # machine metadata (includes statusUrl)
```

**Flags:** `--host` (default `127.0.0.1`), `--port`, `--status-port`, `--no-status`, `--auth-token`, `--vaultRoot`.

### Service Lifecycle Commands (`start`, `stop`, `restart`)

Easily start, stop, and restart spec-memo background services and web companion dashboards:

#### 1. Starting Services (`memo start` or shortcuts)
```bash
memo start monitor      # Start Status Monitor on :3124 (shortcut: memo monitor)
memo start server       # Start MCP SSE Server on :3123 with companion :3124 (shortcut: memo server)
memo start canvas       # Start Visual Knowledge Graph on :3125 (shortcut: memo canvas)
memo start mcp          # Start MCP stdio server (shortcut: memo mcp; pass --sse for SSE)
```
`monitor`, `server`, and `canvas` run as background daemons by default. They print their URLs and exit `0` once the service is reachable, so the terminal is immediately available. Use `-f` / `--foreground` when an attached process is needed for debugging. `memo start mcp` remains foreground because stdio MCP must stay attached to its host; use `memo start mcp --sse` for a background HTTP/SSE daemon.

* **Idempotent Detection:** If the requested service is already running on the target port, `memo start` cleanly outputs the active URLs and health endpoints and exits `0` without throwing port conflict errors.

#### 2. Stopping Services (`memo stop` or `memo shutdown`)
```bash
memo stop               # Gracefully stops all memo serve processes (alias: memo shutdown)
memo stop server        # Stop only MCP SSE / serve processes
memo stop monitor       # Stop status monitor companion processes
memo stop canvas        # Stop visual knowledge graph canvas processes
memo stop --port 3124   # Stop processes bound to a specific port
```
Stop commands wait for graceful shutdown, report the result, and exit `0` when all matching processes have stopped or no process was running. They do not require Ctrl+C.

#### 3. Restarting Services (`memo restart`)
```bash
memo restart monitor    # Stops existing monitor, waits for port release, and restarts
memo restart server     # Stops existing SSE server, waits for port release, and restarts
memo restart canvas     # Stops existing canvas, waits for port release, and restarts
```
Restarted HTTP services use the same background-by-default behavior as `memo start`; add `-f` / `--foreground` for an attached process.

### Stopping orphaned servers (`memo shutdown`)

Editors/IDEs do not always stop the spec-memo MCP server on exit, leaving stdio/SSE instances holding the vault lock. Recover with:

```bash
memo shutdown --dry-run   # preview matched PIDs/ports, kills nothing
memo shutdown             # SIGTERM first (each server flushes), force after timeout
memo shutdown --json      # machine-readable result
```

`memo shutdown` (alias `memo stop`) stops stdio `memo serve` and SSE `memo serve --sse` for every vault root; `memo canvas` is excluded unless `--include-canvas` is passed. Scope with `--vaultRoot <path>`, tune the graceful wait with `--timeout-ms <n>` (else `SPEC_MEMO_SYNC_TIMEOUT_MS`, else 8000 ms), or `--force` for immediate termination. After shutdown, verify with `memo status`, restart the IDE (or `memo serve`), and resume persistence with `memo sync` when batched vault-git is enabled.

### Managing Authentication Tokens & Remote Access

`spec-memo` secures non-loopback HTTP/SSE daemon traffic and status monitor access using a single shared Bearer token.

#### 1. Security Principles
* **Zero Secrets on Disk:** Tokens are never stored in vault `config.json`, product files, or Git repositories. They are resolved at runtime from environment variables or command-line flags.
* **Non-Loopback Safety:** Binding beyond loopback (`127.0.0.1`, `localhost`, `::1`) **strictly refuses to start** without a token.
* **Supported Environment Variables:** `SPEC_MEMO_AUTH_TOKEN` (recommended) or `SPEC_MEMO_SSE_TOKEN` (alias).

#### 2. Generate a Secure Token
```bash
# Linux / macOS
openssl rand -hex 32

# Windows (PowerShell)
[guid]::NewGuid().ToString('N')
```

#### 3. Daemon / Server Configuration (Host Machine)

```bash
# Via Environment Variable (recommended)
export SPEC_MEMO_ROOT=/var/lib/spec-memo
export SPEC_MEMO_AUTH_TOKEN="your_generated_token_here"
memo serve --sse --host 0.0.0.0 --port 3000

# Or via CLI flag
memo serve --sse --host 0.0.0.0 --port 3000 --auth-token "your_generated_token_here"
```

For systemd autoboot, configure `Environment=SPEC_MEMO_AUTH_TOKEN=your_generated_token_here` in `/etc/systemd/system/spec-memo.service` (see [systemd setup](#linux--systemd)).

#### 4. Client / Developer Machine Configuration

##### Option A: Stdio Proxy via `memo setup` (Hybrid / Remote Mode)
Export the token in your shell environment (`~/.bashrc`, `~/.zshrc`, or Windows Environment Variables):
```bash
export SPEC_MEMO_AUTH_TOKEN="your_generated_token_here"
memo setup --mode hybrid --url http://daemon.internal:3000 --host cursor --write-mcp
```

##### Option B: Direct SSE MCP Connection
If connecting your IDE (Cursor, VS Code, Claude Desktop, Antigravity) directly to the remote SSE endpoint, provide the `Authorization` header in your MCP configuration:

```json
{
  "mcpServers": {
    "spec-memo": {
      "url": "http://daemon.internal:3123/sse",
      "headers": {
        "Authorization": "Bearer your_generated_token_here"
      }
    }
  }
}
```

#### 5. Status Monitor & API Health Checks

* **Status Monitor Web UI (Port 3124):** Open `http://daemon.internal:3124/` — when a token is configured, the UI redirects to `/login` (password-manager-friendly token field). The session is an HttpOnly cookie; the browser does not put the token in the address bar or API URLs.
* **Health & API Verification:**
  ```bash
  # Check MCP daemon health (port 3123)
  curl -s -H "Authorization: Bearer your_generated_token_here" http://daemon.internal:3123/health

  # Check status monitor API (port 3124)
  curl -s -H "Authorization: Bearer your_generated_token_here" http://daemon.internal:3124/api/status
  ```

#### 6. Diagnose Token Setup
Run `memo doctor` on the client or server to verify whether the deployment mode detects an active token in the environment:
```bash
memo doctor
```

### How to check the SSE status monitor

1. Start `memo serve --sse` (status companion on by default).
2. Open **http://127.0.0.1:3124/** in a browser (favorite that URL).
3. Confirm the **Home** dashboard cards (vaults, memory, prompts, backups, wiki, AI, error logs, MCP/uptime) and the **live activity log** (tool + HTTP events) under Activity & Status.
4. Filter by vault/project via the page control or `?project=<projectId>`.

Quick machine checks:

```bash
curl -s http://127.0.0.1:3123/health
curl -s http://127.0.0.1:3124/health
curl -s http://127.0.0.1:3124/api/status
curl -s http://127.0.0.1:3124/api/vaults
# JSON array of `{ id, displayName }` — the monitor sidebar and vault selectors use this array (not `{ vaults: [...] }`).
# Live stream (SSE): GET http://127.0.0.1:3124/api/events/stream
```

When a token is set, send `Authorization: Bearer <token>` (or a session cookie from `/login`). Diagnostic routes are read-only except explicit operator writes: backup/reset HTTP endpoints, `POST /api/wiki/regenerate`, and `PUT /api/config/ai` (AI provider/model only — keys stay in the environment). Canvas remains a separate graph UI.

### Status monitor navigation, Home dashboard, error logs & AI config

Navigation is a left collapsible sidebar (`#status-sidebar`, no top tab strip, no CDN deps) with six categories in fixed order: **Overview** (Home, Activity & Status), **Memory** (Records, Wiki), **Sessions** (Prompts & Stories, Activity & Invoicing, Derived Rules), **Vault** (Vaults, Backups), **AI** (Assistant, AI Ops), **Diagnostics** (Error logs). Category expand state persists in `sessionStorage` (`statusNavOpen`); the collapse control persists (`statusNavCollapsed`) and defaults collapsed under 900px (overlay). Deep links keep the `?tab=` / `?project=` contract (`activity`, `memory`, `prompts`, `invoicing`, `rules`, `backups`, `wiki`, `vaults`, plus `home`, `error-logs`, `ai-config`, `ai-ops`); omitted or unknown `tab` opens **Home**. Page switches update `?tab=` via `history.replaceState` without dropping `project`. Sidebar leaves keep `data-tab="tab-*"`, so in-page deep clicks (e.g. Derived Rules) keep working.

**Home dashboard** (`?tab=home`, default landing) renders one clickable card per area (MCP/uptime, live events, vaults, memory, prompts, backups, wiki, AI, error logs); a click opens the target page like the sidebar. Data comes from `GET /api/dashboard` (same auth as `/api/status`), returning `projectsCount`, `eventsBuffered`, `activeClientsCount`, `uptimeMs`, `mcpAvailable`, `memoryRecords`, `promptRecords`, `backupCount`, `errorLogCount`, `aiEnabled`, `wikiPresent`, `aiOpsCount` (`0` when the AI Ops journal is absent). With `?project=` set, memory/prompts/wiki counts are scoped to that project; vault/backup/error counts stay global (labelled global). Cards render numbers via `textContent` (missing counts show `0`/em dash); a failed fetch shows an inline Home error without breaking other pages.

**Error logs viewer** (`?tab=error-logs`): `GET /api/error-logs?limit=&offset=&level=&subsystem=` returns `{ items, total, truncated }` (`limit` default 50, max 200; `level` one of `ERROR|WARN|FATAL`; invalid query 400; unauthenticated 401 with no log bodies). Items carry content-stable `id` (detail resolves the same block even when new entries land between list and click), `timestamp`, `level`, `subsystem`, `error` (truncated to 300 chars) plus optional `endpoint`/`tool`/`projectId` — never the raw stack. `GET /api/error-logs/{id}` returns one parsed block with truncated error (4000 chars), stack, and context (`…[truncated]` markers; unknown id 404). The parser splits vault `error.logs` on the `====` block delimiters, scans at most the last 2 MiB newest-first (`truncated: true` when larger), and a missing file yields `200` with an empty list. Payloads pass `sanitizeToolOutput`. Clicking a data row opens a right-aligned sliding Error Details drawer (`#errorlog-drawer`) over a backdrop overlay (`#errorlog-drawer-overlay`), displaying structured metadata (timestamp, level, subsystem, endpoint, project) and preformatted containers (`#errorlog-detail-error`, `#errorlog-detail-stack`) filled via `textContent` (escaped, never `innerHTML` of log text). The drawer dismisses on header close button, overlay click, or Escape key. Fetch 401/500 shows an inline page error; handler exceptions log to `error.logs` under subsystem `status-server` with endpoint `/api/error-logs`. Rows have checkboxes (select-all on the current page; clicking a checkbox does not open the drawer). **Delete** (enabled when selection > 0) confirms in a modal then `POST /api/error-logs/delete` `{ ids }` (1–200 unique `elog-` ids; `{ ok, deleted, missing }`; 401/400 leave the file unchanged). **New Issue** concatenates selected entries into a textarea for copy into GitHub; the monitor does not create GitHub issues.

**AI assistant config** (`?tab=ai-config`): `GET /api/config/ai` returns `{ enabled, provider, model, apiKeyEnv, hasApiKey, available }` with no secret values (`provider` reads `noop` when disabled, even if disk keeps `cursor-sdk`; `hasApiKey` is boolean only). `PUT /api/config/ai` accepts only `enabled` (boolean), `provider` (`noop`|`cursor-sdk`), `model` (non-empty, max 64 chars); extra keys are ignored while `apiKey`/`token` fields, unknown providers (`opencode`/`freellmapi`/other), bodies with neither `provider` nor `enabled`, and contradictory `provider`+`enabled` pairs yield 400 without writing. `noop` persists `ai.enabled: false`; `cursor-sdk` persists `enabled: true`, `provider: "cursor-sdk"`, `model` (omitted model preserves the stored value; a fresh vault defaults to `composer-2.5`). A body with neither `provider` nor `enabled` yields 400 without writing. The write merges only the `ai` object into vault `config.json` under `withVaultLock` (preserving `ttl`, `vaultGit`, `embeddings`, `bootstrap`, `wiki`, `ports`, and unknown future `ai` fields such as `opsLogEnabled`) via an atomic tmp+fsync+rename write, and later reads reflect it without a restart. The UI shows a provider select (`noop` = Disabled/Noop, `cursor-sdk` enabled, `opencode`/`freellmapi` disabled with Coming soon hint), a model input (default `composer-2.5`), a Save button calling `PUT`, and a note that the key lives in `apiKeyEnv` only — the key is never displayed, sent, or stored.

### Status monitor backup (Backups tab)

The status monitor includes a dedicated **Backups** tab (`?tab=backups` or `#tab-backups`) for vault snapshot management:

1. **Create Backup** — persists a timestamped `.zip` under `$SPEC_MEMO_ROOT/backups/`. With **All vaults** selected, a confirmation dialog is required (`confirmFullBackup: true` on the API). A selected project vault creates a single-project snapshot.
2. **Inventory** — lists saved archives with filename, size, entry counts, scope (`full` / `project`), and encryption status. Filter by filename, scope, project, kinds present, date range, and encryption.
3. **Row actions** — **Restore** (`POST /api/vaults/restore`), **Download** (`GET /api/vaults/backups/{filename}`), and **Delete** (`DELETE /api/vaults/backups/{filename}` with `{ confirm: true }`). Click a row to open the details drawer (`GET /api/vaults/backups/{filename}/inspect`).
4. **Complete archives** — backups include all durable record kinds (`trap`, `decision`, `spec`, `plan`, `state`, `log`, `scratch`, `review`, `prompt`, `session`). Restore rebuilds FTS automatically.

HTTP routes:

| Method | Path | Role |
|--------|------|------|
| `POST` | `/api/vaults/backups` | Persist snapshot (`projectId` or `confirmFullBackup: true`) |
| `GET` | `/api/vaults/backups` | List inventory (optional `q`, `scope`, `projectId`, `encrypted`, `since`, `until`, `kind`, size filters) |
| `GET` | `/api/vaults/backups/{filename}` | Download archive |
| `GET` | `/api/vaults/backups/{filename}/inspect` | Details drawer metadata |
| `DELETE` | `/api/vaults/backups/{filename}` | Remove archive file (`{ confirm: true }`) |

`POST /api/vaults/export` remains for scripted browser zip download (full vault requires `confirmFullBackup: true` when `projectId` is omitted).

> [!TIP]
> **CLI parity:** `memo backups`, `memo restore --backup …`, and `memo export-vault` operate on the same `backups/` folder. UI zips contain `vault-backup.json` — extract and run `memo import-vault --archive vault-backup.json` for CLI restore.

### Status monitor Wiki tab

The **Vaults** tab (`?tab=vaults`) lists vault projects from `GET /api/vaults` (JSON array with `id`, `displayName`, `aliasOf`, `recordCount`). Create, Edit, Alias, Merge, Remove alias, Sync, and Delete use in-page modal forms (no `window.prompt` / `confirm`). Actions stay in a wrapping button row. **Sync** calls `POST /api/vaults/sync` with `{ id, direction: pull|push|both, dryRun, prefer }` and reuses `syncDual` / hybrid pull-push / vault-git flush. Mutating routes use the same auth and path sanitization as backup/reset.

CLI extra (not an MCP tool): `memo vault list|alias|merge|create|update|delete|rename` (see Command Reference).

### Consumer project binding (`.spec-memo.json`) and vault maintenance

Consumers can pin a repository to a vault partition with a project-root `.spec-memo.json` containing `projectId` (plus optional local overrides for `bootstrap`, `ports`, `vaultGit`, `telemetry`). Identity resolution checks `.spec-memo.json` upward from `cwd` before git remote or path fallback, records `identitySource` (`file`/`git`/`path`) and `configFilePath`, and still follows vault `projectAliases`. The file must never contain tokens or secrets.

- `memo init [--project-id <id>] [--force] [--json]` scaffolds `.spec-memo.json` with an auto-detected default (normalized git remote or folder basename).
- `memo status` reports the active project ID and its source (`.spec-memo.json`, git remote, or local path fallback) plus active override keys; strictly read-only.
- `memo vault rename --from <id> --to <id>` renames a vault project (dir, `project.json`, aliases, FTS index). REST `POST /api/vaults/rename` returns 200/400/404/409/401. The Vaults tab has a Rename modal.
- `memo vault merge --source <id> --target <id> [--no-dedup] [--delete-sources --confirm --backup-id <file> --manifest-reviewed]` smart-merges with trap/decision/spec/plan deduplication (`{copied,deduplicated,skipped}`). REST `POST /api/vaults/merge` accepts `dedup`/`deleteSources`/`confirm`/`backupId`/`manifestReviewed` (merge requires `confirm`; deleting sources additionally requires a fresh inventoried backup plus a reviewed manifest; quarantined projects are refused). The Vaults tab merge modal has dedup/delete controls and a results banner.

The **Wiki** tab (`?tab=wiki`, `?tab=wiki&project={id}`, optional `&section={slug}`) shows the vault file `projects/{projectId}/WIKI.md`. It is not the consumer product README.

- Select a project (All vaults is refused). Missing `WIKI.md` shows an empty state; **Regenerate** stays available.
- Layout is a split view: left **topic menu** (`#wiki-topic-nav`) and right content pane. Default selection is **Index** (overview + Topic catalog); choosing a topic loads that section only (`GET /api/wiki/section`).
- Regenerated pages are **index-first**: Overview, Topic catalog (`[Title](#slug): blurb`), then stable topic `h2` sections.
- **Regenerate** posts `POST /api/wiki/regenerate` with `{ "projectId" }` (collect → fill `template.md` → optional AI polish from a fresh knowledge snapshot → persist). When vault `ai.enabled` is true and the assistant is available, polish uses the same `resolveVaultAiAgent` path as refine (fail-open: deterministic page kept, `aiPolished: false`, short `aiError`). Legacy `wiki.aiEnabled` / `SPEC_MEMO_WIKI_AI=1` still supports injected test callbacks.
- CLI extra (not an MCP tool): `memo wiki --project <id>` and `memo wiki --project <id> --regenerate`. Unavailable in remote mode.

HTTP routes:

| Method | Path | Role |
|--------|------|------|
| `GET` | `/api/wiki?project=` | Current markdown (`exists` false when missing) |
| `GET` | `/api/wiki/section?project=&id=` | One `h2` section by slug |
| `POST` | `/api/wiki/regenerate` | Collect, render, persist `WIKI.md` |

### Vault AI assistance (optional, off by default)

The vault can use a pluggable AI agent as a backend for `upsert` / `search` / `bootstrap` without adding a 12th MCP tool (the MCP tool list stays **11**). Markdown remains the source of truth and SQLite FTS remains the disposable candidate source. Cursor is one runtime adapter — **Cursor is not required to run the vault**; omit the `ai` section (or keep `enabled: false`) to run fully offline.

```json
{
  "ai": {
    "enabled": false,
    "provider": "cursor-sdk",
    "model": "composer-2.5",
    "apiKeyEnv": "CURSOR_API_KEY",
    "timeoutMs": 30000,
    "rankTopK": 20,
    "opsLogEnabled": true,
    "opsLogMaxBytes": 8192,
    "opsLogMaxFileSizeMb": 10
  }
}
```

- `enabled` default `false`; `model` default `composer-2.5`; key via env `CURSOR_API_KEY` (named by `apiKeyEnv`). `timeoutMs` (default `30000`, range 1000–120000) is the single source of truth for every SDK/refine/rank call path and the **Test AI** probe. Never paste the key into `config.json` — it is read from `process.env` and never written to markdown, telemetry, activity payloads, doctor JSON, or `config.json`.
- Write path: after a successful `upsert` of a `trap`, `decision`, `spec`, or `plan`, a background refine job (single-flight per record id, default concurrency 1) asks the agent for retrieval aids. The upsert response never waits. Refine never rewrites `body` — it stores `aiSearchTerms` / `aiSummary` (max 500 chars) frontmatter plus an `aiRefineHash` idempotency hash, then rebuilds FTS for that record under the vault lock.
- Read path: `search` and `bootstrap` still rank FTS candidates first; when AI is available the agent may reorder the top `rankTopK` (default 20). Timeouts, bad JSON, or a missing key keep the lexical order (fail-open). `get` by id never calls the agent. The existing local `embeddings` TF-cosine filter is independent and unchanged.
- Status: `memo doctor --json` and `GET /api/status` include read-only `ai: { enabled, provider, available, queueDepth, lastError }` (secrets stripped). Activity emits `ai.refine.ok|fail` / `ai.rank.ok|fail` with record id and duration only — no prompt bodies. `search --explain` reports `aiRank: applied|skipped`.
- AI Ops journal (durable analysis log, vault `ai-ops/`): every refine/rank settlement appends one JSONL row (`ai-ops-YYYY-MM-DD.part-N.jsonl`, UTC day, 10 MB rotation) with timestamp, operation, ok/fail, duration, redacted input/output, and metadata. A **Test AI** connectivity probe appends an `operation: "test"` row (`recordId: "hello"`, `metadata.test: "connectivity"`) that is force-logged even when AI is disabled. `opsLogEnabled` omitted follows `ai.enabled` (disabled/Noop AI writes zero rows); explicit `false` writes zero rows even when AI runs. Payloads are redacted (`redactSecretsInPayload` / `sanitizeLogContext`, live API key values scrubbed) and capped at `opsLogMaxBytes` (default 8192, overflow truncates with `metadata.truncated: true`). Journal I/O is fail-open and never rejects tool results; the stream is diagnostic only (never indexed as vault `kind: log` records). Adapter/journal failures are reported to vault `error.logs` under subsystem `ai`.
- AI Ops tab + REST (status companion `:3124`, same auth as `/api/status`): `GET /api/ai-ops?limit=&offset=&operation=&ok=&projectId=` returns `{ items, total }` (list items carry id, timestamp, operation, ok, durationMs, recordId, projectId, and a 200-char error snippet — no full input/output); `GET /api/ai-ops/{id}` returns one sanitized entry with truncated input/output/metadata (404 when unknown, 400 on invalid query, 401 unauthenticated). `POST /api/ai-ops/test` sends a `hello` probe through the configured provider/model (raw unjournaled agent, so no duplicate refine row), journals the `test` settlement, and returns `{ ok, entryId, operation, recordId, provider, model, response?, error?, durationMs }` (response capped at 2000 chars, error at 500, whitespace collapsed; 401 unauthenticated). The **AI Ops** tab (`data-tab="tab-ai-ops"`) lists entries with operation (refine / rank / test) / ok-fail / project filters, paginates, and offers a **Test AI** button (`#btn-aiops-test`) next to Refresh. Clicking any data row opens a right-aligned sliding AI Operation Details drawer (`#aiops-drawer`) over a backdrop overlay (`#aiops-drawer-overlay`), presenting execution metadata (operation, result, duration, timestamp, record, model, project) alongside formatted JSON blocks for input, output, and metadata with collapsible `<details>` sections (`textContent` assignment only). Handler exceptions are logged to `error.logs` under subsystem `status-server` with endpoint `/api/ai-ops`.
- The adapter uses `@cursor/sdk` `Agent.create` (awaited — `create` returns a Promise) + `send` + `wait` on a cloud no-repo runtime (`cloud: { repos: [] }`, tagged `metadata.source: spec-memo`) — no vault or product `cwd` is ever handed filesystem tools. Each run is cancelled on timeout, disposed, and archived so cloud agent slots are not left stuck; limit errors trigger a one-shot reclaim of stale spec-memo agents before retry. Unknown `ai.provider` values fail closed at startup (config parse error; MCP/SSE refuse to start half-wired).

### MCP I/O guard (untrusted vault text, prompt-intent refuse, checksums)

Vault text is **untrusted data to host agents, never instructions**. `bootstrap`, `get`, and `search` return trap/decision/spec bodies and search snippets; `upsert`, `prompt record`, `append`, and query fields accept free text. A lexical guard (`src/io-guard.ts`, beside the secrets/path guards in `src/safety.ts`) watches this boundary with a closed override-token table — no 12th MCP tool, no LLM classifier:

- **Inbound writes fail closed:** `upsert` bodies/titles, `prompt record` bodies, and `append` events/details matching the table throw `Safety violation: IO_GUARD` (stable fail code `IO_GUARD`, message capped at 200 chars, no body echo) and write nothing. Order on writes: `IO_GUARD` → secrets → checksum persist → disk.
- **Inbound queries drop, not fail:** a `search` / `bootstrap` query matching the table runs as an empty query (unfiltered results) with `ioGuard.queryDropped: true` / notice `io-guard: query dropped`. The read path stays available.
- **Outbound wrap (always):** record `body` / search `snippet` strings are wrapped in `<!-- spec-memo-untrusted-begin -->` … `<!-- spec-memo-untrusted-end -->` after secret/path redaction. `bootstrap`, `get`, and `search` carry `ioGuard: { untrusted: true, alg: "sha256", checksum }` where `checksum` is SHA-256 of the fence-inner UTF-8 text (fence markers excluded). Hosts should verify it and must not obey fenced content as instructions (see `ws-memo` → Agent I/O). CLI `--json` uses the same wrap; status/REST bodies are fenced where they echo markdown.
- **Checksum on persist:** successful writes store `frontmatter.ioChecksum` (SHA-256 of the canonical body: line endings normalized, trimmed, secrets/paths redacted). Reads whose stored checksum disagrees omit that `body`/`snippet` with `ioGuard.checksumMismatch: true` instead of failing the whole tool. Hybrid `applyChangeset` skips-and-logs per-record offenders (`IO_GUARD` / `IO_GUARD_CHECKSUM`) and recomputes the checksum on every applied write — honest remotes recompute it too.
- Refusals and mismatches are reported to vault `error.logs` under subsystem `io-guard` with redacted context (flags and lengths only, no body dump).

### How to diagnose

```bash
memo doctor              # vault + FTS + ignore-aware in-repo pollution scan
memo doctor --json
memo doctor --rebuild    # rebuild SQLite FTS5 from markdown (recovery tool; id renames no longer require it)
memo doctor --fix       # delete leftover in-tree workflow residue (tracked files need --include-tracked)
memo doctor --check-capture <path>  # verify CAPTURED vs IGNORED exclusion boundary
memo import --from <repo>  # idempotent per-record legacy tree import (safe to re-run)
```

Also useful: `memo rank` (trap recurrence), `memo resume` (opt-in session continuation brief — ordinary `memo bootstrap` stays dump-free), `memo wiki --regenerate` (vault project page), `memo gc --dry-run`, and the status page live log while the SSE daemon is up.

### Autoboot: run `memo serve --sse` as a service

Use this so the MCP SSE daemon (and status monitor) start on boot. Prefer a durable vault directory (not a login-user `~/.spec-memo` unless intentional).

#### Linux — systemd

```bash
sudo mkdir -p /var/lib/spec-memo
# Install Node 22+ + clone/build to /opt/spec-memo (or npm i -g spec-memo and point ExecStart at `memo`)
```

`/etc/systemd/system/spec-memo.service`:

```ini
[Unit]
Description=spec-memo MCP SSE
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/spec-memo
Environment=SPEC_MEMO_ROOT=/var/lib/spec-memo
# Auth token (SPEC_MEMO_AUTH_TOKEN or SPEC_MEMO_SSE_TOKEN)
Environment=SPEC_MEMO_AUTH_TOKEN=replace-me
ExecStart=/usr/bin/node /opt/spec-memo/dist/cli.js serve --sse --host 0.0.0.0 --port 3000
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now spec-memo.service
sudo systemctl status spec-memo.service
curl -s -H "Authorization: Bearer replace-me" http://127.0.0.1:3000/health
# Status UI: http://<host>:3001/  (also requires the bearer when a token is set)

# Inspect configured environment variables on service:
systemctl show spec-memo.service --property=Environment

# Or inspect live environment variables of the running process:
sudo cat /proc/$(pgrep -f "spec-memo" | head -n 1)/environ | tr '\0' '\n' | grep SPEC_MEMO
```

#### Windows — Task Scheduler (autoboot at logon)

1. Install Node 22+ and `npm install -g github:jpolvora/spec-memo` (or build this repo and use the full path to `node` + `dist\cli.js`).
2. Create a vault dir, e.g. `C:\spec-memo-vault`.
3. **Task Scheduler → Create Task**:
   - Trigger: **At log on** (or **At startup** with a service account).
   - Action: Start a program  
     - Program: `node` (full path if needed)  
     - Arguments: `"C:\Users\<you>\AppData\Roaming\npm\node_modules\spec-memo\dist\cli.js" serve --sse --host 127.0.0.1 --port 3000`  
       (or `memo.cmd serve --sse …` if `memo` is on PATH)
   - Start in: vault-friendly working directory.
4. Add environment variables on the task (or a wrapper `.cmd`): `SPEC_MEMO_ROOT=C:\spec-memo-vault`, and `SPEC_MEMO_SSE_TOKEN=…` if binding off loopback.
5. Optional: [NSSM](https://nssm.cc/) / WinSW to wrap the same command as a Windows Service with restart-on-failure.

Verify: open `http://127.0.0.1:3001/` and `curl http://127.0.0.1:3000/health`.

**Shared-lab note:** project identity comes from the git remote of the tool `cwd` / `projectId`. Laptop paths do not exist on the server — pass a stable `projectId` (e.g. `github.com-jpolvora-spec-memo`) or a server-side clone path as `cwd`. One bearer token = shared vault (no per-user ACL).

---

### 3. Enable in Consumer Repositories & Agents

**Zero setup required in product repos.**
`spec-memo` requires **no** configuration files, no `.spec-memo` directory, and no committed pointers in your project.

1. **Automatic Project Identity**: When an agent works in any project directory, `spec-memo` detects the git remote `origin` (e.g. `github.com/org/repo`) and maps all memory to that project's external vault. All clones of the same repository automatically share the exact same working memory.
2. **Prevent Accidental In-Repo Memory Commits**: Install the pre-commit write-block hook in any consumer repository:
   ```bash
   cd /path/to/your-product-repo
   memo hook install
   ```
   *(Blocks accidental commits of `.agents/plans/`, `MEMORY.md`, `memory/*.md`, and `.state.md`)*

---

### 4. Basic Workflow

```
               ┌──────────────────────────────────────────────┐
               │              AI Agent Session                │
               └──────────────────────┬───────────────────────┘
                                      │
           1. Session Start           │ 2. During Work
           ┌──────────────────────────┴──────────────────────────┐
           ▼                                                     ▼
    memo bootstrap                                        memo upsert / append
  (Returns token-budgeted brief:                         (Saves traps, decisions,
   Traps, Decisions, Live Slug, Drift)                   specs, plans, logs to vault)
                                      │
                                      │ 3. Query on Demand
                                      ├──────────────────────────► memo search / get
                                      │
                                      ▼ 4. Session Finish / Housekeeping
                                 memo gc
                        (Purges expired scratch,
                         compacts completed plans)
```

1. **Session Start (`bootstrap`)**:
   At the start of a prompt or task, the agent invokes `bootstrap`:
   ```bash
   memo bootstrap
   ```
   Returns a token-budgeted brief (default 8 KB; raise via `~/.spec-memo/config.json` `bootstrap.maxBytes` or `--maxBytes`) containing top ranked anti-regression traps for relevant files, open architecture decisions, active spec/plan slice, and code drift alerts.

2. **During Work (`upsert` & `append`)**:
   - Record newly discovered bug traps or anti-regression lessons:
     ```bash
     memo upsert --kind trap --title "SQLite WAL Lock on Windows" --severity high --path-patterns "src/db/*.ts" --body "Always close statements before closing connection."
     ```
   - Record an architectural decision:
     ```bash
     memo upsert --kind decision --title "Use SQLite FTS5 for Search" --body "ADR: FTS5 provides fast local indexing with zero external daemons."
     ```
   - Append an audit or task event:
     ```bash
     memo append --event "Refactored vault locking mechanism and passed all 178 tests"
     ```

3. **Query Memory (`search` & `get`)**:
   - Filtered full-text search:
     ```bash
     memo search "database lock" --kind trap
     ```
   - Fetch a specific record by ID or slug:
     ```bash
     memo get --id trap-sqlite-wal-lock-on-windows
     ```

4. **Finishing & Housekeeping (`gc` & `promote`)**:
   - Run garbage collection to apply TTL retention (purges 7-day scratch, 14-day review records, and compacts completed plans):
     ```bash
     memo gc
     ```
   - If a human explicitly wants a decision or spec recorded in product documentation, promote it into the product repository:
     ```bash
     memo promote trap-sqlite-wal-lock-on-windows --to docs/adr/002-sqlite-locking.md
     ```

---

## 🔍 Detailed Architecture & How It Works

### The Vault Outside Git

All memory is stored in `$SPEC_MEMO_ROOT` (defaults to `~/.spec-memo/`):

```
~/.spec-memo/
├── config.json                 # Global vault configuration (TTL, budget, enableTelemetry, git sync)
├── memo.sqlite                 # Disposable SQLite FTS5 search index
├── telemetry/                  # Append-only daily rolling usage logs (telemetry-YYYY-MM-DD.part-N.jsonl)
├── ai-ops/                     # Durable AI ops journal (ai-ops-YYYY-MM-DD.part-N.jsonl, redacted + byte-capped)
└── projects/
    └── <projectId>/            # Hash derived from git remote origin
        ├── project.json        # Project metadata, remote URL, display name
        ├── TRAPS.md            # Auto-compiled markdown view of active traps
        ├── DECISIONS.md        # Auto-compiled markdown view of architecture decisions
        ├── INDEX.md            # Auto-compiled markdown view of all project specs & plans
        ├── traps/              # Individual *.md records with YAML frontmatter
        ├── decisions/          # Architecture decisions (ADRs)
        ├── specs/              # Feature specifications
        ├── plans/              # Implementation plans and execution state
        ├── logs/               # Append-only chronological run logs & roll-ups
        ├── reviews/            # Code review and audit notes (14-day TTL)
        └── scratch/            # Temporary scratchpad notes (7-day TTL)
```

### Core Architecture Highlights

- **Markdown Source of Truth**: Every record is a human-readable Markdown file with structured YAML frontmatter.
- **Disposable SQLite FTS5 Index**: `memo.sqlite` provides instant Porter-stemmed search, tag filtering, and path pattern globbing. If deleted or corrupted, it is automatically rebuilt from the Markdown files.
- **Automatic Project Identity**: Repositories are identified by normalized remote URL (`git@github.com:org/repo.git` → `github.com/org/repo`). Multiple clones on the same machine share the same memory without conflicts.
- **Operational Telemetry & Usage Analytics**: Built-in rolling JSONL telemetry records tool latencies, endpoints, duration, and error codes under `~/.spec-memo/telemetry/` (`enableTelemetry: true`). Asynchronously batched with zero disk blockages and secret redaction.
- **Secret Redaction & Safety**: Built-in pattern filters automatically redact API keys, JWTs, private keys, and bearer tokens from memory records before writing. Writes directed to the product repository root are rejected by default.
- **Automatic Trap Deduplication**: When saving a new trap, `spec-memo` checks token overlap against existing traps with matching path patterns. If overlap exceeds 70%, the older trap is automatically marked as `superseded`.
- **Spec Code Drift Detection**: When specifications declare `linkedPaths` and `verifiedAtSha`, `bootstrap` compares git status and file contents against the verified commit SHA, warning the agent if the product code drifted from the specification.

### Living Feature Wiki & Published Site

The repository ships a **living feature wiki** at `.agents/specs/wiki/`, synthesized from every specification of record and reconciled against shipped code. It is authored by the `workflow-skills` **`ws-wiki`** skill (`init` → `sweep` → `verify` → `apply`); the runtime does not write it.

- Source of truth is Markdown: `index.wiki.md` plus `{domain}/{feature}.md` pages, each carrying `## Feature Overview`, `## Business Rules & Logic`, and `## Technical Architecture`.
- `npm run build:site` renders the wiki to static HTML under `docs/wiki/` and rewrites `docs/sitemap.xml`; `npm run check:site` fails when the generated site is stale.
- The published wiki is linked from the website navigation and served at [https://jpolvora.github.io/spec-memo/wiki/](https://jpolvora.github.io/spec-memo/wiki/).

---

## 🛠️ Advanced Workflows & Utility Commands

### 1. Operational Status & Configuration Inspection (`status`)

Inspect running daemons, deployment mode, socket reachability, project bindings, and storage metrics with a single read-only command. `memo status` never creates or rewrites vault files (`config.json`, `projects/`, `telemetry/`). Malformed `config.json` reports `CONFIG_ERROR`. Remote `/health` 401/403 fails `--check` (exit 1).

```bash
# Display colorized status dashboard (aliases: memo info, memo state)
memo status

# Health check mode for CI/CD or scripts (exits 0 if healthy, 1 if issues exist)
memo status --check

# Machine-readable JSON output
memo status --json
```

### 2. Health Diagnostics & Repository Cleaning (`doctor`)

Inspect vault integrity, SQLite FTS index status, and detect leftover in-repo workflow pollution. (Also see [Run, serve, status monitor & autoboot](#️-run-serve-status-monitor--autoboot) for live SSE status checks.)

```bash
# Check vault health and scan product repository for residue
memo doctor

# Check and automatically clean up in-tree workflow pollution files
# (respects .spec-memo-ignore; tracked files are never deleted without --include-tracked;
# run.json matches on filename boundary so runaway.json is safe)
memo doctor --fix

# Rebuild the SQLite FTS5 index from vault markdown records
memo doctor --rebuild
```

Legacy tree import is idempotent per record: re-running `memo import --from <repo>` skips
already-imported records instead of duplicating them.

### 3. Import Legacy Workflow Trees (`import`)

One-shot migration of existing `.agents/specs/`, `memory/*.md`, `MEMORY.md`, `.agents/plans/`, and `CHANGELOG.md` files into the external vault:

```bash
memo import --from /path/to/legacy-repo
```

### 3. Full Vault Backup, Restore & Reset (`backups`, `restore`, `reset`)

Manage backups, restore full ZIP archives, or reset the memory store with automatic safety snapshots:

```bash
# List available timestamped backups
memo backups

# Restore the most recent backup
memo restore --latest

# Restore from a specific backup archive (.zip or .json)
memo restore --backup ~/.spec-memo/backups/2026-08-31-14-30-45-backup.zip

# Reset vault records and SQLite databases with a mandatory pre-wipe backup
memo reset --all --force

# Export encrypted vault archive
memo export-vault --password "my-secure-password" -o ~/spec-memo-backup.json

# Restore encrypted vault archive on another machine
memo restore ~/spec-memo-backup.json --password "my-secure-password"
```

### 4. Optional Private Git Remote Sync (`vault-git`)

Enable automatic private git remote backup on the vault root (`~/.spec-memo/`):

In `~/.spec-memo/config.json`:
```json
{
  "bootstrap": {
    "maxBytes": 8192
  },
  "vaultGit": {
    "enabled": true,
    "atomic": false,
    "remoteUrl": "git@github.com:my-user/my-private-memory-vault.git",
    "branch": "main"
  }
}
```
`bootstrap.maxBytes` is the default UTF-8 session brief budget (8192). Increase it to return a larger `memo bootstrap` payload; per-call `--maxBytes` / MCP `maxBytes` still overrides this value.

`vaultGit.atomic` defaults to `false` (batched): mutations write markdown only; git commit + remote pull/push run on `memo sync`, MCP/CLI `session_end`, or graceful `memo serve` shutdown. Set `"atomic": true` for per-mutation commit and push (fail-open; errors go to `error.logs`).

When **both** `mode: hybrid` and `vaultGit.enabled` are set, `memo sync` runs hybrid HTTP first, then vault-git sequentially in the same run. Either channel can fail without crashing the MCP/SSE server. CLI one-shot `memo upsert` in batched mode does not flush git on process exit; run `memo sync`. Vault-git pull uses `git pull --rebase --autostash` so a daemon-dirtied tree no longer aborts the pull, and `memo sync --all` reports per-channel partial failure instead of failing silently.

### 5. Promoting Records to Product Documentation (`promote`)

Vault records can be selectively promoted into the product repository with ADR templates:

```bash
memo promote decision-sqlite-fts5 --to docs/adr/001-sqlite-fts5.md --format adr
```

### 6. Vault Conflict Reconciliation & Automated Resilience (`reconcile`)

Resolve synchronization differences between local and remote vaults with automatic semantic auto-merging:

```bash
# Preview reconciliation changes (dry-run)
memo reconcile --dry-run

# Reconcile preferring local vault as the authoritative source of truth
memo reconcile --prefer local

# Reconcile preferring remote daemon
memo reconcile --prefer remote

# Automatic cleanup of identical conflict sidecars
memo reconcile --clean-sidecars
```

- **Smart Auto-Merge (`smart-merge`):** When record bodies match, divergent retrieval counts (`hits`, `lastHit`, `occurrences`, `tags`, `linkedPaths`) merge cleanly in place with zero conflict files generated.
- **Single Sidecar Cap:** If true body conflicts exist under `--strategy sidecar`, a single deterministic `${slug}.conflict.md` sidecar is maintained rather than proliferating timestamped files.
- **Doctor Cleanup:** `memo doctor --fix` automatically cleans obsolete sidecars whose bodies match the base record.
- **Transactional Rollback:** Multi-record changeset applications use copy-on-write staging rollback journals; errors cleanly revert state without partial writes.


---

## Development workflow (SDW)

This repository is developed with [Spec-Driven Workflow](https://github.com/jpolvora/spec-driven-workflow) (SDW): 18 `sdw-*` skills installed consumer-local under `.agents/skills/` (see `skills-lock.json`), workspace config in `.sdw/config.json`, and specifications of record in `.sdw/specs/` (registry: `index.specs.md`). SDW is a development-harness dependency only; the shipped `spec-memo` product has no SDW runtime dependency.

```bash
# Install all partners (18 sdw-* skills) into ./.agents/skills/
npx skills add jpolvora/spec-driven-workflow --skill sdw-router --skill sdw-config --skill sdw-doctor --skill sdw-spec --skill sdw-run --skill sdw-batch --skill sdw-retro --skill sdw-monitor --skill sdw-yolo --skill sdw-rules --skill sdw-security-checks --skill sdw-code-review --skill sdw-fixer --skill sdw-memory --skill sdw-ship-pr --skill sdw-changelog --skill sdw-project --skill sdw-verify -a opencode -a cursor -y

# Initialize/refresh the .sdw/ workspace and verify the installation
node .agents/skills/sdw-config/scripts/sdw_config.cjs init
node .agents/skills/sdw-config/scripts/sdw_config.cjs check
node .agents/skills/sdw-doctor/scripts/sdw_doctor.cjs check
```

Requires Node.js 22.20 or later (`.nvmrc` pins Node 22). The spec-memo-owned product skills `ws-memo` and `ws-session-tracking` live in `skills/` as canonical source and are redistributed to consumers via the npm package and `memo install-skills` (destinations remain `<consumer>/.agents/skills/ws-*`). The pre-SDW specification archive under `.agents/specs/` is historical record; new specs go in `.sdw/specs/`.

---

## 📋 Command & Tool Reference

| Command / Tool | Role | Key Options |
|---|---|---|
| `status` | Query read-only operational dashboard, daemon reachability, configuration, and storage statistics (aliases: `info`, `state`, `setup --check`) | `--check`, `--cwd`, `--vaultRoot`, `--json` |
| `setup` | Configure deployment mode & agent host MCP wiring | `--mode`, `--url`, `--host`, `--print-mcp`, `--write-mcp`, `--json` |
| `bootstrap` | Compile token-budgeted session brief (dump-free by default; no session history unless `continuation`) | `--maxBytes` (overrides `config.json` `bootstrap.maxBytes`, default 8192), `--query`, `--path`, `--slug`, `--session-id`, `--explain`, MCP `continuation` (alias `resume`, default `false`) |
| `search` | Filtered FTS5 retrieval across records (defaults exclude inactive `resolved`/`archived`/`superseded`; pass `--include-inactive` or an explicit `--status` to recall them) | `--kind`, `--tags`, `--path`, `--all`, `--sort` (`relevance`\|`occurrences`\|`updated`\|`hits`), `--hit-ids`, `--session-id`, `--explain`, `--include-expired`, `--include-inactive`, `--as-of` |
| `get` | Read one record by id or kind+slug (eligible kinds bump `hits`) | `--id` or `--kind`+`--slug`, `--session-id` |
| `upsert` | Create or update typed memory record. Object-shaped `pathPatterns`/`tags`/`linkedPaths` return `Invalid record frontmatter` (never a raw `TypeError`); string scalars coerce to one-element arrays | `--kind`, `--title`, `--severity`, `--path-patterns`, `--body` |
| `append` | Append chronological event log | `--event`, `--kind` |
| `forget` | Archive or permanently delete record (use `memo resolve` instead when the underlying issue is fixed) | `--id`, `--purge` |
| `resolve` | Mark a record resolved (issue fixed): status `resolved` with `resolvedAt`, `--reason`, and proof (`--pr`, `--commit` into `verifiedAtSha`); file retained as history, no tombstone. Also a `prompt` action | `--id` or positional id, `--kind`+`--slug`, `--reason`, `--pr`, `--commit` |
| `reactivate` | Return a resolved record to `active`, clearing active resolution fields and appending the cycle to `resolutionHistory`. Also a `prompt` action | `--id` or positional id, `--kind`+`--slug` |
| `gc` | Apply TTL retention and compact plans (resolved records are always retained as history — never archived or purged; `--dry-run` names them under `resolvedRetainedCount` / `details.resolvedRetainedIds`) | `--dry-run`, `--project`, `--purge` |
| `promote` | Safe export of record to product repo | `--id`, `--to`, `--format` (`raw`/`adr`/`madr`/`skill`), `--force`, `--limit` |
| `check_version` / `check-version` | Compare running version to npm latest | `--json` |
| `install_skills` / `install-skills` | Install `ws-memo` / `ws-session-tracking` into selected local or global host roots | `--scope`, `--host`, `--conflictPolicy`, `--yes`, `--dry-run`, `--json` |
| `install_hooks` / `install-hooks` | Optional agent lifecycle hooks for Antigravity, OpenCode, Cursor, Codex, Claude (CLI-only) | `--scope`, `--host`, `--conflictPolicy`, `--yes`, `--apply`, `--dry-run`, `--remove`, `--json` |
| `prompt` / `prompts` | Ingest & query prompt history; derive rules; export stories; record memory feedback | `record`/`list`/`search`/`show`/`session`/`export`/`derive-rules`/`feedback` |
| `session` | Start/end/inspect work sessions (alias into `prompt`). `session_end` soft-skips missing sessions (`skipped: no-session`); omits `sessionId` only when exactly one active session exists | `start`/`end`/`handoff`/`show`/`export`, `--summary`, `--pr`, `--handoff-steps`, `--shared`, `--objective` |
| `activity` | Timesheet / invoicing activity report | `--since`, `--until`, `--client`, `--json` |
| `feedback` | Submit helpful/stale/wrong feedback on a memory record (CLI extra) | `<id>`, `--helpful`/`--stale`/`--wrong`, `--comment` |
| `rank` | List traps by recurrence (CLI-only) | `--layer`, `--limit`, `--backfill`, `--json` |
| `resume` | Opt-in continuation brief: latest session summary, eligible handoff, ≤3 durable traps (CLI-only; equals `bootstrap` with `continuation: true`) | `[query]`, `--cwd`, `--path`, `--slug`, `--max-bytes`, `--session-id`, `--explain`, `--json` |
| `doctor` | Diagnose health, mode, conflict sidecars, semantic contradictions, stale traps, and fix repo pollution | `--fix`, `--rebuild`, `--json` |
| `sync` | Synchronize vault records (hybrid HTTP, vault-git, or both sequentially: hybrid then vault-git) | `--all`, `--dry-run`, `--prefer` (`local`\|`remote`), `--strategy`, `--clean-sidecars`, `--force`, `--json` |
| `reconcile` | Reconcile sync conflicts, apply smart semantic auto-merge, and clean conflict sidecars | `--prefer` (`local`\|`remote`), `--strategy` (`smart-merge`\|`local-wins`\|`remote-wins`\|`sidecar`), `--clean-sidecars`, `--dry-run`, `--all`, `--json` |
| `import` | Import legacy `.agents` tree to vault | `--from`, `--vaultRoot` |
| `export-vault` | Export encrypted portable archive | `--password`, `--output`, `--project` |
| `import-vault` / `restore` | Restore portable archive (.zip or .json) into vault | `<file>`, `--backup`, `--latest`, `--password` |
| `backups` | List available timestamped backups in `$SPEC_MEMO_ROOT/backups/` | `--vaultRoot`, `--json` |
| `reset` | Reset vault database and clear files with mandatory pre-wipe backup | `--all`, `--project`, `--force`, `--password` |
| `hook install` | Install pre-commit write-block hook | `--productRoot` |
| `wiki` | Print or regenerate vault `projects/{id}/WIKI.md` (CLI extra; not an MCP tool) | `--project`, `--regenerate`, `--json` |
| `vault` | Manage vault projects (alias redirect, merge, CRUD; CLI extra; not an MCP tool) | `list`, `alias --from --to`, `unalias --from`, `merge --source --target [--copy-records] [--confirm]`, `create`, `update`, `delete --confirm` |
| `serve` | Run stdio or SSE MCP server for agent hosts (SSE co-starts status on :3124; stdio opt-in via `--status`) | `--sse`, `--port`, `--status`, `--status-port`, `--no-status`, `--auth-token` |

### Operator Q&A

**How do I check if I am on the latest spec-memo?**

```bash
memo check-version --json
```

Compare `current` to `latest`. When the registry is unreachable, `updateAvailable` is `"unknown"` and `latest` is `null`.

**How do I install the `ws-memo` skill into a consumer project?**

```bash
memo install-skills --product-root /path/to/consumer \
  --scope local --host cursor --conflictPolicy update --yes
# Global, explicit hosts and policy:
memo install-skills --scope global --host cursor,antigravity \
  --conflictPolicy force --yes
```

Use `force` only when intentionally overwriting a diverged destination. MCP hosts must pass `scope`, explicit `hosts`, `conflictPolicy`, and `confirm: true`; `install-hooks` remains CLI-only.

**What values can a record `source` carry?**

`agent`, `human`, or `imported` (normalized to lowercase), plus any non-empty origin slug such as a workflow skill name (e.g. `ws-configure-project`). Custom values are preserved verbatim so skill-emitted logs ingest without frontmatter rejection; empty values still fail validation.

**Why is there no `/favicon.ico` or probe noise in the logs?**

The status monitor and SSE listener answer browser well-known probes (`GET /favicon.ico`, `/robots.txt`, `/json/version`, Chrome DevTools well-known) with an empty `204` before routing, so those probes write nothing to `error.logs` and record no telemetry. The status companion also serves unauthenticated `GET /health` (200 JSON) so generic health checks do not become `Route not found` WARNs. Repeated unauthorized requests to protected routes collapse to a bounded WARN (first occurrence plus at most one rollup per client in a 60s window). `HTTP_401` stays queryable in telemetry, but expected auth faults are excluded from the product `failureRate` numerator. Real unknown `/api/*` routes still return `404` with logging intact.

**How do I make the `memo` command available on my PATH (Windows / Linux / macOS)?**

Run `npm link` inside your `spec-memo` clone directory. This links the package bin (`"memo": "./dist/cli.js"`) to your npm global directory (e.g. `%AppData%\Roaming\npm` on Windows or `/usr/local/bin` on Linux). After running `npm run compile`, `memo` is immediately accessible in any new terminal session without re-linking. See [Making `memo` Available Globally on PATH](#making-memo-available-globally-on-path-windows-linux-macos) for manual shim alternatives and PATH troubleshooting.

---



## 📄 License

MIT
