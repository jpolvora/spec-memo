---
id: null
slug: 00002-migrate-spec-memo-development-harness-fr
title: "Migrate spec-memo development harness from ws-* skills to SDW (spec-driven-workflow) and relocate ws-memo/ws-session-tracking product skills to skills/ as redistribution source"
source: local
type: feature
status: implemented
specDate: 2026-12-25
---
# Migrate spec-memo development harness from ws-* skills to SDW (spec-driven-workflow) and relocate ws-memo/ws-session-tracking product skills to skills/ as redistribution source

**Goal.** This repository runs on the SDW harness from jpolvora/spec-driven-workflow for development, and the two spec-memo-owned product skills live in `skills/` as the canonical redistribution source.
**Why.** The pre-SDW harness (`.ws/` hub, `.cursor/agents/ws-step-*`, Always-applied `ws-*` skills) was retired on `develop`, and a partial SDW install remained with an older skill set, an unadapted workspace config, and the product skills still living under the consumer install tree.
**User-visible change.** Contributors load `sdw-rules` and `sdw-router`, route work through the current 18 `sdw-*` skills, and find `ws-memo` plus `ws-session-tracking` under `skills/`; consumers still receive those skills at `<consumer>/.agents/skills/ws-*` through `memo install-skills`.
**Scope.** The `skills/` relocation with its four source-path edits and patch bump; the current 18-skill SDW install with `skills-lock.json`; the adapted `.sdw/config.json`; the AGENTS/GEMINI contract updates; the root `CHANGELOG.md` seeded from the retired `.ws/CHANGELOG.md`; and the format repair of spec `00001` required by the current validator.
**Out of scope.** Product runtime features; migration of archived `.agents/specs` contents into `.sdw/specs`; the constitution bootstrap; flipping automation to automatic ship or merge.
**Human-owned decisions.** The integration lane stays `develop` with `master` for promotions; the judge bar is 9; supervised automation comes first; the patch bump is required because the npm tarball layout changes.

## Implementation Plan

Executed on branch `feature/sdw-migration` from `develop`. Baseline on `develop` was verified first (955/955 tests), because most of the harness removal had already landed there and the remaining work builds on that state.

### Steps

1. Create the backup bundle, the recovered changelog history copy, and the pre-move skill hashes under `/tmp/opencode/sdw-migration-backup/`. Done when: hashes are recorded and the bundle creation succeeds.
2. Move the product skills with `git mv .agents/skills/ws-memo skills/ws-memo` and `git mv .agents/skills/ws-session-tracking skills/ws-session-tracking`. Done when: `git status` shows pure renames.
3. Update the four source references: `packagedSkillDir` in `src/skills-install.ts`, the path in `scripts/sync-skill-versions.mjs`, the `files[]` entries in `package.json` (with the patch bump to 0.38.2), and the repo-source read in `src/version-skills.test.ts`. Done when: `npm pack --dry-run` lists `skills/ws-*` paths and the targeted installer tests pass.
4. Remove the remaining stale `ws-*` lines from `.gitignore` and add `.nvmrc` with `22`. Done when: the residue grep over `.gitignore` is clean.
5. Install the current SDW skills with the explicit 18-skill list for the `opencode` and `cursor` targets. Done when: `.agents/skills` holds exactly the 18 `sdw-*` trees and `skills/ws-*` hashes are unchanged.
6. Refresh `.sdw/config.schema.json` from the installed `sdw-config` skill, run `sdw_config.cjs sync`, and adapt `scoreMin`, `automation`, `verification.affectedTestCommand`, `implementation.testPatterns`, `memory.backends.files`, and the pre-PR command for spec-memo. Done when: `sdw_config.cjs check` reports PASS.
7. Repair spec `00001-dsh-specmemo-bridge` into the canonical dual-layer format and author this specification. Done when: `validate_spec.cjs --mode=authoring` passes for both files and `sdw_spec.cjs sync` reconciles the registry.
8. Update the agent contract files, the README and FEATURES source links, the archive pointer, and the Done-log lines. Done when: the residue audit is clean outside the archive.
9. Run the full verification gates and deliver the change to `develop` with review convergence. Done when: tests, site check, and doctor pass and the PR closes with no open threads.

### Files and symbols

- `skills/ws-memo/**`, `skills/ws-session-tracking/**` — relocated product skill source (bodies unchanged apart from the `version:` lines rewritten by the bump).
- `src/skills-install.ts` — `packagedSkillDir(skillId, packageRoot)` now joins `skills`; `DEFAULT_SKILLS_ROOT` (consumer destination) is unchanged.
- `scripts/sync-skill-versions.mjs` — skill path root changed to `skills`.
- `package.json` / `package-lock.json` — version 0.38.2; `files[]` lists `skills/ws-memo` and `skills/ws-session-tracking`.
- `src/version-skills.test.ts` — the packaged-version assertion reads the repo source under `skills`.
- `.agents/skills/sdw-*/` (18 trees), `skills-lock.json` — current SDW consumer install.
- `.sdw/config.json`, `.sdw/config.schema.json`, `.sdw/directory-structure.md`, `.sdw/specs/index.specs.md` — adapted consumer workspace.
- `AGENTS.md`, `GEMINI.md`, `README.md`, `FEATURES.md`, `PLAN.md`, `PRODUCT.PRD`, `.agents/specs/index.PRD`, `CHANGELOG.md`, `.gitignore`, `.nvmrc` — contract, docs, and history surfaces.

### Acceptance Criteria

- AC1: The system shall install 18 sdw-* skills consumer-local under .agents/skills from jpolvora/spec-driven-workflow with opencode and cursor targets.
- AC2: When a contributor runs sdw-config check and sdw-doctor check, the system shall report PASS in consumer-local mode.
- AC3: The system shall keep ws-memo and ws-session-tracking canonical source under skills/ and ship them in the npm package files.
- AC4: When memo install-skills runs against a consumer product root, the system shall install ws-memo and ws-session-tracking into the consumer .agents/skills destination.
- AC5: The system shall retain .agents/specs archive files unchanged except the superseded-workflow pointer in index.PRD.
- AC6: If a stale ws-* harness reference remains in AGENTS.md, GEMINI.md, README.md, or .gitignore, then the residue audit shall fail.
- AC7: The system shall record new specifications under .sdw/specs with the index.specs.md registry.
- AC8: While .sdw/config.json is adapted for spec-memo, the system shall use npm test as the affected test command and src/**/*.test.ts as the only test pattern.

## Invariants & Edge Cases

- Source versus destination: the relocation changes only the packaged origin (`packagedSkillDir`, packaging `files[]`); consumer destinations (`DEFAULT_SKILLS_ROOT`, global and host roots) keep their existing values, and installer destination tests stay valid unchanged.
- Mode detection: the top-level `skills/` tree holds only repo-owned product skills, and `sdw-doctor` still reports consumer-local mode with the SDW skills under `.agents/skills`.
- Archive integrity: `.agents/specs` content stays in place as history; the only edit there is the superseded-workflow pointer at the head of `index.PRD`.
- Version coupling: the prebuild script rewrites both product `SKILL.md` version lines from `package.json`, so the patch bump is the only intended body diff in the relocated skills.
- Multi-attempt safety: reinstalling SDW skills uses the explicit skill list, and `.agents/skills/ws-*` must stay absent after install so the moved source has a single home.

### Negative scenarios

- Installing with `--all` recreates `.agents/skills/ws-memo` from the SDW partner copy: the post-install absence check catches it.
- A dogfood `skillsRoot` of `{projectRoot}/skills` points SDW tooling at the product tree: the `sdw_config.cjs parse` output catches it.
- The template affected-test command runs TypeScript paths directly and fails: the adapted `npm test` command avoids it for this repo.
- The template test pattern `**/*.spec.*` classifies archived `.agents/specs/*.spec.md` files as tests: the narrowed `src/**/*.test.ts` pattern avoids it.
- An unrepaired pre-change specification format fails `sdw-doctor` after the SDW update: the dual-layer rewrite of spec `00001` clears it.

### Validation commands

```bash
npm test
npm run build
npm run check:site
node .agents/skills/sdw-config/scripts/sdw_config.cjs check
node .agents/skills/sdw-router/scripts/sdw_router.cjs scan
node .agents/skills/sdw-doctor/scripts/sdw_doctor.cjs check
node .agents/skills/sdw-security-checks/scripts/sdw_security_checks.cjs scan --staged
node .agents/skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring .sdw/specs/00002-migrate-spec-memo-development-harness-fr.md
npm pack --dry-run
```

## Memory Reconciliation

- Consulted: the vault plan record `sdw-migration-spec-memo` supplied the phase order, the config adaptation table, and the source-versus-destination rule for this migration.
- Fixed by this spec: n/a because this specification is the migration record itself and closes with the shipped change.
- Not fixed: constitution enablement, the automation flip after supervised runs, and per-spec migration of the `.agents/specs` archive remain follow-up work because each needs its own supervised spec.
