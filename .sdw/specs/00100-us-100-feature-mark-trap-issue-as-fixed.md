---
id: "100"
slug: 00100-us-100-feature-mark-trap-issue-as-fixed
title: "Feature: mark trap/issue as fixed (resolved/inactive) instead of deleting — excluded from bootstrap/search unless --include-inactive"
source: github
sourceIssue: 100
sourceRepo: jpolvora/spec-memo
sourceUrl: https://github.com/jpolvora/spec-memo/issues/100
type: feature
status: implemented
specDate: 2026-12-25
---
# Feature: mark trap/issue as fixed (resolved/inactive) instead of deleting — excluded from bootstrap/search unless --include-inactive

**Goal.** Give agents and maintainers a first-class way to mark a trap, gap, or issue record as fixed in the consumer repo: the record leaves the active warning set, its history stays in the vault, and a recurrence brings the same record back instead of starting from a duplicate. Imported from https://github.com/jpolvora/spec-memo/issues/100.

**Why.** A trap is recorded when a consumer repo hits a real problem, and later sessions correctly surface it through bootstrap and search. Once the consumer fixes the underlying issue, the entry becomes stale noise that contradicts the current code and trains agents to ignore the brief. Today the only exits are soft-archive through forget, which records no reason, timestamp, or proof and offers no reactivation path, or purge, which deletes the record and writes a tombstone. "Forgotten" is the wrong mental model: the lesson was not discarded, the bug it warns about was fixed.

**User-visible change.** A maintainer resolves a record when its underlying issue is fixed, and every later session stops injecting or returning it as an open warning. Search can still recall it only on explicit request, a direct fetch by id still shows it with its resolved state, and reactivation restores it when the issue recurs. The proposal the maintainer is asked to confirm looks like this:

```bash
memo resolve --id trap-sqlite-wal-lock --reason "fixed by closing DB before unlink in consumer"
memo resolve trap-sqlite-wal-lock --commit <sha> --pr <url>
memo search "sqlite wal lock" --include-inactive
memo reactivate --id trap-sqlite-wal-lock
```

**Scope.** One lifecycle transition pair (resolve and its inverse) implemented once in the store and reached from the CLI; the new resolved status accepted in every enum, schema, normalizer, and count surface; one shared inactive predicate applied by search in every sort mode with an explicit opt-in; bootstrap keeping resolved traps and decisions out of the brief; the duplicate-upsert recurrence rule; retention of resolved records as history; tests mirroring the forget, includeScratch, and expiration patterns; and the matching CLI help, README, FEATURES, and packaged ws-memo skill guidance routed to consumers through `memo install-skills`.

**Out of scope.** Changing purge and tombstone semantics, which remain the only deletion path; changing feedback stale flagging, which dampens ranking but is not a lifecycle transition; inventing a time-based expiry for retired warnings; and unrelated refactors.

**Human-owned decisions.** Grilling settled the issue's six open questions with the maintainer across three rounds: status `resolved` with inactive meaning resolved plus archived plus superseded; CLI subcommands plus prompt actions; optional reason with proof in `verifiedAtSha` and the new resolution fields; search-only opt-in; trap, decision, spec, and plan eligible; and the search default change shipping in a minor release with release notes. The Assumptions & Open Questions table records each decision with Confirmed: Yes.

### Design Intent

Resolved is distinct from archived and from superseded because the three states answer different audit questions: archived says the record was forgotten or expired, superseded says another record replaced it, and resolved says the thing it warns about was fixed, with a timestamp and proof. Retaining the record preserves the audit trail ("we hit this, we fixed it here") and lets a recurrence reactivate the same entry with its occurrence history intact. The rejected alternatives are documenting forget as the fix path (wrong semantics, no proof, no reactivation, and plain search still leaks archived records today), deleting on fix (loses history and tombstones propagate to other machines), relying on the feedback stale flag (dampens salience without leaving rotation or recording provenance), and TTL expiry (time-based rather than fix-based).

## Implementation Plan

Decisions below were settled with the maintainer in a three-round grilling session; the Assumptions table records each decision with Confirmed: Yes.

### Prior Work Sweep

Imported from github jpolvora/spec-memo issue #100 (https://github.com/jpolvora/spec-memo/issues/100). Current code verified directly: `RecordStatus` in `src/types.ts` has no resolved value, `forgetRecord` in `src/store.ts` soft-archives without resolution metadata, `searchIndex` in `src/indexer.ts` filters by status only when the caller passes one on the relevance path, bootstrap gathering in `src/bootstrap.ts` is active-only for traps, and `findMatchingTrap` in `src/store.ts` skips non-active traps. Memory was consulted through sdw-memory before authoring; it returned no hints and never blocks authoring.

### Steps

1. Add `resolved` to `RecordStatus` in `src/types.ts` and to `RecordStatusSchema` in `src/schema.ts`, add the resolution frontmatter fields to `RecordFrontmatter` and the frontmatter schema, and accept the value in `normalizeRecordStatus` in `src/importer.ts` with no vault migration. Done when: a record carrying `status: resolved` round-trips through parse, schema, and importer normalization, and a record with absent status still defaults to active.
2. Implement `resolveRecord` and `reactivateRecord` in `src/store.ts` mirroring `forgetRecord`: vault lock, addressing by id or kind plus slug, `assertNoSecrets` from `src/safety.ts` over the reason, pr, and commit inputs rejecting secret-bearing text with nothing written, `resolvedAt`, `resolutionReason`, `resolutionPr`, and `--commit` into `verifiedAtSha` written on resolve, those active fields cleared on reactivate with the cycle appended to `resolutionHistory`, FTS reindex, compiled-view rebuild, vault-git commits `resolve <kind>:<id>` and `reactivate <kind>:<id>`, and hybrid push scheduling, with no tombstone written. Done when: store tests cover the transition, idempotent double-resolve and double-reactivate as no-ops, the not-found error, and one vault-git/hybrid sync assertion in batched and atomic modes.
3. Wire `memo resolve` and `memo reactivate` CLI subcommands in `src/cli.ts` with forget-style positional-id normalization, plus `resolve` and `reactivate` actions on the existing prompt tool in `src/tools.ts`, both surfaces delegating to the single store implementation, and document them in CLI help and the MCP schema. Done when: CLI parsing, help, and MCP action tests pass and the 11 tools in `src/types.ts` `TOOL_NAMES` are unchanged.
4. Define one inactive predicate in `src/indexer.ts`, add `includeInactive` to `SearchOptions` in `src/types.ts`, thread it through the search tool schema in `src/tools.ts` and `--include-inactive` in `src/cli.ts`, and apply it in `searchIndex` and `searchIndexByFullScanRank` so a default search excludes resolved, archived, and superseded in every sort mode while an explicit status or the opt-in still returns them. Done when: indexer tests mirroring the includeScratch cases pass for relevance, updated, occurrences, and hits sorts.
5. Keep bootstrap gathering in `src/bootstrap.ts` active-facing for traps, decisions, and specs with no `includeInactive` parameter, and add regression tests beside the active-only trap filtering proving a resolved trap or decision never enters the brief. Done when: bootstrap tests pass with resolved records of each eligible kind present in the vault.
6. Teach the duplicate paths in `src/store.ts` the recurrence rule: `findMatchingTrap` matching a resolved trap above the overlap threshold reactivates that record and surfaces the reactivation in the upsert result, and a below-threshold upsert creates a new record while the resolved one stays resolved. Done when: store tests cover both sides of the threshold and the resolved record's occurrence history.
7. Confirm the non-search surfaces keep their contracts: `get` returns resolved records badged with status and reason, `memo rank` in `src/cli.ts` stays active-only, `src/doctor.ts` reports no drift for resolved records, `src/status.ts` and `src/canvas.ts` count resolved in its own bucket, and `runGc` in `src/curator.ts` plus the expiration filter in `src/expiration.ts` never auto-archive or purge a resolved record on a scratch or review TTL. Done when: doctor, status, canvas, curator, and expiration tests pass and `gc --dry-run` output shows the resolved treatment.
8. Update `README.md` and `FEATURES.md`, note the search default change for release notes, and route the new commands to consumers through both packaged skills: in `skills/ws-memo/SKILL.md` add `resolve` and `reactivate` to the prompt action inventory, the search `--include-inactive` guidance, triggers and routing entries for a trap fixed in the consumer repo, and forget-section guidance to resolve instead of forgetting or purging; mirror the prompt action inventory in `skills/ws-session-tracking/SKILL.md`. Done when: the documented commands match the implemented CLI, both SKILL.md files carry the new instructions with version lines synced by the prebuild script from the `package.json` bump, `npm run check:site` passes, and the installer and version-skills tests plus `npm pack --dry-run` confirm consumers receive the updated skills at `.agents/skills/ws-*` through `memo install-skills`.

### Files and symbols

- `src/types.ts` — `RecordStatus` gains `resolved`; `RecordFrontmatter` gains `resolvedAt`, `resolutionReason`, `resolutionPr`, and `resolutionHistory`; `SearchOptions` gains `includeInactive`; `TOOL_NAMES` stays at 11 tools.
- `src/schema.ts` — `RecordStatusSchema` and the frontmatter schema accept `resolved` and the resolution fields.
- `src/store.ts` — new `resolveRecord` and `reactivateRecord` beside `forgetRecord`; `findMatchingTrap` and `findMatchingNonTrapRecord` learn the recurrence rule in `upsertRecord`.
- `src/indexer.ts` — `searchIndex` and `searchIndexByFullScanRank` apply the shared inactive predicate; the relevance path no longer leaks inactive records when no status is passed.
- `src/bootstrap.ts` — active-facing gathering for traps, decisions, and specs stays as the exclusion mechanism and gains resolved regression coverage.
- `src/tools.ts` — search tool definition and schema gain `includeInactive`; `resolve` and `reactivate` actions on the existing prompt tool follow the `executeTool` dispatcher with hybrid push scheduling, and no twelfth tool is added.
- `src/cli.ts` — subcommands `resolve` and `reactivate` with forget-style positional normalization, `--include-inactive` for search, and help text beside `--include-expired` and `--include-scratch`.
- `src/importer.ts` — `normalizeRecordStatus` accepts `resolved` for legacy and imported vaults.
- `src/curator.ts` and `src/expiration.ts` — `runGc` and the expiration filter leave resolved records as retained history.
- `src/doctor.ts`, `src/status.ts`, `src/canvas.ts` — status handling and counts treat resolved as its own bucket, never merged into active totals.
- Tests mirroring existing patterns: `src/store.test.ts`, `src/indexer.test.ts`, `src/bootstrap.test.ts`, `src/cli.test.ts`, `src/tools.test.ts`, `src/expiration.test.ts`, `src/curator.test.ts`, `src/vault-git-hybrid-sync.test.ts`, `src/version-skills.test.ts`.
- Docs and consumer routing: `README.md`, `FEATURES.md`, `skills/ws-memo/SKILL.md` (prompt action inventory, search opt-in, triggers and routing, forget-section guidance), `skills/ws-session-tracking/SKILL.md` (prompt action inventory), distributed through `packagedSkillDir` in `src/skills-install.ts` to consumer `.agents/skills/ws-*` destinations; SKILL.md version lines stay owned by the prebuild sync from `package.json`.

### Acceptance Criteria

- AC1: When memo resolve targets an active record, the system shall set its status to resolved with resolvedAt, reason, and proof links retained in frontmatter (commit in verifiedAtSha), without deleting the file or writing a tombstone.
- AC2: When a record is resolved or reactivated, the system shall reindex it under the vault lock, rebuild compiled views, schedule hybrid push, and commit `resolve <kind>:<id>` or `reactivate <kind>:<id>` to vault-git in batched and atomic modes.
- AC3: While a trap is resolved, the system shall never inject it into the bootstrap brief.
- AC4: When search runs without an explicit status and without include-inactive, the system shall exclude resolved, archived, and superseded records in relevance, updated, occurrences, and hits sort modes.
- AC5: Where includeInactive is true or an explicit inactive status is passed, the system shall return resolved and archived records exactly as explicit status filters did before this change.
- AC6: When memo reactivate targets a resolved record, the system shall return it to active status and clear its active resolution fields while retaining an auditable resolution history.
- AC7: When an upserted trap duplicates a resolved trap above the overlap threshold, the system shall reactivate the resolved record, bump occurrences, and surface the reactivation in the upsert result rather than creating a shadow duplicate.
- AC8: If memo resolve or memo reactivate runs twice with the same target, then the system shall succeed as a no-op with a clear message, and shall error for a non-existent id as forget does today.
- AC9: The system shall accept the resolved status in every status enum and normalizer, including types, schema, tool definitions, importer, indexer, doctor, status monitor, and canvas, without flagging resolved records as drift.
- AC10: When the full verification suite runs, the system shall pass store, indexer, bootstrap, CLI, and sync tests plus the complete npm test run.
- AC11: The system shall document resolve, reactivate, and --include-inactive in CLI help and schemas, README.md, FEATURES.md, and both packaged ws-memo skills, routed to consumers through memo install-skills in the same change.
- AC12: The system shall keep resolved records outside GC and expiration archive and purge paths, and shall show their treatment in gc dry-run output.
- AC13: While a resolved record is returned by get or by search with include-inactive, the system shall keep direct-get hit accounting and shall not manufacture hits from passive search inclusion.
- AC14: Where resolve or reactivate is invoked through prompt actions, the system shall apply the same store transition and sync path as the CLI subcommands without adding a twelfth MCP tool.

## Invariants & Edge Cases

- Producers: `resolveRecord` and `reactivateRecord` in `src/store.ts` are the only writers of the resolved status and resolution fields; the duplicate path in `upsertRecord` is the one indirect producer through reactivation; the importer only reads resolved values; the curator and expiration paths must never produce an automatic resolved-to-archived transition.
- Consumers: bootstrap brief gathering, `searchIndex` in every sort mode, direct `get`, `memo rank`, compiled views, doctor counts, status monitor and canvas buckets, hybrid plus vault-git sync consumers on other machines, and consumer repos reading the lifecycle through the installed ws-memo and ws-session-tracking skills, whose prompt action inventory must match the shipped actions.
- Ordering keys: transitions bump the record `updated` timestamp so updated-sort and sync delta ordering stay deterministic; duplicate matching keeps its current keys, identical sorted pathPatterns plus Jaccard text overlap at or above 0.7 in `findMatchingTrap`, and the first deterministic match wins exactly as today.
- Legacy data: vaults written before this change carry no resolved status and need no migration, because absent status defaults to active and pre-existing archived records keep their forgotten-or-expired meaning; `normalizeRecordStatus` in `src/importer.ts` maps legacy values without rewriting files.
- Multi-attempt and failure-after-success sequences: double-resolve and double-reactivate are successful no-ops with no duplicate write; a resolve racing a duplicate upsert serializes under the same vault lock; failure of the hybrid channel does not roll back the vault-git commit and failure of vault-git does not roll back the local transition, per the existing dual-mode contract.

### Negative scenarios

- Resolving a non-existent id errors the same way forget does, with no file changed and no tombstone written.
- Resolving a kind outside the eligible set is rejected with a clear error.
- A resolve whose reason contains secret-shaped text is rejected by `assertNoSecrets` and writes nothing.
- A below-threshold upsert near a resolved trap creates a new active record and leaves the resolved record untouched.
- An explicit `status: resolved` search returns resolved records even when include-inactive is absent, so no information becomes unreachable.
- A legacy vault file with an unknown or absent status still loads through the importer normalizer instead of failing the vault scan.

### Validation commands

```bash
npm run build
node --test dist/store.test.js dist/indexer.test.js dist/bootstrap.test.js dist/cli.test.js dist/tools.test.js dist/expiration.test.js dist/curator.test.js dist/vault-git-hybrid-sync.test.js dist/version-skills.test.js
npm test
npm run check:site
npm pack --dry-run
node .agents/skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring .sdw/specs/00100-us-100-feature-mark-trap-issue-as-fixed.md
node .agents/skills/sdw-spec/scripts/sdw_spec.cjs sync
```

## Out of Scope

| Feature | Reason |
|---------|--------|
| Changing purge or tombstone semantics | Purge remains the only deletion path; resolve retains the file by design |
| Changing feedback stale flagging | Stale dampens ranking; resolving is a lifecycle transition and stays independent |
| A retention TTL that auto-expires resolved records | Resolved records are history; any TTL is a separate opt-in specification |
| Unrelated store, indexer, or curator refactors | Scope stays bounded to the resolution lifecycle and its filtering surfaces |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|----------------|-----------|-----------|
| Spec scope | Single specification 00100 covering the lifecycle, filtering, and docs | One user-visible lifecycle at 13 ACs stays under the split signal; the status enum and inactive predicate have one home | Yes |
| Status name and inactive umbrella | New status `resolved`; inactive means resolved plus archived plus superseded | Issue recommendation: precise for fixed traps and distinct from forgotten-or-expired archived and replacement superseded | Yes |
| Operation surface | CLI subcommands `memo resolve` and `memo reactivate` plus `resolve` and `reactivate` actions on the existing prompt tool, one store implementation; search gains `includeInactive` in MCP and CLI | Maintainer decisions in grilling Rounds 1–2: MCP-only hosts must be able to resolve without shelling out, the 11-tool invariant holds, and prompt actions keep fixed distinct from forgotten | Yes |
| Reason requirement | `--reason` optional but strongly encouraged; `--commit` and `--pr` proof optional | Matches forget friction while the proof links carry the audit trail | Yes |
| Proof fields | New `resolvedAt`, `resolutionReason`, and `resolutionPr`; `--commit` reuses `verifiedAtSha` | Avoids two fields meaning the same commit; the fix SHA doubles as the drift-verification SHA after any reactivation | Yes |
| Bootstrap opt-in | No `includeInactive` on bootstrap; opt-in lives on search only | Brief budget is precious and no use case for injecting retired warnings exists yet | Yes |
| Eligible kinds | trap, decision, spec, and plan may be resolved; other kinds are rejected | The fixed-in-consumer story is trap-centric; log, session, and prompt records are history by nature | Yes |
| Reactivation history | Reactivation clears the active resolution fields and appends the cycle to `resolutionHistory` | Keeps fixed, recurred, and fixed-again auditable without stale resolution state | Yes |
| Duplicate recurrence | An above-threshold duplicate upsert reactivates the resolved trap, bumps occurrences, and surfaces the reactivation in the result | Prevents shadow duplicates and surprise resurrections; below threshold a new record is created | Yes |
| Hit accounting | Direct `get` keeps current hit semantics; passive include-inactive search manufactures no hits | Retired warnings should not gain usefulness from passive inclusion | Yes |
| Search default change | Ship the exclusion in a minor release with release notes; explicit status remains the escape hatch | Technically breaking for clients relying on unfiltered results, but no record becomes unreachable | Yes |
| Resolution text safety | `resolveRecord` runs `assertNoSecrets` on reason, pr, and commit inputs and rejects secret-bearing text with nothing written | Reason is synced free text, unlike forget's system-generated writes; upsert already enforces the same gate | Yes |
| Consumer skill routing | Both packaged skills carry resolve/reactivate instructions in the same change and reach consumers through `memo install-skills`; ws-memo owns trigger and routing guidance, ws-session-tracking mirrors the prompt action inventory | Maintainer direction: consumer agents only use the lifecycle if the skills they load route them to resolve instead of forget or purge | Yes |
| Predicate scope for other statuses | Default search is active-only in every sort mode; paused, shipped, and completed stay reachable via an explicit status filter | Release review convergence (PR #104) aligned the FTS relevance/updated default with the pre-existing active-only full-scan and bootstrap defaults so one predicate governs every surface | Yes |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Code facts verified | Status enums, forget, search, bootstrap, and duplicate paths match the cited symbols | Direct read of the named `src/` files during authoring |
| Grill decisions settled | Every Assumptions row is maintainer-confirmed or explicitly parked | `sdw-spec grill` brief frontier recorded against the table |
| Authoring validation passes | Canonical format, EARS criteria, invariants, and closure sections are valid | `validate_spec.cjs --mode=authoring` exits 0 |
| Registry reflects validation | Index row records PASS only after authoring passes | `sdw_spec.cjs sync` and the index row shows PASS |
| Baseline is green | The implementation starts from a passing test suite on develop | `npm test` output recorded before implementation begins |

## Validation & Observation Notes

### Telemetry & Observable Signals

- `memo resolve` and `memo reactivate` print the record id, kind, and resulting status, with an explicit already-resolved or already-active message on idempotent no-ops.
- Search output shows the resolved status on records returned through `--include-inactive` or an explicit status, and `gc --dry-run` names resolved records as retained history.
- Non-zero exit codes are returned for a non-existent target and for an ineligible kind, matching forget error behaviour.

### Negative & Failing Test Scenarios

- Resolving a non-existent id fails with a forget-style not-found error and writes nothing.
- Resolving an ineligible kind fails with a clear error instead of silently changing history records.
- A duplicate upsert below the 0.7 overlap threshold leaves the resolved record resolved and creates the new record.
- A default relevance search over a vault containing resolved and archived traps returns neither, in every sort mode.

## Memory Reconciliation

- Consulted: sdw-memory query for resolve, trap, inactive, search, bootstrap, and forget topics returned 0 hints with consult-skipped backends, which never blocks authoring; the issue code claims were instead verified directly in `src/types.ts`, `src/store.ts`, `src/indexer.ts`, and `src/bootstrap.ts`.
- Fixed by this spec: n/a because this specification is the feature record for the resolution lifecycle it introduces, and no consulted trap was returned for authoring to close.
- Not fixed: n/a because no consulted trap was returned to leave open; the relevance-path search leak is closed by implementing this specification, not by authoring it.
