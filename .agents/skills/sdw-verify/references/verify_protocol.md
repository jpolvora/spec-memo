# sdw-verify Verification Protocol

This protocol drives the manual, ad-hoc `sdw-verify` skill. It is intentionally
LLM-driven and context-heavy: the agent reasons over the specification, the
current branch, the code, tests, and commands, while keeping a human in control
of the adversarial plan and every follow-up artifact. It introduces no
mandatory deterministic probe scripts, rigid report schema, CLI exit-code
contract, or network credential dependency.

## 1. Inputs and failure handling

The user invokes `sdw-verify` with a specification input (a path to a
specification file, typically under `.sdw/specs/`).

- Without a readable specification input, fail with a clear error message and
  execute no probes.
- If the specification is missing, unreadable, or has no usable acceptance
  criteria, stop before inspecting or probing, report the clear error message,
  and execute no probes.
- Do not substitute a guessed specification or infer one silently.

## 2. Read-only inspection

Inspect the current branch read-only. Read the specification, code, tests, and
commands without modifying the specification, branch, registry, or git history.
The inspected branch, specification, registry, and git history must remain
read-only and unchanged for the whole run.

Map every acceptance criterion, invariant, edge case, and out-of-scope boundary
to the implementation and working behavior:

- For each acceptance criterion, decide whether it is implemented and whether
  it actually works, not merely whether code exists.
- Check invariants, negative and edge cases, and out-of-scope boundaries named
  by the specification.
- Ground every finding in concrete evidence: cite the code, tests, or commands
  and their output that support it.
- Distinguish an absent implementation from an implemented behavior that fails
  when exercised.
- Preserve acceptance-criterion order in notes and report items for
  traceability.

## 3. Fresh adversarial plan

Generate a fresh dynamic adversarial plan for each run from the specification and observed implementation. Do not reuse a previous run's plan.

The plan must name:

- hypotheses about where the implementation may diverge from the specification;
- probe areas tied to acceptance criteria, invariants, and edge cases;
- proposed checks or experiments, with concrete commands or inspection steps;
- expected failure signals for each probe;
- relevant attack angles, including boundary and negative inputs,
  failure/recovery paths, stateful or repeated sequences, compatibility,
  contract drift, and test adequacy.

## 4. Approval gate

Present the plan to the user and wait for explicit approval before executing any probe. The user may approve, adjust, trim, or decline the plan.

- Never run probes before approval.
- If the user adjusts or trims the plan, revise the plan and wait for explicit
  approval of the revised plan before probing.
- If the user declines the plan, ignores the approval prompt, gives an
  ambiguous reply, or does not explicitly approve it, execute no probes and
  report that verification did not run. Stop the run; do not continue on a
  presumed approval.

## 5. Approved probes and isolation

Execute only approved probes. Approved probes must leave the inspected branch,
the specification, the registry, and git history unchanged.

- Read-only probes may run directly against the current branch.
- Run any mutating probe only in an isolated temporary copy or worktree.
- If a mutating probe is requested without an isolated temporary copy or
  worktree, refuse it or isolate it before execution; never run the mutating
  probe against the inspected branch.
- The inspected branch must never be mutated. Discard the isolated temporary
  copy or worktree when probing ends; it is disposable and never part of the
  deliverable.

## 6. Report

Produce a report after approved probes complete, clearly separating
evidence-backed findings from uncertainty. Include:

- **Confirmed findings**: evidence-backed findings grounded in code, test, or
  command evidence, with the exact evidence and affected acceptance criterion.
- **Unverified items**: claims that could not be confirmed because a probe was
  not approved, could not run, errored, failed, timed out, or yielded
  inconclusive output.
- **Quality or adversarial observations**: test adequacy gaps, contract drift,
  edge-case weaknesses, and other adversarial observations.
- **Suggested follow-up fixes or specifications**: concrete proposals tied to
  confirmed findings, unverified items, or adversarial observations.

Rules for the report:

- Confirmed findings are evidence-backed only; separate them from unverified
  items and uncertainty.
- When a probe errors, fails, times out, or yields inconclusive output, report
  it as an unverified item or as a confirmed evidence-backed finding; never
  silently convert it into a pass.
- Never convert an unverified item into a confirmed finding or pass without
  new evidence.
- Keep the report readable prose or Markdown; no rigid JSON report schema or
  exit-code contract is required.

## 7. Interactive follow-up routing

After the report completes, interactively ask the user which findings to
convert. Require an explicit per-finding choice between an SCM issue and a
local specification authored through `sdw-spec`.

- Offer the SCM issue and local specification options for each finding; never
  choose for the user and never batch-convert silently.
- Create follow-up work only after the user chooses an option for each finding;
  nothing is created automatically, and no finding is converted without an
  explicit per-finding choice.
- When the user chooses an SCM issue option, hand the selected finding to the
  configured SCM workflow after the explicit choice.
- When the user chooses a local specification option, author it through
  `sdw-spec` only after the explicit choice.
- If the user selects no findings or chooses to create nothing, create no SCM
  issue, no local specification, no commit, no push, and no pull request.
- Never create SCM issues, local specifications, commits, pushes, or pull
  requests automatically.
- If a follow-up handoff fails, report the failure; do not retry or create
  partial follow-up work automatically.
