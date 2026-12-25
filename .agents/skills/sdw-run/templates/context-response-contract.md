# Host Context Self-Report Contract

The workflow asks the host agent for one structured context self-report at a
checkpoint before advancing. Answer with exactly one JSON object containing
only these four fields:

| Field | Type | Rule |
|---|---|---|
| `contextPercent` | number 0-100 or `null` | Current host session context-window usage. Use `null` when the host cannot measure it. |
| `compactionAvailable` | boolean | Whether the host can compact its own session through a native mechanism. |
| `nativeCompactionCommand` | non-empty string or `null` | The host-native invocation that requests compaction, supplied by the host itself. Product skills never hardcode or rewrite this value. Use `null` when no native mechanism exists. |
| `recommendation` | `"proceed"`, `"compact_then_proceed"`, or `"unknown"` | Host recommendation for this checkpoint. |

Example shape:

```json
{
  "contextPercent": 62,
  "compactionAvailable": true,
  "nativeCompactionCommand": "<host-native invocation>",
  "recommendation": "compact_then_proceed"
}
```

Pass the object (inline JSON or a JSON file path) through
`--context-answer <value>` on the advancing `sdw-run` command, or as the
programmatic `contextAnswer` option for `sdw-batch`.

## Validation and fail-open rule

- Missing answers, malformed JSON, wrong types, out-of-range percentages,
  empty commands, unknown fields, invalid recommendations, and contradictory
  combinations are recorded and the workflow proceeds. They never block,
  pause, or change an exit code, score, or delivery gate.
- Contradictory combinations include `compact_then_proceed` without an
  available capability or command, an available capability without a command,
  a command with `compactionAvailable: false`, and `compact_then_proceed` with
  `contextPercent: null`.
- Above the configured threshold with available native compaction, the host
  may answer `compact_then_proceed` with its own command. The CLI records the
  check and requests that host command; the host compacts its session, then
  resumes the workflow from on-disk run state through the existing resume
  contract.
- At most one compaction is requested per threshold crossing per step; a
  post-compaction re-check proceeds until usage drops to or below the
  threshold or the step changes.
