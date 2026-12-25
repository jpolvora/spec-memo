# Changelog

### [2026-12-25] Agent: opencode
- **Prompt**: Release v0.39.0 — bump and make sure consumers can install/update; includes the trap-resolution lifecycle (issue #100, spec 00100, PR #103)
- **Done**: Shipped the resolve/reactivate lifecycle (new `resolved` status, inactive search filtering with `--include-inactive`, prompt actions, duplicate-recurrence reactivation, GC retention) with README/FEATURES/ws-* skill updates; adapted AGENTS.md to the SDW autoload workflow; fixed consumer GitHub installs (committed `dist/`, renamed the `build` script to `compile` so pacote skips its preparatory install, dropped `prepare`) and verified fresh install + skills/binary update from the installed binary
- **Result**: `npm test` 1016/1016 PASS; `npm run compile` and `check:site` PASS; PR #103 merged to `develop`; consumer install verified end-to-end (GitHub `#develop` prefix install, `memo resolve --help`, `install-skills` routing at v0.39.0)

### [2026-12-25 10:56] Agent: opencode
- **Prompt**: Update gh repo CI/CD PR actions to opencode-v2 with beam-contributor; check spec-driven-workflow repo to copy updated ideas
- **Done**: Aligned agentic-code-review workflow with upstream SDW: SDW_CODE_REVIEW_* variables (opencode-v2, opencode-go/beam-contributor, max; legacy AGENTIC_* fallback), credentials-skip step, PR-context numeric/non-empty hardening, max-rounds/ref/SHA256 runner pinning, quota fast-fail detection, score-min 5, vendored sdw-* and .sdw runtime excludes, Node 22; set SDW repo variables and removed superseded AGENTIC_* variables
- **Result**: Workflow YAML validates; PR #101 review reruns on push

### [2026-12-25 10:51] Agent: opencode
- **Prompt**: Execute the SDW migration plan: replace the retired ws-* dev harness with SDW and relocate ws-memo/ws-session-tracking to skills/
- **Done**: Installed current 18 sdw-* skills consumer-local, synced and adapted .sdw/config.json for spec-memo, repaired spec 00001 to canonical format, authored spec 00002, seeded root CHANGELOG.md from retired .ws history, moved product skills to skills/ with installer/packaging source-path updates and patch bump to 0.38.2
- **Result**: npm test 955/955 PASS; npm run build and check:site PASS; sdw-config/sdw-doctor PASS (consumer-local, 18/18); npm pack lists skills/ws-* only

Append-only delivery history. New entries are added below this heading by `sdw-changelog`.

## Migrated history (.ws/CHANGELOG.md, pre-SDW)

### [2026-10-11] Agent: deepseek-v4.1-flash (DSH desktop)
- **Prompt**: Install spec-memo into the DSH harness, then fix the three install-time defects found and ship v0.38.1
- **Done**: Installed the us-94 `--host dsh` entry into `$DSH_HOME/profiles/desktop/cordis.patch.yml` (sole registration on the machine; byte-preserving merge, additions only) and confirmed live tool registration plus correct project binding (`github.com-jpolvora-spec-memo`, 105 traps). Dogfooding exposed three defects, all fixed in `src/setup.ts`: **D1** `verifyDshPatch` spawned `dsh` shell-less, but Windows resolves that name to `dsh.cmd` which `CreateProcess` cannot execute, so verification always reported a false `DSH_CLI_NOT_FOUND` — the Windows path now runs the shim through the shell with quoted args and maps cmd.exe's "not recognized" to the same named error; **D2** `dsh --profile desktop --dump-config` refuses with `profile "desktop" is managed exclusively by the Electron application`, so the verify gate could never pass for the GUI's own profile — now returns a skip outcome surfaced as a warning naming the written path; **D3** DSH scrubs credential-shaped child env vars, so a hybrid `memo serve` lost its bearer token and remote sync degraded to HTTP 401 — stdio entries now emit an `env` layer with `!!js process.env.SPEC_MEMO_AUTH_TOKEN` / `SPEC_MEMO_SSE_TOKEN`. README DSH section and YAML examples updated; FEATURES/PLAN/PRODUCT.PRD/index.PRD logged; three vault traps recorded
- **Result**: `npm run build` PASS; `node --test dist/setup-dsh.test.js` 27/27 (3 new regression tests: D1 shim mapping, D2 skip-with-warning, D3 env layer); `npm test` 955/955; live re-install exits 0 with the managed-profile warning and the env layer, preserving every unrelated byte; remote daemon auth confirmed (authenticated `/health` 200 vs unauthenticated 401). Shipped v0.38.1 on `develop` (`02ed747`) → PR #96

### [2026-10-07] Agent: opencode-go (glm-5.3-flash)
- **Prompt**: Import issue #91 (ws-spec-from-provider) and implement it keeping both v1 and v2 OpenCode plugin compatibility
- **Done**: Rewrote `generateOpenCodePlugin` to emit the documented dual-entrypoint default export `{ id: 'spec-memo', setup, server }` — v2 `setup(ctx)` resolves `ctx.location.directory`, starts bootstrap + session_start, registers `ctx.session.hook('prompt')` for per-turn recording, and returns a cleanup that disposes the registration before session_end + sync + unlink; v1 `server(input)` returns `chat.message` + `dispose` hooks; removed legacy `{ name, onInit, onPrompt, onExit }` shape; session id file now resolves against the project directory instead of process cwd; fail-open/timeout behavior preserved; `hooks-install.test.ts` asserts the dual shape and no legacy tokens; updated spec `0072-us-91` (17 EARS ACs, dual entrypoint confirmed y), registered `step-00-us-91.spec.md`, tracked index.PRD row 72, FEATURES.md OpenCode wording aligned
- **Result**: `npm run build` PASS; `node --test dist/hooks-install.test.js` 28/28; `npm test` 914/914 (CI baseline unblocked by restoring the packaged skill trees removed by c25c525); artifact load verified live (ESM, no `@opencode/plugin` import, cleanup unlinks session file). Implementation on `develop` uncommitted - not yet shipped/PR'd

### [2026-09-25] Agent: Cursor Grok 4.7
- **Prompt**: Fix vault-stability spec status according to current code
- **Done**: Spec 0067 body and Next-specs row 65 now say shipped at v0.37.5, matching frontmatter, the 2026-09-24 Done log, and the implemented doctor/sync/telemetry/lifecycle code
- **Result**: Status alignment only; no product-code change

### [2026-09-23 21:41] Agent: opencode (space-bunny-free)
- **Prompt**: Improve spec 0067 using the full vault stability plan
- **Done**: Expanded 0067 to 29 ACs across all six phases and verification gates, marked delivery partial/in progress, aligned its index records, accepted `0027` VFS removal, and resolved error-log retention as 8 MiB rotation with eight retained backups
- **Result**: `validate_spec.cjs --mode=authoring` PASS (29 ACs); `tsc --noEmit` PASS; `npm run check:site` PASS; no product-code changes

### [2026-09-23 21:32] Agent: opencode (deepseek-v4.1-flash)
- **Prompt**: /ws-spec-sync (ws-spec-index); track specs not tracked; remove 0027 will not implement; commit
- **Done**: Tracked the two untracked specs (`us-36` #37 v0.17.1; `vault-dedup-merge-and-local-config` #52 v0.28.0) into Feature map + Next specs with Done-log rows; enriched v0.37.3/v0.37.4 Done-log PR refs; archived `virtual-file-system-over-mcp` (0027) as wont-implement and deleted its spec + wiki page, fixing the dead link in wiki `import.md` and regenerating the site (29 → 28 pages)
- **Result**: `npm test` 887 pass; `npm run check:site` pass (v0.37.4); 0 untracked specs

### [2026-09-23 20:37] Agent: opencode (deepseek-v4.1-flash)
- **Prompt**: check spec-memo status (cannot start spec-memo status monitor); check startup error memo start monitor; commit, push, /ws-ship-pr
- **Done**: Diagnosed false `START_TIMEOUT` on `memo start monitor` — background readiness probe used a 150ms timeout while authenticated `/api/status` takes ~180-400ms, so every probe aborted and the child was SIGKILLed; raised probe timeout to 1500ms via exported `BACKGROUND_DAEMON_PROBE_TIMEOUT_MS`, added slow-response regression test; bumped v0.37.4
- **Result**: `memo start monitor` exits 0, status shows `● RUNNING`; `npm test` 887 pass; `npm run check:site` pass (v0.37.4)

### [2026-09-22 13:40] Agent: Cursor Grok 4.6
- **Prompt**: Convert vault stability Cursor plan to spec; track + sync index.PRD; commit
- **Done**: Wrote `.agents/specs/0067-vault-stability-audit.spec.md` (20 ACs, authoring PASS); tracked row 65; synced `[x] done` with existing v0.37.3 Done-log evidence (PR #81)
- **Result**: Spec of record on disk; index Feature map + Next-specs done; vault spec upserted

### [2026-09-22 12:50] Agent: Cursor Grok 4.6
- **Prompt**: Implement Vault Stability and Spec-Write Remediation Plan (doctor/status truth, sync reliability, multi-vault audit, observability, spec/release coherence)
- **Done**: Gitignored `.agents/plans` classified without failing doctor; live vs persisted vault-git; FTS markdown/id consistency; dual-sync per-channel telemetry + sequential docs; hybrid cursor only on full ack; error-log rotation; telemetry rolling-file summaries; `memo vault list --audit`; shipped spec metadata closed; 0027 VFS left deferred
- **Result**: `npm test` 886 pass after site stamp; `npm run check:site` pass (v0.37.3); `memo doctor --json` healthy with 70 classified gitignored plans

### [2026-09-16 09:00] Agent: Antigravity
- **Prompt**: check $HOME/.spec-memo recent error logs for possible bugs/issues not fixed. clear old logs / entries already fixed. bump, commit.
- **Done**: Healed corrupted local records during sync changeset apply; fixed hybrid push acknowledgment for tombstone deletions; preprocessed stringified JSON arguments in MCP tools; routed prompt session queries without sessionId to listSessions; bumped v0.37.1.
- **Result**: `npm test` 878 pass (65 suites); clean dual-sync.

### [2026-09-15 08:43] Agent: Cursor Auto
- **Prompt**: `/ws-spec-to-pr-lite` 0062 wiki-ai-refine full auto ship
- **Done**: AI snapshot polish + index/topic Wiki UI; review fixes (provenance, catalog links, single-observe ops); v0.37.0; PR #77 merged
- **Result**: `npm test` 875 pass; merge `93c92ce`

### [2026-09-14 22:36] Agent: Cursor GPT-5.6 Luna
- **Prompt**: Make `memo start`, `restart`, and `stop` return to the terminal instead of holding it.
- **Done**: HTTP lifecycle services now start/restart in the background with readiness status and clean exits; added external-process coverage, discovery hardening, and operator documentation.
- **Result**: `npm test` passes 868 tests.

### [2026-09-13 20:45] Agent: Cursor Grok 4.6
- **Prompt**: `/ws-fable-method` implement 0061 Error Logs select/delete/New Issue
- **Done**: Checkboxes + Delete modal + New Issue textarea; `POST /api/error-logs/delete`; tests and README/ws-memo
- **Result**: `node --test dist/error-logger.test.js dist/status.test.js` 98 pass. Full `npm test` 828 pass; 1 unrelated `EADDRINUSE :3123` in server.test

### [2026-09-13 20:30] Agent: Cursor Grok 4.6
- **Prompt**: `/ws-spec-write` Error Logs checkboxes, Delete confirm, New Issue textarea
- **Done**: Wrote `.agents/specs/0061-status-error-logs-actions.spec.md` (29 ACs); no `{plansDir}` register
- **Result**: Authoring validate PASS. Awaiting index.PRD track gate.

### [2026-09-13 20:18] Agent: Cursor Grok 4.6
- **Prompt**: `/ws-spec-from-provider` fetch all GH issues into a single spec
- **Done**: Listed open issues #66 #67 #68; wrote `.agents/specs/0060-open-github-issues-batch.spec.md` (19 ACs); registered `{plansDir}` step-00
- **Result**: Authoring validate PASS. No per-id `us-66` specs. Not tracked on index.PRD yet.

### [2026-09-13 20:05] Agent: Cursor Grok 4.6
- **Prompt**: `/ws-goal-fix-pr` on PR 65
- **Done**: IO_GUARD inbound scan on `createHandoff`; fence `handoffMarkdown` into bootstrap envelope checksum; tests
- **Result**: `npm test` 820 pass; awaiting thread resolve + CI re-run

### [2026-09-13 15:50] Agent: Cursor Grok 4.6
- **Prompt**: Inspect Memorix; spec-to-PR retrieval lens + memo resume; full auto ship
- **Done**: Shared `src/retrieval-lens.ts`; search intent boost + bootstrap task lens; `budgetReport.omittedIds`; CLI `memo resume` / MCP `continuation` (11 tools); tests + tracking; v0.29.0
- **Result**: `npm test` 726 pass; G2-code `4041223`; ship commit + PR to master

### [2026-09-12 14:14] Agent: opencode
- **Prompt**: Publish the living feature wiki on the docs website (port the `ws-wiki` site generator, homepage link/section/dedicated skill page, CI drift gate); commit, push, ship PR
- **Done**: `scripts/build-wiki-site.js` ported from workflow-skills and adapted; `docs/wiki/**` generated from `.agents/specs/wiki/**`; `docs/sitemap.xml` rewritten; homepage Wiki nav + section + `docs/assets/css/wiki.css`; `documentation/ws-wiki.md` page; wiki regeneration + `check:site` wired into `scripts/build-site.js` and gated in CI; version 0.28.4; site test message contract preserved
- **Result**: `npm run build` clean; `npm test` 689 pass / 0 fail; `npm run build:site` + `check:site` PASS; wiki validate 29 pages PASS

### [2026-09-12 13:45] Agent: Cursor
- **Prompt**: `/ws-spec-to-pr-lite 0053-memo-shutdown full auto` — stopped pre-Step 0 (spec already shipped); user chose verify-shipped-state-on-master
- **Done**: Checked out `master` at merge `2acf002` (v0.28.3): `npm run build` clean, shutdown+cli 56/56 pass, full `npm test` 688/688 pass; smoke-verified `shutdown` in help, `--dry-run --json` shape (exit 0), `stop` alias (exit 0), unknown-flag rejection (exit 1), README section. Noted `index.PRD` `[x]` sync lives on `develop` (`cfa60f9`, user-committed) and rides the next release. Restored `develop`, tree clean.
- **Result**: Shipped state on `master` fully verified green; no code changes; lite pipeline correctly not run (reinvention guard)

### [2026-09-12 13:35] Agent: Cursor
- **Prompt**: PR #58 merged — sync tracked specs/plans state into `index.PRD` (`/ws-spec-manager /ws-spec-index`)
- **Done**: `index.PRD` rows 50–51 (`memo-shutdown`, `us-55`) `[~]` → `[x]` done + Done log append (PR #58, merge `2acf002`, npm test 688 pass); `FEATURES.md` fixed stale dual-sync "in parallel" claim → sequential + added `memo shutdown` capability line. `PLAN.md`/`PRODUCT.PRD` Done logs already complete (verified).
- **Result**: E1 satisfied (MERGED 2026-09-12T17:29:43Z); all tracking docs consistent with shipped v0.28.3; no code changes, no tests needed

### [2026-09-10 21:30] Agent: Cursor
- **Prompt**: `/ws-spec-to-pr @.agents/specs/0051-us-55.spec.md full auto no-ship` — fix `memo sync --all` partial failure (vault-git pull dies on dirty tree; hybrid AC6 throw aborts whole changeset)
- **Done**: `src/vault.ts` pull now `git pull --rebase --autostash origin <branch>` (AC1); `src/sync.ts` `applyChangeset` wraps all 4 `upsertRecord` sites with AC6 skip-and-log (`skipped` + `conflictDetails` `metadata_divergence/skipped`, direct capture stays strict) via new `isCaptureIgnoreSkip` (AC3/AC4); regression tests for dirty-tree pull and AC6-offender changesets (AC5); tracking docs updated (FEATURES/PLAN/PRODUCT.PRD/index.PRD Done logs). No version bump, no commit, no PR per no-ship.
- **Result**: `npm run build` clean; `npm test` 659 pass / 0 fail (48 suites); diff bounded to `src/vault.ts`, `src/sync.ts`, tests, docs

### [2026-09-06 15:50] Agent: Cursor Grok 4.6
- **Prompt**: Implement spec 0049 status Vaults tab modal forms and per-project sync; bump, commit, PR
- **Done**: Replaced Vaults tab prompt/confirm with modal forms; added POST /api/vaults/sync (pull/push/both via syncDual/hybrid/vault-git); preserved /api/ paths on activity events; tests and tracking
- **Result**: Version 0.27.1; npm test 615 pass / 0 fail


### [2026-09-06 11:20] Agent: Cursor
- **Prompt**: Implement spec 0048 interactive install-hooks and install-skills safety gates
- **Done**: Added shared TTY wizard, explicit local/global host and conflict-policy gates, Codex hook support, scoped global hook paths, conflict-aware installers, MCP confirmation validation, tests, documentation, and tracking updates.
- **Result**: `npm test` 609 pass / 0 fail; `npm run build` passes.

### [2026-09-06 08:46] Agent: Cursor Grok 4.6
- **Prompt**: Align root AGENTS.md with local ws-shared/autoload.md
- **Done**: Always-applied table matches autoload (megabrain, memo, session-tracking, spec-memo; dropped patterns + always-on task-lifecycle); spec router uses ws-spec-write / ws-spec-provider-local / ws-spec-update / ws-spec-multi / organizer / from-provider; kept product ws-ship-pr row
- **Result**: AGENTS.md membership SoT points at autoload.md; not committed

### [2026-09-04 14:55] Agent: Cursor Grok 4.6
- **Prompt**: bump, commit, push; ws-ship-pr (PR #39 review threads)
- **Done**: Sanitize `memo wiki` stdout; GET `/api/wiki` `renderedHtml` via `renderPromptMarkdownHtml` + `wrapWikiH2Html`; CRLF heading parse
- **Result**: Review threads on CLI sanitize and Wiki HTML helper

### [2026-09-04 14:51] Agent: Cursor Grok 4.6
- **Prompt**: bump, commit, push; ws-ship-pr (project wiki)
- **Done**: Version 0.18.0 → 0.19.0; per-project vault `WIKI.md`, status Wiki tab, `memo wiki` CLI
- **Result**: Ship `develop` → `master`

### [2026-09-01 15:00] Agent: Cursor Grok 4.6
- **Prompt**: /ws-spec-to-pr vault-git-hybrid-sync.spec.md TDD through PR
- **Done**: `vaultGit.atomic` (default false); dual `memo sync`; session_end/shutdown flush; async git I/O; fail-open `vault-git` error logs; 20 new tests
- **Result**: npm test 406 pass / 0 fail

### [2026-08-31 22:55] Agent: Cursor Composer
- **Prompt**: /ws-fable-method implement status-backup-page.spec.md
- **Done**: Dedicated Backups tab; persist/list/inspect/download/delete APIs; full-backup confirm; enriched listBackups; prompt/session round-trip; docs + tracking
- **Result**: npm test 380 pass; AC44 coverage in backup/status suites

### [2026-08-31 19:22] Agent: Cursor Grok 4.6
- **Prompt**: /ws-ship-pr
- **Done**: Bump 0.14.1 → 0.14.2; ship stdio status companion opt-in and local probe auth
- **Result**: See PR after create-pr

### [2026-08-31 18:53] Agent: Cursor Grok 4.6
- **Prompt**: Check SSE status UI errors, plan, and fix; restart local spec-memo SSE server UI
- **Done**: Stdio `memo serve` no longer binds :3124 unless `--status`/`--status-port`; `memo status` sends Bearer on local probes; killed PID on :3124; started `memo serve --sse`
- **Result**: :3123 `/health` and :3124 companion RUNNING (HTTP 200 with token). Login UI at http://127.0.0.1:3124/. Trap `stdio-serve-status-port-conflict`. Targeted cli+status-cmd 36 pass.

### [2026-08-31 18:38] Agent: Cursor Grok 4.6
- **Prompt**: Verify and fix missing `prompt-history-and-query` row 31 in PRODUCT.PRD Next specs (subsequent rows off by one)
- **Done**: Inserted row 31 `prompt-history-and-query`; renumbered `vault-reset-and-proxy-monitor` to 32; rows 33–34 unchanged
- **Result**: PRODUCT.PRD Next specs 0–34 now match `.agents/specs/index.PRD` row numbers and slugs

### [2026-08-31 18:45] Agent: Cursor Grok 4.6
- **Prompt**: PR #31 review: CLI still scaffolded vault before status; invalid config types missed CONFIG_ERROR
- **Done**: Status/info/state/setup --check run before `ensureVaultStructure`; skip CLI telemetry on those commands; validate mode/ports types in `readVaultConfig`; CLI AC10 + invalid-type tests
- **Result**: Targeted status/cli/vault 44 pass. Learning: memo status CLI path must not call ensureVaultStructure

### [2026-08-31 18:40] Agent: Cursor Grok 4.6
- **Prompt**: Fix PR #30 review issues (closed without comments addressed), ship a new PR, converge threads
- **Done**: `readVaultConfig` read-only loader for `memo status`; remote `/health` requires 2xx; `StatusResult.code=CONFIG_ERROR`; AC10 non-mutation tests; PRODUCT.PRD Done log row-index cleanup; bump 0.14.1
- **Result**: Targeted status/vault tests 22 pass. Full suite pending ship gate.

### [2026-08-28 22:50] Agent: Cursor Grok 4.6
- **Prompt**: Fix empty vaults/projects list on status monitor after 0.9.0/0.10.0
- **Done**: `loadVaults` treats GET `/api/vaults` JSON array as the list (`Array.isArray(data) ? data : (data.vaults || [])`); HTML regression test
- **Result**: `node --test dist/status.test.js` 27 pass. Learning: Do not parse `{ vaults }` when the handler returns a raw array



### [2026-08-28 20:20] Agent: Cursor Grok 4.6
- **Prompt**: /ws-goal-fix-pr PR 21 round 2 (cookie vs stale token; preserve query on promote)
- **Done**: `isAuthorized` accepts any matching candidate; token cookie promote keeps other query params
- **Result**: `npm test` 316 pass. Learning: Do not let a wrong header/query mask a valid status cookie


### [2026-08-28 20:12] Agent: Cursor Grok 4.6
- **Prompt**: /ws-goal-fix-pr PR 21 login next open-redirect
- **Done**: `safeStatusNextPath` rejects `//host`; login + 401 bounce use same rule; tests for protocol-relative next
- **Result**: `npm test` 316 pass. Learning: Status login `next` must reject protocol-relative URLs


### [2026-08-28 19:55] Agent: Cursor Composer
- **Prompt**: Status UI :3001 login page (token only, password-manager friendly)
- **Done**: `/login` + cookie session (`spec_memo_status_token`); unauthenticated `/` redirects; `apiFetch` sends credentials and bounces on 401; tests for redirect/login/cookie
- **Result**: status.test 26/26 pass


### [2026-08-28 19:45] Agent: Cursor Composer
- **Prompt**: Fix #20 status monitor UI SyntaxError (broken /\n+/g in template)
- **Done**: Escaped template regex in `src/status.ts` so browser receives `/\n+/g`; added generateStatusHtml regression assert
- **Result**: status tests 25/25 pass (inline script parse + negative fixture). Learning: N/A (template-literal escape pitfall already diagnosed in issue)

### [2026-08-28 19:20] Agent: Cursor Composer
- **Prompt**: /ws-fable-method fix GitHub #17 ws-memo reverse-handoff + MCP template align
- **Done**: Narrowed ws-memo description; dropped `spec-memo` invocation; added Consumer handoff + Session Router rows; labeled `memo setup` host/deployment; MCP-TEMPLATE primary npx `spec-memo` with git fallback; linked workflow-skills#253
- **Result**: Issue #17 ACs verified locally. Learning: N/A (standard documentation/skill contract fix)

### [2026-08-26 17:16] Agent: Cursor Grok 4.6
- **Prompt**: /ws-goal-fix-pr fix 6 session dry-run hybrid-sync findings (not a GitHub PR)
- **Done**: Daemon `/api/sync/push` and `/api/sync` honor `dryRun`; mutating tools resolve cwd `projectId` before `scheduleHybridPush`; debounce single-flights with one trailing push; `writeHybridState` uses `withVaultLockSync`; added AC21/AC18/AC25 tests
- **Result**: `npm test` exit 0 (219 pass / 0 fail). No PR resolve/push (session-local). Learning: Hybrid sync must honor dryRun, cwd projectId, vault lock, and single-flight debounce


### [2026-08-26 15:25] Agent: Cursor Grok 4.6
- **Prompt**: Fix memo/search SEARCH_FAILED bindings paths from Cursor client to MCP SSE server
- **Done**: Load better-sqlite3 via package-relative nativeBinding (`src/sqlite.ts`); ignore foreign/nonexistent client cwd in identity; tests for binding path, chdir, SSE search with foreign cwd
- **Result**: `npm test` exit 0 (205 pass / 0 fail). Redeploy/restart the SSE daemon on the lab host so search stops returning SEARCH_FAILED.

### [2026-08-26 14:45] Agent: Cursor Grok 4.6
- **Prompt**: Make npx spec-memo docs/references point to GitHub instead of the npm default server
- **Done**: Added package.json homepage/repository/bugs; switched docs, README, MCP-TEMPLATE, and ws-memo skill npx/install snippets to `github:jpolvora/spec-memo`; added prepare build so git npx compiles dist
- **Result**: `npm test` exit 0. `npm docs`/`npx` now resolve to GitHub rather than registry.npmjs.org

### [2026-08-26 12:35] Agent: Cursor Composer
- **Prompt**: Update ws-memo skill for 10-tool surface; update README/AGENTS; bump version; ship next version
- **Done**: Bumped package/MCP/vault/skill to 0.3.1; aligned ws-memo Rules + SURFACE (rank universe, empty skill promote guard); README/FEATURES/AGENTS + tracking Done logs
- **Result**: Preparing verify + ship-pr develop → master

### [2026-08-26 12:35] Agent: Cursor Composer
- **Prompt**: Update ws-memo skill for 10-tool surface; update README/AGENTS; bump version; ship next version
- **Done**: Bumped package/MCP/vault/skill to 0.3.1; aligned ws-memo Rules + SURFACE (rank universe, empty skill promote guard); README/FEATURES/AGENTS + tracking Done logs
- **Result**: Preparing verify + ship-pr develop → master

### [2026-08-26 11:35] Agent: Cursor Composer
- **Prompt**: Implement mcp-version-and-skill-install.spec.md (check_version + install_skills MCP tools + docs)
- **Done**: Added tools/CLI/modules/tests; amended PRODUCT/FEATURES/AGENTS/README/ws-memo to 10-tool surface; package.json files includes skill tree
- **Result**: `npm test` exit 0 (196 pass / 0 fail)

### [2026-08-26 11:20] Agent: Cursor Composer
- **Prompt**: Update README.md (humans) and AGENTS.md (agents) with run/serve/diagnose/status-monitor/autoboot service workflows; commit, push, `/ws-ship-pr`
- **Done**: Expanded README ops section (ports, stdio vs SSE, status UI curls, systemd + Windows Task Scheduler); AGENTS agent workflow table for serve/diagnose/status/autoboot; committed on `develop`
- **Result**: Docs-only ship. Learning: N/A (no new project trap)

### [2026-08-26 00:50] Agent: Cursor Grok 4.6
- **Prompt**: Create ws-memo skill covering full spec-memo MCP/CLI; open workflow-skills issue to improve ws-spec-memo handoff
- **Done**: Added `.agents/skills/ws-memo/` (SKILL.md + SURFACE/RECORDS/MCP-TEMPLATE + evals); pointers in AGENTS.md, FEATURES.md, README.md; opened jpolvora/workflow-skills#243
- **Result**: Runtime skill lives in spec-memo; consumer setup stays in workflow-skills ws-spec-memo

### [2026-08-26 00:41] Agent: Cursor Grok 4.6
- **Prompt**: Increment version, update docs/specs, commit develop, ship PR to master, wait CI/code-review and fix
- **Done**: Bumped package/MCP/vault version to 0.2.0; tracking docs; removed hardcoded auth token from vault-push script
- **Result**: `npm test` exit 0 (178 pass / 0 fail). Preparing PR develop → master

### [2026-08-26 00:00] Agent: Cursor Grok 4.6
- **Prompt**: Implement trap-recurrence ranking (layer/module, occurrence counter, memo rank, promote format:skill)
- **Done**: Schema + upsert bump-in-place, search.sort=occurrences, CLI `memo rank --backfill`, promote `format:skill`, TRAPS.md headings; 15 new tests
- **Result**: `npm test` exit 0 (154 pass / 0 fail). Tracked as Phase 6 done in index.PRD / PRODUCT.PRD / FEATURES.md / PLAN.md

### [2026-08-25 23:40] Agent: Cursor Grok 4.6
- **Prompt**: `/ws-write-spec` trap recurrence ranking (2-level categories, occurrence counter, list, export to owner skill) plus simplify the idea
- **Done**: Wrote `.agents/specs/trap-recurrence.spec.md` (25 ACs) and `trap-recurrence.context.md`; tracked row 24 on `index.PRD` as Phase 6
- **Result**: validate_spec.cjs --mode=authoring PASS. Spec of record only; no `{plansDir}` artifacts.

### [2026-08-25 08:10] Agent: Antigravity
- **Prompt**: Align project plans, update index.PRD, and create all corresponding *.spec.md files with derived implementation statuses
- **Done**: Created all missing canonical specifications across all phases (dogfood-remap, vault-and-identity, record-schema-and-indexes, relocatable-hub, memory-adapter-mcp, write-block-hook, trap-dedup, spec-drift, vault-git, cross-project-search, cli-doctor, viewer); synchronized index.PRD, PRODUCT.PRD, and FEATURES.md; verified schema validation across all 18 specs.
- **Result**: All 18 specifications pass validation (`validate_spec.cjs`). All 66 unit tests pass (`npm test`). Ready for tracking and execution.

### [2026-08-22 22:15] Agent: Cursor Grok 4.6
- **Prompt**: `/ws-spec-index` then promote Inbox embeddings item with a stub spec
- **Done**: Promoted embeddings-search to Phase 3 in index.PRD and PRODUCT.PRD; wrote format-valid stub `.agents/specs/embeddings-search.spec.md`
- **Result**: validate_spec.cjs --mode=authoring PASS (4 ACs). Inbox item removed. No `{plansDir}` artifacts.
