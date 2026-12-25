# sdw-yolo Protocol

Opt-in fast path for small, ad-hoc changes when a developer explicitly chooses to skip the SDW pipeline.

## Confirmation Prompt Contract

Always present these sections in order before taking action:

1. **One-line request summary** with any leading `/sdw-yolo`, `@sdw-yolo`, or `sdw-yolo` invocation prefix stripped.
2. **Bulleted plan steps** supplied via repeatable `--step` flags (preserving CLI order).
3. **Optional recommendations** supplied via repeatable `--recommend` flags (non-enforced, preserving CLI order).
4. **Skipped SDW workflow list** in canonical order:
   - `sdw-spec`: specification authoring and validation
   - `sdw-run`: 8-step orchestrator pipeline, DAG decomposition, and conformance scoring
   - `sdw-code-review`: automated working-tree review loop
   - `sdw-ship-pr`: pre-PR gates, publishing, and PR convergence
5. **Responsibility notice** stating that the developer assumes responsibility for testing, review, commits, security checks, and shipping.
6. **Explicit confirmation question** asking whether to proceed and execute the plan.

## Pre-Confirmation Gate

- Perform zero file edits, commits, pushes, or workflow dispatches before explicit confirmation.
- Only an explicit affirmative (`yes`, `go`, `confirmed`, `proceed`) authorizes execution of the presented plan.
- Decline, silence, follow-up questions, or ambiguous replies execute nothing.

## Non-Destructive Safety Floor

Even after confirmation, `sdw-yolo` never authorizes:

- Discarding, resetting, or cleaning unowned working-tree edits.
- Printing, leaking, or committing secrets or credentials.
- Bypassing host or OS access controls.

## CLI Anchor

```bash
node skills/sdw-yolo/scripts/sdw_yolo.cjs plan "<prompt>" [--step "<text>"]... [--recommend "<text>"]... [--json]
```

With `--json`, stdout emits valid JSON containing `skill`, `requestSummary`, `steps`, `recommendations`, `skippedSteps`, `confirmationPrompt`, `confirmed: false`, and `writesPerformed: false`.

The script performs zero disk writes and exits `1` on missing, empty, whitespace-only, or prefix-only prompts, unknown flags, or flags missing their values.
