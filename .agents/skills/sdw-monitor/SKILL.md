---
name: sdw-monitor
description: Read-only monitor for active sdw-run and sdw-batch sessions, git state, sandboxes, and heuristic host processes.
invocation_names:
  - sdw-monitor
  - sdw-monitor --once
  - sdw-monitor --watch
  - sdw-monitor --until
---
# sdw-monitor

> When this skill is loaded, output "sdw-monitor loaded."
> Version: read `version` from `package.json` and render it as `v<version>`; never hardcode the version in this skill.

Strictly read-only observer for active and recent `sdw-run` runs, `sdw-batch` manifests, git state, sandbox entries, and heuristic host processes. Never writes, locks, modifies, or deletes files on disk.

> **Rules:** apply [`sdw-rules`](../sdw-rules/SKILL.md) before running. Never mutate run state, kill processes, or clean sandboxes.

## Subcommands & Modes

- `--once` (default): Capture one snapshot and exit `0`.
- `--watch [--interval <seconds>]`: Poll continuously (default `10` seconds) using an in-memory `mtimeMs`/`size` cache.
- `--until <event> [--interval <seconds>] [--timeout-ms <ms>]`: Poll until the named lifecycle event is emitted, then exit `0` (non-zero on timeout or invalid event).

Output formats: compact table (default), `--json` (pure snapshot JSON), or `--ndjson` (newline-delimited lifecycle transition events).

## Steps

1. **Select Mode and Format**
   Choose `--once`, `--watch`, or `--until <event>`, plus optional `--json`, `--ndjson`, `--interval`, `--timeout-ms`, `--root`, `--state-dir`, or `--sandbox-dir`.
   - Done when: flags are validated (`--interval` positive number; `--until` one of the 8 lifecycle events).

2. **Collect Read-Only Snapshot**
   Run the monitor script against the target project root without creating or modifying files.
   - Run: `node skills/sdw-monitor/scripts/sdw_monitor.cjs --once [--json] [--root <path>]`
   - Done when: snapshot reports runs, batches, git state, sandboxes, `heuristic: true` process hints, and any legacy/corrupt state warnings.

3. **Stream or Wait for Lifecycle Events**
   For live monitoring or blocking waits, emit structured transition events (`run_started`, `step_changed`, `task_completed`, `run_paused`, `run_failed`, `run_finished`, `batch_advanced`, `batch_finished`).
   - Run: `node skills/sdw-monitor/scripts/sdw_monitor.cjs --watch --ndjson [--interval 10]`
   - Done when: events carry UTC ISO `timestamp` values and `--until` exits `0` on match or non-zero on timeout.

## References

- CLI flags, snapshot schema, lifecycle events, and read-only contract: [`references/monitor_contract.md`](references/monitor_contract.md)
- Read-only collector and CLI: [`scripts/sdw_monitor.cjs`](scripts/sdw_monitor.cjs)
