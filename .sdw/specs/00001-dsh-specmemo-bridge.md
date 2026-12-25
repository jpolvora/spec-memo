---
id: null
slug: 00001-dsh-specmemo-bridge
title: "DSH spec-memo memory bridge plugin"
source: local
status: implemented
specDate: 2026-10-30
---
# DSH spec-memo memory bridge plugin

**Goal.** DSH sessions leave a trace in the spec-memo vault, and vault memory is bound to DSH session identity, through an out-of-tree DSH plugin named `dsh-plugin-specmemo` that subscribes to DSH session and tool events and translates them into `memo` CLI invocations through `ctx.subprocess`. The plugin ships as one Cordis row installed with the DSH plugin manager and carries no GUI surface in v1.

**Why.** DeepSeek Harness (DSH) stores every session as an event-sourced log and exposes host extension points through Cordis plugins.
spec-memo stores agent working memory in a local vault and exposes it through the `memo` CLI and MCP tools.
Today the two systems are unaware of each other: DSH sessions leave no trace in the vault, and vault memory carries no binding to DSH session identity.
The bridge stays thin, ordered, and observable: DSH events in, `memo` commands out.
The plugin is a transducer, not a second memory store, so it owns no durable state beyond counters.
Fail-open is deliberate: vault latency and vault errors stay off the agent turn, and the session transcript remains recoverable from the vault after the fact.
A declarative patch keeps the bundle additive and reversible.

**User-visible change.** After installing the plugin row in a DSH profile, each DSH session automatically bootstraps vault memory for its working directory, records user messages and (when enabled) tool results in the vault, debounces syncs on flush, and ends with `session_end` plus `sync` on disposal, all with per-event toggles and a read-only status tool.
Agent turns stay independent of vault availability.

**Scope.** The event-to-command mapping (session created, user message, tool result, session flush, session disposed); a bounded, serialized, fail-open command runner with per-invocation timeouts; a Schemastery configuration schema with per-event toggles; install and uninstall through the standard plugin bundle patch; a read-only status tool plus diagnostics.
Boundaries: the vault stays the single source of truth for memory, and DSH stays the single source of truth for sessions.
The plugin's only vault interface is the public `memo` commands; vault files stay untouched by the plugin.
All side effects run out of process, so agent turns stay off the critical path of vault work.

**Out of scope.**

| Feature | Reason |
|---|---|
| GUI panel or settings page | Host-only bridge in v1; configuration is file-based |
| Injecting the bootstrap brief into the model context | One-way persistence in v1; context injection requires prompt-assembly work |
| MCP or SSE transport | The `memo` CLI already covers local, hybrid, and remote deployments |
| Modifying a shipped DSH package | The bundle is additive and removable by design |
| Vault schema or record lifecycle changes | Owned by spec-memo, not by the bridge |
| Other harness integrations | Existing `memo install-hooks` hosts already cover them |
| Sync conflict resolution | `memo sync` and `memo reconcile` own that behaviour |

**Human-owned decisions.** Transport (`memo` CLI through `ctx.subprocess`), session identity (`dsh-<sessionId>` prefix, sanitized), default enablement (enabled once the plugin row is installed), tool auditing (disabled by default), bootstrap usage (read-only in v1), timeout budget (2000 ms per invocation), deliverables capture (prompt text captured at session end), and vault root (`SPEC_MEMO_ROOT` or the memo default) are the human-owned decisions carried by this specification, recorded with rationale below.

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|---|---|---|---|
| Transport | `memo` CLI through `ctx.subprocess` | Works in every deployment mode without MCP client wiring | No |
| Session identity | `dsh-<sessionId>` prefix, sanitized | Avoids collisions and keeps record slugs filesystem-safe on Windows | No |
| Default enablement | Enabled once the plugin row is installed | Installing the plugin is the opt-in signal | No |
| Tool auditing | Disabled by default | Tool results are noisy; users opt in per profile | No |
| Bootstrap usage | Read-only in v1 | Keeps the first release one-way and deterministic | No |
| Timeout budget | 2000 ms per invocation | Matches existing hook budgets and keeps turns snappy | No |
| Deliverables capture | Prompt text captured at session end | DSH exposes no stable deliverable list to a host plugin in v1 | No |
| Vault root | `SPEC_MEMO_ROOT` or the memo default | Reuses the CLI resolution instead of inventing a second one | No |

## Implementation Plan

Delivered as the out-of-tree Cordis bundle in `integrations/dsh-plugin-specmemo/` (single host row, additive patch): session/tool event subscription translated to public `memo` CLI invocations (`bootstrap`, `prompt session_start/record/session_end`, debounced `sync`, optional `append`) through a bounded, serialized, fail-open runner with per-invocation timeouts and kill-on-timeout. Per-event Schemastery toggles gate each invocation; a missing `memo` executable disables the bridge with a diagnostic. A read-only status tool reports queue depth, counters, and last error; harness logs omit prompt bodies and secret-shaped values. Uninstall removes only the plugin row and leaves vault contents unchanged.

### Steps

1. Ship the plugin bundle `dsh-plugin-specmemo` with `cordis.patch.yml` and `dsh.bundle.patch` under `integrations/dsh-plugin-specmemo/`. Done when: installing into a scratch DSH profile shows exactly one added Cordis row.
2. Wire listeners for session created, disposed, flush, session events, and tool results to the event-to-command mapping below. Done when: a fake Cordis context probe emitting each event observes the expected `memo` argv sequence.
3. Implement the command runner as a `ctx.subprocess.spawn` wrapper with timeout and kill, one FIFO queue per DSH session. Done when: a unit test against a stalled child process proves timeout, kill, and continued queue progress.
4. Define the Schemastery configuration schema with the defaults and per-event toggles below. Done when: invalid config is rejected and defaults resolve.
5. Redact prompt bodies and secret-shaped values from every harness log entry. Done when: a log-capture test with a token-shaped body shows no secret value in captured logs.
6. Prove the bridge against a temporary `SPEC_MEMO_ROOT` plus a stub `memo` binary. Done when: the integration test asserts argv, env, and invocation order.
7. Document install, configuration, the event map, and uninstall. Done when: the README review and a fresh-profile walkthrough pass.

### Files and symbols

Event mapping:

| DSH signal | Plugin action | Semantics |
|---|---|---|
| `session/created` | `memo bootstrap --cwd <cwd>`, then `memo prompt session_start --session-id dsh-<id>` | Once per live session |
| `user/message` (session event) | `memo prompt record --session-id dsh-<id> --body <text>` | Each accepted user message |
| `tool/result` (session event) | `memo append --event <tool-name> ...` | Only when `events.toolAudit` is true |
| `session/flush` | Debounced `memo sync` | Trailing edge after `debounceMs` |
| `session/disposed` | `memo prompt session_end --session-id dsh-<id>`, then `memo sync` | Once per session |

Configuration (Schemastery, persisted in the plugin row config):

```json
{
  "enabled": true,
  "memoCommand": ["memo"],
  "vaultRoot": null,
  "timeoutMs": 2000,
  "debounceMs": 1500,
  "queueLimit": 64,
  "events": {
    "bootstrap": true,
    "promptRecord": true,
    "toolAudit": false,
    "syncOnFlush": true,
    "sessionEnd": true
  }
}
```

- Session identity: memory records use `dsh-<dshSessionId>` as `--session-id`, sanitized to `[A-Za-z0-9_-]` and capped at 64 characters; `--cwd` comes from `session.header.cwd` so memo resolves the project identity from the git remote.
- Executable discovery order: `memoCommand` config, `SPEC_MEMO_MEMO` env, `memo` on `PATH`, then `node <productRoot>/dist/cli.js` when `productRoot` is configured. `vaultRoot` is the `SPEC_MEMO_ROOT` data directory and is never probed for code. Windows `.cmd` shims are handled by the subprocess layer.
- Injection: `static inject = ['subprocess', 'sessions']`; optional services are read through `ctx.get(name)`.
- Concurrency: one FIFO queue per DSH session; overflow drops the oldest entry and increments `queue_overflow`.
- Retries: none in v1; `session_start`, `session_end`, and `prompt record` are safe to re-run because memo soft-skips duplicate session transitions.
- The bootstrap result is stored as plugin state for diagnostics only; it is not injected into the model context in v1.
- Package layout: `package.json` with `dsh.bundle.patch`, `cordis.patch.yml`, `packages/bridge/src`, committed `lib/`, and node:test suites.

### Acceptance Criteria

- AC1: The plugin shall ship as an out-of-tree Cordis bundle that inserts exactly one host row into the DSH profile.
- AC2: When a DSH session is created, the plugin shall invoke `memo bootstrap` for the session working directory before invoking `memo prompt session_start`.
- AC3: When a `user/message` event is appended to a session, the plugin shall invoke `memo prompt record` with the message text.
- AC4: When a DSH session is disposed, the plugin shall invoke `memo prompt session_end` followed by `memo sync`.
- AC5: When the `session/flush` event fires, the plugin shall invoke a debounced `memo sync`.
- AC6: The plugin shall bound every memo invocation with a configurable timeout.
- AC7: If a memo invocation times out, then the plugin shall terminate the child process.
- AC8: If a memo invocation fails, then the plugin shall record a diagnostic without failing the agent turn.
- AC9: The plugin shall serialize memo invocations per session in session-event order.
- AC10: Where an event toggle is disabled, the plugin shall skip that event's memo invocation.
- AC11: If the memo executable is missing, then the plugin shall disable the bridge with a diagnostic.
- AC12: The plugin shall expose a read-only status tool reporting queue depth, counters, and the last error.
- AC13: The plugin shall omit prompt bodies and secret-shaped values from harness log entries.
- AC14: When the plugin is uninstalled, the plugin shall leave the vault contents unchanged.
- AC15: Where tool auditing is enabled, the plugin shall append each tool result to the vault with `memo append`.

## Invariants & Edge Cases

- Producers and consumers: DSH is the only producer of session events and the vault (through public `memo` commands) is the only consumer of memory writes; the plugin never reads or writes vault files directly and owns no durable state beyond counters.
- Ordering keys: invocations serialize per session in session-event order through one FIFO queue per DSH session (`--session-id dsh-<sanitizedId>`, capped at 64 characters); queue overflow drops the oldest entry and increments `queue_overflow`.
- Legacy data: uninstall removes only the plugin row and leaves every vault record unchanged; install is additive and reversible through the declarative bundle patch.
- Multi-attempt sequences: no retries in v1; `session_start`, `session_end`, and `prompt record` are safe to re-run because memo soft-skips duplicate session transitions, and a duplicate `session/created` yields exactly one `session_start`.
- Failure isolation: every invocation is bounded by the configured timeout with kill-on-timeout, failures increment counters and log diagnostics without failing the agent turn, and a missing `memo` executable disables the bridge with a single diagnostic.

### Negative scenarios

- Missing `memo` executable: the bridge disables itself, logs one diagnostic, and the agent turn completes unchanged.
- Non-zero exit from `memo prompt record`: the failure counter increments and no exception escapes the listener.
- Stalled child process: the timeout fires, the child is killed, and the next queued invocation still runs.
- Disabled event toggle: no subprocess is spawned for that event.
- Duplicate `session/created`: exactly one `session_start` invocation is made.
- Uninstall: the profile loses the plugin row and the vault keeps every record.

### Telemetry & Observable Signals

- Per-session counters: `bootstrap`, `session_start`, `prompt_record`, `tool_audit`, `sync`, `session_end`, `failures`, `timeouts`, `queue_overflow`.
- Structured lines prefixed `[specmemo-bridge]` with command name, session id, duration, and exit code.
- Status tool payload: `{ enabled, queueDepth, counters, lastError, lastInvocationAt }`.
- Vault-side evidence: `memo prompt list --session-id dsh-<id>` lists the ingested turns after a DSH session.

### Validation commands

```bash
node .agents/skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring .sdw/specs/00001-dsh-specmemo-bridge.md
node --test integrations/dsh-plugin-specmemo/test/*.test.js
```

## Memory Reconciliation

- Consulted: n/a because this specification records an already-delivered bridge and proposes no new implementation in this revision.
- Fixed by this spec: n/a because no trap, gap, pattern, or error entry is created or closed by this format revision.
- Not fixed: n/a because no deferred memory item is carried by this specification.
