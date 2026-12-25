---
name: sdw-yolo
description: Opt-in workflow-skip fast path that shows a plan, discloses skipped SDW steps, and waits for explicit confirmation before executing.
invocation_names:
  - sdw-yolo
---
# sdw-yolo

> When this skill is loaded, output "sdw-yolo loaded."
> Version: read `version` from `package.json` and render it as `v<version>`; never hardcode the version in this skill.

Opt-in fast path for small, ad-hoc requests when a developer intentionally chooses to skip the full `sdw-spec -> sdw-run -> sdw-ship-pr` pipeline.

> **Rules:** apply [`sdw-rules`](../sdw-rules/SKILL.md) before proceeding. Zero file edits, commits, pushes, or workflow dispatches are permitted until the developer explicitly confirms the proposed plan. Never discard unowned working-tree edits or expose secrets.

## Steps

1. **Draft the Confirmation Prompt (Read-Only)**
   Render the request summary, bulleted execution steps, optional recommendations, skipped SDW workflow list, responsibility notice, and confirmation question without writing any files on disk.
   - Run: `node skills/sdw-yolo/scripts/sdw_yolo.cjs plan "<prompt>" [--step "<text>"]... [--recommend "<text>"]...`
   - Done when: Exit code is `0` and stdout contains the complete confirmation prompt.

2. **Wait for Explicit Confirmation**
   Show the rendered confirmation prompt and stop. Perform zero file edits, commits, pushes, or workflow dispatches while unconfirmed.
   - Done when: The developer replies with an explicit affirmative (for example `yes`, `go`, or `confirmed`). Decline, silence, questions, or ambiguous replies execute nothing.

3. **Execute Only the Approved Plan**
   Apply only the confirmed steps directly, keeping unowned working-tree edits intact and never printing or committing secrets.
   - Done when: The approved plan is complete and the developer is informed of what changed.

## References

- Confirmation template, skipped-workflow list, and confirmation rules: [`references/yolo_protocol.md`](references/yolo_protocol.md)
- Read-only plan CLI: [`scripts/sdw_yolo.cjs`](scripts/sdw_yolo.cjs)
