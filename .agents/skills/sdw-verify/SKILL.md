---
name: sdw-verify
description: Manual ad-hoc adversarial verification of a specification against the current branch with explicit plan approval and optional follow-up routing.
invocation_names:
  - sdw-verify
---
# sdw-verify

> When this skill is loaded, output "sdw-verify loaded."
> Version: read `version` from `package.json` and render it as `v<version>`; never hardcode the version in this skill.

Manually invoked, LLM-driven adversarial verification skill. It relies on LLM reasoning and context management in a normal agent session, with no mandatory deterministic probe scripts, rigid report schema, CLI exit-code contract, or network credential dependency. It never modifies the inspected branch, specification, registry, or git history, and is never wired into `sdw-run` or `sdw-batch`.

> **Rules:** apply [`sdw-rules`](../sdw-rules/SKILL.md) before any verification action. Stop for explicit plan approval before probing and never create follow-up work automatically.

## Steps

1. **Accept the Specification Input**
   Resolve the specification path passed with `sdw-verify`.
   - If the specification input is missing or unreadable, fail with a clear error message and execute no probes.
   - Done when: a readable specification with acceptance criteria is loaded.

2. **Inspect the Current Branch Read-Only**
   Read the specification, current branch code, tests, and commands without modifying the specification, branch, registry, or git history. Map every acceptance criterion, invariant, edge case, and out-of-scope boundary to implementation and working behavior, grounding every finding in code, test, or command evidence.
   - Done when: every acceptance criterion is mapped and confirmed findings are separated from unverified items.

3. **Generate a Fresh Adversarial Plan**
   Build a fresh dynamic adversarial verification plan for each run from the specification and observed implementation, naming hypotheses, probe areas, proposed checks or experiments, expected failure signals, and attack angles such as boundary and negative inputs, failure recovery, repeated stateful sequences, compatibility, contract drift, and test adequacy.
   - Done when: the plan is ready to present.

4. **Wait for Explicit Approval**
   Present the plan to the user and wait for explicit approval before executing any probe; allow the user to approve, adjust, trim, or decline it. If the user declines, ignores, or ambiguously replies to the approval prompt, execute no probes and report that verification did not run.
   - Done when: the user explicitly approves the plan or the run stops without probes.

5. **Execute Only Approved Probes**
   Run only approved probes. Keep the inspected branch, specification, registry, and git history unchanged; run any mutating probe only in an isolated temporary copy or worktree and never mutate the inspected branch.
   - Done when: all approved probes complete and any disposable isolation is discarded.

6. **Report Evidence and Uncertainty**
   Produce a report containing confirmed findings, unverified items, quality or adversarial observations, and suggested follow-up fixes or specifications. Separate evidence-backed confirmed findings from unverified items and never convert a failed, timed-out, errored, or inconclusive probe into a pass.
   - Done when: the report is complete and readable by the user.

7. **Offer Interactive Follow-Up Routing**
   After reporting completes, interactively ask the user which findings to convert and require an explicit per-finding choice between an SCM issue and a local specification authored through `sdw-spec`. If the user selects no findings or chooses to create nothing, create no SCM issue, local specification, commit, push, or pull request. Never create SCM issues, local specifications, commits, pushes, or pull requests automatically; create follow-up work only after the explicit choice.
   - Done when: the user chooses per finding or selects none, with no automatic follow-up artifacts.

## References

- Full verification protocol, approval gate, probe isolation, evidence rules, report sections, and interactive follow-up routing: [`references/verify_protocol.md`](references/verify_protocol.md)
