# Feature list

**Audience: humans and agents** — capability inventory for spec-memo.

Package version: **0.37.7** (`develop`). Status marks: `[ ]` planned · `[~]` in progress · `[x]` shipped (proof in [`PLAN.md`](PLAN.md)).

| Doc | Purpose |
|-----|---------|
| **`FEATURES.md`** (this file) | What the product does, feature by feature |
| [`PRODUCT.PRD`](PRODUCT.PRD) | Why, constraints, phases |
| [`PLAN.md`](PLAN.md) | Build order and proof |
| [`README.md`](README.md) | Human overview |
| [`AGENTS.md`](AGENTS.md) | Agent contract |

---

## 1. Project binding

- [x] **Remote identity.** Normalize `git remote get-url origin` (or configured remote) to a stable project id (strip credentials, trailing `.git`, case rules for github.com). Same remote from two clone paths is one project.
- [x] **Fallback identity.** No remotes → id from canonical absolute repo root. Document the collision risk if the folder is copied.
- [x] **Last-seen root.** Record the product working tree path in `project.json` for refuse-write checks. Not committed to the product.
- [x] **Zero product files.** Binding does not create `.spec-memo.json` or similar in the consumer repo.

---

## 2. Record store

- [x] **Typed Markdown records.** One file per record, YAML frontmatter per [`PRODUCT.PRD`](PRODUCT.PRD) § Frontmatter. Body is Markdown.
- [x] **Kinds.** `trap`, `decision`, `spec`, `plan`, `state`, `log`, `scratch`, `review`, `prompt`, `session` with the retention table in the PRD.
- [x] **Compiled views.** Regenerated, never hand-edited: `INDEX.md`, `TRAPS.md`, `DECISIONS.md`, `PROMPTS.md`, `SESSIONS.md`. Rebuild from sources (no merge of compiled files). Writes are atomic (sibling temp file plus rename) with bounded retries on transient Windows locks (`EPERM`/`EBUSY`/`UNKNOWN`/`EACCES`); persistent view failures degrade to skip-and-log in sync apply.
- [x] **Record source values.** Known trio `agent` / `human` / `imported` (normalized lowercase) plus any non-empty origin slug (e.g. workflow skill names like `ws-configure-project`), preserved verbatim; empty values still fail validation.
- [x] **Trap shape.** Layer, module, severity, pathPatterns, scenario, DO NOT, INSTEAD DO, plus frontmatter `occurrences` / `lastSeen` — compatible with today’s workflow-skills memory entries so import is mechanical.
- [x] **Decision shape.** Title, status (`proposed` / `accepted` / `superseded`), rationale, alternatives considered (optional).
- [x] **Spec of record.** Single spec per slug in the vault. No `step-00` duplicate. Optional `linkedPaths` + `verifiedAtSha`.

---

## 3. Index

- [x] **SQLite FTS5.** Query by text, kind, status, slug, pathPatterns, severity, tags, project. `search.sort` can order by `relevance`, `occurrences`, `updated`, or `hits`. Re-index deletes by stable `filepath` so a frontmatter id rename cannot leave a ghost FTS row or stale `record_links`; `memo doctor` stays `consistent: true` without `--rebuild`.
- [x] **Retrieval hit count.** Orthogonal `hits` / `lastHit` frontmatter (not `occurrences`). Auto-increment on bootstrap brief inclusion and successful `get` of trap/decision/spec/plan; bare `search` does not count — pass `hitIds` (+ optional `sessionId` de-dupe). Status Memory tab list + details drawer show Hits; canvas detail meta + `/api/records` expose counts. No 12th MCP tool.
- [x] **Memory feedback & salience.** `helpfulCount` / `staleCount` / typed `links` frontmatter; `prompt action:feedback` and `memo feedback`; search salience dampening + `flaggedStale`; bootstrap `⚠️ [POSSIBLY STALE]` badge; doctor semantic contradiction + obsolete scans; status Memory drawer Mark Helpful / Flag Stale buttons and link graph; zero new MCP tools.
- [x] **Search & bootstrap explainability.** Optional `explain` on `search` and `bootstrap` MCP tools / CLI (`--explain`): per-hit scoring breakdown (FTS BM25, path affinity, severity, recurrence, hits, feedback) and bootstrap `budgetReport` with candidate byte weights and truncation status; status Memory tab search drawer with Explain Scoring toggle and visual score bars; zero overhead when omitted.
- [x] **Retrieval lens & memo resume.** Closed-token search intent boost (`decision`/`trap`/`log`) and bootstrap task lens; `budgetReport.omittedIds` / `taskLens` on `--explain`; CLI extra `memo resume` plus MCP `bootstrap.continuation` (alias `resume`) for dump-free default with opt-in session + 3-trap cap. Still 11 MCP tools. No embeddings.
- [x] **Disposable DB.** Delete `memo.sqlite` and rebuild from the vault. The DB is never the source of truth.
- [x] **Default search filter.** Exclude `scratch`, `state`, `log`, `review` unless the caller sets `kinds`. Default search also excludes inactive records (`resolved`, `archived`, `superseded`) in every sort mode; pass `includeInactive` / `--include-inactive` or an explicit `status` to recall them.

---

## 4. MCP tools

One stdio MCP server. Tool descriptions are the interface; vault paths are not.

| Tool | Status | Job | Returns |
|------|--------|-----|---------|
| `bootstrap` | [x] | Bind cwd’s git remote; compile a session brief | Traps (medium+, path/keyword match, cap), open accepted decisions that match, live spec/plan slugs, drift flags, notices if truncated |
| `search` | [x] | Filtered retrieval | id, kind, score, snippet, status |
| `get` | [x] | Read one record by id or `kind+slug` | Full markdown + frontmatter |
| `upsert` | [x] | Write/update trap, decision, spec, plan, state, review, scratch | id, whether it superseded another; schema errors fail closed |
| `append` | [x] | Changelog / audit event | New event id; never rewrites prior events |
| `forget` | [x] | Supersede or archive | New status. Traps archive unless the caller passes an explicit purge confirmed by the user |
| `gc` | [x] | Apply TTL, compact shipped plans, rebuild FTS | Expired scratch/review purged; expired trap/decision/plan archived (`--purge` unlinks all) |
| `promote` | [x] | Copy one record into the product repo | Product-relative path. **Default deny** without `destination` inside the product root |
| `check_version` | [x] | Compare running package version to npm `latest` | `current`, `latest`, `updateAvailable`, `source` (soft-fail offline) |
| `install_skills` | [x] | Install packaged runtime skill(s) (default `ws-memo` + `ws-session-tracking`) into consumer `{skillsRoot}`, or `--global` / `global: true` into `$HOME/.agents/skills` (+ Antigravity if present) | Destination path(s); default-deny outside product root (local); `force` to overwrite; skill frontmatter version tracks `package.json` |

Do not add an eleventh tool without a [`PRODUCT.PRD`](PRODUCT.PRD) change.

### Bootstrap include / exclude

**Include:** matching traps (cap 10), accepted decisions that constrain the query/cwd paths, the single live spec+plan for a named slug, spec drift (linked path SHA ≠ `verifiedAtSha`).

**Exclude:** log dumps, shipped plan folders, telemetry, other projects (unless `crossProject: true` — Phase 3).

**Budget:** Default 8 KB UTF-8 (`~/.spec-memo/config.json` `bootstrap.maxBytes`, overridable per call via `maxBytes`). Over budget → drop lowest-rank hits, set `truncated: true`.

---

## 5. CLI

- [x] **Same module as MCP.** `memo <command>` maps 1:1 to tools: `bootstrap`, `search`, `get`, `upsert`, `append`, `forget`, `gc`, `promote`, `check_version` (`check-version`), `install_skills` (`install-skills`).
- [x] **Permission-gated installers.** `install-hooks` and `install-skills` share a TTY wizard for local/global scope, explicit hosts, conflict policy, plan preview, and confirmation; non-TTY writes require explicit flags.
- [x] **`memo doctor`.** Vault exists, FTS rebuilds, project binds, reports in-repo pollution under a given product root (does not delete). Pollution scan is ignore-aware (`.spec-memo-ignore`), `run.json` matches on filename boundary, `--fix` never deletes tracked files without `--include-tracked`, and legacy import is idempotent per record.
- [x] **`memo rank`.** CLI-only list of active traps by `occurrences` (optional `--layer`, `--backfill`). Not an MCP tool.
- [x] **Resolve lifecycle.** `memo resolve` marks a trap/decision/spec/plan resolved when its underlying issue is fixed (optional `--reason`, `--pr` proof, `--commit` into `verifiedAtSha`; no tombstone, file retained as history), and `memo reactivate` restores it to active while appending the cycle to `resolutionHistory`. The same transitions are `resolve`/`reactivate` actions on the existing `prompt` tool (no twelfth MCP tool). Resolved records leave the bootstrap brief and default search (`--include-inactive` recalls them), an above-threshold duplicate upsert reactivates the resolved trap instead of shadowing it, and `gc` never archives or purges resolved records — `gc --dry-run` reports them as retained history (`resolvedRetainedCount`, `details.resolvedRetainedIds`).
- [x] **`memo import <productRoot>`.** See § Import.
- [x] **`memo export-vault` / `memo import-vault`.** Backup and restore vault archives with optional AES-256-GCM encryption.
- [x] **Help and errors on stderr; machine-readable JSON on stdout** when `--json` is passed.

---

## 6. Policy and curator

- [x] **Schema gate.** Invalid kind/status/frontmatter → error, no write.
- [x] **TTL.** `scratch` 7 days; `review` 14 days after `relatedSlug` PR merged or 14 days from `updated` if unknown. Any record may set `expires_at` or `ttl` in frontmatter. `search` excludes expired by default (`--include-expired`, `--as-of`). `bootstrap` omits expired traps/decisions. `gc` archives expired trap/decision/plan or purges with `--purge`.
- [x] **Plan compact.** `status=shipped` plans reduce to a short result record; detail files become `scratch` then expire.
- [x] **Log compact.** Monthly roll-up files; events remain searchable via FTS.
- [x] **ADR promotion templates.** Format decisions into standard Nygard ADR or MADR Markdown on promotion. `format: skill` compiles ranked traps into one owner `SKILL.md`.
- [x] **Redaction.** `upsert` / `append` reject bodies that look like secrets (PEM headers, `api_key=` assignments, known env-file patterns). Caller must omit the secret; spec-memo does not store a redacted copy of the secret value.
- [x] **MCP I/O guard.** Vault text is untrusted data to host agents: inbound `upsert` / `prompt record` / `append` payloads matching the closed override-token table fail closed (`IO_GUARD`, capped message, no write); hostile `search` / `bootstrap` queries drop to unfiltered results with `ioGuard.queryDropped` / `io-guard: query dropped` notice; outbound bodies/snippets are fenced (`spec-memo-untrusted` markers, post-redaction) with `ioGuard` SHA-256 checksums; `frontmatter.ioChecksum` is recomputed on every write and verified on read (mismatch omits the body, hybrid apply skips-and-logs). `ws-memo` gains an Agent I/O section; 11 tools and `ALLOWED_SKILLS` unchanged.
- [x] **Project-local capture exclusions.** Optional consumer-owned `.spec-memo-ignore` (gitignore syntax) plus `config.json` `projects.<id>.ignorePaths`; built-in baseline ignores (`node_modules/`, `.env*`, keys, binaries). Enforced in `upsert` pathPatterns, prompt record redaction, bootstrap focus paths, and search `--path`. Diagnostic: `memo doctor --check-capture <path>` and Exclusion Boundary card.
- [x] **Refuse product-tree write.** If `cwd` or `productRoot` is a git work tree, API/CLI refuse to write record files *under that tree*. Vault writes stay under `$SPEC_MEMO_ROOT`.
- [x] **Trap dedup (Phase 3).** Same `pathPatterns` + similar DO NOT → bump `occurrences` on the surviving trap (explicit `supersedes` still creates a new file).

---

## 7. Import

- [x] Map `{specsDir}/*.spec.md` → `kind=spec`.
- [x] Map `{sharedDir}/memory/*.md` → `kind=trap` (preserve severity and pathPatterns when present).
- [x] Map compiled `MEMORY.md` as skipped (rebuild from entries).
- [x] Map active `{plansDir}/{slug}/` → `kind=plan` + `kind=state`; skip `telemetry/`, `.runtime/`, `*.jsonl`, `audit-*.log.md`.
- [x] Map agent changelog entries → `kind=log` (split by heading).
- [x] Do not import skill bodies (`SKILL.md`, scripts).
- [x] Idempotent: re-import updates by slug/id, does not duplicate.

---

## 8. Harness adapter (Phase 2 — workflow-skills)

Out of this repo’s Phase 1. Listed so agents do not invent it early.

- [x] Relocatable consumer hub data (`MEMORY`, `memory/*`, changelog) off `{sharedDir}`-fixed layout.
- [x] `read-memory` / `update-memory` call spec-memo MCP (or CLI) instead of `Read`/`Write` in the product tree.
- [x] Skill or git hook blocks new files under product `{plansDir}` / `{specsDir}` / hub memory once the project is bound.
- [x] **`ws-memo` runtime skill** (this repo, [`skills/ws-memo/SKILL.md`](skills/ws-memo/SKILL.md)): routes all 11 MCP tools plus CLI extras. Install into consumers via `memo install-skills` / MCP `install_skills`. Consumer enable/setup remains SDW `.sdw/config.json` `memory.backends.wsMemo` via `sdw-memory`.
- [x] **`ws-session-tracking` runtime skill** (this repo): session lifecycle, prompt ingestion, deliverable correlation, rule derivation, activity/timesheet reports.

---

## 9. Advanced Ecosystem & Connectivity (Phase 5)

- [x] **Interactive Canvas UI & Visual Graph.** Embedded HTTP visualizer (`memo canvas`) with SVG/Canvas force graph, dark theme, node filter, inspection drawer, and REST API.
- [x] **Multi-Machine Vault Sync.** Delta changeset export, two-way peer vault synchronization (`memo sync-vault`), and conflict-safe resolution.
- [x] **HTTP / SSE MCP Server Transport.** Standalone network daemon (`memo serve --sse`) supporting Server-Sent Events (SSE) for remote agents and IDE plugins.
- [x] **CLI Service Lifecycle & Shortcuts.** Subcommands `memo start [monitor|canvas|server|mcp]`, `memo restart`, and `memo stop [server|monitor|canvas]` with direct shortcuts `memo monitor`, `memo server`, `memo mcp`, and `memo canvas` (HTTP services background by default with status output and exit `0`, optional `--foreground`, idempotent port detection, safe graceful shutdown, and port release polling).

---

## 10. Recurrence learning & ops visibility (Phase 6)

- [x] **Trap recurrence ranking.** `memo rank` lists active traps by `occurrences`; optional `--layer`, `--backfill`; `memo promote --format skill` exports owner skill from ranked traps.
- [x] **MCP status monitor.** Companion HTTP page (default `:3124`) co-hosted with `memo serve --sse`: vault list, server health, vault-filtered live activity log (capture → ring buffer → SSE stream). Vaults tab uses modal forms plus per-project `POST /api/vaults/sync` (pull/push/both). Browser well-known probes (`/favicon.ico`, `/robots.txt`, `/json/version`, `/.well-known/appspecific/com.chrome.devtools.json`) answer silent `204` with no log or telemetry on both the status companion and the SSE listener; real unknown routes still log and emit `HTTP_404` telemetry. Status companion `GET /health` returns lightweight 200 JSON (parity with SSE). Repeated unauthorized WARNs are bounded per client (first + one rollup / 60s); product `failureRate` excludes expected faults such as `HTTP_401` while keeping them queryable.
- [x] **Status monitor vault backup UI.** Zero-friction export (.zip with `vault-backup.json`, optional AES-256-GCM) and restore (multipart .zip upload with confirmation and overwrite) from the `:3124` status page.
- [x] **Dedicated Backups tab.** Status monitor **Backups** page with full-vault confirm, complete kind archives (including prompts/sessions), inventory filters, details drawer, and row restore/delete/download.
- [x] **Per-project vault wiki.** On-demand `WIKI.md` at `projects/{projectId}/WIKI.md` (never product README), status **Wiki** tab with left topic menu + Index/section progressive disclosure, CLI `memo wiki` / `memo wiki --regenerate`. Index-first Topic catalog template. Optional AI polish from a fresh vault snapshot when `ai.enabled` (fail-open; same agent choke point as refine). Not an MCP tool.
- [x] **Vault project manager (alias + merge).** `config.json` `projectAliases` redirects duplicate `projectId`s to a canonical folder; status **Vaults** tab and `memo vault` CLI for list/create/alias/merge/update/delete. Optional `copyRecords` on merge. Not an MCP tool.
- [x] **Status monitor client tracking & request visibility.** Real-time tracking of active and recent vault clients (proxy vs direct-remote badges, client IP, client name, bound vault, active status, request count) with rich display of all HTTP endpoints and MCP commands in the live activity log (`GET /api/clients`, `GET /api/status`).
- [x] **Complete Vault Database Reset with Mandatory Pre-Wipe Backup.** Complete database reset and disk clean (`memo reset`, `POST /api/vaults/reset`) with automatic pre-wipe backup snapshots stored as `{YYYY-MM-DD-HH-mm-ss-backup}.zip` in `$SPEC_MEMO_ROOT/backups/`, unlinking records, compiled views, and SQLite databases while strictly preserving `config.json` and `backups/`.
- [x] **Full Backup Restoration Engine & Management.** Seamless restoration from ZIP archives and raw payloads (`memo restore`, `memo backups`, `GET /api/vaults/backups`, `POST /api/vaults/restore`) supporting one-click restoration from saved backups and `--latest` restore flag.
- [x] **Proxy Instance Status Monitor & 3-Mode Architecture Topology.** Stdio `memo serve` starts the `:3124` companion only with `--status` / `--status-port`. `memo serve --sse` co-hosts it by default. Remote proxy mode records on the in-process activity bus and visualizes topology (Local Vault, Intermediary Proxy, Final Remote Master Vault).

---

## 11. Deployment modes & portable MCP wiring (Phase 7)

- [x] **Local, Hybrid, and Remote Deployment Modes.** Configured via `mode` in `config.json` (`memo setup --mode local|hybrid|remote`).
- [x] **Uniform Stdio MCP Wiring.** All agent hosts (Cursor, VS Code, OpenCode, Antigravity, Claude Desktop) spawn `memo serve` locally. DeepSeek Harness 0.2+ wires via `memo setup --host dsh`, which emits/merges a YAML `insert` patch mounting the bundled `@deepseek-ai/dsh-mcp-client` into `$DSH_HOME/profiles/<profile>/cordis.patch.yml` (stdio with `cwd` project binding plus an explicit `env` layer so the bearer token survives the harness credential scrub, or `streamable-http` with a `!!js` auth header; verified via `dsh --dump-config`, skipped with a warning for Electron-managed profiles; idempotent; Windows shims spawned through the shell). Mode switching is managed entirely inside the vault.
- [x] **Configurable Daemon Ports via `config.json`.** Global configurable port assignments (`ports.sse`, `ports.status`, `ports.canvas`, with `mcp`/`ui` aliases) in `config.json` defaulting to `:3123` (SSE), `:3124` (Status monitor), and `:3125` (Canvas viewer), cleanly overridden by CLI arguments.
- [x] **Operational Status & Configuration Inspector (`memo status`).** Dedicated read-only CLI command (`memo status`, aliases: `memo info`, `memo state`, `memo setup --check`) performing live HTTP reachability probes (SSE `:3123`, Status companion `:3124`, Canvas visualizer `:3125`, remote `/health`), active project record breakdown, global vault SQLite FTS5 footprint, and backup snapshot inventory.
- [x] **Setup & Host Wiring Helper (`memo setup`).** Configures mode, remote URL, checks environment bearer tokens without persisting them to disk, and prints/writes editor MCP configs (`--host`, `--print-mcp`, `--write-mcp`).
- [x] **Agent lifecycle hooks installer (`memo install-hooks`).** Optional CLI to generate and install fail-open hooks for Antigravity, OpenCode, Cursor, Codex, and Claude Code; the generated OpenCode plugin ships a dual v1/v2 entrypoint (`{ id, setup }` per v2 schema plus a v1 `server()` object entrypoint) so it loads on OpenCode v2 and `>= 1.18.29`; shared scope/host/policy wizard, dry-run preview, explicit confirmation, scoped command paths, deep JSON merge, `.bak` backups, and `memo doctor` hook status (Skill-only mode remains fully supported without hooks).
- [x] **Daemon HTTP Sync Routes.** `/api/sync/pull`, `/api/sync/push`, and `/api/sync` on the SSE daemon origin with bearer token authentication.
- [x] **Hybrid Bidirectional Sync & Debounced Push.** Low-latency local cache with automatic remote delta pulls on `bootstrap` (fail open) and debounced push scheduling after mutating operations (`upsert`, `append`, `forget`, `gc`). Unreachable-daemon outcomes (`fetch failed`, timeouts, refused) log at `WARN` with structured `lastError` in hybrid-state; data-risk outcomes (journal restore failure, unrecovered autostash, torn index) keep `ERROR`.
- [x] **Batched vault-git + dual-mode hybrid dispatch.** `vaultGit.atomic` (default `false`) defers git commit/push to `memo sync`, `session_end`, and graceful serve shutdown; `atomic: true` restores per-mutation commit+push. Hybrid HTTP runs first, then vault-git, sequentially in one run when both are enabled (dual-mode), fail-open, with `error.logs` (`subsystem: vault-git`). Vault-git pull uses `git pull --rebase --autostash` so daemon re-dirtied trees no longer abort the pull; pull failures abort the rebase and pop leftover autostash instead of leaking it; transient view-rebuild failures skip-and-log per record/project with retry; sync-apply skips/logs per-record AC6 fully-ignored `pathPatterns` offenders (`skipped` + `conflictDetails`, direct capture stays strict).
- [x] **Remote Stdio Proxy Server.** In `remote` mode, `memo serve` transparently proxies all 11 MCP tools to the remote daemon over SSE with bearer authentication. Fails closed with structured `REMOTE_UNREACHABLE` errors.
- [x] **Remote Mode CLI Restrictions.** Extras (`canvas`, `sync-vault`, `export-vault`, `import-vault`, `hook`) refuse with exit code 1. `doctor`, `setup`, and `check-version` run locally. `rank` proxies to the daemon.
- [x] **Operational Telemetry & Rolling Usage Logging.** Configurable switch `enableTelemetry` in `config.json` (default `true`); append-only structured JSONL streaming under `$SPEC_MEMO_ROOT/telemetry/`; rolling daily part rotation (`telemetry-YYYY-MM-DD.part-N.jsonl`) by file size limit (`maxFileSizeMb`); `memo status` reports the latest rolling part file (not `usage.jsonl`); bounded CLI/status/doctor summaries split expected CLI/auth failures from product faults (`failureRate` = productFaults / events so probe `HTTP_401`s do not inflate the product rate); non-blocking fail-safe queue with zero-crash error isolation and secret redaction.
- [x] **Doctor ignore + gitignore classification.** `.spec-memo-ignore` still suppresses residue; gitignored `.agents/plans/` files are classified and do not fail `memo doctor`. Live vault-git porcelain is reported beside persisted `.sync/vault-git-state.json`.
- [x] **Prompt, session, activity & rule derivation.** Vault kinds `prompt`/`session`; 11th MCP tool `prompt` (record/list/get/search/session lifecycle/activity/derive/export); FTS search; status monitor Prompts explorer; CLI `memo prompt|session|activity`; IDE rule promote allowlist; packaged `ws-session-tracking`. `session_end` is idempotent when no session record exists (`skipped: no-session`, not `PROMPT_TOOL_FAILED`); omitting `sessionId` infers only when exactly one active session exists.
- [x] **Upsert array frontmatter hardening.** `pathPatterns`/`tags`/`linkedPaths` reject plain objects with structured `Invalid record frontmatter` before recurrence matching (no raw `TypeError` / `.slice is not a function`); string scalars coerce to one-element arrays.
- [x] **Cross-agent session handoff batons.** Owner/branch-isolated tactical batons written on `session_end` (`handoff` payload / `--handoff-steps`), delivered once via `bootstrap` or `session_start`, optional `--shared` team batons, `memo session handoff` CLI, status monitor Active Handoffs panel, and `cancel_handoff` action.
- [x] **Vault Sync Conflict Reconciliation & Automated Resilience.** Semantic auto-merging (`hits`, `occurrences`, `tags`) for identical bodies; transactional copy-on-write rollback journals; strategy dispatch (`smart-merge`, `local-wins`, `remote-wins`, `sidecar`); single deterministic `${slug}.conflict.md` cap; dedicated `memo reconcile` command with automated sidecar cleanup (`--clean-sidecars`, `--prefer local|remote`); strict dual-sync status accuracy (`report.ok` false on partial failure); and background auto-sync worker (`autoSyncIntervalMinutes`).
- [x] **Graceful shutdown for orphaned serve processes (`memo shutdown`).** `memo shutdown` (alias `stop`) discovers running `memo serve` stdio/SSE instances by command line, sends SIGTERM so each server's own handlers flush (vault-git + hybrid, fail-open), waits `--timeout-ms` (else `SPEC_MEMO_SYNC_TIMEOUT_MS`, else 8000 ms), then force-terminates survivors with PID-reuse revalidation. `--vaultRoot` scoping, `--dry-run` preview, `--include-canvas` opt-in (canvas excluded by default), `--force`, `--json` report, redacted `--auth-token` in output. Never kills self, PID 0/1, unreadable entries, or non-serve processes.
- [x] **Vault AI assistance (optional, off by default).** Pluggable `VaultAiAgent` (`isAvailable`/`refineForSearch`/`rankCandidates`) with `NoopVaultAiAgent` default and `CursorSdkVaultAiAgent` (`@cursor/sdk` `Agent.prompt` one-shot, cloud no-repo runtime, key via `CURSOR_API_KEY` env, never in config). Background refine-on-write for `trap`/`decision`/`spec`/`plan` writes retrieval aids only (`aiSearchTerms`/`aiSummary`/`aiRefineHash`, body untouched, FTS rebuilt under lock); post-FTS top-K rerank on `search`/`bootstrap` with fail-open `explain.aiRank`; `get` never calls the agent. `memo doctor --json` and `/api/status` expose read-only `ai` (`enabled`, `provider`, `available`, `queueDepth`, `lastError`); activity emits `ai.refine.*`/`ai.rank.*`. Still 11 MCP tools; Cursor not required.
- [x] **AI Ops journal & connectivity test.** Durable redacted analysis log under vault `ai-ops/` (`operation` refine/rank/test) with status-monitor **AI Ops** tab, `GET /api/ai-ops` list/detail filters, and a **Test AI** button that probes the configured provider/model via `POST /api/ai-ops/test` and force-logs the `test`/hello settlement even when AI is disabled.
- [x] **Vault stability audit (0067).** Read-only doctor/diagnosis (no scaffolding of missing vaults or malformed configs); FTS identity-set compare with named missing/unexpected ids; dual-sync per-channel ok/code/phase/duration/dirty-transition/cursor-impact truth; sequential dual dispatch wording everywhere; backup-gated vault merge (`--confirm`, fresh `--backup-id`, `--manifest-reviewed`, quarantine refusal) with hybrid cursor/dirty migration on rename/merge; bounded telemetry summaries (failure rate, per-project health, six observable counters) in doctor/status; generic spec-lifecycle drift scan.

---

## 12. Explicitly not features (v1)

| Idea | Why not |
|------|---------|
| MCP tool for sync | Sync is daemon HTTP transport route, not an MCP tool |
| Extra MCP tool for “list files in vault” | Leaks layout; use `search` |
| Auto-rewrite specs when code changes | Drift is a flag, not an author |
| Auto-`promote` into README | Default deny |
| Bundling the vault in the product clone | Violates UC1 |

---

## 13. Shipped in this repository today

| Capability | Status |
|------------|--------|
| Product requirements and phase map | `[x]` [`PRODUCT.PRD`](PRODUCT.PRD) |
| This inventory | `[x]` |
| Implementation plan | `[x]` [`PLAN.md`](PLAN.md) |
| Agent contract | `[x]` [`AGENTS.md`](AGENTS.md) |
| Human README | `[x]` [`README.md`](README.md) |
| Runtime (Phases 1–7 complete) | `[x]` |
| Living feature wiki & published site (`docs/wiki/`, `ws-wiki` generator, CI drift gate) | `[x]` |
| SDW development harness (18 `sdw-*` skills, `.sdw/config.json`, `.sdw/specs/` registry) | `[x]` |
| Product skills canonical source under `skills/ws-memo`, `skills/ws-session-tracking` (redistributed via npm + `memo install-skills`) | `[x]` |



