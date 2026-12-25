---
name: sdw-spec
description: Specification lifecycle, authoring, synchronization, and formatting manager integrated with sdw-run.
invocation_names:
  - sdw-spec
  - sdw-spec init
  - sdw-spec list
  - sdw-spec new
  - sdw-spec import
  - sdw-spec sync
  - sdw-spec validate
  - sdw-spec archive
---
# sdw-spec

> When this skill is loaded, output "sdw-spec loaded."
> Version: read `version` from `package.json` and render it as `v<version>`; never hardcode the version in this skill.

Specification lifecycle, authoring, synchronization, and formatting manager integrated directly with the orchestrator.

> **Rules:** apply [`sdw-rules`](../sdw-rules/SKILL.md); authoring, validating, registering, or archiving a spec never authorizes implementation.

## Subcommands

- `init`: Bootstraps `{specsDir}/index.specs.md` with standard tables and status definitions.
- `list`: Displays registered specifications with statuses and validation health.
- `new <text> [--type bugfix|feature|task]`: Synthesizes a canonical specification with autoincremented numerical prefix; defaults to `feature`; header status `draft`.
- `issue create [--input <structured.json>] [--body-file <body.md>] [--provider <github|ado>] [--root <dir>] [--json]`: Creates a remote SCM issue only (GitHub or Azure DevOps) through the shared two-layer authoring path; the body is rendered and validated as a canonical spec (full title H1, human prose, `## Implementation Plan`), and no local specification, registry row, or tree change is written.
- `import [--candidate <path>] [--invariants-touched <hint>]... [--known-consumers <hint>]...`: Imports remote tracker items from GitHub issues or Azure DevOps work items using unified SCM contract, scaffolding an `## Invariants & Edge Cases` section; optional retro `invariantsTouched` and `knownConsumers` hints from the retro candidate JSON at `--candidate`, the repeated hint flags, or the fetched item are lifted verbatim into that section on import. Untouched scaffold prompts are flagged by authoring validation (`invariants-scaffold`) until replaced with filled facts or `n/a because <reason>`. Import refuses with a non-zero exit when `.sdw/state/*.state.json` records a completed or unmerged delivery for the same tracker item, naming the state file and advising restore/converge instead of re-import; failed or abandoned states without delivery evidence do not block.
- `sync`: Reconciles `index.specs.md` against on-disk specification files and orchestrator run state files.
- `validate <specPath>`: Enforces validation against YAML frontmatter, section hierarchy, and EARS syntax rules.
- `status <slug> <status>`: Changes the spec header status through the defined transitions.
- `grill <spec>` (alias `refine`; `-grill`/`-refine` accepted): Emits a read-only grilling session brief (spec path, header status, authoring validation, frontier checklist) for a `draft` or `awaiting-approval` spec and writes nothing; the host agent then runs the round-based grilling interview from that brief.
- `archive <slug>`: Transitions completed specifications to `archived` in `index.specs.md`.

## SCM Issue Authoring and Routing

`issue create` creates a remote SCM issue only, reusing the shared canonical spec body format (full title H1, human prose, `## Implementation Plan`) through `createRemoteIssue`; malformed bodies are refused before any provider call and nothing local is written. While an sdw-run or sdw-batch is active, spec/issue authoring defaults to this SCM issue path when the provider is configured and authenticated; when SCM is unavailable (unconfigured/disabled, unsupported, CLI-missing, or unauthenticated), the router falls back to a local sdw-spec specification with a one-line notice naming the reason and starts no interactive login. With no active run or batch, routing is unchanged. Contract details: [`references/scm_contract.md`](references/scm_contract.md).

## Imported Item Frontmatter

`import` persists the tracker item in the specification frontmatter. `id` holds the provider item id as a string (`null` when the specification is not tracker-backed); `source` holds the provider (`github` or `azure-devops`, or `local`). Downstream, [`sdw-ship-pr`](../sdw-ship-pr/SKILL.md) reads those keys through `--spec <slug>` and appends the provider closing keyword (`Closes #<id>` for GitHub, `Fixes AB#<id>` for Azure DevOps). `local`, `null`, and any other `source` value emit no keyword. Contract details live in the [`sdw-ship-pr`](../sdw-ship-pr/SKILL.md) protocol, `skills/sdw-ship-pr/references/ship_protocol.md` § 3.

## Prefix Allocation

`new` and `import` allocate the next 5-digit prefix with exclusive file creation: when the target path already exists, allocation advances to the next sequential prefix and retries without overwriting any existing file, and a failed write removes the partial reservation so no dangling specification file remains. Concurrent or back-to-back invocations therefore produce distinct files with unique sequential prefixes. A refused delivery-state import writes no specification file, registry row, or prefix.

## Spec Status

The header `status:` is the authoring state. The registry `Status` column remains the lifecycle state (`pending`, `completed`, `archived`); `sync` never rewrites the header.

| Status | Meaning |
|---|---|
| `draft` | Needs refinement or grilling. |
| `awaiting-approval` | Grilled and coherent; waiting for the maintainer's sign-off. |
| `ready-to-implement` | Approved; implementation may be ordered explicitly. |
| `implemented` | Delivered and verified. |
| `abandoned` | Dropped but kept for the record. |

Order: `draft` -> `awaiting-approval` -> `ready-to-implement` -> `implemented`. `abandoned` is reachable from any state and can be revived to `draft`. `sdw-spec status` refuses undefined transitions; `--force` overrides. Only the maintainer moves a spec to `ready-to-implement`, and even that status does not authorize implementation; the explicit order remains separate.

## Steps

1. **Bootstrap or Inspect Specification Index**
   Ensure `{specsDir}/index.specs.md` exists and is synchronized.
   - Run: `node skills/sdw-spec/scripts/sdw_spec.cjs init` (or `sync`)
   - Done when: `index.specs.md` exists and lists all current specifications with accurate lifecycle statuses.

2. **Author or Import New Specification**
   Create a new specification with an autoincremented 5-digit prefix (`NNNNN`) from free-text or remote SCM issue. Apply `sdw-rules` for scope enclosure; never infer unprompted features without a user-gate.
   - Run: `node skills/sdw-spec/scripts/sdw_spec.cjs new "<requirements>" [--type bugfix|feature|task]` or `node skills/sdw-spec/scripts/sdw_spec.cjs import --provider <github|azure-devops> --id <id>`
   - Then dispatch refine authoring: the executing host agent dispatches a fresh authoring subagent using the model/effort configured for the `refine` role in `llmConfig` (or authors directly when the host already runs that model), pointed at [`references/spec_standard.md`](references/spec_standard.md), the prepared file, and the fetched source; the author writes the title-led human prose and the `## Implementation Plan` agent area (ordered steps with completion gates, exact files and symbols, EARS ACs in checklist order, invariants, negative scenarios, validation commands) inventing no scope, replacing the Acceptance sketch, and validation failures loop back to the author.
   - Before finalizing, consult memory through `sdw-memory`: run `node skills/sdw-memory/scripts/sdw_memory.cjs query "<spec slug, title keywords, touched paths>" --backend auto` so the constitution current-state and related history for the area surface to the author; a `constitution:consult-skipped` report never blocks authoring.
   - Done when: refine authoring completed AND `validate_spec.cjs --mode=authoring` passes AND the registry records `PASS` only then; until then the canonical `.sdw/specs/NNNNN-{slug}.md` file exists with `status: draft`, a `pending` registry row at `FAIL`, and the verbatim Acceptance sketch.

2a. **Rewrite a Pre-Change Specification on Explicit User Order**
   When the user requests `rewrite the spec using the dual-layer spec format`, dispatch a fresh authoring subagent using the `refine` role pointed at the entire existing specification and [`references/spec_standard.md`](references/spec_standard.md). Require the author to read every section of the whole document and rewrite it in the canonical format (full title as the first H1, human prose directly below it, `## Implementation Plan` for the agent area) while preserving intent, decisions, and acceptance criteria. The host writes the rewritten document through its normal file tools and runs `sdw-spec sync`; the validator is the pass/fail gate, and validation failures loop back to the author until `PASS`.

3. **Grill for Cohesion (optional)**
   Interview the maintainer until the frontier is empty: ask in rounds, never ahead of settled prerequisites, and stop when nothing is left unstated. One feature per spec; if the draft spans multiple domains, areas, or groups of modifications, propose a split by feature before asking behaviour questions. Present each question with the recommended option first, auto-selected by default, using the harness question mechanism (`askQuestion`/`ask_question`) when available and numbered chat options otherwise, without harness-specific scripts. Record settled answers in the canonical specification sections and run authoring validation (`validate_spec.cjs --mode=authoring`) after each settled round, before the next round begins. When the frontier is empty and authoring validation passes on a draft spec, transition to `awaiting-approval` through `sdw-spec status`; when an open question remains or validation fails, leave the spec in `draft` with settled answers saved. Grilling never moves a spec to `ready-to-implement` and never implements code. Full protocol: [`references/grilling.md`](references/grilling.md).
   - Run first: `node skills/sdw-spec/scripts/sdw_spec.cjs grill <spec>` (alias `refine`; a read-only brief for a `draft` or `awaiting-approval` spec), then run the round-based interview it frames.
   - Run when the frontier is empty and validation passes: `node skills/sdw-spec/scripts/sdw_spec.cjs status <slug> awaiting-approval`
   - Done when: every assumption is confirmed or explicitly parked, every DoR row names a verification method, the focus check passed or the split was approved, authoring validation passes, and the spec is left in `draft` with settled answers saved whenever an open question remains or validation fails.

4. **Validate Specification Syntax & Quality Gates**
   Verify YAML frontmatter, status value, required section hierarchy, EARS acceptance criteria conformance, and closure tables.
   - Run: `node skills/sdw-spec/scripts/sdw_spec.cjs validate <specPath> --mode=authoring`
   - Done when: Validation script exits with code `0` and outputs `PASS`.

5. **Synchronize & Reconcile Lifecycle States**
   Reconcile orchestrator run states and delivery evidence with the specification registry.
   - Run: `node skills/sdw-spec/scripts/sdw_spec.cjs sync`
   - Done when: Completed runs are marked `completed`, active runs are marked `pending`, and validation health is updated.

6. **Archive Completed Specification**
   Retire delivered specifications from active execution.
   - Run: `node skills/sdw-spec/scripts/sdw_spec.cjs archive <slug>`
   - Done when: Specification status is updated to `archived` in `index.specs.md`.

## References

- Specification standard, frontmatter, status, EARS syntax: [`references/spec_standard.md`](references/spec_standard.md)
- Round-based grilling and focus/split protocol: [`references/grilling.md`](references/grilling.md)
- Unified SCM provider contract: [`references/scm_contract.md`](references/scm_contract.md)
