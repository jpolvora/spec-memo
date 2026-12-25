import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import { createActivityBus } from "./activity.js";
import { generateStatusHtml, generateLoginHtml, startStatusServer, safeStatusNextPath, renderPromptMarkdownHtml, wrapWikiH2Html } from "./status.js";
import { getPackageVersion } from "./version.js";
import { ensureProjectVault } from "./vault.js";
import { getVaultProjectList } from "./canvas.js";
import { closeIndex } from "./indexer.js";
import { executeTool } from "./tools.js";
import { TOOL_NAMES } from "./types.js";
import { packVaultZip, unpackVaultZip, parseMultipartFormData } from "./status-backup.js";
import { exportVault } from "./backup.js";
import { upsertRecord } from "./store.js";
import { readErrorLogs, logErrorReport, clearErrorLogs } from "./error-logger.js";
import { readVaultConfig } from "./vault.js";
import { resetUnauthorizedLogStateForTests } from "./auth-noise.js";
function countTrapFiles(vaultRoot, projectId) {
    const dir = path.join(vaultRoot, "projects", projectId, "traps");
    if (!fs.existsSync(dir))
        return 0;
    return fs.readdirSync(dir).filter((f) => f.endsWith(".md")).length;
}
/** Inline <script> bodies from generateStatusHtml (excludes src= external). */
function extractInlineScripts(html) {
    const out = [];
    const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    let m;
    while ((m = re.exec(html)) !== null) {
        const attrs = m[1] ?? "";
        if (/\bsrc\s*=/i.test(attrs))
            continue;
        out.push(m[2] ?? "");
    }
    return out;
}
/**
 * Guard against template-literal escape bugs (issue #20): host `\n` inside
 * generateStatusHtml`...` becomes a real newline in browser JS, breaking `/.../` regexes.
 */
function assertStatusInlineScriptsParse(html) {
    const scripts = extractInlineScripts(html);
    assert.ok(scripts.length > 0, "status HTML must embed at least one inline <script>");
    for (const [i, source] of scripts.entries()) {
        // Classic failure mode: `/\n+/g` in a host template becomes `/` + real newline + `+/g`.
        const brokenRegex = source.match(/\/\r?\n[^\/\n]{0,40}\//);
        assert.equal(brokenRegex, null, `inline script[${i}] has a regex that starts with a newline (template \\n escape bug):\n${brokenRegex?.[0]?.slice(0, 120) ?? ""}`);
        try {
            // Parse-only: do not execute status UI side effects.
            // eslint-disable-next-line no-new-func -- intentional syntax check for served HTML
            new Function(source);
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            assert.fail(`inline script[${i}] must be valid JavaScript (issue #20 class): ${msg}`);
        }
    }
}
async function readSseEvents(response, maxEvents = 3, timeoutMs = 3000) {
    const out = [];
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const deadline = Date.now() + timeoutMs;
    try {
        while (out.length < maxEvents && Date.now() < deadline) {
            const remaining = Math.max(1, deadline - Date.now());
            const chunk = await Promise.race([
                reader.read(),
                new Promise((resolve) => setTimeout(() => resolve({ done: true }), remaining))
            ]);
            if (chunk.done)
                break;
            buffer += decoder.decode(chunk.value, { stream: true });
            const parts = buffer.split("\n\n");
            buffer = parts.pop() || "";
            for (const block of parts) {
                const lines = block.split("\n");
                let event = "message";
                let data = "";
                for (const line of lines) {
                    if (line.startsWith("event:"))
                        event = line.slice(6).trim();
                    if (line.startsWith("data:"))
                        data = line.slice(5).trim();
                }
                if (data)
                    out.push({ event, data });
            }
        }
    }
    finally {
        await reader.cancel().catch(() => { });
    }
    return out;
}
test("MCP status monitor", async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "memo-status-test-"));
    const vaultRoot = path.join(tempDir, "vault");
    const projectId = "status-test-proj";
    const savedEnv = {
        auth: process.env.SPEC_MEMO_AUTH_TOKEN,
        sse: process.env.SPEC_MEMO_SSE_TOKEN,
        status: process.env.SPEC_MEMO_STATUS_TOKEN,
        root: process.env.SPEC_MEMO_ROOT,
        errorLog: process.env.SPEC_MEMO_ERROR_LOG
    };
    delete process.env.SPEC_MEMO_AUTH_TOKEN;
    delete process.env.SPEC_MEMO_SSE_TOKEN;
    delete process.env.SPEC_MEMO_STATUS_TOKEN;
    delete process.env.SPEC_MEMO_ROOT;
    delete process.env.SPEC_MEMO_ERROR_LOG;
    t.after(() => {
        if (savedEnv.auth !== undefined)
            process.env.SPEC_MEMO_AUTH_TOKEN = savedEnv.auth;
        else
            delete process.env.SPEC_MEMO_AUTH_TOKEN;
        if (savedEnv.sse !== undefined)
            process.env.SPEC_MEMO_SSE_TOKEN = savedEnv.sse;
        else
            delete process.env.SPEC_MEMO_SSE_TOKEN;
        if (savedEnv.status !== undefined)
            process.env.SPEC_MEMO_STATUS_TOKEN = savedEnv.status;
        else
            delete process.env.SPEC_MEMO_STATUS_TOKEN;
        if (savedEnv.root !== undefined)
            process.env.SPEC_MEMO_ROOT = savedEnv.root;
        else
            delete process.env.SPEC_MEMO_ROOT;
        if (savedEnv.errorLog !== undefined)
            process.env.SPEC_MEMO_ERROR_LOG = savedEnv.errorLog;
        else
            delete process.env.SPEC_MEMO_ERROR_LOG;
        closeIndex(vaultRoot);
        fs.rmSync(tempDir, { recursive: true, force: true });
    });
    ensureProjectVault({
        projectId,
        normalizedRemote: null,
        rootPath: tempDir,
        isGit: false,
        isFallback: true,
        vaultProjectPath: path.join(vaultRoot, "projects", projectId)
    }, vaultRoot);
    const bus = createActivityBus({ capacity: 200 });
    await t.test("generateStatusHtml is self-contained with spec-memo title and backup UI", () => {
        const version = getPackageVersion();
        const html = generateStatusHtml(version);
        assert.ok(html.includes("spec-memo"));
        assert.ok(html.includes("<title>spec-memo"));
        assert.ok(html.includes("(status monitor v" + version + ")"));
        assert.ok(html.includes('id="stat-version"'));
        assert.ok(html.includes('id="stat-clients"'));
        assert.ok(html.includes('id="client-list"'));
        assert.ok(html.includes('Vault Clients'));
        assert.ok(html.includes('data-tab="tab-backups"'));
        assert.ok(html.includes('id="tab-backups"'));
        assert.ok(!html.includes('id="btn-export"'));
        assert.ok(html.includes('id="modal-export"'));
        assert.ok(html.includes('id="modal-import"'));
        assert.ok(!html.includes("cdn.jsdelivr"));
        assert.ok(!html.includes('params.set("token"'));
        assert.ok(!html.includes("?token="));
        assert.ok(html.includes("withCredentials: true"));
        assert.ok(html.includes('credentials: "same-origin"'));
        assert.ok(html.includes('decryption failed'));
        assert.ok(html.includes('incorrect password'));
        assert.ok(!html.includes('url += "?password="'), "inspect password must not be appended to the request URL");
    });
    await t.test("generateStatusHtml includes Memory tab with Hits column and drawer", () => {
        const html = generateStatusHtml(getPackageVersion());
        assert.ok(html.includes('data-tab="tab-memory"'));
        assert.ok(html.includes('id="tab-memory"'));
        assert.ok(html.includes('id="memory-table"'));
        assert.ok(html.includes(">Hits</th>") || html.includes(">Hits</"));
        assert.ok(html.includes("Last hit"));
        assert.ok(html.includes('id="memory-drawer"'));
        assert.ok(html.includes('id="memory-drawer-metadata"'));
        assert.ok(html.includes("/api/records"));
        assert.ok(html.includes("openMemoryDrawer"));
        assert.ok(html.includes('meta-label">Hits</span>') || html.includes("Hits</span>"));
        assert.ok(html.includes('id="memory-explain-toggle"'));
        assert.ok(html.includes('id="memory-query-input"'));
        assert.ok(html.includes("/api/records/search"));
        assert.ok(html.includes("score-bar"));
    });
    await t.test("generateStatusHtml supports ?tab=backups deep link", () => {
        const html = generateStatusHtml(getPackageVersion());
        assert.ok(html.includes('urlParams.get("tab")'));
        assert.ok(html.includes('tabParam === "backups"'));
        assert.ok(html.includes('activateTab("tab-backups")'));
    });
    await t.test("generateStatusHtml includes data-tab=\"tab-wiki\" id=\"tab-wiki\" selector markdown region Regenerate", () => {
        const html = generateStatusHtml(getPackageVersion());
        assert.ok(html.includes('data-tab="tab-wiki"'));
        assert.ok(html.includes('id="tab-wiki"'));
        assert.ok(html.includes('id="wiki-vault-select"'));
        assert.ok(html.includes('id="wiki-view"'));
        assert.ok(html.includes('id="wiki-topic-nav"'));
        assert.ok(html.includes('id="btn-wiki-regenerate"'));
        assert.ok(html.includes("Regenerate"));
    });
    await t.test("Wiki tab script fetches GET /api/wiki?project= uses renderedHtml from server", () => {
        const html = generateStatusHtml(getPackageVersion());
        assert.ok(html.includes("/api/wiki?project="));
        assert.ok(html.includes("data.renderedHtml"));
        assert.ok(html.includes("No wiki has been generated"));
    });
    await t.test("Wiki tab includes topic nav and section deep-link handling", () => {
        const html = generateStatusHtml(getPackageVersion());
        assert.ok(html.includes('id="wiki-topic-nav"'));
        assert.ok(html.includes("urlParams.get(\"section\")") || html.includes("urlParams.get('section')"));
        assert.ok(html.includes("selectWikiSection"));
        assert.ok(html.includes("/api/wiki/section?project="));
    });
    await t.test("Wiki tab keeps wrapWikiH2 as fallback when no catalog", () => {
        const html = generateStatusHtml(getPackageVersion());
        assert.ok(html.includes("<details><summary><h2>"));
        assert.ok(html.includes("wrapWikiH2"));
    });
    await t.test("embedded wiki markdown helper splits on real newlines (fromCharCode 10)", () => {
        const html = generateStatusHtml(getPackageVersion());
        assert.ok(html.includes("escaped.split(String.fromCharCode(10))"));
        const out = renderPromptMarkdownHtml("## Overview\nHello");
        assert.ok(out.includes("<h2>Overview</h2>"));
        assert.ok(out.includes("Hello"));
    });
    await t.test("wrapWikiH2Html collapses h2 sections into details/summary", () => {
        const wrapped = wrapWikiH2Html(renderPromptMarkdownHtml("## Overview\nHello\n## Traps\nWatch WAL"));
        assert.ok(wrapped.includes("<details><summary><h2>Overview</h2></summary>"));
        assert.ok(wrapped.includes("<details><summary><h2>Traps</h2></summary>"));
    });
    await t.test("Regenerate click POSTs /api/wiki/regenerate and disables button while in flight", () => {
        const html = generateStatusHtml(getPackageVersion());
        assert.ok(html.includes("/api/wiki/regenerate"));
        assert.ok(html.includes("wikiRegenBtn.disabled = true"));
        assert.ok(html.includes('method: "POST"'));
        assert.ok(html.includes("if (!res.ok || !data.ok)"));
        assert.ok(html.includes('showBanner((data && data.error) || "Wiki regenerate failed", "error")'));
    });
    await t.test("generateStatusHtml supports ?tab=wiki and project query deep link", () => {
        const html = generateStatusHtml(getPackageVersion());
        assert.ok(html.includes('tabParam === "wiki"'));
        assert.ok(html.includes('activateTab("tab-wiki")'));
        assert.ok(html.includes('urlParams.get("project")'));
    });
    await t.test("generateStatusHtml Wiki tab markers and tab=wiki deep-link analogous to Backups tests", () => {
        const html = generateStatusHtml(getPackageVersion());
        assert.ok(html.includes('data-tab="tab-wiki"'));
        assert.ok(html.includes('id="tab-wiki"'));
        assert.ok(html.includes('activateTab("tab-wiki")'));
    });
    await t.test("generateStatusHtml Vaults tab markers and tab=vaults deep-link", () => {
        const html = generateStatusHtml(getPackageVersion());
        assert.ok(html.includes('data-tab="tab-vaults"'));
        assert.ok(html.includes('id="tab-vaults"'));
        assert.ok(html.includes('activateTab("tab-vaults")'));
        assert.ok(html.includes('tabParam === "vaults"'));
        assert.ok(html.includes('vaultActionButton("unalias"'));
        assert.ok(html.includes('id="modal-vault-action"'));
        assert.ok(html.includes('data-vault-action="sync"'));
        const handlerStart = html.indexOf("const vaultsTbody");
        const handlerEnd = html.indexOf("const btnVaultsRefresh");
        assert.ok(handlerStart >= 0 && handlerEnd > handlerStart);
        const handler = html.slice(handlerStart, handlerEnd);
        assert.ok(!handler.includes("window.prompt"));
        assert.ok(!handler.includes("window.confirm"));
        assert.ok(html.includes("display: flex; flex-wrap: wrap; gap:"));
        assert.ok(html.includes(".vault-actions button {"));
        assert.ok(html.includes("width: auto;"));
        assert.ok(html.includes('.vault-actions button[data-vault-action="sync"]'));
        assert.ok(html.includes('.vault-actions button[data-vault-action="delete"]'));
        assert.ok(html.includes('.vault-actions button[data-vault-action="unalias"]'));
    });
    await t.test("generateStatusHtml loadVaults accepts GET /api/vaults array payload", () => {
        const html = generateStatusHtml(getPackageVersion());
        assert.match(html, /vaults = Array\.isArray\(data\) \? data : \(data\.vaults \|\| \[\]\)/, "loadVaults must treat a JSON array as the project list (GET /api/vaults is not { vaults: [...] })");
    });
    await t.test("generateStatusHtml inline scripts parse (no template-escape SyntaxError)", () => {
        const html = generateStatusHtml(getPackageVersion());
        assertStatusInlineScriptsParse(html);
        // Canary for the known prompts-snippet line (issue #20)
        assert.ok(html.includes("p.body.replace(/\\n+/g, ' ')"), "prompt snippet regex must emit /\\n+/g to the browser");
        assert.ok(!/p\.body\.replace\(\/\n\+\/g/.test(html), "prompt snippet regex must not contain a literal newline");
    });
    await t.test("assertStatusInlineScriptsParse rejects broken template-escape regex", () => {
        const broken = "<html><script>const snippet = p.body.replace(/\n+/g, ' ');</script></html>";
        assert.throws(() => assertStatusInlineScriptsParse(broken), /embedded newline|valid JavaScript|template/i);
    });
    await t.test("refuses non-loopback host without auth token", () => {
        assert.throws(() => startStatusServer({ activityBus: bus, host: "192.168.1.50", port: 0, vaultRoot }), /Refusing to bind status monitor/);
    });
    const statusInstance = await startStatusServer({
        vaultRoot,
        port: 0,
        host: "127.0.0.1",
        activityBus: bus,
        getMcp: () => ({ host: "127.0.0.1", port: 3000, activeTransports: 0, available: true })
    });
    t.after(async () => {
        bus.close();
        await statusInstance.close();
    });
    const baseUrl = statusInstance.url;
    await t.test("serves HTML and JSON status, clients, and vaults", async () => {
        bus.registerClient({
            id: "test-client-1",
            ip: "127.0.0.1",
            clientName: "spec-memo-remote-proxy",
            clientType: "proxy",
            projectId,
            lastOperation: "mcp:bootstrap"
        });
        const htmlRes = await fetch(`${baseUrl}/`);
        assert.strictEqual(htmlRes.status, 200);
        assert.match(htmlRes.headers.get("content-type") || "", /text\/html/);
        const html = await htmlRes.text();
        assert.ok(html.includes("Status Monitor"));
        assert.ok(html.includes("(status monitor v"));
        const statusRes = await fetch(`${baseUrl}/api/status`);
        assert.strictEqual(statusRes.status, 200);
        const status = await statusRes.json();
        assert.strictEqual(status.status, "ok");
        assert.strictEqual(status.service, "spec-memo-status-monitor");
        assert.strictEqual(status.version, getPackageVersion());
        assert.ok(typeof status.uptimeMs === "number");
        assert.ok(typeof status.eventsBuffered === "number");
        assert.strictEqual(status.activeClientsCount, 1);
        assert.ok(Array.isArray(status.clients));
        assert.ok(status.mcp && status.mcp.available);
        const clientsRes = await fetch(`${baseUrl}/api/clients`);
        assert.strictEqual(clientsRes.status, 200);
        const clientsData = await clientsRes.json();
        assert.ok(Array.isArray(clientsData.clients));
        assert.strictEqual(clientsData.clients[0].clientName, "spec-memo-remote-proxy");
        assert.strictEqual(clientsData.clients[0].clientType, "proxy");
        const vaultsRes = await fetch(`${baseUrl}/api/vaults`);
        assert.strictEqual(vaultsRes.status, 200);
        const vaults = await vaultsRes.json();
        assert.ok(vaults.some((v) => v.id === projectId));
        const row = vaults.find((v) => v.id === projectId);
        assert.ok(row);
        assert.ok(typeof row.recordCount === 'number');
    });
    await t.test("POST /api/vaults/alias and merge endpoints", async () => {
        const createA = await fetch(`${baseUrl}/api/vaults/create`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: 'alias-src-test', displayName: 'Alias Src' })
        });
        assert.strictEqual(createA.status, 201);
        const createB = await fetch(`${baseUrl}/api/vaults/create`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: 'alias-tgt-test', displayName: 'Alias Tgt' })
        });
        assert.strictEqual(createB.status, 201);
        const badAlias = await fetch(`${baseUrl}/api/vaults/alias`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ from: 'alias-src-test', to: 'alias-src-test' })
        });
        assert.strictEqual(badAlias.status, 400);
        const okAlias = await fetch(`${baseUrl}/api/vaults/alias`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ from: 'alias-src-test', to: 'alias-tgt-test' })
        });
        assert.strictEqual(okAlias.status, 200);
        const aliasBody = await okAlias.json();
        assert.strictEqual(aliasBody.ok, true);
        assert.ok(!JSON.stringify(aliasBody).includes(vaultRoot));
        const delAlias = await fetch(`${baseUrl}/api/vaults/alias`, {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ from: 'alias-src-test' })
        });
        assert.strictEqual(delAlias.status, 200);
        const delBody = await delAlias.json();
        assert.strictEqual(delBody.from, 'alias-src-test');
        const delMissing = await fetch(`${baseUrl}/api/vaults/alias`, {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ from: 'alias-src-test' })
        });
        assert.strictEqual(delMissing.status, 404);
        const mergeBad = await fetch(`${baseUrl}/api/vaults/merge`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sources: [], target: 'alias-tgt-test' })
        });
        assert.strictEqual(mergeBad.status, 400);
    });
    await t.test("POST /api/vaults/sync happy path, 400 invalid direction, missing channel", async () => {
        const missing = await fetch(`${baseUrl}/api/vaults/sync`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: projectId, direction: "both", dryRun: true, prefer: "local" })
        });
        assert.strictEqual(missing.status, 400);
        const missingBody = await missing.json();
        assert.match(String(missingBody.error || ""), /hybrid remote or vaultGit\.enabled/i);
        assert.ok(!JSON.stringify(missingBody).includes(vaultRoot));
        const badDir = await fetch(`${baseUrl}/api/vaults/sync`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: projectId, direction: "sideways" })
        });
        assert.strictEqual(badDir.status, 400);
        const noId = await fetch(`${baseUrl}/api/vaults/sync`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ direction: "both" })
        });
        assert.strictEqual(noId.status, 400);
        const configPath = path.join(vaultRoot, "config.json");
        const prev = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "{}";
        const parsed = JSON.parse(prev || "{}");
        parsed.vaultGit = { ...(typeof parsed.vaultGit === "object" && parsed.vaultGit ? parsed.vaultGit : {}), enabled: true };
        fs.writeFileSync(configPath, JSON.stringify(parsed, null, 2));
        try {
            const okSync = await fetch(`${baseUrl}/api/vaults/sync`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ id: projectId, direction: "both", dryRun: true, prefer: "local" })
            });
            assert.strictEqual(okSync.status, 200);
            const okBody = await okSync.json();
            assert.strictEqual(okBody.ok, true);
            assert.strictEqual(okBody.id, projectId);
            assert.strictEqual(okBody.direction, "both");
            assert.ok(okBody.vaultGit);
            assert.ok(!JSON.stringify(okBody).includes(vaultRoot));
            const events = bus.list();
            assert.ok(events.some((e) => e.path === "/api/vaults/sync" && e.kind === "write"));
            // Failure propagation: when hybrid mode is enabled with an unreachable remote, syncDual fails and returns HTTP 502 with ok: false
            parsed.mode = "hybrid";
            parsed.remote = { url: "http://127.0.0.1:1" };
            parsed.vaultGit = { enabled: false };
            fs.writeFileSync(configPath, JSON.stringify(parsed, null, 2));
            const failSync = await fetch(`${baseUrl}/api/vaults/sync`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ id: projectId, direction: "both", dryRun: true, prefer: "local" })
            });
            assert.strictEqual(failSync.status, 502);
            const failBody = await failSync.json();
            assert.strictEqual(failBody.ok, false);
            assert.strictEqual(failBody.id, projectId);
            assert.strictEqual(failBody.direction, "both");
            assert.ok(failBody.error);
            const failEvents = bus.list();
            assert.ok(failEvents.some((e) => e.path === "/api/vaults/sync" && e.statusCode === 502 && e.ok === false));
        }
        finally {
            fs.writeFileSync(configPath, prev);
        }
    });
    await t.test("GET /api/vaults on pristine vaultRoot does not scaffold config (AC24)", async () => {
        const pristine = fs.mkdtempSync(path.join(os.tmpdir(), "status-pristine-"));
        try {
            const before = fs.readdirSync(pristine);
            const list = getVaultProjectList(pristine);
            assert.deepEqual(list, []);
            assert.deepStrictEqual(fs.readdirSync(pristine).sort(), before.sort());
            assert.ok(!fs.existsSync(path.join(pristine, "config.json")));
        }
        finally {
            fs.rmSync(pristine, { recursive: true, force: true });
        }
    });
    await t.test("GET /api/wiki?project= returns 200 sanitized JSON; missing file exists:false markdown:\"\"", async () => {
        const res = await fetch(`${baseUrl}/api/wiki?project=${encodeURIComponent(projectId)}`);
        assert.strictEqual(res.status, 200);
        const body = await res.json();
        assert.strictEqual(body.projectId, projectId);
        assert.strictEqual(body.exists, false);
        assert.strictEqual(body.markdown, "");
        assert.strictEqual(body.lastGenerated, null);
        assert.strictEqual(body.renderedHtml, "");
        const serialized = JSON.stringify(body);
        assert.ok(!serialized.includes(vaultRoot), "must not leak absolute vault paths");
    });
    await t.test("GET /api/wiki without project or project=all returns 400", async () => {
        const missing = await fetch(`${baseUrl}/api/wiki`);
        assert.strictEqual(missing.status, 400);
        const missingBody = await missing.json();
        assert.match(missingBody.error || "", /projectId/i);
        const allRes = await fetch(`${baseUrl}/api/wiki?project=all`);
        assert.strictEqual(allRes.status, 400);
    });
    await t.test("GET /api/wiki unknown projectId returns 404 and does not mkdir", async () => {
        const unknown = "wiki-unknown-no-dir";
        const res = await fetch(`${baseUrl}/api/wiki?project=${encodeURIComponent(unknown)}`);
        assert.strictEqual(res.status, 404);
        const body = await res.json();
        assert.strictEqual(body.error, "Not found");
        assert.ok(!fs.existsSync(path.join(vaultRoot, "projects", unknown)));
    });
    await t.test("GET/POST wiki rejects projectId path traversal with 400", async () => {
        const getRes = await fetch(`${baseUrl}/api/wiki?project=${encodeURIComponent("../etc")}`);
        assert.strictEqual(getRes.status, 400);
        const postRes = await fetch(`${baseUrl}/api/wiki/regenerate`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ projectId: "..\\\\..\\\\etc" })
        });
        assert.strictEqual(postRes.status, 400);
    });
    await t.test("POST /api/wiki/regenerate persists WIKI.md and returns 200 ok without absolute vault paths", async () => {
        const res = await fetch(`${baseUrl}/api/wiki/regenerate`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ projectId })
        });
        assert.strictEqual(res.status, 200);
        const body = await res.json();
        assert.strictEqual(body.ok, true);
        assert.strictEqual(body.projectId, projectId);
        assert.strictEqual(body.aiPolished, false);
        assert.ok(typeof body.lastGenerated === "string");
        assert.ok(!JSON.stringify(body).includes(vaultRoot));
        assert.ok(fs.existsSync(path.join(vaultRoot, "projects", projectId, "WIKI.md")));
        const wikiRes = await fetch(`${baseUrl}/api/wiki?project=${encodeURIComponent(projectId)}`);
        assert.strictEqual(wikiRes.status, 200);
        const wikiBody = await wikiRes.json();
        assert.strictEqual(wikiBody.exists, true);
        assert.ok(wikiBody.renderedHtml.includes("<details><summary><h2>"), `expected wrapped h2 HTML, got: ${wikiBody.renderedHtml.slice(0, 400)}`);
        assert.ok(wikiBody.renderedHtml.includes("Overview"));
        const wikiFile = path.join(vaultRoot, "projects", projectId, "WIKI.md");
        const prevWiki = fs.readFileSync(wikiFile, "utf8");
        fs.writeFileSync(wikiFile, `${prevWiki}\nSee ${vaultRoot} operator-home\n`, "utf8");
        const leakRes = await fetch(`${baseUrl}/api/wiki?project=${encodeURIComponent(projectId)}`);
        assert.strictEqual(leakRes.status, 200);
        const leakBody = await leakRes.json();
        assert.ok(!leakBody.renderedHtml.includes(vaultRoot), "wiki HTML must not echo the vault path");
        fs.writeFileSync(wikiFile, prevWiki, "utf8");
    });
    await t.test("round 3: /api/wiki renderedHtml and markdown carry the untrusted fence", async () => {
        const regen = await fetch(`${baseUrl}/api/wiki/regenerate`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ projectId })
        });
        assert.strictEqual(regen.status, 200);
        const res = await fetch(`${baseUrl}/api/wiki?project=${encodeURIComponent(projectId)}`);
        assert.strictEqual(res.status, 200);
        const body = await res.json();
        assert.ok(body.markdown?.startsWith("<!-- spec-memo-untrusted-begin -->"), "wiki markdown fenced");
        assert.ok(body.renderedHtml?.startsWith("<!-- spec-memo-untrusted-begin -->"), "wiki renderedHtml fenced");
        assert.ok(body.renderedHtml?.includes("<!-- spec-memo-untrusted-end -->"));
    });
    await t.test("GET /api/wiki/section returns 200 for known h2 slug and 404 Not found for unknown id", async () => {
        const okRes = await fetch(`${baseUrl}/api/wiki/section?project=${encodeURIComponent(projectId)}&id=overview`);
        assert.strictEqual(okRes.status, 200);
        const section = await okRes.json();
        assert.strictEqual(section.id, "overview");
        assert.ok(section.title.toLowerCase().includes("overview"));
        const missing = await fetch(`${baseUrl}/api/wiki/section?project=${encodeURIComponent(projectId)}&id=not-a-section`);
        assert.strictEqual(missing.status, 404);
        const missBody = await missing.json();
        assert.strictEqual(missBody.error, "Not found");
    });
    await t.test("POST regenerate without/empty/all projectId returns 400 and writes no files", async () => {
        const marker = path.join(vaultRoot, "projects", projectId, "WIKI.md");
        const before = fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : "";
        for (const payload of [{}, { projectId: "" }, { projectId: "all" }]) {
            const res = await fetch(`${baseUrl}/api/wiki/regenerate`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload)
            });
            assert.strictEqual(res.status, 400, JSON.stringify(payload));
        }
        const after = fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : "";
        assert.strictEqual(after, before);
    });
    await t.test("POST regenerate unknown projectId returns 404 and does not mkdir project", async () => {
        const unknown = "wiki-missing-proj-dir";
        const res = await fetch(`${baseUrl}/api/wiki/regenerate`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ projectId: unknown })
        });
        assert.strictEqual(res.status, 404);
        const body = await res.json();
        assert.strictEqual(body.error, "Not found");
        assert.ok(!fs.existsSync(path.join(vaultRoot, "projects", unknown)));
    });
    await t.test("status read-only routes do not mutate vault records", async () => {
        const before = countTrapFiles(vaultRoot, projectId);
        await fetch(`${baseUrl}/api/status`);
        await fetch(`${baseUrl}/api/vaults`);
        await fetch(`${baseUrl}/api/events`);
        const after = countTrapFiles(vaultRoot, projectId);
        assert.strictEqual(before, after);
    });
    await t.test("filters /api/events by project", async () => {
        bus.capture({
            type: "tool",
            kind: "read",
            ok: true,
            durationMs: 1,
            summary: "proj-a search",
            tool: "search",
            projectId: "proj-a"
        });
        bus.capture({
            type: "tool",
            kind: "read",
            ok: true,
            durationMs: 1,
            summary: "proj-b search",
            tool: "search",
            projectId: "proj-b"
        });
        bus.capture({
            type: "http",
            kind: "meta",
            ok: true,
            durationMs: 1,
            summary: "GET /health 200",
            method: "GET",
            path: "/health",
            statusCode: 200
        });
        const res = await fetch(`${baseUrl}/api/events?project=proj-a`);
        const body = await res.json();
        assert.ok(body.events.every((e) => !e.projectId || e.projectId === "proj-a" || e.type === "http"));
        assert.ok(body.events.some((e) => e.type === "http"));
    });
    await t.test("streams snapshot and live activity over SSE", async () => {
        const ac = new AbortController();
        const streamRes = await fetch(`${baseUrl}/api/events/stream`, { signal: ac.signal });
        assert.strictEqual(streamRes.status, 200);
        assert.match(streamRes.headers.get("content-type") || "", /text\/event-stream/);
        const events = await readSseEvents(streamRes, 1, 2000);
        ac.abort();
        assert.ok(events.some((e) => e.event === "snapshot"));
        bus.capture({
            type: "tool",
            kind: "write",
            ok: true,
            durationMs: 3,
            summary: "live upsert",
            tool: "upsert",
            projectId
        });
        const ac2 = new AbortController();
        const stream2 = await fetch(`${baseUrl}/api/events/stream?afterSeq=0`, { signal: ac2.signal });
        const live = await readSseEvents(stream2, 5, 3000);
        ac2.abort();
        assert.ok(live.some((e) => (e.event === "snapshot" || e.event === "activity") &&
            e.data.includes("live upsert")));
    });
    await t.test("afterSeq skips snapshot replay for older events", async () => {
        const currentMax = bus.list().reduce((m, e) => Math.max(m, e.seq), 0);
        const ac = new AbortController();
        const streamRes = await fetch(`${baseUrl}/api/events/stream?afterSeq=${currentMax}`, { signal: ac.signal });
        const events = await readSseEvents(streamRes, 1, 1500);
        ac.abort();
        const snapshot = events.find((e) => e.event === "snapshot");
        if (snapshot) {
            const parsed = JSON.parse(snapshot.data);
            assert.strictEqual(parsed.length, 0);
        }
    });
    await t.test("returns 404 JSON for unknown paths", async () => {
        const res = await fetch(`${baseUrl}/api/unknown`);
        assert.strictEqual(res.status, 404);
        const body = await res.json();
        assert.strictEqual(body.error, "Not found");
    });
    await t.test("GET /favicon.ico and /robots.txt return silent 204 (AC5)", async () => {
        const errBefore = readErrorLogs(vaultRoot);
        for (const p of [
            "/favicon.ico",
            "/robots.txt",
            "/json/version",
            "/.well-known/appspecific/com.chrome.devtools.json"
        ]) {
            const res = await fetch(`${baseUrl}${p}`);
            assert.strictEqual(res.status, 204);
            assert.strictEqual(await res.text(), "");
        }
        assert.strictEqual(readErrorLogs(vaultRoot), errBefore);
    });
    await t.test("silent probes stay silent while real unknown routes stay loud (issue #68)", async () => {
        const errBefore = readErrorLogs(vaultRoot);
        for (const p of ["/json/version", "/.well-known/appspecific/com.chrome.devtools.json"]) {
            const res = await fetch(`${baseUrl}${p}`);
            assert.strictEqual(res.status, 204);
        }
        assert.strictEqual(readErrorLogs(vaultRoot), errBefore);
        const loud = await fetch(`${baseUrl}/definitely-not-a-probe`);
        assert.strictEqual(loud.status, 404);
        assert.ok(readErrorLogs(vaultRoot).length > errBefore.length);
        assert.ok(readErrorLogs(vaultRoot).includes("Route not found"));
    });
    await t.test("GET /api/records returns memory list with hits and is read-only", async () => {
        const proj = fs.mkdtempSync(path.join(os.tmpdir(), "spec-memo-status-hit-proj-"));
        fs.mkdirSync(path.join(proj, ".git"), { recursive: true });
        try {
            await upsertRecord({
                cwd: proj,
                vaultRoot,
                kind: "trap",
                slug: "status-hit",
                frontmatter: {
                    id: "trap-status-hit",
                    title: "Status hit row",
                    pathPatterns: ["src/**"],
                    hits: 6,
                    lastHit: "2026-09-02T12:00:00.000Z"
                },
                body: "Status memory hit body"
            });
            const res = await fetch(`${baseUrl}/api/records?sort=hits&limit=50`);
            assert.strictEqual(res.status, 200);
            const body = await res.json();
            assert.ok(Array.isArray(body.records));
            const row = body.records.find((r) => r.id === "trap-status-hit");
            assert.ok(row, "expected trap-status-hit in /api/records");
            assert.strictEqual(row.hits, 6);
            assert.ok(row.occurrences >= 1);
            assert.ok("lastHit" in row);
            assert.ok("updated" in row);
            for (let i = 0; i < 10; i++) {
                await fetch(`${baseUrl}/api/records?sort=hits`);
            }
            const again = await fetch(`${baseUrl}/api/records?sort=hits`);
            const againBody = await again.json();
            const againRow = againBody.records.find((r) => r.id === "trap-status-hit");
            assert.strictEqual(againRow?.hits, 6);
        }
        finally {
            fs.rmSync(proj, { recursive: true, force: true });
        }
    });
    await t.test("GET /api/records/search returns FTS hits with explain", async () => {
        await upsertRecord({
            vaultRoot,
            projectId,
            kind: "trap",
            slug: "status-search",
            frontmatter: {
                id: "trap-status-search",
                title: "SQLite WAL locking trap",
                severity: "high",
                pathPatterns: ["src/**/*.ts"]
            },
            body: "Close SQLite before unlink on Windows to avoid WAL lock errors."
        });
        const res = await fetch(`${baseUrl}/api/records/search?project=${encodeURIComponent(projectId)}&q=sqlite&explain=true&sort=relevance&limit=10`);
        assert.strictEqual(res.status, 200);
        const body = await res.json();
        assert.ok(Array.isArray(body.hits));
        assert.ok(body.hits.length >= 1);
        const hit = body.hits.find((h) => h.id === "trap-status-search");
        assert.ok(hit, "expected trap-status-search in search hits");
        assert.ok(hit.explain);
        assert.ok(typeof hit.explain.finalScore === "number");
        assert.ok(typeof hit.explain.ftsBm25 === "number");
    });
    await t.test("GET /api/records returns 401 when auth token configured", async () => {
        const authBus = createActivityBus();
        const authServer = await startStatusServer({
            vaultRoot,
            port: 0,
            host: "127.0.0.1",
            authToken: "records-secret",
            activityBus: authBus
        });
        try {
            const unauth = await fetch(`${authServer.url}/api/records`);
            assert.strictEqual(unauth.status, 401);
            const wikiGet = await fetch(`${authServer.url}/api/wiki?project=${encodeURIComponent(projectId)}`);
            assert.strictEqual(wikiGet.status, 401);
            const wikiPost = await fetch(`${authServer.url}/api/wiki/regenerate`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ projectId })
            });
            assert.strictEqual(wikiPost.status, 401);
            const auth = await fetch(`${authServer.url}/api/records`, {
                headers: { Authorization: "Bearer records-secret" }
            });
            assert.strictEqual(auth.status, 200);
        }
        finally {
            authBus.close();
            await authServer.close();
        }
    });
    await t.test("unauthorized GET/POST wiki routes return 401 JSON when auth token configured", async () => {
        const authBus = createActivityBus();
        const authServer = await startStatusServer({
            vaultRoot,
            port: 0,
            host: "127.0.0.1",
            authToken: "wiki-secret",
            activityBus: authBus
        });
        try {
            const getUnauth = await fetch(`${authServer.url}/api/wiki?project=${encodeURIComponent(projectId)}`);
            assert.strictEqual(getUnauth.status, 401);
            const getBody = await getUnauth.json();
            assert.ok(getBody.error);
            const postUnauth = await fetch(`${authServer.url}/api/wiki/regenerate`, {
                method: "POST",
                headers: { "Content-Type": "application/json", Authorization: "Bearer wrong" },
                body: JSON.stringify({ projectId })
            });
            assert.strictEqual(postUnauth.status, 401);
            const okGet = await fetch(`${authServer.url}/api/wiki?project=${encodeURIComponent(projectId)}`, {
                headers: { Authorization: "Bearer wiki-secret" }
            });
            assert.strictEqual(okGet.status, 200);
        }
        finally {
            authBus.close();
            await authServer.close();
        }
    });
    await t.test("enforces auth token on API routes when configured", async () => {
        const authBus = createActivityBus();
        const authServer = await startStatusServer({
            vaultRoot,
            port: 0,
            host: "127.0.0.1",
            authToken: "status-secret",
            activityBus: authBus
        });
        try {
            const unauth = await fetch(`${authServer.url}/api/status`);
            assert.strictEqual(unauth.status, 401);
            const auth = await fetch(`${authServer.url}/api/status`, {
                headers: { Authorization: "Bearer status-secret" }
            });
            assert.strictEqual(auth.status, 200);
            const stream = await fetch(`${authServer.url}/api/events/stream?token=status-secret`);
            assert.strictEqual(stream.status, 200);
            stream.body?.cancel().catch(() => { });
        }
        finally {
            authBus.close();
            await authServer.close();
        }
    });
    await t.test("login page redirects unauthenticated / and accepts token cookie", async () => {
        const loginHtml = generateLoginHtml("0.0.0-test");
        assert.ok(loginHtml.includes('type="password"'));
        assert.ok(loginHtml.includes('autocomplete="current-password"'));
        assert.ok(loginHtml.includes('autocomplete="username"'));
        assert.ok(loginHtml.includes('name="password"'));
        assert.ok(generateStatusHtml("0.0.0-test").includes("apiFetch"));
        assert.ok(loginHtml.includes('!next.startsWith("//")'), "login HTML must reject protocol-relative next");
        assert.equal(safeStatusNextPath("/"), "/");
        assert.equal(safeStatusNextPath("/index.html"), "/index.html");
        assert.equal(safeStatusNextPath("//evil.example"), "/");
        assert.equal(safeStatusNextPath("https://evil.example"), "/");
        assert.equal(safeStatusNextPath("\\evil"), "/");
        assert.equal(safeStatusNextPath(null), "/");
        const authBus = createActivityBus();
        const authServer = await startStatusServer({
            vaultRoot,
            port: 0,
            host: "127.0.0.1",
            authToken: "login-secret",
            activityBus: authBus
        });
        try {
            const root = await fetch(`${authServer.url}/`, { redirect: "manual" });
            assert.strictEqual(root.status, 302);
            assert.match(String(root.headers.get("location") || ""), /\/login/);
            const deepLink = await fetch(`${authServer.url}/?project=my-repo`, { redirect: "manual" });
            assert.strictEqual(deepLink.status, 302);
            const deepLoc = String(deepLink.headers.get("location") || "");
            const deepUrl = new URL(deepLoc, authServer.url);
            assert.equal(deepUrl.pathname, "/login");
            const nextAfterLogin = deepUrl.searchParams.get("next") || "";
            assert.match(nextAfterLogin, /project=my-repo/);
            assert.ok(!nextAfterLogin.includes("token="));
            const loginPage = await fetch(`${authServer.url}/login`);
            assert.strictEqual(loginPage.status, 200);
            const loginBody = await loginPage.text();
            assert.ok(loginBody.includes('type="password"'));
            assert.ok(loginBody.includes("Access token"));
            const bad = await fetch(`${authServer.url}/api/auth/login`, {
                method: "POST",
                headers: { "Content-Type": "application/json", Accept: "application/json" },
                body: JSON.stringify({ token: "wrong" })
            });
            assert.strictEqual(bad.status, 401);
            const good = await fetch(`${authServer.url}/api/auth/login`, {
                method: "POST",
                headers: { "Content-Type": "application/json", Accept: "application/json" },
                body: JSON.stringify({ token: "login-secret" })
            });
            assert.strictEqual(good.status, 200);
            const setCookie = String(good.headers.get("set-cookie") || "");
            assert.match(setCookie, /spec_memo_status_token=/);
            assert.match(setCookie, /HttpOnly/i);
            const cookie = setCookie.split(";")[0];
            const authedRoot = await fetch(`${authServer.url}/`, {
                headers: { Cookie: cookie },
                redirect: "manual"
            });
            assert.strictEqual(authedRoot.status, 200);
            const page = await authedRoot.text();
            assert.ok(page.includes("MCP Status Monitor") || page.includes("spec-memo"));
            const api = await fetch(`${authServer.url}/api/status`, {
                headers: { Cookie: cookie }
            });
            assert.strictEqual(api.status, 200);
            const streamCookie = await fetch(`${authServer.url}/api/events/stream`, {
                headers: { Cookie: cookie }
            });
            assert.strictEqual(streamCookie.status, 200);
            streamCookie.body?.cancel().catch(() => { });
            const conflict = await fetch(`${authServer.url}/api/status?token=stale-wrong`, {
                headers: { Cookie: cookie }
            });
            assert.strictEqual(conflict.status, 200);
            const promote = await fetch(`${authServer.url}/?project=my-repo&token=login-secret`, {
                redirect: "manual"
            });
            assert.strictEqual(promote.status, 302);
            const loc = String(promote.headers.get("location") || "");
            assert.match(loc, /project=my-repo/);
            assert.ok(!loc.includes("token="));
        }
        finally {
            authBus.close();
            await authServer.close();
        }
    });
    // --- Export and Import HTTP API Tests ---
    await t.test("POST /api/vaults/export validates projectId", async () => {
        const resUnknown = await fetch(`${baseUrl}/api/vaults/export`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ projectId: "non-existent-proj" })
        });
        assert.strictEqual(resUnknown.status, 400);
        const bodyUnknown = await resUnknown.json();
        assert.strictEqual(bodyUnknown.error, "Unknown projectId");
        const resEmpty = await fetch(`${baseUrl}/api/vaults/export`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({})
        });
        assert.strictEqual(resEmpty.status, 400);
        const emptyBody = await resEmpty.json();
        assert.strictEqual(emptyBody.error, "confirmFullBackup required for full backup");
    });
    await t.test("POST /api/vaults/export returns valid zip archive with vault-backup.json", async () => {
        // Add a record to export
        await upsertRecord({
            vaultRoot,
            projectId,
            kind: "trap",
            slug: "export-test-trap",
            frontmatter: {
                id: "trap-export-test-trap",
                title: "Export Test Trap",
                severity: "medium"
            },
            body: "# Export Test\nMust be exported cleanly."
        });
        const res = await fetch(`${baseUrl}/api/vaults/export`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ projectId })
        });
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.headers.get("content-type"), "application/zip");
        const contentDisp = res.headers.get("content-disposition") || "";
        assert.ok(contentDisp.includes(`spec-memo-vault-${projectId}-`));
        assert.ok(contentDisp.endsWith(".zip\""));
        const zipBuffer = Buffer.from(await res.arrayBuffer());
        assert.ok(zipBuffer.length > 0);
        const jsonStr = unpackVaultZip(zipBuffer);
        const parsed = JSON.parse(jsonStr);
        assert.strictEqual(parsed.format, "spec-memo-vault-v1");
        assert.strictEqual(parsed.projects[0].projectId, projectId);
        assert.ok(parsed.projects[0].records.some((r) => r.relativePath.includes("export-test-trap.md")));
        // Verify activity event captured
        const events = bus.list({ projectId });
        assert.ok(events.some((e) => e.type === "system" && e.kind === "write" && e.summary.includes("export vault")));
    });
    await t.test("POST /api/vaults/export with password creates encrypted archive", async () => {
        const res = await fetch(`${baseUrl}/api/vaults/export`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ projectId, password: "test-export-pass" })
        });
        assert.strictEqual(res.status, 200);
        const zipBuffer = Buffer.from(await res.arrayBuffer());
        const jsonStr = unpackVaultZip(zipBuffer);
        const parsed = JSON.parse(jsonStr);
        assert.strictEqual(parsed.format, "spec-memo-encrypted-vault-v1");
        assert.strictEqual(parsed.cipher, "aes-256-gcm");
    });
    await t.test("POST /api/vaults/import handles errors and restores records", async () => {
        // 1. Non-multipart
        const resNoMultipart = await fetch(`${baseUrl}/api/vaults/import`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ foo: "bar" })
        });
        assert.strictEqual(resNoMultipart.status, 400);
        // Helper to build multipart buffer
        function makeMultipart(boundary, parts) {
            const chunks = [];
            for (const p of parts) {
                chunks.push(Buffer.from(`--${boundary}\r\n`));
                if (p.filename !== undefined) {
                    chunks.push(Buffer.from(`Content-Disposition: form-data; name="${p.name}"; filename="${p.filename}"\r\n`));
                    chunks.push(Buffer.from(`Content-Type: ${p.contentType || "application/octet-stream"}\r\n\r\n`));
                }
                else {
                    chunks.push(Buffer.from(`Content-Disposition: form-data; name="${p.name}"\r\n\r\n`));
                }
                chunks.push(Buffer.isBuffer(p.data) ? p.data : Buffer.from(p.data, "utf8"));
                chunks.push(Buffer.from("\r\n"));
            }
            chunks.push(Buffer.from(`--${boundary}--\r\n`));
            return Buffer.concat(chunks);
        }
        const boundary = "---------------------------testboundary123";
        // 2. Missing archive file
        const bodyMissingFile = makeMultipart(boundary, [{ name: "password", data: "somepass" }]);
        const resMissing = await fetch(`${baseUrl}/api/vaults/import`, {
            method: "POST",
            headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
            body: bodyMissingFile
        });
        assert.strictEqual(resMissing.status, 400);
        // 3. Non-zip file
        const bodyNonZip = makeMultipart(boundary, [{ name: "archive", filename: "test.txt", data: "not a zip file" }]);
        const resNonZip = await fetch(`${baseUrl}/api/vaults/import`, {
            method: "POST",
            headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
            body: bodyNonZip
        });
        assert.strictEqual(resNonZip.status, 400);
        // 4. Valid ZIP export and re-import into a new project
        const importedProjId = "restored-proj-1";
        const exportData = await exportVault({ vaultRoot, projectId });
        // Modify project id in payload to test restore under restored-proj-1
        const rawArchive = JSON.parse(exportData.payload);
        rawArchive.projects[0].projectId = importedProjId;
        const testZip = packVaultZip(JSON.stringify(rawArchive));
        const bodyValid = makeMultipart(boundary, [{ name: "archive", filename: "backup.zip", data: testZip }]);
        const resValid = await fetch(`${baseUrl}/api/vaults/import`, {
            method: "POST",
            headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
            body: bodyValid
        });
        assert.strictEqual(resValid.status, 200);
        const validJson = await resValid.json();
        assert.strictEqual(validJson.ok, true);
        assert.strictEqual(validJson.restoredProjectsCount, 1);
        assert.ok(validJson.restoredProjects.includes(importedProjId));
        // Verify restored project exists in vault project list
        const vaultsAfter = await (await fetch(`${baseUrl}/api/vaults`)).json();
        assert.ok(vaultsAfter.some((v) => v.id === importedProjId));
        // 5. Encrypted archive import with password
        const encExport = await exportVault({ vaultRoot, projectId, password: "secret-import-pass" });
        const encZip = packVaultZip(encExport.payload);
        // Import without password fails
        const bodyEncNoPass = makeMultipart(boundary, [{ name: "archive", filename: "enc.zip", data: encZip }]);
        const resEncNoPass = await fetch(`${baseUrl}/api/vaults/import`, {
            method: "POST",
            headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
            body: bodyEncNoPass
        });
        assert.strictEqual(resEncNoPass.status, 400);
        // Import with password succeeds
        const bodyEncPass = makeMultipart(boundary, [
            { name: "archive", filename: "enc.zip", data: encZip },
            { name: "password", data: "secret-import-pass" }
        ]);
        const resEncPass = await fetch(`${baseUrl}/api/vaults/import`, {
            method: "POST",
            headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
            body: bodyEncPass
        });
        assert.strictEqual(resEncPass.status, 200);
    });
    await t.test("POST /api/vaults/export and import enforce auth token", async () => {
        const authBus = createActivityBus();
        const authServer = await startStatusServer({
            vaultRoot,
            port: 0,
            host: "127.0.0.1",
            authToken: "backup-secret",
            activityBus: authBus
        });
        try {
            // Export unauthorized
            const resExpUnauth = await fetch(`${authServer.url}/api/vaults/export`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ projectId })
            });
            assert.strictEqual(resExpUnauth.status, 401);
            // Export authorized
            const resExpAuth = await fetch(`${authServer.url}/api/vaults/export`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: "Bearer backup-secret"
                },
                body: JSON.stringify({ projectId })
            });
            assert.strictEqual(resExpAuth.status, 200);
            // Import unauthorized
            const boundary = "---bound123";
            const body = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="foo"\r\n\r\nbar\r\n--${boundary}--\r\n`);
            const resImpUnauth = await fetch(`${authServer.url}/api/vaults/import`, {
                method: "POST",
                headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
                body
            });
            assert.strictEqual(resImpUnauth.status, 401);
            // Persist / delete / download unauthorized (AC44)
            const resPersistUnauth = await fetch(`${authServer.url}/api/vaults/backups`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ confirmFullBackup: true })
            });
            assert.strictEqual(resPersistUnauth.status, 401);
            const resDeleteUnauth = await fetch(`${authServer.url}/api/vaults/backups/${encodeURIComponent("missing.zip")}`, {
                method: "DELETE",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ confirm: true })
            });
            assert.strictEqual(resDeleteUnauth.status, 401);
            const resDownloadUnauth = await fetch(`${authServer.url}/api/vaults/backups/${encodeURIComponent("missing.zip")}`);
            assert.strictEqual(resDownloadUnauth.status, 401);
            const resSyncUnauth = await fetch(`${authServer.url}/api/vaults/sync`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ id: projectId, direction: "both", dryRun: true })
            });
            assert.strictEqual(resSyncUnauth.status, 401);
            const syncUnauthBody = await resSyncUnauth.json();
            assert.ok(syncUnauthBody.error);
        }
        finally {
            authBus.close();
            await authServer.close();
        }
    });
    await t.test("writes detailed error report to error.logs on status server failures", async () => {
        const errorServer = await startStatusServer({
            vaultRoot,
            port: 0,
            host: "127.0.0.1",
            authToken: "status-test-secret",
            activityBus: bus
        });
        try {
            const url = errorServer.url;
            // 1. Unauthorized access to /api/vaults
            const unauthRes = await fetch(`${url}/api/vaults`);
            assert.strictEqual(unauthRes.status, 401);
            // 2. Export unknown project
            const exportRes = await fetch(`${url}/api/vaults/export`, {
                method: "POST",
                headers: {
                    "Authorization": "Bearer status-test-secret",
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({ projectId: "non-existent-proj" })
            });
            assert.strictEqual(exportRes.status, 400);
            // 3. Import with missing boundary
            const importRes = await fetch(`${url}/api/vaults/import`, {
                method: "POST",
                headers: {
                    "Authorization": "Bearer status-test-secret",
                    "Content-Type": "multipart/form-data"
                },
                body: "invalid"
            });
            assert.strictEqual(importRes.status, 400);
            // Verify error.logs contents
            const logs = readErrorLogs(vaultRoot);
            assert.ok(logs.includes("[status-server]"));
            assert.ok(logs.includes("Unauthorized request"));
            assert.ok(logs.includes("Unknown projectId: non-existent-proj"));
            assert.ok(logs.includes("Content-Type must be multipart/form-data with boundary"));
            // Redaction check: secret token should not be leaked in cleartext in the logs
            assert.ok(!logs.includes("Bearer status-test-secret"));
        }
        finally {
            await errorServer.close();
        }
    });
    await t.test("GET /health returns 200 without route-not-found or unauthorized WARN (us-87)", async () => {
        resetUnauthorizedLogStateForTests();
        const healthBus = createActivityBus({ capacity: 50 });
        const healthServer = await startStatusServer({
            vaultRoot,
            port: 0,
            host: "127.0.0.1",
            authToken: "health-auth-secret",
            activityBus: healthBus
        });
        try {
            const before = readErrorLogs(vaultRoot);
            const res = await fetch(`${healthServer.url}/health`);
            assert.strictEqual(res.status, 200);
            const body = await res.json();
            assert.strictEqual(body.status, "ok");
            assert.strictEqual(body.service, "spec-memo-status-monitor");
            const after = readErrorLogs(vaultRoot);
            assert.strictEqual(after, before);
            assert.ok(!after.slice(before.length).includes("Route not found"));
            assert.ok(!after.slice(before.length).includes("Unauthorized request"));
        }
        finally {
            healthBus.close();
            await healthServer.close();
        }
    });
    await t.test("unauthorized burst appends O(1) WARN blocks not N (us-87)", async () => {
        resetUnauthorizedLogStateForTests();
        const burstBus = createActivityBus({ capacity: 50 });
        const burstServer = await startStatusServer({
            vaultRoot,
            port: 0,
            host: "127.0.0.1",
            authToken: "burst-auth-secret",
            activityBus: burstBus
        });
        try {
            clearErrorLogs(vaultRoot);
            const N = 25;
            for (let i = 0; i < N; i++) {
                const res = await fetch(`${burstServer.url}/api/status`);
                assert.strictEqual(res.status, 401);
            }
            const logs = readErrorLogs(vaultRoot);
            const blocks = logs.split("================================================================================").filter((b) => b.trim());
            const unauthBlocks = blocks.filter((b) => b.includes("Unauthorized request: missing or invalid authorization token") ||
                b.includes("Repeated unauthorized requests:"));
            assert.ok(unauthBlocks.length >= 1, "first unauthorized WARN must remain visible");
            assert.ok(unauthBlocks.length <= 2, `expected O(1) WARN blocks, got ${unauthBlocks.length} for ${N} requests`);
            assert.ok(unauthBlocks.some((b) => b.includes("Unauthorized request: missing or invalid authorization token")));
            // Spoofed X-Forwarded-For must not mint a fresh full WARN (same connecting socket).
            const spoofed = await fetch(`${burstServer.url}/api/status`, {
                headers: { "x-forwarded-for": "203.0.113.50" }
            });
            assert.strictEqual(spoofed.status, 401);
            const afterSpoof = readErrorLogs(vaultRoot);
            const spoofBlocks = afterSpoof
                .split("================================================================================")
                .filter((b) => b.includes("Unauthorized request: missing or invalid authorization token") ||
                b.includes("Repeated unauthorized requests:"));
            assert.ok(spoofBlocks.length <= 2, `spoofed XFF must not amplify WARN blocks, got ${spoofBlocks.length}`);
            // AC5: first request after the rollup window still produces an observable WARN
            resetUnauthorizedLogStateForTests();
            clearErrorLogs(vaultRoot);
            const afterWindow = await fetch(`${burstServer.url}/api/status`);
            assert.strictEqual(afterWindow.status, 401);
            const windowLogs = readErrorLogs(vaultRoot);
            assert.ok(windowLogs.includes("Unauthorized request: missing or invalid authorization token"), "fresh window must produce a full unauthorized WARN");
        }
        finally {
            burstBus.close();
            await burstServer.close();
        }
    });
});
test("ZIP Pack and Unpack Helpers", async (t) => {
    await t.test("round-trips JSON string payload", () => {
        const original = JSON.stringify({ test: "spec-memo", count: 42, nested: { ok: true } }, null, 2);
        const zip = packVaultZip(original);
        assert.ok(zip.length > 30);
        const unpacked = unpackVaultZip(zip);
        assert.strictEqual(unpacked, original);
    });
    await t.test("unpacks single .json entry fallback", () => {
        const original = JSON.stringify({ fallback: true });
        const zip = packVaultZip(original, "custom-backup-name.json");
        const unpacked = unpackVaultZip(zip);
        assert.strictEqual(unpacked, original);
    });
    await t.test("throws on invalid buffer, non-zip, or corrupted zip", () => {
        assert.throws(() => unpackVaultZip(Buffer.alloc(10)), /Buffer too short/);
        assert.throws(() => unpackVaultZip(Buffer.from("not a zip at all 1234567890")), /expected ZIP file/);
        const emptyZip = Buffer.from([
            0x50, 0x4b, 0x05, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00
        ]);
        assert.throws(() => unpackVaultZip(emptyZip), /expected ZIP file|Archive is empty/);
    });
    await t.test("parseMultipartFormData correctly parses fields and binary files", () => {
        const boundary = "test_boundary_xyz";
        const binaryData = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x01, 0x02, 0x03]);
        const multipart = Buffer.concat([
            Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="password"\r\n\r\nmy-pass\r\n`),
            Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="archive"; filename="archive.zip"\r\nContent-Type: application/zip\r\n\r\n`),
            binaryData,
            Buffer.from(`\r\n--${boundary}--\r\n`)
        ]);
        const parsed = parseMultipartFormData(multipart, boundary);
        assert.strictEqual(parsed.fields.password, "my-pass");
        assert.ok(parsed.files.archive);
        assert.strictEqual(parsed.files.archive.filename, "archive.zip");
        assert.strictEqual(parsed.files.archive.contentType, "application/zip");
        assert.deepStrictEqual(parsed.files.archive.data, binaryData);
    });
});
test("MCP tool activity capture helpers", async (t) => {
    await t.test("executeTool search produces capturable summary via MCP layer", async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "memo-tool-cap-"));
        const vaultRoot = path.join(tempDir, "vault");
        t.after(() => {
            closeIndex(vaultRoot);
            fs.rmSync(tempDir, { recursive: true, force: true });
        });
        const projectId = "cap-proj";
        ensureProjectVault({
            projectId,
            normalizedRemote: null,
            rootPath: tempDir,
            isGit: false,
            isFallback: true,
            vaultProjectPath: path.join(vaultRoot, "projects", projectId)
        }, vaultRoot);
        await executeTool("upsert", {
            kind: "trap",
            slug: "cap-trap",
            body: "# Cap\nDO NOT fail.",
            vaultRoot,
            cwd: tempDir
        });
        const res = await executeTool("search", {
            query: "fail",
            vaultRoot,
            cwd: tempDir
        });
        assert.strictEqual(res.isError, undefined);
        assert.ok(Array.isArray(res.data));
    });
});
test("Status Monitor 3-Mode Architecture Topology and Reset/Restore Endpoints", async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "memo-status-top-"));
    const vaultRoot = path.join(tempDir, "vault");
    const bus = createActivityBus();
    t.after(async () => {
        bus.close();
        closeIndex(vaultRoot);
        fs.rmSync(tempDir, { recursive: true, force: true });
    });
    const projectId = "top-proj";
    ensureProjectVault({
        projectId,
        normalizedRemote: null,
        rootPath: tempDir,
        isGit: false,
        isFallback: true,
        vaultProjectPath: path.join(vaultRoot, "projects", projectId)
    }, vaultRoot);
    await upsertRecord({
        vaultRoot,
        projectId,
        kind: "trap",
        slug: "top-trap",
        frontmatter: { id: "trap-top-proj-top-trap", kind: "trap", severity: "high", title: "Top Trap" },
        body: "Topology trap details"
    });
    const testToken = "test-top-token";
    const server = await startStatusServer({
        port: 0,
        vaultRoot,
        authToken: testToken,
        activityBus: bus
    });
    t.after(async () => {
        await server.close();
    });
    const authHeaders = { "Authorization": `Bearer ${testToken}` };
    await t.test("GET /api/status includes 3-mode topology info", async () => {
        const res = await fetch(`http://127.0.0.1:${server.port}/api/status`, {
            headers: authHeaders
        });
        assert.strictEqual(res.status, 200);
        const data = await res.json();
        assert.strictEqual(data.status, "ok");
        assert.ok(data.topology);
        assert.strictEqual(data.topology.mode, "local");
        assert.strictEqual(data.topology.role, "local-vault");
        assert.strictEqual(data.topology.isProxy, false);
        assert.ok(data.topology.roleLabel.includes("Local Vault"));
    });
    await t.test("GET /api/vaults/backups initially returns empty or lists files", async () => {
        const res = await fetch(`http://127.0.0.1:${server.port}/api/vaults/backups`, {
            headers: authHeaders
        });
        assert.strictEqual(res.status, 200);
        const data = await res.json();
        assert.strictEqual(data.ok, true);
        assert.ok(Array.isArray(data.backups));
    });
    let createdBackupFilename = "";
    await t.test("POST /api/vaults/reset fails without confirm: true", async () => {
        const res = await fetch(`http://127.0.0.1:${server.port}/api/vaults/reset`, {
            method: "POST",
            headers: { ...authHeaders, "Content-Type": "application/json" },
            body: JSON.stringify({ confirm: false })
        });
        assert.strictEqual(res.status, 400);
    });
    await t.test("POST /api/vaults/reset creates pre-wipe backup and wipes records", async () => {
        const res = await fetch(`http://127.0.0.1:${server.port}/api/vaults/reset`, {
            method: "POST",
            headers: { ...authHeaders, "Content-Type": "application/json" },
            body: JSON.stringify({ confirm: true })
        });
        assert.strictEqual(res.status, 200);
        const data = await res.json();
        assert.strictEqual(data.ok, true);
        assert.ok(data.backupFilename.endsWith(".zip"));
        assert.ok(data.wipedProjectsCount >= 1);
        assert.ok(data.wipedRecordsCount >= 1);
        assert.strictEqual(data.rebuiltFts, true);
        createdBackupFilename = data.backupFilename;
        // Verify backups list now includes this backup
        const listRes = await fetch(`http://127.0.0.1:${server.port}/api/vaults/backups`, {
            headers: authHeaders
        });
        const listData = await listRes.json();
        assert.strictEqual(listData.ok, true);
        assert.ok(listData.backups.length >= 1);
        assert.strictEqual(listData.backups[0].filename, createdBackupFilename);
    });
    await t.test("POST /api/vaults/restore restores from pre-wipe backup", async () => {
        assert.ok(createdBackupFilename);
        const res = await fetch(`http://127.0.0.1:${server.port}/api/vaults/restore`, {
            method: "POST",
            headers: { ...authHeaders, "Content-Type": "application/json" },
            body: JSON.stringify({ backupFilename: createdBackupFilename })
        });
        assert.strictEqual(res.status, 200);
        const data = await res.json();
        assert.strictEqual(data.ok, true);
        assert.ok(data.restoredProjectsCount >= 1);
        assert.ok(data.restoredRecordsCount >= 1);
    });
    await t.test("POST /api/vaults/restore rejects archivePath outside vault/backups", async () => {
        const res = await fetch(`http://127.0.0.1:${server.port}/api/vaults/restore`, {
            method: "POST",
            headers: { ...authHeaders, "Content-Type": "application/json" },
            body: JSON.stringify({ archivePath: path.resolve(os.tmpdir(), "../arbitrary-traversal.json") })
        });
        assert.strictEqual(res.status, 400);
        const data = await res.json();
        assert.strictEqual(data.ok, false);
        assert.match(data.error, /inside the vault or backups/);
    });
    await t.test("POST /api/vaults/backups without confirmFullBackup returns 400 and creates no zip", async () => {
        const before = await fetch(`http://127.0.0.1:${server.port}/api/vaults/backups`, {
            headers: authHeaders
        });
        const beforeData = await before.json();
        const beforeCount = beforeData.backups.length;
        const res = await fetch(`http://127.0.0.1:${server.port}/api/vaults/backups`, {
            method: "POST",
            headers: { ...authHeaders, "Content-Type": "application/json" },
            body: JSON.stringify({})
        });
        assert.strictEqual(res.status, 400);
        const body = await res.json();
        assert.strictEqual(body.error, "confirmFullBackup required for full backup");
        const after = await fetch(`http://127.0.0.1:${server.port}/api/vaults/backups`, {
            headers: authHeaders
        });
        const afterData = await after.json();
        assert.strictEqual(afterData.backups.length, beforeCount);
    });
    await t.test("POST /api/vaults/backups with confirmFullBackup persists zip with recordCount", async () => {
        const res = await fetch(`http://127.0.0.1:${server.port}/api/vaults/backups`, {
            method: "POST",
            headers: { ...authHeaders, "Content-Type": "application/json" },
            body: JSON.stringify({ confirmFullBackup: true })
        });
        assert.strictEqual(res.status, 200);
        const data = await res.json();
        assert.strictEqual(data.ok, true);
        assert.ok(data.filename.endsWith(".zip"));
        assert.ok(typeof data.recordCount === "number");
        const backupPath = path.join(vaultRoot, "backups", data.filename);
        assert.ok(fs.existsSync(backupPath));
        const listRes = await fetch(`http://127.0.0.1:${server.port}/api/vaults/backups`, {
            headers: authHeaders
        });
        const listData = await listRes.json();
        const item = listData.backups.find((b) => b.filename === data.filename);
        assert.ok(item);
        assert.ok(item.recordCount != null);
    });
    await t.test("DELETE /api/vaults/backups without confirm returns 400", async () => {
        const listRes = await fetch(`http://127.0.0.1:${server.port}/api/vaults/backups`, {
            headers: authHeaders
        });
        const listData = await listRes.json();
        if (listData.backups.length === 0)
            return;
        const fn = listData.backups[0].filename;
        const res = await fetch(`http://127.0.0.1:${server.port}/api/vaults/backups/${encodeURIComponent(fn)}`, {
            method: "DELETE",
            headers: { ...authHeaders, "Content-Type": "application/json" },
            body: JSON.stringify({ confirm: false })
        });
        assert.strictEqual(res.status, 400);
        assert.ok(fs.existsSync(path.join(vaultRoot, "backups", fn)));
    });
    await t.test("GET /api/vaults/backups inspect rejects path traversal", async () => {
        const res = await fetch(`http://127.0.0.1:${server.port}/api/vaults/backups/${encodeURIComponent("../config.json")}/inspect`, {
            headers: authHeaders
        });
        assert.strictEqual(res.status, 400);
    });
    await t.test("POST inspect wrong password returns 401 decrypt error not Unauthorized", async () => {
        const persistRes = await fetch(`http://127.0.0.1:${server.port}/api/vaults/backups`, {
            method: "POST",
            headers: { ...authHeaders, "Content-Type": "application/json" },
            body: JSON.stringify({ confirmFullBackup: true, password: "right-pass" })
        });
        assert.strictEqual(persistRes.status, 200);
        const persisted = await persistRes.json();
        const res = await fetch(`http://127.0.0.1:${server.port}/api/vaults/backups/${encodeURIComponent(persisted.filename)}/inspect`, {
            method: "POST",
            headers: { ...authHeaders, "Content-Type": "application/json" },
            body: JSON.stringify({ password: "wrong-pass" })
        });
        assert.strictEqual(res.status, 401);
        const data = await res.json();
        assert.ok(/decryption failed|incorrect password/i.test(String(data.error || "")));
        assert.notEqual(data.error, "Unauthorized");
        const resGet = await fetch(`http://127.0.0.1:${server.port}/api/vaults/backups/${encodeURIComponent(persisted.filename)}/inspect?password=wrong-pass`, { headers: authHeaders });
        assert.strictEqual(resGet.status, 400);
        const getData = await resGet.json();
        assert.ok(/POST JSON body/i.test(String(getData.error || "")));
    });
    await t.test("GET /api/vaults/backups and POST /api/vaults/reset sanitize host filesystem paths", async () => {
        const res = await fetch(`http://127.0.0.1:${server.port}/api/vaults/backups`, {
            headers: authHeaders
        });
        assert.strictEqual(res.status, 200);
        const data = await res.json();
        assert.strictEqual(data.ok, true);
        for (const b of data.backups) {
            assert.strictEqual(b.path, undefined, "backup.path must be sanitized from HTTP response");
        }
    });
    await t.test("startStatusServer honors custom ports defined in config.json", async () => {
        const customVault = path.join(tempDir, "status-custom-ports-vault");
        fs.mkdirSync(customVault, { recursive: true });
        const configPath = path.join(customVault, "config.json");
        const getFreePort = () => new Promise((resolve, reject) => {
            const srv = net.createServer();
            srv.listen(0, "127.0.0.1", () => {
                const port = srv.address().port;
                srv.close((err) => (err ? reject(err) : resolve(port)));
            });
        });
        const customStatusPort = await getFreePort();
        fs.writeFileSync(configPath, JSON.stringify({
            ports: {
                status: customStatusPort
            }
        }, null, 2));
        const inst = await startStatusServer({
            vaultRoot: customVault,
            host: "127.0.0.1",
            activityBus: bus
        });
        try {
            assert.strictEqual(inst.port, customStatusPort);
            assert.ok(inst.url.includes(`:${customStatusPort}`));
        }
        finally {
            await inst.close();
        }
    });
});
test("Status monitor sidebar, error logs, AI config, dashboard (0058)", async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "memo-0058-test-"));
    const vaultRoot = path.join(tempDir, "vault");
    const projectId = "nav-ai-config-proj";
    const savedEnv = {
        auth: process.env.SPEC_MEMO_AUTH_TOKEN,
        sse: process.env.SPEC_MEMO_SSE_TOKEN,
        status: process.env.SPEC_MEMO_STATUS_TOKEN,
        root: process.env.SPEC_MEMO_ROOT,
        errorLog: process.env.SPEC_MEMO_ERROR_LOG
    };
    delete process.env.SPEC_MEMO_AUTH_TOKEN;
    delete process.env.SPEC_MEMO_SSE_TOKEN;
    delete process.env.SPEC_MEMO_STATUS_TOKEN;
    delete process.env.SPEC_MEMO_ROOT;
    delete process.env.SPEC_MEMO_ERROR_LOG;
    t.after(() => {
        if (savedEnv.auth !== undefined)
            process.env.SPEC_MEMO_AUTH_TOKEN = savedEnv.auth;
        else
            delete process.env.SPEC_MEMO_AUTH_TOKEN;
        if (savedEnv.sse !== undefined)
            process.env.SPEC_MEMO_SSE_TOKEN = savedEnv.sse;
        else
            delete process.env.SPEC_MEMO_SSE_TOKEN;
        if (savedEnv.status !== undefined)
            process.env.SPEC_MEMO_STATUS_TOKEN = savedEnv.status;
        else
            delete process.env.SPEC_MEMO_STATUS_TOKEN;
        if (savedEnv.root !== undefined)
            process.env.SPEC_MEMO_ROOT = savedEnv.root;
        else
            delete process.env.SPEC_MEMO_ROOT;
        if (savedEnv.errorLog !== undefined)
            process.env.SPEC_MEMO_ERROR_LOG = savedEnv.errorLog;
        else
            delete process.env.SPEC_MEMO_ERROR_LOG;
        closeIndex(vaultRoot);
        fs.rmSync(tempDir, { recursive: true, force: true });
    });
    ensureProjectVault({
        projectId,
        normalizedRemote: null,
        rootPath: tempDir,
        isGit: false,
        isFallback: true,
        vaultProjectPath: path.join(vaultRoot, "projects", projectId)
    }, vaultRoot);
    await t.test("sidebar shell: status-sidebar, tab-home default, no nav-tabs", () => {
        const html = generateStatusHtml(getPackageVersion());
        assert.ok(html.includes('id="status-sidebar"'), "sidebar nav required");
        assert.ok(!html.includes('<nav class="nav-tabs"'), "top tab strip removed");
        assert.ok(!html.includes("nav-tabs"), "no nav-tabs residue");
        assert.ok(html.includes('id="tab-home"'), "home panel required");
        assert.ok(html.includes('id="tab-error-logs"'), "error logs panel required");
        assert.ok(html.includes('id="tab-ai-config"'), "ai config panel required");
        assert.ok(html.includes('id="tab-home" class="tab-content active"'), "home is default active");
        assert.ok(!html.includes('id="tab-activity" class="tab-content active"'), "activity no longer default");
        for (const label of ["Overview", "Memory", "Sessions", "Vault", "AI", "Diagnostics"]) {
            assert.ok(html.includes(`data-category="${label}"`), `category ${label} required`);
        }
        const overviewIdx = html.indexOf('data-category="Overview"');
        const diagIdx = html.indexOf('data-category="Diagnostics"');
        assert.ok(overviewIdx >= 0 && diagIdx > overviewIdx);
        assert.ok(html.indexOf('data-tab="tab-home"') < html.indexOf('data-tab="tab-activity"'));
        assert.ok(html.includes('.tab-btn[data-tab="tab-rules"]'), "rules deep-click contract preserved");
        assert.ok(html.includes("statusNavOpen"), "category persistence key required");
        assert.ok(html.includes("statusNavCollapsed"), "collapse persistence key required");
        assert.ok(html.includes("max-width: 900px"), "collapse breakpoint required");
        assert.ok(html.includes("history.replaceState"), "URL tab sync without reload required");
        assert.ok(!html.includes("cdn.jsdelivr"), "zero CDN deps");
        assertStatusInlineScriptsParse(html);
    });
    await t.test("?tab= mapping covers home, error-logs, ai-config, ai-ops", () => {
        const html = generateStatusHtml(getPackageVersion());
        assert.ok(html.includes('tabParam === "home"'));
        assert.ok(html.includes('activateTab("tab-home")'));
        assert.ok(html.includes('tabParam === "error-logs"'));
        assert.ok(html.includes('activateTab("tab-error-logs")'));
        assert.ok(html.includes('tabParam === "ai-config"'));
        assert.ok(html.includes('activateTab("tab-ai-config")'));
        assert.ok(html.includes('tabParam === "ai-ops"'));
        assert.ok(html.includes('activateTab("tab-ai-ops")'));
        assert.ok(html.includes('id="errorlog-detail-error"'));
        assert.ok(!html.match(/errorlog-detail-error['"]?\)\.innerHTML/), "error detail must not use innerHTML");
        assert.ok(html.includes('id="btn-errorlog-delete"'));
        assert.ok(html.includes('id="btn-errorlog-new-issue"'));
        assert.ok(html.includes('id="errorlog-select-all"'));
        assert.ok(html.includes('id="modal-errorlog-delete"'));
        assert.ok(html.includes('id="errorlog-issue-text"'));
        assert.ok(!html.includes("api.github.com"));
        assert.ok(!html.includes("github.com/api"));
        assert.ok(!html.match(/errorlog-issue-text['"]?\)\.innerHTML/), "issue draft must not use innerHTML");
    });
    const bus = createActivityBus({ capacity: 200 });
    const server = await startStatusServer({
        vaultRoot,
        port: 0,
        host: "127.0.0.1",
        activityBus: bus,
        getMcp: () => ({ host: "127.0.0.1", port: 3000, activeTransports: 0, available: false })
    });
    t.after(async () => {
        bus.close();
        await server.close();
    });
    const baseUrl = server.url;
    await t.test("GET /api/error-logs empty vault returns 200 empty list", async () => {
        const res = await fetch(`${baseUrl}/api/error-logs`);
        assert.strictEqual(res.status, 200);
        const body = await res.json();
        assert.deepStrictEqual(body.items, []);
        assert.strictEqual(body.total, 0);
    });
    await t.test("error-logs list/detail round-trip with sanitize and 400/404", async () => {
        logErrorReport({
            subsystem: "status-server",
            endpoint: "/api/error-logs",
            error: new Error(`boom at ${vaultRoot} with label`),
            level: "ERROR",
            tool: "bootstrap",
            projectId
        }, { vaultRoot });
        const listRes = await fetch(`${baseUrl}/api/error-logs`);
        assert.strictEqual(listRes.status, 200);
        const list = await listRes.json();
        assert.strictEqual(list.total, 1);
        assert.strictEqual(list.items.length, 1);
        const item = list.items[0];
        assert.ok(item.id);
        assert.ok(item.timestamp);
        assert.strictEqual(item.level, "ERROR");
        assert.strictEqual(item.subsystem, "status-server");
        assert.ok(item.error.length <= 300);
        assert.strictEqual(item.tool, "bootstrap");
        assert.strictEqual(item.projectId, projectId);
        assert.strictEqual(item.stack, undefined, "list must not include raw stack");
        assert.ok(!JSON.stringify(list).includes(vaultRoot), "absolute vault paths sanitized");
        const detailRes = await fetch(`${baseUrl}/api/error-logs/${encodeURIComponent(item.id)}`);
        assert.strictEqual(detailRes.status, 200);
        const detail = await detailRes.json();
        assert.strictEqual(detail.ok, true);
        assert.strictEqual(detail.entry.id, item.id);
        assert.ok(!JSON.stringify(detail).includes(vaultRoot), "detail paths sanitized");
        const missing = await fetch(`${baseUrl}/api/error-logs/elog-9999`);
        assert.strictEqual(missing.status, 404);
        const badLimit = await fetch(`${baseUrl}/api/error-logs?limit=999`);
        assert.strictEqual(badLimit.status, 400);
        const badLevel = await fetch(`${baseUrl}/api/error-logs?level=DEBUG`);
        assert.strictEqual(badLevel.status, 400);
    });
    await t.test("POST /api/error-logs/delete removes listed ids and counts missing", async () => {
        logErrorReport({
            subsystem: "cli",
            endpoint: "/api/error-logs",
            error: new Error("delete-target-alpha"),
            level: "ERROR"
        }, { vaultRoot });
        logErrorReport({
            subsystem: "cli",
            error: new Error("delete-keep-beta"),
            level: "WARN"
        }, { vaultRoot });
        const listRes = await fetch(`${baseUrl}/api/error-logs`);
        const list = await listRes.json();
        const drop = list.items.find((i) => i.error.includes("delete-target-alpha"));
        assert.ok(drop);
        const bad = await fetch(`${baseUrl}/api/error-logs/delete`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ids: [] })
        });
        assert.strictEqual(bad.status, 400);
        const miss = await fetch(`${baseUrl}/api/error-logs/delete`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ids: ["elog-ffffffffffff"] })
        });
        assert.strictEqual(miss.status, 200);
        const missBody = await miss.json();
        assert.strictEqual(missBody.deleted, 0);
        assert.strictEqual(missBody.missing, 1);
        const ok = await fetch(`${baseUrl}/api/error-logs/delete`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ids: [drop.id] })
        });
        assert.strictEqual(ok.status, 200);
        const okBody = await ok.json();
        assert.strictEqual(okBody.ok, true);
        assert.strictEqual(okBody.deleted, 1);
        assert.strictEqual(okBody.missing, 0);
        assert.ok(!JSON.stringify(okBody).includes(vaultRoot));
        const after = await fetch(`${baseUrl}/api/error-logs`);
        const afterBody = await after.json();
        assert.ok(afterBody.items.every((i) => !i.error.includes("delete-target-alpha")));
    });
    await t.test("GET /api/config/ai defaults to noop with boolean hasApiKey and no secrets", async () => {
        const res = await fetch(`${baseUrl}/api/config/ai`);
        assert.strictEqual(res.status, 200);
        const body = await res.json();
        assert.strictEqual(body.enabled, false);
        assert.strictEqual(body.provider, "noop");
        assert.ok(typeof body.model === "string");
        assert.ok(typeof body.apiKeyEnv === "string");
        assert.strictEqual(typeof body.hasApiKey, "boolean");
        assert.ok(!("apiKey" in body) && !("token" in body));
    });
    await t.test("PUT /api/config/ai merges provider/model and rejects apiKey/unknown provider", async () => {
        const before = readVaultConfig(vaultRoot).config;
        const beforeTtl = { ...before.ttl };
        const beforePorts = { ...before.ports };
        const rejected = await fetch(`${baseUrl}/api/config/ai`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ provider: "cursor-sdk", model: "composer-2.5", apiKey: "secret" })
        });
        assert.strictEqual(rejected.status, 400);
        const badProvider = await fetch(`${baseUrl}/api/config/ai`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ provider: "opencode" })
        });
        assert.strictEqual(badProvider.status, 400);
        const badBody = await badProvider.json();
        assert.match(String(badBody.error || ""), /only.*noop.*cursor-sdk|noop.*cursor-sdk.*implemented/i);
        const diskBefore = JSON.parse(fs.readFileSync(path.join(vaultRoot, "config.json"), "utf8"));
        assert.strictEqual(diskBefore.ai?.enabled, false, "rejected writes must not persist");
        const ok = await fetch(`${baseUrl}/api/config/ai`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ provider: "cursor-sdk", model: "composer-2.5" })
        });
        assert.strictEqual(ok.status, 200);
        const saved = await ok.json();
        assert.strictEqual(saved.ok, true);
        assert.strictEqual(saved.enabled, true);
        assert.strictEqual(saved.provider, "cursor-sdk");
        assert.strictEqual(saved.model, "composer-2.5");
        const after = readVaultConfig(vaultRoot).config;
        assert.strictEqual(after.ai?.enabled, true);
        assert.strictEqual(after.ai?.provider, "cursor-sdk");
        assert.deepStrictEqual(after.ttl, beforeTtl);
        assert.deepStrictEqual(after.ports, beforePorts);
        const getAfter = await fetch(`${baseUrl}/api/config/ai`);
        assert.strictEqual(getAfter.status, 200);
        const getBody = await getAfter.json();
        assert.strictEqual(getBody.enabled, true);
        assert.strictEqual(getBody.provider, "cursor-sdk");
        const backToNoop = await fetch(`${baseUrl}/api/config/ai`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ provider: "noop" })
        });
        assert.strictEqual(backToNoop.status, 200);
        const noopBody = await backToNoop.json();
        assert.strictEqual(noopBody.enabled, false);
        assert.strictEqual(noopBody.provider, "noop");
    });
    await t.test("GET /api/dashboard returns fixture counts and project scoping", async () => {
        const res = await fetch(`${baseUrl}/api/dashboard`);
        assert.strictEqual(res.status, 200);
        const body = await res.json();
        for (const field of ["projectsCount", "eventsBuffered", "activeClientsCount", "uptimeMs", "mcpAvailable", "memoryRecords", "promptRecords", "backupCount", "errorLogCount", "aiEnabled", "wikiPresent", "aiOpsCount"]) {
            assert.ok(field in body, `dashboard field ${field} required`);
        }
        assert.ok(typeof body.projectsCount === "number" && body.projectsCount >= 1);
        assert.strictEqual(body.aiOpsCount, 0, "aiOpsCount is 0 without the 0057 journal");
        assert.ok(!JSON.stringify(body).includes(vaultRoot), "dashboard payloads sanitized");
        const scoped = await fetch(`${baseUrl}/api/dashboard?project=${encodeURIComponent(projectId)}`);
        assert.strictEqual(scoped.status, 200);
        const scopedBody = await scoped.json();
        assert.strictEqual(scopedBody.projectsCount, body.projectsCount, "projectsCount stays global");
        assert.strictEqual(scopedBody.backupCount, body.backupCount, "backupCount stays global");
        assert.strictEqual(scopedBody.errorLogCount, body.errorLogCount, "errorLogCount stays global");
    });
    await t.test("filtered error-log list ids resolve to the same entry in detail", async () => {
        clearErrorLogs(vaultRoot);
        logErrorReport({
            subsystem: "status-server",
            endpoint: "/api/error-logs",
            error: new Error("older warn entry"),
            level: "WARN"
        }, { vaultRoot });
        logErrorReport({
            subsystem: "status-server",
            endpoint: "/api/error-logs",
            error: new Error("newer error entry"),
            level: "ERROR"
        }, { vaultRoot });
        const filtered = await fetch(`${baseUrl}/api/error-logs?level=WARN`);
        assert.strictEqual(filtered.status, 200);
        const list = await filtered.json();
        assert.strictEqual(list.total, 1);
        assert.strictEqual(list.items.length, 1);
        assert.strictEqual(list.items[0].level, "WARN");
        const detailRes = await fetch(`${baseUrl}/api/error-logs/${encodeURIComponent(list.items[0].id)}`);
        assert.strictEqual(detailRes.status, 200);
        const detail = await detailRes.json();
        assert.strictEqual(detail.entry.id, list.items[0].id);
        assert.strictEqual(detail.entry.level, "WARN");
        assert.ok(detail.entry.error.includes("older warn entry"));
    });
    await t.test("error-log detail truncates large context like stack", async () => {
        clearErrorLogs(vaultRoot);
        logErrorReport({
            subsystem: "status-server",
            endpoint: "/api/error-logs",
            error: new Error("big context entry"),
            level: "ERROR",
            context: { blob: `x`.repeat(10000) }
        }, { vaultRoot });
        const listRes = await fetch(`${baseUrl}/api/error-logs`);
        assert.strictEqual(listRes.status, 200);
        const list = await listRes.json();
        assert.strictEqual(list.total, 1);
        const detailRes = await fetch(`${baseUrl}/api/error-logs/${encodeURIComponent(list.items[0].id)}`);
        assert.strictEqual(detailRes.status, 200);
        const detail = await detailRes.json();
        const serialized = JSON.stringify(detail.entry.context);
        assert.ok(serialized.length <= 4200, `context must be capped (got ${serialized.length})`);
        assert.ok(serialized.includes("[truncated]"));
    });
    await t.test("PUT /api/config/ai without provider and enabled yields 400 without writing", async () => {
        const diskBefore = fs.readFileSync(path.join(vaultRoot, "config.json"), "utf8");
        const empty = await fetch(`${baseUrl}/api/config/ai`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({})
        });
        assert.strictEqual(empty.status, 400);
        const modelOnly = await fetch(`${baseUrl}/api/config/ai`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ model: "composer-2.5" })
        });
        assert.strictEqual(modelOnly.status, 400);
        assert.strictEqual(fs.readFileSync(path.join(vaultRoot, "config.json"), "utf8"), diskBefore);
    });
    await t.test("PUT /api/config/ai omitting model preserves the stored custom model", async () => {
        const saveCustom = await fetch(`${baseUrl}/api/config/ai`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ provider: "cursor-sdk", model: "my-custom-1.0" })
        });
        assert.strictEqual(saveCustom.status, 200);
        const disableOnly = await fetch(`${baseUrl}/api/config/ai`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ enabled: false })
        });
        assert.strictEqual(disableOnly.status, 200);
        const disabled = await disableOnly.json();
        assert.strictEqual(disabled.enabled, false);
        assert.strictEqual(disabled.model, "my-custom-1.0", "disable-only update must not reset the model");
        const providerOnly = await fetch(`${baseUrl}/api/config/ai`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ provider: "cursor-sdk" })
        });
        assert.strictEqual(providerOnly.status, 200);
        const reenabled = await providerOnly.json();
        assert.strictEqual(reenabled.enabled, true);
        assert.strictEqual(reenabled.provider, "cursor-sdk");
        assert.strictEqual(reenabled.model, "my-custom-1.0", "provider-only update must not reset the model");
    });
    await t.test("PUT /api/config/ai rejects contradictory provider+enabled", async () => {
        const diskBefore = fs.readFileSync(path.join(vaultRoot, "config.json"), "utf8");
        for (const body of [
            { provider: "cursor-sdk", enabled: false },
            { provider: "noop", enabled: true }
        ]) {
            const res = await fetch(`${baseUrl}/api/config/ai`, {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body)
            });
            assert.strictEqual(res.status, 400, `${JSON.stringify(body)} must 400`);
            const data = await res.json();
            assert.match(String(data.error || ""), /disagree/i);
        }
        assert.strictEqual(fs.readFileSync(path.join(vaultRoot, "config.json"), "utf8"), diskBefore);
        for (const body of [
            { provider: "cursor-sdk", enabled: true },
            { provider: "noop", enabled: false }
        ]) {
            const res = await fetch(`${baseUrl}/api/config/ai`, {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body)
            });
            assert.strictEqual(res.status, 200, `${JSON.stringify(body)} must succeed`);
        }
    });
    await t.test("error-log list ids stay stable across interleaving appends", async () => {
        clearErrorLogs(vaultRoot);
        logErrorReport({
            subsystem: "status-server",
            endpoint: "/api/error-logs",
            error: new Error("first stable entry"),
            level: "ERROR"
        }, { vaultRoot });
        const before = await fetch(`${baseUrl}/api/error-logs`);
        assert.strictEqual(before.status, 200);
        const beforeList = await before.json();
        assert.strictEqual(beforeList.total, 1);
        const stableId = beforeList.items[0].id;
        logErrorReport({
            subsystem: "status-server",
            endpoint: "/api/error-logs",
            error: new Error("second newer entry"),
            level: "ERROR"
        }, { vaultRoot });
        const detailRes = await fetch(`${baseUrl}/api/error-logs/${encodeURIComponent(stableId)}`);
        assert.strictEqual(detailRes.status, 200);
        const detail = await detailRes.json();
        assert.ok(detail.entry.error.includes("first stable entry"), "append must not shift the detail target");
    });
    await t.test("error-log detail caps oversized error and stack with markers", async () => {
        clearErrorLogs(vaultRoot);
        const bigError = new Error(`e`.repeat(6000));
        bigError.stack = `trace-line\n`.repeat(2000);
        logErrorReport({
            subsystem: "status-server",
            endpoint: "/api/error-logs",
            error: bigError,
            level: "ERROR"
        }, { vaultRoot });
        const listRes = await fetch(`${baseUrl}/api/error-logs`);
        const list = await listRes.json();
        assert.strictEqual(list.total, 1);
        assert.ok(list.items[0].error.length <= 300);
        const detailRes = await fetch(`${baseUrl}/api/error-logs/${encodeURIComponent(list.items[0].id)}`);
        assert.strictEqual(detailRes.status, 200);
        const detail = await detailRes.json();
        assert.ok(detail.entry.error.length <= 4100, `detail error capped (got ${detail.entry.error.length})`);
        assert.ok(detail.entry.error.includes("[truncated]"));
        assert.ok(detail.entry.stack && detail.entry.stack.length <= 4100);
        assert.ok(detail.entry.stack.includes("[truncated]"));
    });
    await t.test("new routes require auth when token configured", async () => {
        const authBus = createActivityBus();
        const authServer = await startStatusServer({
            vaultRoot,
            port: 0,
            host: "127.0.0.1",
            authToken: "nav-0058-secret",
            activityBus: authBus
        });
        try {
            for (const route of ["/api/error-logs", "/api/config/ai", "/api/dashboard"]) {
                const unauth = await fetch(`${authServer.url}${route}`);
                assert.strictEqual(unauth.status, 401, `${route} must 401 without token`);
            }
            const detailUnauth = await fetch(`${authServer.url}/api/error-logs/elog-0`);
            assert.strictEqual(detailUnauth.status, 401);
            const putUnauth = await fetch(`${authServer.url}/api/config/ai`, {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ provider: "noop" })
            });
            assert.strictEqual(putUnauth.status, 401);
            const delUnauth = await fetch(`${authServer.url}/api/error-logs/delete`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ ids: ["elog-0"] })
            });
            assert.strictEqual(delUnauth.status, 401);
            assert.ok(!(await delUnauth.text()).includes("vaultRoot"));
            const ok = await fetch(`${authServer.url}/api/dashboard`, {
                headers: { Authorization: "Bearer nav-0058-secret" }
            });
            assert.strictEqual(ok.status, 200);
        }
        finally {
            authBus.close();
            await authServer.close();
        }
    });
});
test("Status Monitor Error Logs and AI Ops right-aligned detail drawers (0066)", async (t) => {
    const html = generateStatusHtml(getPackageVersion());
    await t.test("AC1-AC9, AC22, AC24: Error logs drawer structure, elements and security", () => {
        assert.ok(html.includes('id="errorlog-drawer"'), "AC1: errorlog-drawer container required");
        assert.ok(html.includes('id="errorlog-drawer-overlay"'), "AC2: errorlog-drawer-overlay required");
        assert.ok(html.includes('id="errorlog-drawer-title"'), "AC3: errorlog-drawer-title required");
        assert.ok(html.includes('id="errorlog-drawer-close"'), "AC3: errorlog-drawer-close required");
        assert.ok(html.includes('id="errorlog-detail"'), "AC4/AC22: errorlog-detail container required inside drawer");
        assert.ok(html.includes('id="errorlog-detail-project"'), "AC4: errorlog-detail-project metadata item required");
        assert.ok(html.includes('id="errorlog-detail-error"'), "AC5: errorlog-detail-error required");
        assert.ok(html.includes('id="errorlog-detail-stack"'), "AC6: errorlog-detail-stack required");
        assert.ok(html.includes('id="btn-errorlog-detail-close"'), "AC7: btn-errorlog-detail-close retained");
        assert.ok(!html.match(/errorlog-detail-error['"]?\)\.innerHTML/), "AC24: error detail must not use innerHTML");
        assert.ok(!html.match(/errorlog-detail-stack['"]?\)\.innerHTML/), "AC24: stack detail must not use innerHTML");
    });
    await t.test("AC10-AC18, AC23, AC24: AI Ops drawer structure, elements and security", () => {
        assert.ok(html.includes('id="aiops-drawer"'), "AC10: aiops-drawer container required");
        assert.ok(html.includes('id="aiops-drawer-overlay"'), "AC11: aiops-drawer-overlay required");
        assert.ok(html.includes('id="aiops-drawer-title"'), "AC12: aiops-drawer-title required");
        assert.ok(html.includes('id="aiops-drawer-close"'), "AC12: aiops-drawer-close required");
        assert.ok(html.includes('id="aiops-detail"'), "AC13/AC23: aiops-detail container required inside drawer");
        assert.ok(html.includes('id="aiops-detail-project"'), "AC13: aiops-detail-project metadata item required");
        assert.ok(html.includes('id="aiops-detail-input"'), "AC14: aiops-detail-input required");
        assert.ok(html.includes('id="aiops-detail-output"'), "AC15: aiops-detail-output required");
        assert.ok(html.includes('id="aiops-detail-meta"'), "AC16: aiops-detail-meta required");
        assert.ok(html.includes('id="btn-aiops-detail-close"'), "AC17: btn-aiops-detail-close retained");
        const opsStart = html.indexOf("AI OPS TAB LOGIC");
        const memStart = html.indexOf("MEMORY TAB LOGIC");
        assert.ok(opsStart >= 0 && memStart > opsStart);
        const aiopsBlock = html.slice(opsStart, memStart);
        assert.ok(!aiopsBlock.includes("innerHTML"), "AC24: zero innerHTML in AI Ops script block");
    });
    await t.test("AC19-AC21: Drawer interactions, tab navigation and Escape listener", () => {
        assert.ok(html.includes("function openErrorLogDrawer()"));
        assert.ok(html.includes("function closeErrorLogDrawer()"));
        assert.ok(html.includes("function openAiOpsDrawer()"));
        assert.ok(html.includes("function closeAiOpsDrawer()"));
        assert.ok(html.includes("function closeAllStatusDrawers()"));
        assert.ok(html.includes("closeAllStatusDrawers();"), "AC20: activateTab calls closeAllStatusDrawers");
        assert.ok(html.includes('if (e.key === "Escape")'), "AC19: keydown listener handles Escape key");
        assert.ok(html.includes("errorlog-drawer"), "Escape handler references errorlog-drawer");
        assert.ok(html.includes("aiops-drawer"), "Escape handler references aiops-drawer");
    });
    await t.test("AC25: Tool freeze invariant (TOOL_NAMES.length === 11)", () => {
        assert.strictEqual(TOOL_NAMES.length, 11, "MCP tools must remain exactly 11");
    });
});
//# sourceMappingURL=status.test.js.map