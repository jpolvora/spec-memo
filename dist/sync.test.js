import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { initVault } from "./vault.js";
import { upsertRecord, getRecord, forgetRecord } from "./store.js";
import { searchIndex, closeIndex } from "./indexer.js";
import { exportChangeset, applyChangeset, syncVaults, isViewRebuildSkip } from "./sync.js";
test("Multi-Machine Vault Sync & Delta Engine", async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "memo-sync-test-"));
    const vaultA = path.join(tempDir, "vault-a");
    const vaultB = path.join(tempDir, "vault-b");
    const projA = "proj-alpha";
    t.after(() => {
        closeIndex(vaultA);
        closeIndex(vaultB);
        fs.rmSync(tempDir, { recursive: true, force: true });
    });
    initVault({ vaultRoot: vaultA, projectId: projA, displayName: "Alpha on Machine A" });
    initVault({ vaultRoot: vaultB, projectId: projA, displayName: "Alpha on Machine B" });
    const record1 = await upsertRecord({
        vaultRoot: vaultA,
        projectId: projA,
        kind: "trap",
        frontmatter: {
            severity: "critical",
            pathPatterns: ["src/sync.ts"]
        },
        body: "# Sync Conflict Trap\nDO NOT drop offline changes."
    });
    const spec1 = await upsertRecord({
        vaultRoot: vaultA,
        projectId: projA,
        kind: "spec",
        slug: "sync-spec",
        body: "# Sync Spec\nDelta sync architecture."
    });
    await t.test("should export changeset from source vault", () => {
        const changeset = exportChangeset(vaultA);
        assert.strictEqual(changeset.schemaVersion, 1);
        assert.ok(changeset.records.length >= 2);
        assert.ok(changeset.records.some(r => r.frontmatter.id === record1.id));
        assert.ok(changeset.records.some(r => r.frontmatter.id === spec1.id));
    });
    await t.test("should apply changeset into target vault and rebuild index", async () => {
        const changeset = exportChangeset(vaultA);
        const result = await applyChangeset(vaultB, changeset);
        assert.strictEqual(result.applied, 2);
        assert.strictEqual(result.conflicts, 0);
        const syncedTrap = await getRecord({ vaultRoot: vaultB, projectId: projA, kind: "trap", id: record1.id });
        assert.ok(syncedTrap);
        assert.strictEqual(syncedTrap?.frontmatter.severity, "critical");
        const searchHits = searchIndex({ query: "offline", projectId: projA, vaultRoot: vaultB });
        assert.strictEqual(searchHits.length, 1);
        assert.strictEqual(searchHits[0].id, record1.id);
    });
    await t.test("should perform two-way synchronization between two vaults", async () => {
        // Add new record in Vault B
        const decisionB = await upsertRecord({
            vaultRoot: vaultB,
            projectId: projA,
            kind: "decision",
            slug: "crdt-decision",
            body: "# Decision on CRDT\nAdopt state-based delta merge."
        });
        const syncReport = await syncVaults(vaultA, vaultB, { twoWay: true });
        assert.ok(syncReport.forward);
        assert.ok(syncReport.backward);
        assert.strictEqual(syncReport.backward?.applied, 1);
        const syncedDecisionInA = await getRecord({ vaultRoot: vaultA, projectId: projA, kind: "decision", id: decisionB.id });
        assert.ok(syncedDecisionInA);
        assert.strictEqual(syncedDecisionInA?.frontmatter.id, "crdt-decision");
    });
    await t.test("should properly name files based on slug when id and slug differ", async () => {
        // Add record with divergent slug and id in Vault A
        const customRecord = await upsertRecord({
            vaultRoot: vaultA,
            projectId: projA,
            kind: "trap",
            slug: "auth-divergent-slug",
            frontmatter: {
                id: "trap-auth-divergent-id",
                slug: "auth-divergent-slug",
                title: "Divergent Slug Trap",
                severity: "medium"
            },
            body: "# Divergent Slug Body\nEnsure slug file naming is preserved."
        });
        const changeset = exportChangeset(vaultA);
        await applyChangeset(vaultB, changeset);
        // Check target vault file path uses slug
        const targetFilePath = path.join(vaultB, "projects", projA, "traps", "auth-divergent-slug.md");
        assert.ok(fs.existsSync(targetFilePath), "Target file must be named auth-divergent-slug.md");
        // Check get by slug and by id works
        const fetchedBySlug = await getRecord({ vaultRoot: vaultB, projectId: projA, kind: "trap", slug: "auth-divergent-slug" });
        assert.ok(fetchedBySlug);
        assert.strictEqual(fetchedBySlug?.frontmatter.id, "trap-auth-divergent-id");
    });
    await t.test("should reject changeset with path traversal segment", async () => {
        const maliciousChangeset = {
            schemaVersion: 1,
            generatedAt: new Date().toISOString(),
            records: [
                {
                    frontmatter: {
                        id: "evil-trap",
                        slug: "../../evil-trap",
                        kind: "trap",
                        status: "active",
                        source: "agent",
                        created: new Date().toISOString(),
                        updated: new Date().toISOString(),
                        project: projA
                    },
                    body: "evil",
                    project: projA
                }
            ]
        };
        await assert.rejects(async () => {
            await applyChangeset(vaultB, maliciousChangeset);
        }, {
            message: /Changeset record path escapes project directory/
        });
    });
    await t.test("should reject changeset containing secrets", async () => {
        const awsKey = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
        const secretChangeset = {
            schemaVersion: 1,
            generatedAt: new Date().toISOString(),
            records: [
                {
                    frontmatter: {
                        id: "secret-trap",
                        slug: "secret-trap",
                        kind: "trap",
                        status: "active",
                        source: "agent",
                        created: new Date().toISOString(),
                        updated: new Date().toISOString(),
                        project: projA
                    },
                    body: `Leaked key ${awsKey}`,
                    project: projA
                }
            ]
        };
        await assert.rejects(async () => {
            await applyChangeset(vaultB, secretChangeset);
        }, {
            message: /Safety violation: Secret detected/
        });
    });
    await t.test("should regenerate compiled Markdown views on applyChangeset", async () => {
        const newTrapChangeset = {
            schemaVersion: 1,
            generatedAt: new Date().toISOString(),
            records: [
                {
                    frontmatter: {
                        id: "compiled-view-test-trap",
                        slug: "compiled-view-test-trap",
                        kind: "trap",
                        status: "active",
                        source: "agent",
                        created: new Date().toISOString(),
                        updated: new Date().toISOString(),
                        project: projA,
                        title: "Compiled View Test Trap"
                    },
                    body: "Ensure compiled views are rebuilt.",
                    project: projA
                }
            ]
        };
        await applyChangeset(vaultB, newTrapChangeset);
        const trapsViewPath = path.join(vaultB, "projects", projA, "TRAPS.md");
        assert.ok(fs.existsSync(trapsViewPath), "TRAPS.md must exist in vault");
        const trapsViewContent = fs.readFileSync(trapsViewPath, "utf8");
        assert.ok(trapsViewContent.includes("Compiled View Test Trap"), "TRAPS.md must contain newly synced trap");
    });
    await t.test("should propagate deletions when changeset contains deletions", async () => {
        // 1. Create record in vaultB
        await upsertRecord({
            vaultRoot: vaultB,
            projectId: projA,
            kind: "scratch",
            slug: "to-delete-scratch",
            body: "Scratch to be deleted"
        });
        const scratchPath = path.join(vaultB, "projects", projA, "scratch", "to-delete-scratch.md");
        assert.ok(fs.existsSync(scratchPath));
        // 2. Apply changeset with deletion
        const delChangeset = {
            schemaVersion: 1,
            generatedAt: new Date().toISOString(),
            records: [],
            deletions: [
                {
                    project: projA,
                    kind: "scratch",
                    id: "to-delete-scratch",
                    slug: "to-delete-scratch"
                }
            ]
        };
        await applyChangeset(vaultB, delChangeset);
        assert.ok(!fs.existsSync(scratchPath), "Deleted record must be removed from disk");
    });
    await t.test("should perform append-only merge for conflicting logs without dropping events", async () => {
        // 1. Create log in vaultB
        const log1 = await upsertRecord({
            vaultRoot: vaultB,
            projectId: projA,
            kind: "log",
            slug: "daily-log",
            frontmatter: { created: "2026-08-01T00:00:00.000Z", updated: "2026-08-01T00:00:00.000Z" },
            body: "Initial daily log entry"
        });
        // 2. Apply updated log from remote
        const logChangeset = {
            schemaVersion: 1,
            generatedAt: new Date().toISOString(),
            records: [
                {
                    frontmatter: {
                        id: log1.id,
                        slug: "daily-log",
                        kind: "log",
                        status: "active",
                        source: "agent",
                        created: "2026-08-01T00:00:00.000Z",
                        updated: "2026-08-02T00:00:00.000Z",
                        project: projA
                    },
                    body: "Updated daily log entry from remote",
                    project: projA
                }
            ]
        };
        await applyChangeset(vaultB, logChangeset);
        const logsDir = path.join(vaultB, "projects", projA, "logs");
        const logFiles = fs.readdirSync(logsDir);
        assert.ok(logFiles.length >= 2, "Both original and merged remote log entries must be preserved");
    });
    await t.test("should propagate purged records end-to-end via syncVaults", async () => {
        // 1. Create scratch record on vaultA
        const scratchRec = await upsertRecord({
            vaultRoot: vaultA,
            projectId: projA,
            kind: "scratch",
            slug: "e2e-scratch-test",
            body: "Temporary scratch record for e2e sync test"
        });
        // 2. Sync to vaultB
        await syncVaults(vaultA, vaultB, { twoWay: true });
        const fetchedBefore = await getRecord({
            vaultRoot: vaultB,
            projectId: projA,
            id: scratchRec.id
        });
        assert.ok(fetchedBefore, "Record should exist in vaultB after initial sync");
        // 3. Purge record on vaultA
        await forgetRecord({
            vaultRoot: vaultA,
            projectId: projA,
            id: scratchRec.id,
            purge: true
        });
        // 4. Sync again
        await syncVaults(vaultA, vaultB, { twoWay: true });
        const fetchedAfter = await getRecord({
            vaultRoot: vaultB,
            projectId: projA,
            id: scratchRec.id
        });
        assert.strictEqual(fetchedAfter, null, "Purged record must be removed from vaultB after sync");
    });
});
test("US-55 AC3/AC4: applyChangeset skips AC6 offenders and applies the rest", async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "memo-sync-ac6-test-"));
    const vaultC = path.join(tempDir, "vault-c");
    const vaultD = path.join(tempDir, "vault-d");
    const projId = "proj-ac6";
    t.after(() => {
        closeIndex(vaultC);
        closeIndex(vaultD);
        fs.rmSync(tempDir, { recursive: true, force: true });
    });
    initVault({ vaultRoot: vaultC, projectId: projId, displayName: "AC6 source" });
    initVault({ vaultRoot: vaultD, projectId: projId, displayName: "AC6 target" });
    const now = new Date().toISOString();
    const offenderPatterns = ["dist/bundle.js"];
    const mixedChangeset = {
        schemaVersion: 1,
        generatedAt: now,
        records: [
            {
                frontmatter: {
                    id: "trap-valid-1",
                    slug: "trap-valid-1",
                    kind: "trap",
                    status: "active",
                    source: "agent",
                    created: now,
                    updated: now,
                    project: projId,
                    severity: "high",
                    pathPatterns: ["src/sync.ts"]
                },
                body: "# Valid trap\nDO NOT drop valid records.",
                project: projId
            },
            {
                frontmatter: {
                    id: "trap-ac6-offender",
                    slug: "trap-ac6-offender",
                    kind: "trap",
                    status: "active",
                    source: "agent",
                    created: now,
                    updated: now,
                    project: projId,
                    severity: "high",
                    pathPatterns: offenderPatterns
                },
                body: "# AC6 offender\nFully-ignored pathPatterns must not veto the changeset.",
                project: projId
            },
            {
                frontmatter: {
                    id: "decision-valid-2",
                    slug: "decision-valid-2",
                    kind: "decision",
                    status: "active",
                    source: "agent",
                    created: now,
                    updated: now,
                    project: projId
                },
                body: "# Valid decision\nMust apply alongside the skipped offender.",
                project: projId
            }
        ]
    };
    const result = await applyChangeset(vaultD, mixedChangeset);
    assert.strictEqual(result.applied, 2);
    assert.ok(result.skipped >= 1, `expected skipped >= 1, got ${result.skipped}`);
    assert.strictEqual(result.conflicts, 0);
    assert.ok(result.recordsApplied.some((r) => r.includes("trap-ac6-offender") && r.includes("skipped")), "offender must be identifiable in recordsApplied");
    assert.ok((result.conflictDetails || []).some((d) => d.id === "trap-ac6-offender" && d.resolution === "skipped"), "offender must be identifiable in conflictDetails");
    const keptTrap = await getRecord({ vaultRoot: vaultD, projectId: projId, kind: "trap", id: "trap-valid-1" });
    assert.ok(keptTrap, "valid trap must apply despite the offender");
    const keptDecision = await getRecord({ vaultRoot: vaultD, projectId: projId, kind: "decision", id: "decision-valid-2" });
    assert.ok(keptDecision, "valid decision must apply despite the offender");
    const dropped = await getRecord({ vaultRoot: vaultD, projectId: projId, kind: "trap", id: "trap-ac6-offender" });
    assert.strictEqual(dropped, null, "offender must not be written");
    await t.test("all-offender changeset returns structured skip instead of throwing", async () => {
        const allOffender = {
            schemaVersion: 1,
            generatedAt: new Date().toISOString(),
            records: [
                {
                    frontmatter: {
                        id: "trap-ac6-only",
                        slug: "trap-ac6-only",
                        kind: "trap",
                        status: "active",
                        source: "agent",
                        created: now,
                        updated: now,
                        project: projId,
                        severity: "high",
                        pathPatterns: offenderPatterns
                    },
                    body: "# Only offender\nMust not throw.",
                    project: projId
                }
            ]
        };
        const onlyResult = await applyChangeset(vaultD, allOffender);
        assert.strictEqual(onlyResult.applied, 0);
        assert.ok(onlyResult.skipped >= 1);
    });
    await t.test("direct upsert capture path still throws AC6 (strictness preserved)", async () => {
        await assert.rejects(async () => {
            await upsertRecord({
                vaultRoot: vaultD,
                projectId: projId,
                kind: "trap",
                slug: "direct-ac6-guard",
                frontmatter: { severity: "high", pathPatterns: ["dist/direct-ac6.js"] },
                body: "# Direct capture\nMust stay strict."
            });
        }, {
            message: /all pathPatterns match ignored paths/
        });
    });
    await t.test("linkedPaths-only offender is strict (not skipped as ignored-path)", async () => {
        const linkedOnly = {
            schemaVersion: 1,
            generatedAt: new Date().toISOString(),
            records: [
                {
                    frontmatter: {
                        id: "trap-linked-only",
                        slug: "trap-linked-only",
                        kind: "trap",
                        status: "active",
                        source: "agent",
                        created: now,
                        updated: now,
                        project: projId,
                        severity: "high",
                        pathPatterns: ["src/valid-module.ts"],
                        linkedPaths: offenderPatterns
                    },
                    body: "# Linked-only offender\nValid pathPatterns, ignored linkedPaths.",
                    project: projId
                }
            ]
        };
        // Must throw (strict) rather than silently skip a record with valid pathPatterns.
        await assert.rejects(async () => {
            await applyChangeset(vaultD, linkedOnly);
        }, {
            message: /all linkedPaths match ignored paths/
        });
    });
});
test("US-55 follow-up: transient view-rebuild lock on one project does not zero the changeset", async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "memo-sync-rebuild-test-"));
    const vaultT = path.join(tempDir, "vault-t");
    const projBlocked = "proj-blocked";
    const projHealthy = "proj-healthy";
    t.after(() => {
        closeIndex(vaultT);
        fs.rmSync(tempDir, { recursive: true, force: true });
    });
    initVault({ vaultRoot: vaultT, projectId: projBlocked, displayName: "Blocked" });
    initVault({ vaultRoot: vaultT, projectId: projHealthy, displayName: "Healthy" });
    // Block compiled-view writes for one project: TRAPS.md as a directory makes
    // writeFileSync throw EISDIR on every rebuild attempt (simulates Windows lock).
    const blockedTraps = path.join(vaultT, "projects", projBlocked, "TRAPS.md");
    try {
        if (fs.existsSync(blockedTraps))
            fs.rmSync(blockedTraps, { force: true });
    }
    catch {
        // ignore
    }
    fs.mkdirSync(blockedTraps, { recursive: true });
    const now = new Date().toISOString();
    const changeset = {
        schemaVersion: 1,
        generatedAt: now,
        records: [
            {
                frontmatter: {
                    id: "trap-blocked-1",
                    slug: "trap-blocked-1",
                    kind: "trap",
                    status: "active",
                    source: "agent",
                    created: now,
                    updated: now,
                    project: projBlocked,
                    severity: "high",
                    pathPatterns: ["src/blocked.ts"]
                },
                body: "# Blocked trap\nView rebuild fails but the record must still apply.",
                project: projBlocked
            },
            {
                frontmatter: {
                    id: "trap-healthy-1",
                    slug: "trap-healthy-1",
                    kind: "trap",
                    status: "active",
                    source: "agent",
                    created: now,
                    updated: now,
                    project: projHealthy,
                    severity: "high",
                    pathPatterns: ["src/healthy.ts"]
                },
                body: "# Healthy trap\nMust apply alongside the blocked project.",
                project: projHealthy
            }
        ]
    };
    const result = await applyChangeset(vaultT, changeset);
    assert.strictEqual(result.conflicts, 0);
    assert.ok(result.applied >= 2, `expected applied >= 2, got ${result.applied}`);
    const keptBlocked = await getRecord({ vaultRoot: vaultT, projectId: projBlocked, kind: "trap", id: "trap-blocked-1" });
    assert.ok(keptBlocked, "blocked project's record must still apply despite view-rebuild failure");
    const keptHealthy = await getRecord({ vaultRoot: vaultT, projectId: projHealthy, kind: "trap", id: "trap-healthy-1" });
    assert.ok(keptHealthy, "healthy project's record must apply");
});
test("PR-58 review: isViewRebuildSkip narrows to view-path errors only", () => {
    const viewEisdir = new Error("EISDIR: illegal operation on a directory, open 'C:\\vault\\projects\\p\\TRAPS.md'");
    viewEisdir.code = 'EISDIR';
    assert.equal(isViewRebuildSkip(viewEisdir), true);
    const viewLock = new Error("UNKNOWN: unknown error, open 'C:\\vault\\projects\\p\\TRAPS.md'");
    assert.equal(isViewRebuildSkip(viewLock), true);
    // Same errno on the RECORD path (read-only dir, disk failure) must stay
    // strict so a missing record is never reported as applied.
    const recordEacces = new Error("EACCES: permission denied, open 'C:\\vault\\projects\\p\\traps\\trap-x.md'");
    recordEacces.code = 'EACCES';
    assert.equal(isViewRebuildSkip(recordEacces), false);
    const recordEnoent = new Error("ENOENT: no such file or directory, open 'C:\\vault\\projects\\p\\traps\\trap-x.md'");
    recordEnoent.code = 'ENOENT';
    assert.equal(isViewRebuildSkip(recordEnoent), false);
    assert.equal(isViewRebuildSkip(new Error('boom')), false);
});
test("applyChangeset heals corrupted local file on disk without aborting changeset", async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "memo-sync-corrupt-"));
    const vaultT = path.join(tempDir, "vault");
    const proj = "p-corrupted-test";
    const now = new Date().toISOString();
    t.after(() => {
        closeIndex(vaultT);
        fs.rmSync(tempDir, { recursive: true, force: true });
    });
    initVault({ vaultRoot: vaultT, projectId: proj, displayName: "Corrupt Test" });
    // Create a 0-byte corrupted file on disk
    const trapDir = path.join(vaultT, "projects", proj, "traps");
    fs.mkdirSync(trapDir, { recursive: true });
    const corruptFile = path.join(trapDir, "trap-corrupt-1.md");
    fs.writeFileSync(corruptFile, "", "utf8");
    const changeset = {
        schemaVersion: 1,
        generatedAt: now,
        records: [
            {
                frontmatter: {
                    id: "trap-corrupt-1",
                    kind: "trap",
                    source: "agent",
                    status: "active",
                    created: now,
                    updated: now,
                    project: proj,
                    severity: "high",
                    pathPatterns: ["src/file.ts"]
                },
                body: "# Healed trap\nIncoming valid content.",
                project: proj
            }
        ]
    };
    const result = await applyChangeset(vaultT, changeset);
    assert.strictEqual(result.conflicts, 0);
    assert.strictEqual(result.applied, 1);
    const healed = await getRecord({ vaultRoot: vaultT, projectId: proj, kind: "trap", id: "trap-corrupt-1" });
    assert.ok(healed);
    assert.strictEqual(healed.body, "# Healed trap\nIncoming valid content.");
});
test("applyChangeset heals corrupted local trap even when duplicate pathPatterns exist", async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "memo-sync-corrupt-dup-"));
    const vaultT = path.join(tempDir, "vault");
    const proj = "p-corrupt-dup";
    const now = new Date().toISOString();
    t.after(() => {
        closeIndex(vaultT);
        fs.rmSync(tempDir, { recursive: true, force: true });
    });
    initVault({ vaultRoot: vaultT, projectId: proj, displayName: "Corrupt Dup Test" });
    // Pre-seed an existing active trap with the same pathPatterns and overlapping body
    await upsertRecord({
        vaultRoot: vaultT,
        projectId: proj,
        kind: "trap",
        slug: "trap-existing",
        frontmatter: {
            id: "trap-existing",
            title: "Existing Trap",
            severity: "high",
            pathPatterns: ["src/shared.ts"]
        },
        body: "Shared trap body text about database connection."
    });
    // Create a 0-byte corrupted file on disk for a second trap
    const trapDir = path.join(vaultT, "projects", proj, "traps");
    const corruptFile = path.join(trapDir, "trap-second.md");
    fs.writeFileSync(corruptFile, "", "utf8");
    const changeset = {
        schemaVersion: 1,
        generatedAt: now,
        records: [
            {
                frontmatter: {
                    id: "trap-second",
                    kind: "trap",
                    source: "agent",
                    status: "active",
                    created: now,
                    updated: now,
                    project: proj,
                    severity: "high",
                    pathPatterns: ["src/shared.ts"]
                },
                body: "Shared trap body text about database connection.",
                project: proj
            }
        ]
    };
    const result = await applyChangeset(vaultT, changeset);
    assert.strictEqual(result.conflicts, 0);
    assert.strictEqual(result.applied, 1);
    const healed = await getRecord({ vaultRoot: vaultT, projectId: proj, kind: "trap", id: "trap-second" });
    assert.ok(healed, "corrupted file must be healed directly and not deduplicated into existing trap");
    assert.strictEqual(healed.frontmatter.id, "trap-second");
});
//# sourceMappingURL=sync.test.js.map