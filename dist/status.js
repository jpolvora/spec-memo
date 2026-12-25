import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { getVaultRoot, getProjectMetadata, ensureVaultStructure, resolveConfiguredPorts, flushVaultGit, readVaultConfig, updateVaultAiConfig, getVaultProjects, withVaultLock } from "./vault.js";
import { getVaultProjectList } from "./canvas.js";
import { eventMatchesProjectFilter } from "./activity.js";
import { getPackageVersion } from "./version.js";
import { exportVault, importVault, resetVault, listBackups, persistVaultBackup, deleteBackup, inspectBackup, resolveBackupPath } from "./backup.js";
import { packVaultZip, unpackVaultZip, parseMultipartFormData } from "./status-backup.js";
import { logErrorReport, listErrorLogEntries, getErrorLogEntry, parseErrorLogListQuery, parseErrorLogDeleteBody, deleteErrorLogEntries } from "./error-logger.js";
import { recordTelemetry } from "./telemetry.js";
import { clientIpFromRequest, decideUnauthorizedLog, unauthorizedClientKey, UNAUTH_LOG_WINDOW_MS } from "./auth-noise.js";
import { getRecord } from "./store.js";
import { sanitizeToolOutput, isPathInside } from "./safety.js";
import { fenceStatusPayload } from "./io-guard.js";
import { scheduleHybridPush, pullHybridProject, pushHybridProject } from "./hybrid-sync.js";
import { syncDual } from "./dual-sync.js";
import { listMemoryRecords } from "./hits.js";
import { submitMemoryFeedback } from "./feedback.js";
import { getRecordLinkGraph, searchIndex } from "./indexer.js";
import { readWikiFile, readWikiSection, regenerateWiki, resolveWikiPolishFromVault, WikiError } from "./wiki.js";
import { VaultManagerError, setProjectAlias, removeProjectAlias, mergeVaultProjects, createVaultProject, updateVaultProject, deleteVaultProject, renameVaultProject } from "./vault-manager.js";
import { listPrompts, searchPrompts, listSessions, getSessionTurns, exportSessionStory, generateActivityReport, deriveRulesFromPrompts } from "./prompt.js";
import { getVaultAiStatus, NoopVaultAiAgent, CursorSdkVaultAiAgent, resolveAiConfig, setAiActivityBus } from "./ai/index.js";
import { listAiOpsEntries, getAiOpsEntry, sanitizeAiOpsEntry, parseAiOpsListQuery, recordAiOpsEvent } from "./ai/ops-log.js";
/** Zero-dep markdown → safe HTML for prompt drawer (interview Q4). */
export function renderPromptMarkdownHtml(body) {
    const escaped = body
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    // Fenced code blocks ```lang\n...\n```
    let html = escaped.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_m, lang, code) => {
        const cls = lang ? ` class="language-${lang}"` : "";
        return `<pre><code${cls}>${code.trimEnd()}</code></pre>`;
    });
    // Inline code
    html = html.replace(/`([^`\n]+)`/g, "<code>$1</code>");
    // Simple headings / paragraphs
    const lines = html.split(/\r?\n/);
    const out = [];
    let inPara = false;
    for (const line of lines) {
        if (line.startsWith("<pre>")) {
            if (inPara) {
                out.push("</p>");
                inPara = false;
            }
            out.push(line);
            continue;
        }
        const heading = line.match(/^(#{1,3})\s+(.+)$/);
        if (heading) {
            if (inPara) {
                out.push("</p>");
                inPara = false;
            }
            const level = heading[1].length;
            out.push(`<h${level}>${heading[2]}</h${level}>`);
            continue;
        }
        if (!line.trim()) {
            if (inPara) {
                out.push("</p>");
                inPara = false;
            }
            continue;
        }
        if (!inPara) {
            out.push("<p>");
            inPara = true;
        }
        else {
            out.push("<br>");
        }
        out.push(line);
    }
    if (inPara)
        out.push("</p>");
    return out.join("");
}
/** Collapse wiki h2 sections into details/summary for the status Wiki tab. */
export function wrapWikiH2Html(html) {
    const parts = String(html || "").split("<h2>");
    if (parts.length < 2)
        return html;
    let out = parts[0];
    for (let i = 1; i < parts.length; i++) {
        const rest = parts[i];
        const closeIdx = rest.indexOf("</h2>");
        const title = closeIdx >= 0 ? rest.slice(0, closeIdx) : rest;
        const body = closeIdx >= 0 ? rest.slice(closeIdx + 5) : "";
        out += `<details><summary><h2>${title}</h2></summary>${body}</details>`;
    }
    return out;
}
/** Allowlisted ?tab= values → panel ids (spec 0058, AC7–AC8). Unknown → tab-home. */
export function statusTabIdForParam(raw) {
    const v = String(raw || "").trim();
    switch (v) {
        case "activity":
            return "tab-activity";
        case "memory":
            return "tab-memory";
        case "prompts":
            return "tab-prompts";
        case "invoicing":
            return "tab-invoicing";
        case "rules":
            return "tab-rules";
        case "backups":
            return "tab-backups";
        case "wiki":
            return "tab-wiki";
        case "vaults":
            return "tab-vaults";
        case "home":
        case "tab-home":
            return "tab-home";
        case "error-logs":
        case "tab-error-logs":
            return "tab-error-logs";
        case "ai-config":
        case "tab-ai-config":
            return "tab-ai-config";
        case "ai-ops":
        case "tab-ai-ops":
            return "tab-ai-ops";
        default:
            return "tab-home";
    }
}
/**
 * Build the Home dashboard payload (spec 0058, AC33–AC34, AC38).
 * Reuses existing list/count helpers; no second SQLite schema.
 * projectId scopes memory/prompts/wiki only; vault/backup/error counts stay global.
 */
export function buildStatusDashboard(vaultRoot, opts = {}) {
    const projectId = opts.projectId && opts.projectId !== "all" ? opts.projectId : undefined;
    let projectsCount = 0;
    try {
        projectsCount = getVaultProjectList(vaultRoot).length;
    }
    catch {
        projectsCount = 0;
    }
    let memoryRecords = 0;
    try {
        memoryRecords = listMemoryRecords({ vaultRoot, projectId }).length;
    }
    catch {
        memoryRecords = 0;
    }
    let promptRecords = 0;
    try {
        const result = listPrompts({ vaultRoot, projectId, crossProject: !projectId, limit: 1, offset: 0 });
        promptRecords = typeof result.total === "number" ? result.total : 0;
    }
    catch {
        promptRecords = 0;
    }
    let backupCount = 0;
    try {
        backupCount = listBackups(vaultRoot).length;
    }
    catch {
        backupCount = 0;
    }
    let errorLogCount = 0;
    try {
        errorLogCount = listErrorLogEntries(vaultRoot, { limit: 1, offset: 0 }).total;
    }
    catch {
        errorLogCount = 0;
    }
    let aiEnabled = false;
    try {
        aiEnabled = getVaultAiStatus(vaultRoot).enabled === true;
    }
    catch {
        aiEnabled = false;
    }
    let wikiPresent = 0;
    try {
        if (projectId) {
            wikiPresent = readWikiFile(projectId, vaultRoot).exists ? 1 : 0;
        }
        else {
            wikiPresent = countWikisPresent(vaultRoot);
        }
    }
    catch {
        wikiPresent = 0;
    }
    let aiOpsCount = 0;
    try {
        aiOpsCount = listAiOpsEntries(vaultRoot, { limit: 1, offset: 0 }).total;
    }
    catch {
        aiOpsCount = 0;
    }
    return {
        projectsCount,
        eventsBuffered: opts.eventsBuffered ?? 0,
        activeClientsCount: opts.activeClientsCount ?? 0,
        uptimeMs: opts.uptimeMs ?? 0,
        mcpAvailable: opts.mcpAvailable ?? false,
        memoryRecords,
        promptRecords,
        backupCount,
        errorLogCount,
        aiEnabled,
        wikiPresent,
        aiOpsCount
    };
}
function countWikisPresent(vaultRoot) {
    let count = 0;
    try {
        for (const p of getVaultProjects(vaultRoot)) {
            try {
                if (readWikiFile(p.id, vaultRoot).exists)
                    count += 1;
            }
            catch {
                // ignore per-project failures
            }
        }
    }
    catch {
        return 0;
    }
    return count;
}
/** Read-only AI config snapshot for GET /api/config/ai (no secrets, AC21–AC22, AC30). */
export function buildAiConfigSnapshot(vaultRoot) {
    const { config } = readVaultConfig(vaultRoot);
    const ai = config.ai;
    const enabled = ai?.enabled === true;
    const apiKeyEnv = (ai?.apiKeyEnv || "CURSOR_API_KEY").trim() || "CURSOR_API_KEY";
    const model = (ai?.model || "composer-2.5").trim() || "composer-2.5";
    let available = false;
    try {
        available = getVaultAiStatus(vaultRoot).available === true;
    }
    catch {
        available = false;
    }
    return {
        enabled,
        provider: enabled ? (ai?.provider || "cursor-sdk") : "noop",
        model,
        apiKeyEnv,
        hasApiKey: Boolean(process.env[apiKeyEnv] && String(process.env[apiKeyEnv]).length > 0),
        available
    };
}
/**
 * Validate PUT /api/config/ai body (AC23–AC24, AC26).
 * Returns a normalized patch or throws a 400-flavoured Error (no write on throw).
 * An omitted model stays undefined so the handler preserves the stored value
 * (a fresh vault already defaults to composer-2.5, matching AC24).
 */
export function parseAiConfigPutBody(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        const err = new Error("Invalid AI config body (object required)");
        err.statusCode = 400;
        throw err;
    }
    const rec = raw;
    if ("apiKey" in rec || "token" in rec) {
        const err = new Error("Invalid AI config body (apiKey/token must stay in the environment)");
        err.statusCode = 400;
        throw err;
    }
    const providerRaw = rec.provider;
    // A body with neither provider nor enabled carries no enable/disable
    // intent: fail closed instead of silently disabling the assistant.
    if (providerRaw === undefined && rec.enabled === undefined) {
        const err = new Error("Invalid AI config body (provider required when enabled is not specified)");
        err.statusCode = 400;
        throw err;
    }
    if (providerRaw !== undefined && providerRaw !== "noop" && providerRaw !== "cursor-sdk") {
        const err = new Error("Invalid AI config provider (only noop and cursor-sdk are implemented)");
        err.statusCode = 400;
        throw err;
    }
    if (rec.enabled !== undefined && typeof rec.enabled !== "boolean") {
        const err = new Error("Invalid AI config body (enabled must be a boolean)");
        err.statusCode = 400;
        throw err;
    }
    // Contradictory bodies fail closed instead of silently coercing one side.
    if (providerRaw !== undefined && rec.enabled !== undefined) {
        const providerSaysEnabled = providerRaw === "cursor-sdk";
        if ((rec.enabled === true) !== providerSaysEnabled) {
            const err = new Error("Invalid AI config body (provider and enabled disagree)");
            err.statusCode = 400;
            throw err;
        }
    }
    if (rec.model !== undefined) {
        if (typeof rec.model !== "string" || rec.model.trim().length === 0 || rec.model.trim().length > 64) {
            const err = new Error("Invalid AI config body (model must be a non-empty string max 64 chars)");
            err.statusCode = 400;
            throw err;
        }
    }
    const provider = providerRaw === "cursor-sdk" ? "cursor-sdk" : providerRaw === "noop" ? "noop" : rec.enabled === true ? "cursor-sdk" : "noop";
    const model = typeof rec.model === "string" && rec.model.trim() ? rec.model.trim() : undefined;
    if (provider === "noop") {
        return model === undefined ? { enabled: false, provider: "noop" } : { enabled: false, provider: "noop", model };
    }
    return model === undefined
        ? { enabled: true, provider: "cursor-sdk" }
        : { enabled: true, provider: "cursor-sdk", model };
}
function parseAfterSeq(raw) {
    if (!raw)
        return 0;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
}
const STATUS_AUTH_COOKIE = "spec_memo_status_token";
/** Same-origin path only. Rejects protocol-relative `//host` and backslash tricks. */
export function safeStatusNextPath(raw) {
    const next = String(raw ?? "").trim() || "/";
    if (!next.startsWith("/") || next.startsWith("//") || next.includes("\\")) {
        return "/";
    }
    return next;
}
function parseCookies(header) {
    const out = {};
    if (!header)
        return out;
    for (const part of header.split(";")) {
        const idx = part.indexOf("=");
        if (idx <= 0)
            continue;
        const key = part.slice(0, idx).trim();
        const raw = part.slice(idx + 1).trim();
        if (!key)
            continue;
        try {
            out[key] = decodeURIComponent(raw);
        }
        catch {
            out[key] = raw;
        }
    }
    return out;
}
function statusAuthCookie(token, maxAgeSec = 60 * 60 * 24 * 365) {
    return `${STATUS_AUTH_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}`;
}
function clearStatusAuthCookie() {
    return `${STATUS_AUTH_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
}
function collectAuthCandidates(req, url) {
    const candidates = [];
    const header = req.headers.authorization;
    if (header) {
        const match = header.match(/^Bearer\s+(.+)$/i);
        if (match?.[1])
            candidates.push(match[1].trim());
        else if (header.trim())
            candidates.push(header.trim());
    }
    const queryToken = url.searchParams.get("token") || url.searchParams.get("authToken");
    if (queryToken)
        candidates.push(queryToken);
    const cookies = parseCookies(req.headers.cookie);
    if (cookies[STATUS_AUTH_COOKIE])
        candidates.push(cookies[STATUS_AUTH_COOKIE]);
    return candidates;
}
function providedAuthToken(req, url) {
    return collectAuthCandidates(req, url)[0];
}
function isAuthorized(req, url, authToken) {
    if (!authToken)
        return true;
    return collectAuthCandidates(req, url).some((c) => c === authToken);
}
function setCorsHeaders(res) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Accept, X-Requested-With");
    res.setHeader("Access-Control-Expose-Headers", "*");
}
function parseBackupListFilters(url) {
    const filters = {};
    const q = url.searchParams.get("q");
    if (q)
        filters.q = q;
    const scope = url.searchParams.get("scope");
    if (scope === "all" || scope === "full" || scope === "project") {
        filters.scope = scope;
    }
    else if (scope) {
        return { error: "Invalid scope" };
    }
    const projectId = url.searchParams.get("projectId");
    if (projectId)
        filters.projectId = projectId;
    const enc = url.searchParams.get("encrypted");
    if (enc !== null && enc !== "") {
        if (enc !== "true" && enc !== "false") {
            return { error: "encrypted must be true or false" };
        }
        filters.encrypted = enc === "true";
    }
    const since = url.searchParams.get("since");
    if (since)
        filters.since = since;
    const until = url.searchParams.get("until");
    if (until)
        filters.until = until;
    const kinds = url.searchParams.getAll("kind").filter(Boolean);
    if (kinds.length > 0)
        filters.kinds = kinds;
    const minSize = url.searchParams.get("minSize");
    if (minSize) {
        const n = Number(minSize);
        if (!Number.isFinite(n))
            return { error: "Invalid minSize" };
        filters.minSize = n;
    }
    const maxSize = url.searchParams.get("maxSize");
    if (maxSize) {
        const n = Number(maxSize);
        if (!Number.isFinite(n))
            return { error: "Invalid maxSize" };
        filters.maxSize = n;
    }
    return filters;
}
function backupTimestampSuffix() {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}
function writeJson(res, statusCode, body) {
    setCorsHeaders(res);
    res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(body));
}
/**
 * Spec 0059 outbound for browser surfaces: sanitize (secrets/paths) first,
 * then fence markdown-echoing fields (`body`, `snippet`, `markdown`) as
 * untrusted data. Record-list/detail endpoints use this; counters and
 * error envelopes stay on plain writeJson.
 */
function writeGuardedJson(res, statusCode, body) {
    writeJson(res, statusCode, fenceStatusPayload(sanitizeToolOutput(body)));
}
function filterEventsForSnapshot(events, projectId, afterSeq = 0) {
    return events.filter((e) => e.seq > afterSeq && eventMatchesProjectFilter(e, projectId));
}
function readBodyBuffer(req, maxBytes) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let totalBytes = 0;
        req.on("data", (chunk) => {
            totalBytes += chunk.length;
            if (totalBytes > maxBytes) {
                req.destroy();
                const err = new Error(`Payload exceeds maximum size of ${maxBytes} bytes`);
                err.statusCode = 413;
                reject(err);
                return;
            }
            chunks.push(chunk);
        });
        req.on("end", () => {
            resolve(Buffer.concat(chunks));
        });
        req.on("error", reject);
    });
}
export function generateLoginHtml(version = getPackageVersion()) {
    const versionLabel = `v${version}`;
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>spec-memo — Sign in</title>
  <style>
    :root {
      --bg: #0d1117;
      --card: #161b22;
      --border: #30363d;
      --text: #c9d1d9;
      --bright: #f0f6fc;
      --muted: #8b949e;
      --accent: #58a6ff;
      --err: #f85149;
      --err-bg: rgba(248, 81, 73, 0.15);
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
      background: var(--bg);
      color: var(--text);
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
    }
    .card {
      width: 100%;
      max-width: 400px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 28px 24px;
    }
    h1 {
      font-size: 1.15rem;
      color: var(--bright);
      margin-bottom: 6px;
    }
    .sub {
      color: var(--muted);
      font-size: 0.85rem;
      margin-bottom: 20px;
    }
    label {
      display: block;
      font-size: 0.8rem;
      color: var(--muted);
      margin-bottom: 6px;
    }
    input[type="password"], input[type="text"] {
      width: 100%;
      padding: 10px 12px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--bright);
      font-size: 0.95rem;
      margin-bottom: 14px;
    }
    input:focus {
      outline: none;
      border-color: var(--accent);
    }
    .username-assist {
      position: absolute;
      left: -9999px;
      width: 1px;
      height: 1px;
      overflow: hidden;
    }
    button {
      width: 100%;
      padding: 10px 12px;
      border: none;
      border-radius: 8px;
      background: var(--accent);
      color: #04101f;
      font-weight: 600;
      font-size: 0.95rem;
      cursor: pointer;
    }
    button:hover { filter: brightness(1.08); }
    button:disabled { opacity: 0.6; cursor: wait; }
    .error {
      display: none;
      background: var(--err-bg);
      color: var(--err);
      border: 1px solid rgba(248, 81, 73, 0.35);
      border-radius: 8px;
      padding: 8px 10px;
      font-size: 0.82rem;
      margin-bottom: 14px;
    }
    .error.show { display: block; }
    .foot {
      margin-top: 16px;
      color: var(--muted);
      font-size: 0.75rem;
      text-align: center;
    }
  </style>
</head>
<body>
  <main class="card">
    <h1>spec-memo status</h1>
    <p class="sub">Enter the access token to open the monitor (${versionLabel}).</p>
    <div id="login-error" class="error" role="alert">Invalid access token.</div>
    <form id="login-form" method="post" action="/api/auth/login" autocomplete="on">
      <div class="username-assist">
        <label for="username">Username</label>
        <input id="username" name="username" type="text" value="spec-memo-status" autocomplete="username" tabindex="-1" aria-hidden="true">
      </div>
      <label for="password">Access token</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required autofocus spellcheck="false">
      <button type="submit" id="login-submit">Sign in</button>
    </form>
    <p class="foot">Token is stored in an HttpOnly cookie for this browser.</p>
  </main>
  <script>
    (function () {
      const params = new URLSearchParams(window.location.search);
      const err = document.getElementById("login-error");
      if (params.get("error") === "1") err.classList.add("show");
      const form = document.getElementById("login-form");
      const submit = document.getElementById("login-submit");
      form.addEventListener("submit", async function (e) {
        e.preventDefault();
        err.classList.remove("show");
        submit.disabled = true;
        const password = document.getElementById("password").value;
        try {
          const res = await fetch("/api/auth/login", {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json", "Accept": "application/json" },
            body: JSON.stringify({ token: password, password: password })
          });
          if (!res.ok) {
            err.classList.add("show");
            submit.disabled = false;
            return;
          }
          const next = params.get("next") || "/";
          const safeNext =
            next.startsWith("/") && !next.startsWith("//") && next.indexOf("\\\\") === -1
              ? next
              : "/";
          window.location.href = safeNext;
        } catch (_) {
          err.classList.add("show");
          submit.disabled = false;
        }
      });
    })();
  </script>
</body>
</html>`;
}
export function generateStatusHtml(version = getPackageVersion()) {
    const versionLabel = `v${version}`;
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>spec-memo — MCP Status Monitor</title>
  <style>
    :root {
      --bg: #0d1117;
      --card: #161b22;
      --card-hover: #1c2128;
      --border: #30363d;
      --text: #c9d1d9;
      --bright: #f0f6fc;
      --muted: #8b949e;
      --accent: #58a6ff;
      --accent-bg: rgba(88, 166, 255, 0.1);
      --ok: #3fb950;
      --ok-bg: rgba(63, 185, 80, 0.15);
      --err: #f85149;
      --err-bg: rgba(248, 81, 73, 0.15);
      --write: #d2a8ff;
      --warn: #d29922;
      --code-bg: #0d1117;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
      background: var(--bg);
      color: var(--text);
      min-height: 100vh;
      display: flex;
      flex-direction: column;
    }
    header {
      padding: 14px 24px;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      flex-wrap: wrap;
      background: var(--card);
    }
    header h1 { color: var(--bright); font-size: 1.25rem; font-weight: 600; }
    header h1 span { color: var(--accent); font-weight: 500; font-size: 0.82rem; margin-left: 8px; }
    header h1 .version-tag { color: var(--muted); font-weight: 400; font-size: 0.75rem; margin-left: 6px; }
    
    .status-body {
      display: flex;
      flex: 1;
      min-height: 0;
      position: relative;
    }
    #status-sidebar {
      width: 248px;
      min-width: 248px;
      background: var(--card);
      border-right: 1px solid var(--border);
      padding: 12px 10px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 4px;
      transition: width 0.18s ease, min-width 0.18s ease;
    }
    #status-sidebar.collapsed {
      width: 52px;
      min-width: 52px;
      padding: 12px 6px;
      overflow-x: hidden;
    }
    #status-sidebar.collapsed .nav-cat-children,
    #status-sidebar.collapsed .nav-cat-header .nav-cat-label,
    #status-sidebar.collapsed .nav-cat-header .nav-cat-caret {
      display: none;
    }
    #status-sidebar.collapsed .nav-cat-header {
      justify-content: center;
    }
    #status-sidebar.collapsed .tab-btn {
      justify-content: center;
      padding: 8px 4px;
      font-size: 0;
    }
    #status-sidebar.collapsed .tab-btn .nav-icon {
      font-size: 1rem;
    }
    #status-sidebar.collapsed .tab-btn .nav-label {
      display: none;
    }
    #sidebar-collapse {
      width: auto;
      margin: 0 0 8px 0;
      padding: 6px 10px;
      font-size: 0.8rem;
    }
    .nav-category {
      display: flex;
      flex-direction: column;
      gap: 2px;
      margin-bottom: 2px;
    }
    .nav-cat-header {
      background: transparent;
      border: none;
      border-radius: 6px;
      color: var(--muted);
      font-size: 0.72rem;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      padding: 8px 10px;
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 6px;
      width: 100%;
      margin-top: 0;
      text-align: left;
    }
    .nav-cat-header:hover { color: var(--bright); background: var(--bg); }
    .nav-cat-header .nav-cat-caret { margin-left: auto; font-size: 0.65rem; }
    .nav-category.closed .nav-cat-children { display: none; }
    .nav-category.closed .nav-cat-header .nav-cat-caret { transform: rotate(-90deg); }
    .nav-cat-children {
      display: flex;
      flex-direction: column;
      gap: 2px;
      padding-left: 4px;
    }
    #status-main {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      min-height: 0;
    }
    .tab-btn {
      background: transparent;
      border: none;
      border-left: 2px solid transparent;
      border-radius: 0 6px 6px 0;
      color: var(--muted);
      font-size: 0.85rem;
      font-weight: 500;
      padding: 8px 12px;
      cursor: pointer;
      margin-top: 0;
      transition: color 0.15s, border-color 0.15s, background 0.15s;
      display: flex;
      align-items: center;
      gap: 8px;
      width: 100%;
      text-align: left;
    }
    .tab-btn:hover { color: var(--bright); background: var(--bg); }
    .tab-btn.active { color: var(--accent); border-left-color: var(--accent); background: var(--accent-bg); }
    .tab-btn .nav-icon { flex: none; width: 1.2em; text-align: center; }
    .home-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
      gap: 12px;
      padding: 16px 24px;
      overflow-y: auto;
    }
    .home-card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 14px 16px;
      cursor: pointer;
      text-align: left;
      width: 100%;
      margin-top: 0;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .home-card:hover { border-color: var(--accent); }
    .home-card .home-card-label { font-size: 0.72rem; color: var(--muted); text-transform: uppercase; }
    .home-card .home-card-value { font-size: 1.4rem; font-weight: 600; color: var(--bright); }
    .home-card .home-card-sub { font-size: 0.75rem; color: var(--muted); }
    @media (max-width: 900px) {
      #status-sidebar {
        position: absolute;
        z-index: 400;
        top: 0;
        bottom: 0;
        left: 0;
        box-shadow: 4px 0 24px rgba(0,0,0,0.5);
      }
      #status-sidebar.collapsed {
        position: static;
        box-shadow: none;
      }
    }

    .badges { display: flex; gap: 8px; flex-wrap: wrap; }
    .badge {
      font-size: 0.75rem;
      padding: 3px 9px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--card);
    }
    .badge.live { border-color: var(--ok); color: var(--ok); }
    .badge.reconnecting { border-color: var(--warn); color: var(--warn); }
    .badge.offline { border-color: var(--err); color: var(--err); }
    .badge-proxy { background: #2e1065; border-color: #a855f7; color: #d8b4fe; }
    .badge-direct-remote { background: #0c2d48; border-color: #38bdf8; color: #7dd3fc; }
    .badge-cli { background: #064e3b; border-color: #34d399; color: #6ee7b7; }
    .badge-web { background: #451a03; border-color: #f59e0b; color: #fcd34d; }
    .badge-emerald { background: #064e3b; border-color: #10b981; color: #a7f3d0; }
    .badge-amber { background: #451a03; border-color: #f59e0b; color: #fde68a; }
    .badge-indigo { background: #1e1b4b; border-color: #6366f1; color: #c7d2fe; }
    .badge-cyan { background: #083344; border-color: #06b6d4; color: #a5f3fc; }
    .badge-danger { background: #450a0a; border-color: #ef4444; color: #fecaca; }
    .badge-unknown { background: var(--card); border-color: var(--border); color: var(--muted); }

    .topology-card {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px;
    }
    .topology-tier {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 8px;
      border-radius: 6px;
      font-size: 0.76rem;
      margin-bottom: 4px;
      border: 1px solid transparent;
      opacity: 0.5;
      transition: opacity 0.2s, border-color 0.2s, background 0.2s;
    }
    .topology-tier.active {
      opacity: 1;
      background: rgba(88, 166, 255, 0.08);
      border-color: var(--accent);
    }
    .topology-tier .tier-name { font-weight: 600; color: var(--bright); }
    .topology-tier .tier-desc { font-size: 0.68rem; color: var(--muted); }
    .backup-item {
      padding: 6px 8px;
      border-radius: 6px;
      background: var(--bg);
      border: 1px solid var(--border);
      margin-bottom: 4px;
      font-size: 0.75rem;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
    }
    .backup-item .backup-fn { font-family: monospace; color: var(--bright); word-break: break-all; }
    .backup-item .backup-meta { font-size: 0.68rem; color: var(--muted); }

    .client-list { list-style: none; max-height: 240px; overflow-y: auto; display: flex; flex-direction: column; gap: 6px; }
    .client-card {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 8px 10px;
      font-size: 0.8rem;
    }
    .client-card-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 4px;
    }
    .client-name { font-weight: 600; color: var(--bright); }
    .client-ip { font-family: monospace; font-size: 0.72rem; color: var(--muted); }
    .client-detail {
      font-size: 0.72rem;
      color: var(--muted);
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: 4px;
    }
    .status-dot {
      display: inline-block;
      width: 8px;
      height: 8px;
      border-radius: 50%;
      margin-right: 5px;
    }
    .status-dot.active { background: var(--ok); box-shadow: 0 0 6px var(--ok); }
    .status-dot.idle { background: var(--muted); }

    .tab-content { display: none; flex: 1; min-height: 0; position: relative; }
    .tab-content.active { display: flex; }

    /* Activity Tab Layout */
    #tab-activity.active {
      display: grid;
      grid-template-columns: 280px 1fr;
    }
    @media (max-width: 900px) { #tab-activity.active { grid-template-columns: 1fr; } }
    aside {
      border-right: 1px solid var(--border);
      padding: 16px;
      overflow-y: auto;
      background: var(--card);
    }
    .panel { margin-bottom: 20px; }
    .panel h2 { font-size: 0.75rem; text-transform: uppercase; color: var(--muted); margin-bottom: 8px; letter-spacing: 0.04em; }
    .stat-grid { display: grid; gap: 8px; }
    .stat {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 12px;
    }
    .stat label { display: block; font-size: 0.7rem; color: var(--muted); margin-bottom: 4px; }
    .stat value { font-size: 0.95rem; color: var(--bright); word-break: break-all; }
    select, button, input[type="password"], input[type="text"], input[type="date"] {
      width: 100%;
      background: var(--bg);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 7px 10px;
      font-size: 0.85rem;
    }
    input:focus, select:focus {
      border-color: var(--accent);
      outline: none;
    }
    button { cursor: pointer; margin-top: 6px; transition: border-color 0.15s, color 0.15s, opacity 0.15s; }
    button:hover:not(:disabled) { border-color: var(--accent); color: var(--bright); }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    .btn-primary { background: #238636; border-color: rgba(240,246,252,0.1); color: #fff; }
    .btn-primary:hover:not(:disabled) { background: #2ea043; border-color: rgba(240,246,252,0.1); color: #fff; }
    .btn-secondary { background: var(--card); }
    .helper-text { font-size: 0.75rem; color: var(--muted); margin-top: 6px; }
    .vault-list { list-style: none; max-height: 220px; overflow-y: auto; }
    .vault-list li {
      padding: 8px 10px;
      border-radius: 6px;
      cursor: pointer;
      font-size: 0.85rem;
      border: 1px solid transparent;
      margin-bottom: 4px;
    }
    .vault-list li:hover { background: var(--bg); border-color: var(--border); }
    .vault-list li.active { border-color: var(--accent); background: rgba(88, 166, 255, 0.08); }
    .vault-list .name { color: var(--bright); display: block; }
    .vault-list .id { color: var(--muted); font-size: 0.75rem; font-family: monospace; }
    .filter-context { font-size: 0.85rem; color: var(--accent); margin-top: 6px; min-height: 1.2em; }
    
    section.log-panel {
      display: flex;
      flex-direction: column;
      min-height: 0;
      padding: 16px;
      position: relative;
    }
    .log-toolbar {
      display: flex;
      gap: 8px;
      margin-bottom: 10px;
      flex-wrap: wrap;
    }
    .log-toolbar button { width: auto; margin-top: 0; padding: 6px 12px; }
    #activity-log {
      flex: 1;
      overflow-y: auto;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 0.78rem;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 8px 0;
      min-height: 320px;
    }
    .log-line {
      padding: 6px 12px;
      border-bottom: 1px solid rgba(48, 54, 61, 0.5);
      display: grid;
      grid-template-columns: 68px 52px 42px 1fr;
      gap: 8px;
      align-items: start;
      animation: fadeIn 0.25s ease;
    }
    .log-line.write .kind-tag { color: var(--write); }
    .log-line.http .kind-tag { color: var(--muted); }
    .log-line.error .ok-tag { color: var(--err); }
    .log-line.ok-line .ok-tag { color: var(--ok); }
    @keyframes fadeIn { from { opacity: 0; transform: translateY(-2px); } to { opacity: 1; transform: none; } }
    .kind-tag, .ok-tag { font-weight: 600; text-transform: uppercase; font-size: 0.68rem; }
    .log-summary { color: var(--bright); word-break: break-word; }
    .log-meta { color: var(--muted); font-size: 0.72rem; margin-top: 2px; }

    /* Wiki tab split layout (spec 0062) */
    .wiki-layout {
      display: grid;
      grid-template-columns: minmax(160px, 220px) 1fr;
      gap: 12px;
      flex: 1;
      min-height: 0;
      align-items: stretch;
    }
    #wiki-topic-nav {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 8px;
      overflow: auto;
      max-height: min(70vh, 640px);
    }
    #wiki-topic-nav .wiki-nav-title {
      font-size: 0.72rem;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--muted);
      padding: 4px 8px 8px;
    }
    #wiki-topic-nav button.wiki-nav-item {
      display: block;
      width: 100%;
      text-align: left;
      background: transparent;
      border: none;
      color: var(--bright);
      padding: 8px 10px;
      border-radius: 6px;
      cursor: pointer;
      font: inherit;
      font-size: 0.88rem;
    }
    #wiki-topic-nav button.wiki-nav-item:hover,
    #wiki-topic-nav button.wiki-nav-item:focus-visible {
      background: rgba(88, 166, 255, 0.12);
      outline: none;
    }
    #wiki-topic-nav button.wiki-nav-item.active {
      background: rgba(88, 166, 255, 0.2);
      color: var(--accent, #58a6ff);
    }
    #wiki-view.wiki-view {
      padding: 12px 8px;
      overflow: auto;
      min-height: 0;
    }
    @media (max-width: 700px) {
      .wiki-layout {
        grid-template-columns: 1fr;
      }
      #wiki-topic-nav {
        max-height: 180px;
      }
    }

    /* Prompts Tab Styles */
    .prompts-container {
      display: flex;
      flex-direction: column;
      flex: 1;
      min-height: 0;
      padding: 16px 24px;
      gap: 12px;
      overflow-x: hidden;
    }
    .filter-bar {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 12px 16px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .filter-row {
      display: flex;
      gap: 10px;
      align-items: center;
      flex-wrap: wrap;
    }
    .filter-group {
      display: flex;
      align-items: center;
      gap: 6px;
      flex: 1;
      min-width: 160px;
    }
    .filter-group label { font-size: 0.75rem; color: var(--muted); white-space: nowrap; }
    .filter-chips { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
    .chip {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 3px 10px;
      font-size: 0.72rem;
      cursor: pointer;
      color: var(--muted);
      transition: all 0.15s;
    }
    .chip:hover { border-color: var(--accent); color: var(--bright); }
    .chip.active { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 600; }
    .chip-expired { background: rgba(248, 81, 73, 0.12); border-color: rgba(248, 81, 73, 0.45); color: #ffb4b0; cursor: default; font-size: 0.65rem; padding: 2px 6px; }

    .data-table-container {
      flex: 1;
      min-height: 0;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 8px;
      overflow-y: auto;
      position: relative;
    }
    .data-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 0.82rem;
      text-align: left;
    }
    .data-table th {
      position: sticky;
      top: 0;
      background: #1c2128;
      color: var(--muted);
      padding: 10px 12px;
      border-bottom: 1px solid var(--border);
      font-size: 0.72rem;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      z-index: 10;
    }
    .data-table td {
      padding: 10px 12px;
      border-bottom: 1px solid rgba(48, 54, 61, 0.4);
      color: var(--text);
      vertical-align: top;
    }
    .data-table tr.master-row { cursor: pointer; transition: background 0.1s; }
    .data-table tr.master-row:hover { background: var(--card-hover); }
    .data-table tr.master-row.selected { background: var(--accent-bg); }
    .expand-btn {
      background: transparent;
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 2px 6px;
      font-size: 0.72rem;
      color: var(--muted);
      cursor: pointer;
      margin: 0;
      width: auto;
      line-height: 1;
    }
    .expand-btn:hover { border-color: var(--accent); color: var(--bright); }
    .preview-row {
      background: #0d1117;
      display: none;
    }
    .preview-row.open { display: table-row; }
    .preview-box {
      padding: 12px 16px;
      font-family: ui-monospace, monospace;
      font-size: 0.78rem;
      color: var(--bright);
      white-space: pre-wrap;
      word-break: break-word;
      background: #090d13;
      border-radius: 6px;
      margin: 4px 8px 10px 8px;
      border: 1px solid var(--border);
    }

    /* Slide-out Side Details Panel (Drawer) */
    .score-bar {
      display: flex;
      height: 6px;
      border-radius: 3px;
      overflow: hidden;
      background: var(--code-bg);
      margin-top: 4px;
    }
    .score-bar span { display: block; height: 100%; }
    .score-fts { background: #58a6ff; }
    .score-path { background: #3fb950; }
    .score-sev { background: #d29922; }
    .score-occ { background: #bc8cff; }
    .score-hits { background: #f778ba; }
    .score-fb { background: #ff7b72; }
    .explain-detail { font-size: 0.7rem; color: var(--muted); margin-top: 4px; }
    .drawer-overlay {
      position: fixed;
      inset: 0;
      background: rgba(0,0,0,0.5);
      z-index: 500;
      display: none;
    }
    .drawer-overlay.open { display: block; }
    .drawer {
      position: fixed;
      top: 0;
      right: -600px;
      bottom: 0;
      width: 580px;
      max-width: 90vw;
      background: var(--card);
      border-left: 1px solid var(--border);
      box-shadow: -4px 0 24px rgba(0,0,0,0.6);
      z-index: 600;
      display: flex;
      flex-direction: column;
      transition: right 0.25s cubic-bezier(0.16, 1, 0.3, 1);
    }
    .drawer.open { right: 0; }
    .drawer-header {
      padding: 16px 20px;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .drawer-header h3 { font-size: 1.1rem; color: var(--bright); font-weight: 600; }
    .drawer-close {
      background: transparent;
      border: none;
      color: var(--muted);
      font-size: 1.3rem;
      cursor: pointer;
      margin: 0;
      padding: 0 4px;
      width: auto;
    }
    .drawer-close:hover { color: var(--bright); }
    .drawer-body {
      padding: 20px;
      overflow-y: auto;
      flex: 1;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    .metadata-card {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 12px 16px;
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
      font-size: 0.78rem;
    }
    .meta-item { display: flex; flex-direction: column; gap: 2px; }
    .meta-label { color: var(--muted); font-size: 0.7rem; text-transform: uppercase; }
    .meta-val { color: var(--bright); font-weight: 500; word-break: break-all; }
    .drawer-actions {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
    }
    .drawer-actions button { width: auto; margin-top: 0; padding: 7px 12px; font-size: 0.78rem; }
    .markdown-body {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 16px;
      font-size: 0.85rem;
      line-height: 1.5;
      color: var(--bright);
      overflow-x: auto;
    }
    .markdown-body pre {
      background: var(--code-bg);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 10px;
      overflow-x: auto;
      margin: 10px 0;
      font-family: ui-monospace, monospace;
      font-size: 0.8rem;
    }
    .markdown-body code {
      background: rgba(110,118,129,0.2);
      padding: 2px 4px;
      border-radius: 4px;
      font-family: ui-monospace, monospace;
      font-size: 0.8rem;
    }
    .markdown-body pre code { background: transparent; padding: 0; }
    .secret-badge {
      display: inline-block;
      background: var(--err-bg);
      color: var(--err);
      border: 1px solid rgba(248,81,73,0.35);
      border-radius: 4px;
      padding: 2px 8px;
      font-size: 0.72rem;
      font-weight: 600;
      margin-bottom: 8px;
    }

    .pagination-bar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 8px 12px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 8px;
      font-size: 0.8rem;
      color: var(--muted);
      flex-wrap: wrap;
      gap: 8px;
    }
    .pagination-controls { display: flex; align-items: center; gap: 8px; }
    .pagination-controls button { width: auto; margin-top: 0; padding: 4px 10px; font-size: 0.75rem; }

    /* Invoicing & Activity Tab */
    .invoicing-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
      gap: 12px;
      margin-bottom: 16px;
    }
    .invoicing-stat {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 14px 16px;
    }
    .invoicing-stat label { font-size: 0.72rem; color: var(--muted); text-transform: uppercase; display: block; margin-bottom: 4px; }
    .invoicing-stat .val { font-size: 1.4rem; font-weight: 600; color: var(--bright); }

    /* Rules Tab */
    .rules-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
      gap: 12px;
      overflow-y: auto;
      flex: 1;
    }
    .rule-card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 14px 16px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .rule-header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 8px;
    }
    .rule-title { font-weight: 600; color: var(--bright); font-size: 0.9rem; }
    .rule-pattern {
      font-size: 0.8rem;
      color: var(--text);
      background: var(--bg);
      padding: 8px 10px;
      border-radius: 6px;
      border: 1px solid var(--border);
      font-family: ui-monospace, monospace;
    }

    /* Alerts & Banners */
    .banner-container {
      position: absolute;
      top: 12px;
      right: 16px;
      left: 16px;
      z-index: 100;
      pointer-events: none;
      display: flex;
      flex-direction: column;
      gap: 8px;
      align-items: center;
    }
    .banner {
      pointer-events: auto;
      max-width: 640px;
      width: 100%;
      padding: 10px 14px;
      border-radius: 6px;
      font-size: 0.85rem;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      border: 1px solid;
      box-shadow: 0 4px 12px rgba(0,0,0,0.4);
      animation: fadeIn 0.2s ease;
    }
    .banner.error { background: #3c1214; border-color: var(--err); color: #ffb4b0; }
    .banner.success { background: #0c2d18; border-color: var(--ok); color: #7ee787; }
    .banner.info { background: #13233a; border-color: var(--accent); color: #a5d6ff; }
    .banner button.close-banner {
      background: transparent;
      border: none;
      color: inherit;
      font-size: 1rem;
      cursor: pointer;
      margin: 0;
      padding: 0 4px;
      width: auto;
      line-height: 1;
    }

    /* Modals */
    .modal-overlay {
      position: fixed;
      inset: 0;
      background: rgba(13, 17, 23, 0.75);
      backdrop-filter: blur(2px);
      display: none;
      align-items: center;
      justify-content: center;
      z-index: 1000;
      padding: 16px;
    }
    .modal-overlay.open { display: flex; }
    .modal-card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 8px;
      max-width: 440px;
      width: 100%;
      padding: 20px;
      box-shadow: 0 8px 24px rgba(0,0,0,0.6);
      animation: fadeIn 0.15s ease;
    }
    .modal-card h3 { font-size: 1.05rem; color: var(--bright); margin-bottom: 10px; }
    .modal-card p { font-size: 0.85rem; color: var(--text); line-height: 1.4; margin-bottom: 12px; }
    .modal-card label { display: block; font-size: 0.78rem; color: var(--muted); margin-top: 10px; }
    .modal-actions { display: flex; gap: 8px; margin-top: 16px; justify-content: flex-end; }
    .modal-actions button { width: auto; margin-top: 0; padding: 8px 14px; }
    .modal-card.modal-card-wide { max-width: 560px; }
    .vault-actions { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; }
    .vault-actions button {
      width: auto;
      margin: 0;
      padding: 3px 8px;
      font-size: 0.72rem;
      line-height: 1.25;
      font-weight: 500;
      border-radius: 4px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      white-space: nowrap;
      transition: all 0.15s ease;
    }
    .vault-actions button:hover { filter: brightness(1.15); }
    .vault-actions button[data-vault-action="sync"] {
      background: rgba(88, 166, 255, 0.08);
      border-color: rgba(56, 139, 253, 0.35);
      color: var(--accent);
    }
    .vault-actions button[data-vault-action="sync"]:hover {
      background: rgba(88, 166, 255, 0.18);
      border-color: var(--accent);
    }
    .vault-actions button[data-vault-action="delete"] {
      border-color: rgba(248, 81, 73, 0.3);
      color: #ff7b72;
    }
    .vault-actions button[data-vault-action="delete"]:hover {
      background: rgba(248, 81, 73, 0.15);
      border-color: var(--err);
    }
    .vault-actions button[data-vault-action="unalias"] {
      border-color: rgba(210, 153, 34, 0.35);
      color: #e3b341;
    }
    .vault-actions button[data-vault-action="unalias"]:hover {
      background: rgba(210, 153, 34, 0.15);
      border-color: #f2cc60;
    }
    #vaults-manager-table th,
    #vaults-manager-table td {
      vertical-align: middle;
    }
    #vaults-manager-table th.vault-actions-col,
    #vaults-manager-table td.vault-actions-col { min-width: 22rem; width: auto; }
  </style>
</head>
<body>
  <header>
    <h1>spec-memo <span>Status Monitor <span class="version-tag">(status monitor ${versionLabel})</span></span></h1>
    <div class="badges">
      <span id="topology-badge" class="badge badge-emerald">LOCAL VAULT (Standalone)</span>
      <span id="stream-badge" class="badge offline">Offline</span>
      <span id="server-badge" class="badge">Checking…</span>
    </div>
  </header>

  <div class="status-body">
  <nav id="status-sidebar" aria-label="Status navigation">
    <button type="button" id="sidebar-collapse" class="btn-secondary" title="Collapse sidebar">&#9776;</button>
    <div class="nav-category" data-category="Overview">
      <button type="button" class="nav-cat-header"><span class="nav-icon">&#9673;</span><span class="nav-cat-label">Overview</span><span class="nav-cat-caret">&#9662;</span></button>
      <div class="nav-cat-children">
        <button class="tab-btn active" data-tab="tab-home"><span class="nav-icon">&#8962;</span><span class="nav-label">Home</span></button>
        <button class="tab-btn" data-tab="tab-activity"><span class="nav-icon">&#9679;</span><span class="nav-label">Activity &amp; Status</span></button>
      </div>
    </div>
    <div class="nav-category" data-category="Memory">
      <button type="button" class="nav-cat-header"><span class="nav-icon">&#9673;</span><span class="nav-cat-label">Memory</span><span class="nav-cat-caret">&#9662;</span></button>
      <div class="nav-cat-children">
        <button class="tab-btn" data-tab="tab-memory"><span class="nav-icon">&#9679;</span><span class="nav-label">Records</span></button>
        <button class="tab-btn" data-tab="tab-wiki"><span class="nav-icon">&#9679;</span><span class="nav-label">Wiki</span></button>
      </div>
    </div>
    <div class="nav-category" data-category="Sessions">
      <button type="button" class="nav-cat-header"><span class="nav-icon">&#9673;</span><span class="nav-cat-label">Sessions</span><span class="nav-cat-caret">&#9662;</span></button>
      <div class="nav-cat-children">
        <button class="tab-btn" data-tab="tab-prompts"><span class="nav-icon">&#9679;</span><span class="nav-label">Prompts &amp; Stories</span></button>
        <button class="tab-btn" data-tab="tab-invoicing"><span class="nav-icon">&#9679;</span><span class="nav-label">Activity &amp; Invoicing</span></button>
        <button class="tab-btn" data-tab="tab-rules"><span class="nav-icon">&#9679;</span><span class="nav-label">Derived Rules</span></button>
      </div>
    </div>
    <div class="nav-category" data-category="Vault">
      <button type="button" class="nav-cat-header"><span class="nav-icon">&#9673;</span><span class="nav-cat-label">Vault</span><span class="nav-cat-caret">&#9662;</span></button>
      <div class="nav-cat-children">
        <button class="tab-btn" data-tab="tab-vaults"><span class="nav-icon">&#9679;</span><span class="nav-label">Vaults</span></button>
        <button class="tab-btn" data-tab="tab-backups"><span class="nav-icon">&#9679;</span><span class="nav-label">Backups</span></button>
      </div>
    </div>
    <div class="nav-category" data-category="AI">
      <button type="button" class="nav-cat-header"><span class="nav-icon">&#9673;</span><span class="nav-cat-label">AI</span><span class="nav-cat-caret">&#9662;</span></button>
      <div class="nav-cat-children">
        <button class="tab-btn" data-tab="tab-ai-config"><span class="nav-icon">&#9679;</span><span class="nav-label">Assistant</span></button>
        <button class="tab-btn" data-tab="tab-ai-ops"><span class="nav-icon">&#9679;</span><span class="nav-label">AI Ops</span></button>
      </div>
    </div>
    <div class="nav-category" data-category="Diagnostics">
      <button type="button" class="nav-cat-header"><span class="nav-icon">&#9673;</span><span class="nav-cat-label">Diagnostics</span><span class="nav-cat-caret">&#9662;</span></button>
      <div class="nav-cat-children">
        <button class="tab-btn" data-tab="tab-error-logs"><span class="nav-icon">&#9679;</span><span class="nav-label">Error logs</span></button>
      </div>
    </div>
  </nav>

  <div id="status-main">
  <div class="banner-container" id="banner-container"></div>

  <!-- TAB: Home dashboard (default landing, spec 0058) -->
  <section id="tab-home" class="tab-content active">
    <div class="prompts-container">
      <div class="filter-bar">
        <div class="filter-row">
          <strong style="color: var(--bright); font-size: 0.95rem;">Home</strong>
          <span class="helper-text" id="home-subtitle" style="margin: 0;">Vault overview — counts and health, not a second live stream.</span>
          <button type="button" id="btn-home-refresh" class="btn-primary" style="width:auto; margin-top:0; padding:6px 14px; margin-left:auto;">Refresh</button>
        </div>
        <div id="home-error" class="helper-text" style="display:none; color: var(--err);"></div>
      </div>
      <div class="home-grid" id="home-grid">
        <button type="button" class="home-card" data-tab="tab-activity"><span class="home-card-label">MCP / uptime</span><span class="home-card-value" id="home-mcp">—</span><span class="home-card-sub" id="home-mcp-sub">Activity &amp; Status</span></button>
        <button type="button" class="home-card" data-tab="tab-activity"><span class="home-card-label">Live events (global)</span><span class="home-card-value" id="home-events">—</span><span class="home-card-sub" id="home-events-sub">Activity &amp; Status</span></button>
        <button type="button" class="home-card" data-tab="tab-vaults"><span class="home-card-label">Vaults (global)</span><span class="home-card-value" id="home-vaults">—</span><span class="home-card-sub">Vaults</span></button>
        <button type="button" class="home-card" data-tab="tab-memory"><span class="home-card-label">Memory records</span><span class="home-card-value" id="home-memory">—</span><span class="home-card-sub">Records</span></button>
        <button type="button" class="home-card" data-tab="tab-prompts"><span class="home-card-label">Prompts</span><span class="home-card-value" id="home-prompts">—</span><span class="home-card-sub">Prompts &amp; Stories</span></button>
        <button type="button" class="home-card" data-tab="tab-backups"><span class="home-card-label">Backups (global)</span><span class="home-card-value" id="home-backups">—</span><span class="home-card-sub">Backups</span></button>
        <button type="button" class="home-card" data-tab="tab-wiki"><span class="home-card-label">Wiki</span><span class="home-card-value" id="home-wiki">—</span><span class="home-card-sub">Wiki</span></button>
        <button type="button" class="home-card" data-tab="tab-ai-config" id="home-ai-card"><span class="home-card-label">AI</span><span class="home-card-value" id="home-ai">—</span><span class="home-card-sub" id="home-ai-sub">Assistant</span></button>
        <button type="button" class="home-card" data-tab="tab-error-logs"><span class="home-card-label">Error logs (global)</span><span class="home-card-value" id="home-errors">—</span><span class="home-card-sub">Error logs</span></button>
      </div>
    </div>
  </section>

  <!-- TAB 1: Activity & Status -->
  <main id="tab-activity" class="tab-content">
    <aside>
      <div class="panel">
        <h2>Architecture & Topology</h2>
        <div class="topology-card" id="topology-card">
          <div class="topology-tier active" id="tier-local">
            <span class="badge badge-emerald" style="padding:1px 6px;font-size:0.62rem;">Mode 1</span>
            <div><div class="tier-name">Local Vault</div><div class="tier-desc">Only local files (~/.spec-memo/)</div></div>
          </div>
          <div class="topology-tier" id="tier-proxy">
            <span class="badge badge-amber" style="padding:1px 6px;font-size:0.62rem;">Mode 2</span>
            <div><div class="tier-name">Intermediary Proxy / Hybrid</div><div class="tier-desc">Caches locally, syncs to remote</div></div>
          </div>
          <div class="topology-tier" id="tier-remote">
            <span class="badge badge-indigo" style="padding:1px 6px;font-size:0.62rem;">Mode 3</span>
            <div><div class="tier-name">Final Remote Master</div><div class="tier-desc">Authoritative memory source & backup</div></div>
          </div>
          <div class="helper-text" id="topology-summary" style="margin-top:6px;">Self-contained local filesystem store with local FTS5 indexing.</div>
        </div>
      </div>

      <div class="panel">
        <h2>Server</h2>
        <div class="stat-grid">
          <div class="stat"><label>Status</label><div class="value" id="stat-status">—</div></div>
          <div class="stat"><label>Version</label><div class="value" id="stat-version">${versionLabel}</div></div>
          <div class="stat"><label>Topology Role</label><div class="value" id="stat-role">—</div></div>
          <div class="stat"><label>MCP SSE</label><div class="value" id="stat-mcp">—</div></div>
          <div class="stat"><label>Active Clients</label><div class="value" id="stat-clients">—</div></div>
          <div class="stat"><label>Vaults</label><div class="value" id="stat-vaults">—</div></div>
          <div class="stat"><label>Uptime</label><div class="value" id="stat-uptime">—</div></div>
          <div class="stat"><label>Buffered events</label><div class="value" id="stat-buffered">—</div></div>
        </div>
      </div>
      <div class="panel">
        <h2>Vault Clients (<span id="client-count">0</span>)</h2>
        <div class="client-list" id="client-list">
          <div class="helper-text">No clients connected yet</div>
        </div>
      </div>
      <div class="panel">
        <h2>Vault filter</h2>
        <select id="vault-filter"><option value="">All vaults</option></select>
        <div class="filter-context" id="filter-context"></div>
      </div>

      <div class="panel" style="border: 1px solid rgba(248, 81, 73, 0.35); border-radius: 8px; padding: 12px; background: rgba(248, 81, 73, 0.04);">
        <h2 style="color: var(--err);">Danger Zone</h2>
        <button type="button" id="btn-open-reset" class="btn-secondary" style="border-color: var(--err); color: #ffb4b0; margin-top:4px;">Reset Database / Clear Files…</button>
        <div class="helper-text" style="color: var(--muted); font-size: 0.72rem; margin-top: 6px;">
          Wipes records and SQLite DB after generating a mandatory pre-wipe backup snapshot.
        </div>
      </div>

      <div class="panel">
        <h2>Vault projects</h2>
        <ul class="vault-list" id="vault-list"></ul>
      </div>
    </aside>
    <section class="log-panel">
      <div class="log-toolbar">
        <button type="button" id="btn-pause">Pause scroll</button>
        <button type="button" id="btn-clear">Clear view</button>
      </div>
      <div id="activity-log"></div>
    </section>
  </main>

  <!-- TAB: AI Ops (durable analysis journal, spec 0057) -->
  <section id="tab-ai-ops" class="tab-content" data-tab="tab-ai-ops">
    <div class="prompts-container">
      <div class="filter-bar">
        <div class="filter-row">
          <div class="filter-group" style="max-width: 160px;">
            <label for="aiops-operation-select">Operation:</label>
            <select id="aiops-operation-select">
              <option value="">All</option>
              <option value="refine">refine</option>
              <option value="rank">rank</option>
              <option value="test">test</option>
            </select>
          </div>
          <div class="filter-group" style="max-width: 160px;">
            <label for="aiops-ok-select">Result:</label>
            <select id="aiops-ok-select">
              <option value="">All</option>
              <option value="true">ok</option>
              <option value="false">fail</option>
            </select>
          </div>
          <button type="button" id="btn-aiops-test" class="btn-secondary" style="width:auto; margin-top:0; padding:6px 14px; margin-left:auto;">Test AI</button>
          <button type="button" id="btn-aiops-refresh" class="btn-primary" style="width:auto; margin-top:0; padding:6px 14px;">Refresh</button>
        </div>
        <div id="aiops-error" class="helper-text" style="display:none; color: var(--err);"></div>
      </div>

      <div class="data-table-container">
        <table class="data-table" id="aiops-table">
          <thead>
            <tr>
              <th style="width: 150px;">Time</th>
              <th style="width: 90px;">Operation</th>
              <th style="width: 60px;">OK</th>
              <th style="width: 90px;">Duration</th>
              <th style="width: 160px;">Record</th>
              <th>Error</th>
            </tr>
          </thead>
          <tbody id="aiops-tbody">
            <tr><td colspan="6" style="text-align:center; padding:30px; color:var(--muted);">Open this tab to load AI operations…</td></tr>
          </tbody>
        </table>
      </div>
      <div class="pagination-bar">
        <div><span id="aiops-count-badge">0 entries</span></div>
        <div class="pagination-controls">
          <button type="button" id="btn-aiops-prev" class="btn-secondary" disabled>&larr; Prev</button>
          <span id="aiops-page-indicator">Page 1</span>
          <button type="button" id="btn-aiops-next" class="btn-secondary" disabled>Next &rarr;</button>
        </div>
      </div>
    </div>
  </section>

  <!-- TAB: AI assistant config (spec 0058; API key stays in env) -->
  <section id="tab-ai-config" class="tab-content">
    <div class="prompts-container">
      <div class="filter-bar">
        <div class="filter-row">
          <div class="filter-group" style="max-width: 260px;">
            <label for="ai-provider-select">Provider:</label>
            <select id="ai-provider-select">
              <option value="noop">Disabled / Noop</option>
              <option value="cursor-sdk">cursor-sdk</option>
              <option value="opencode" disabled>opencode (Coming soon)</option>
              <option value="freellmapi" disabled>freellmapi (Coming soon)</option>
            </select>
          </div>
          <div class="filter-group" style="max-width: 260px;">
            <label for="ai-model-input">Model:</label>
            <input type="text" id="ai-model-input" value="composer-2.5" autocomplete="off">
          </div>
          <button type="button" id="btn-ai-config-save" class="btn-primary" style="width:auto; margin-top:0; padding:6px 16px;">Save</button>
        </div>
        <div class="helper-text">The API key is read from the environment (<span id="ai-key-env">CURSOR_API_KEY</span>) only — it is never stored in config or shown here.</div>
        <div id="ai-config-status" class="helper-text" style="display:none;"></div>
      </div>
      <div class="metadata-card" style="margin: 0;">
        <div class="meta-item"><span class="meta-label">Enabled</span><span class="meta-val" id="ai-config-enabled">-</span></div>
        <div class="meta-item"><span class="meta-label">Provider</span><span class="meta-val" id="ai-config-provider">-</span></div>
        <div class="meta-item"><span class="meta-label">Model</span><span class="meta-val" id="ai-config-model">-</span></div>
        <div class="meta-item"><span class="meta-label">Key present</span><span class="meta-val" id="ai-config-haskey">-</span></div>
      </div>
    </div>
  </section>

  <!-- TAB: Memory (retrieval hits) -->
  <section id="tab-memory" class="tab-content">
    <div class="prompts-container">
      <div class="filter-bar">
        <div class="filter-row">
          <div class="filter-group" style="max-width: 220px;">
            <label for="memory-vault-select">Vault:</label>
            <select id="memory-vault-select"><option value="all">All Vaults</option></select>
          </div>
          <div class="filter-group" style="max-width: 160px;">
            <label for="memory-kind-select">Kind:</label>
            <select id="memory-kind-select">
              <option value="">All</option>
              <option value="trap">trap</option>
              <option value="decision">decision</option>
              <option value="spec">spec</option>
              <option value="plan">plan</option>
              <option value="state">state</option>
              <option value="review">review</option>
            </select>
          </div>
          <div class="filter-group" style="max-width: 160px;">
            <label for="memory-sort-select">Sort:</label>
            <select id="memory-sort-select">
              <option value="hits" selected>Hits</option>
              <option value="relevance">Relevance</option>
              <option value="occurrences">Occurrences</option>
              <option value="updated">Updated</option>
            </select>
          </div>
          <div class="filter-group" style="flex: 2;">
            <label for="memory-query-input">Search:</label>
            <input type="text" id="memory-query-input" placeholder="FTS search query…">
          </div>
          <div class="filter-group" style="max-width: 180px; display:flex; align-items:flex-end; gap:6px;">
            <label style="display:flex; align-items:center; gap:6px; font-size:0.78rem; cursor:pointer;">
              <input type="checkbox" id="memory-explain-toggle"> Explain Scoring
            </label>
          </div>
          <div class="filter-group" style="max-width: 160px;">
            <label for="memory-asof-input">As Of:</label>
            <input type="date" id="memory-asof-input" title="Point-in-time memory view">
          </div>
          <div class="filter-group" style="max-width: 160px; display:flex; align-items:flex-end;">
            <label style="display:flex; align-items:center; gap:6px; font-size:0.78rem; cursor:pointer;">
              <input type="checkbox" id="memory-hide-expired" checked> Hide Expired
            </label>
          </div>
          <button type="button" id="btn-memory-refresh" class="btn-primary" style="width:auto; margin-top:0; padding:6px 14px; margin-left:auto;">Refresh</button>
        </div>
      </div>

      <div class="data-table-container">
        <table class="data-table" id="memory-table">
          <thead>
            <tr>
              <th style="width: 90px;">Kind</th>
              <th>Title</th>
              <th style="width: 70px;">Hits</th>
              <th style="width: 100px;">Occurrences</th>
              <th style="width: 150px;">Last hit</th>
              <th style="width: 150px;">Updated</th>
            </tr>
          </thead>
          <tbody id="memory-tbody">
            <tr><td colspan="6" style="text-align:center; padding:30px; color:var(--muted);">Open this tab to load memory records…</td></tr>
          </tbody>
        </table>
      </div>
      <div class="pagination-bar">
        <div><span id="memory-count-badge">0 records</span></div>
      </div>
    </div>
  </section>

  <!-- TAB 2: Prompts & Intent Stories Explorer -->
  <section id="tab-prompts" class="tab-content">
    <div class="prompts-container">
      <div class="filter-bar">
        <div class="filter-row">
          <div class="filter-group" style="max-width: 220px;">
            <label for="prompt-vault-select">Vault:</label>
            <select id="prompt-vault-select"><option value="all">All Vaults</option></select>
          </div>
          <div class="filter-group" style="flex: 2;">
            <label for="prompt-query-input">Search:</label>
            <input type="text" id="prompt-query-input" placeholder="Search prompt body, task, or session…">
          </div>
          <div class="filter-group" style="max-width: 140px;">
            <label for="prompt-model-input">Model:</label>
            <input type="text" id="prompt-model-input" placeholder="e.g. 3.7-flash">
          </div>
          <div class="filter-group" style="max-width: 140px;">
            <label for="prompt-agent-input">Role/Agent:</label>
            <input type="text" id="prompt-agent-input" placeholder="e.g. planner">
          </div>
        </div>
        <div class="filter-row">
          <div class="filter-chips">
            <span style="font-size:0.72rem; color:var(--muted); margin-right:4px;">IDE:</span>
            <span class="chip active" data-ide="">ALL</span>
            <span class="chip" data-ide="cursor">CURSOR</span>
            <span class="chip" data-ide="vscode">VSCODE</span>
            <span class="chip" data-ide="claude">CLAUDE</span>
            <span class="chip" data-ide="gemini">GEMINI</span>
            <span class="chip" data-ide="antigravity">ANTIGRAVITY</span>
            <span class="chip" data-ide="opencode">OPENCODE</span>
            <span class="chip" data-ide="codex">CODEX</span>
            <span class="chip" data-ide="pi">PI</span>
            <span class="chip" data-ide="terminal">TERMINAL</span>
            <span class="chip" data-ide="generic">GENERIC</span>
          </div>
          <div class="filter-group" style="max-width: 130px;">
            <label for="prompt-since-input">Since:</label>
            <input type="date" id="prompt-since-input">
          </div>
          <div class="filter-group" style="max-width: 130px;">
            <label for="prompt-until-input">Until:</label>
            <input type="date" id="prompt-until-input">
          </div>
          <div class="filter-group" style="max-width: 150px; margin-left:auto;">
            <label for="prompt-client-input">Client:</label>
            <input type="text" id="prompt-client-input" placeholder="client tag">
          </div>
          <button type="button" id="btn-prompts-clear" class="btn-secondary" style="width:auto; margin-top:0; padding:6px 12px;">Clear</button>
          <button type="button" id="btn-prompts-refresh" class="btn-primary" style="width:auto; margin-top:0; padding:6px 14px;">Filter</button>
        </div>
      </div>

      <div class="metadata-card" id="handoffs-panel" style="margin: 0 0 12px 0; display:none;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
          <strong>Active Handoffs</strong>
          <button type="button" id="btn-handoffs-refresh" class="btn-secondary" style="width:auto; margin:0; padding:4px 10px;">Refresh</button>
        </div>
        <div id="handoffs-list" style="font-size:0.85rem; color:var(--text);"></div>
      </div>

      <div class="data-table-container">
        <table class="data-table" id="prompts-table">
          <thead>
            <tr>
              <th style="width: 32px;"></th>
              <th style="width: 130px;">Timestamp</th>
              <th style="width: 110px;">Vault</th>
              <th style="width: 80px;">IDE</th>
              <th style="width: 100px;">Model</th>
              <th style="width: 130px;">Session ID</th>
              <th style="width: 50px;">Turn</th>
              <th>Intent / Prompt Snippet</th>
              <th style="width: 70px;">Action</th>
            </tr>
          </thead>
          <tbody id="prompts-tbody">
            <tr><td colspan="9" style="text-align:center; padding:30px; color:var(--muted);">Loading prompts…</td></tr>
          </tbody>
        </table>
      </div>

      <div class="pagination-bar">
        <div><span id="prompt-count-badge">0 prompts found</span></div>
        <div class="pagination-controls">
          <label for="prompt-limit-select">Page size:</label>
          <select id="prompt-limit-select" style="width:70px; padding:3px 6px;">
            <option value="10">10</option>
            <option value="20" selected>20</option>
            <option value="50">50</option>
            <option value="100">100</option>
          </select>
          <button type="button" id="btn-prompt-prev" class="btn-secondary" disabled>&larr; Prev</button>
          <span id="prompt-page-indicator">Page 1</span>
          <button type="button" id="btn-prompt-next" class="btn-secondary" disabled>Next &rarr;</button>
        </div>
      </div>
    </div>
  </section>

  <!-- TAB 3: Activity & Invoicing -->
  <section id="tab-invoicing" class="tab-content">
    <div class="prompts-container">
      <div class="filter-bar">
        <div class="filter-row">
          <div class="filter-group" style="max-width: 220px;">
            <label for="invoicing-vault-select">Vault:</label>
            <select id="invoicing-vault-select"><option value="all">All Vaults</option></select>
          </div>
          <div class="filter-group" style="max-width: 180px;">
            <label for="invoicing-client-input">Client:</label>
            <input type="text" id="invoicing-client-input" placeholder="All clients">
          </div>
          <div class="filter-group" style="max-width: 160px;">
            <label for="invoicing-since-input">Since:</label>
            <input type="date" id="invoicing-since-input">
          </div>
          <div class="filter-group" style="max-width: 160px;">
            <label for="invoicing-until-input">Until:</label>
            <input type="date" id="invoicing-until-input">
          </div>
          <button type="button" id="btn-invoicing-run" class="btn-primary" style="width:auto; margin-top:0; padding:6px 16px;">Generate Report</button>
        </div>
      </div>

      <div class="invoicing-grid">
        <div class="invoicing-stat">
          <label>Total Billable Hours</label>
          <div class="val" id="inv-total-hours">0.0 hrs</div>
        </div>
        <div class="invoicing-stat">
          <label>Work Sessions</label>
          <div class="val" id="inv-total-sessions">0</div>
        </div>
        <div class="invoicing-stat">
          <label>Ingested Prompts</label>
          <div class="val" id="inv-total-prompts">0</div>
        </div>
        <div class="invoicing-stat">
          <label>Total Work Duration</label>
          <div class="val" id="inv-total-duration">0 min</div>
        </div>
      </div>

      <div class="data-table-container" style="max-height: 450px;">
        <table class="data-table">
          <thead>
            <tr>
              <th>Session ID</th>
              <th>Vault</th>
              <th>Client</th>
              <th>Task Slug</th>
              <th>Start Time</th>
              <th>Duration</th>
              <th>Deliverables</th>
              <th>Status</th>
              <th>Summary</th>
            </tr>
          </thead>
          <tbody id="invoicing-tbody">
            <tr><td colspan="9" style="text-align:center; padding:20px; color:var(--muted);">Click 'Generate Report' to compute invoicing metrics</td></tr>
          </tbody>
        </table>
      </div>
    </div>
  </section>

  <!-- TAB 4: Derived Rules -->
  <section id="tab-rules" class="tab-content">
    <div class="prompts-container">
      <div class="filter-bar">
        <div class="filter-row">
          <div class="filter-group" style="max-width: 220px;">
            <label for="rules-vault-select">Vault:</label>
            <select id="rules-vault-select"><option value="all">All Vaults</option></select>
          </div>
          <div class="filter-group" style="max-width: 200px;">
            <label for="rules-session-input">Session ID (optional):</label>
            <input type="text" id="rules-session-input" placeholder="Specific session ID">
          </div>
          <button type="button" id="btn-rules-scan" class="btn-primary" style="width:auto; margin-top:0; padding:6px 16px;">Derive Rules from Prompts</button>
          <button type="button" id="btn-rules-save-traps" class="btn-secondary" style="width:auto; margin-top:0; padding:6px 14px;" disabled>Save High Confidence as Traps</button>
        </div>
      </div>

      <div class="rules-grid" id="rules-grid">
        <div style="grid-column: 1 / -1; text-align: center; padding: 40px; color: var(--muted);">
          Click 'Derive Rules from Prompts' to analyze recent prompt history for anti-regression traps and constraints.
        </div>
      </div>
    </div>
  </section>

  <!-- TAB: Wiki -->
  <section id="tab-wiki" class="tab-content">
    <div class="prompts-container">
      <div class="filter-bar">
        <div class="filter-row">
          <div class="filter-group" style="max-width: 280px;">
            <label for="wiki-vault-select">Project:</label>
            <select id="wiki-vault-select"><option value="">Select a project</option></select>
          </div>
          <button type="button" id="btn-wiki-regenerate" class="btn-primary" style="width:auto; margin-top:0; padding:6px 16px;">Regenerate</button>
        </div>
      </div>
      <div class="helper-text" id="wiki-empty" style="margin-bottom:8px;">Select a project to view its wiki. Missing wiki shows an empty state; Regenerate is always available.</div>
      <div class="wiki-layout" id="wiki-layout" style="display:none;">
        <nav id="wiki-topic-nav" aria-label="Wiki topics"></nav>
        <div id="wiki-view" class="wiki-view"></div>
      </div>
    </div>
  </section>

  <!-- TAB: Vaults (project identity manager) -->
  <section id="tab-vaults" class="tab-content">
    <div class="prompts-container">
      <div class="filter-bar">
        <div class="filter-row">
          <button type="button" id="btn-vaults-refresh" class="btn-secondary" style="width:auto; margin-top:0; padding:6px 14px;">Refresh</button>
          <button type="button" id="btn-vault-create" class="btn-primary" data-vault-action="create" style="width:auto; margin-top:0; padding:6px 14px;">Create project</button>
        </div>
      </div>
      <div class="data-table-container">
        <table class="data-table" id="vaults-manager-table">
          <thead>
            <tr>
              <th style="width:25%;">ID</th>
              <th style="width:18%;">Display name</th>
              <th style="width:18%;">Alias target</th>
              <th style="width:75px; text-align:right;">Records</th>
              <th class="vault-actions-col">Actions</th>
            </tr>
          </thead>
          <tbody id="vaults-manager-tbody">
            <tr><td colspan="5" style="text-align:center; padding:30px; color:var(--muted);">Open this tab to load vault projects…</td></tr>
          </tbody>
        </table>
      </div>
      <div class="helper-text" style="margin-top:12px;">Merge redirects source ids to a canonical project. Optional record copy imports history once; new writes always use the canonical folder.</div>
    </div>
  </section>

  <div id="modal-vault-action" class="modal-overlay">
    <div id="modal-vault-card" class="modal-card modal-card-wide">
      <h3 id="modal-vault-title">Vault action</h3>
      <p id="modal-vault-help"></p>
      <p id="modal-vault-error" style="display:none; color:var(--err); font-size:0.82rem;"></p>
      <div id="vault-fields-create" class="vault-modal-fields" style="display:none;">
        <label for="vault-create-id">Project id (filesystem-safe)</label>
        <input type="text" id="vault-create-id" autocomplete="off">
        <label for="vault-create-name">Display name</label>
        <input type="text" id="vault-create-name" autocomplete="off">
      </div>
      <div id="vault-fields-edit" class="vault-modal-fields" style="display:none;">
        <label for="vault-edit-name">Display name</label>
        <input type="text" id="vault-edit-name" autocomplete="off">
      </div>
      <div id="vault-fields-alias" class="vault-modal-fields" style="display:none;">
        <label for="vault-alias-from">Source id</label>
        <input type="text" id="vault-alias-from" readonly>
        <label for="vault-alias-to">Canonical target</label>
        <select id="vault-alias-to"></select>
        <label for="vault-alias-typed">Or type a target id</label>
        <input type="text" id="vault-alias-typed" autocomplete="off" placeholder="Optional">
      </div>
      <div id="vault-fields-unalias" class="vault-modal-fields" style="display:none;">
        <p id="vault-unalias-from" style="font-family:monospace;"></p>
      </div>
      <div id="vault-fields-merge" class="vault-modal-fields" style="display:none;">
        <p style="margin-bottom:12px; font-size:0.9rem;">Target vault (destination): <code id="vault-merge-target-id" style="color:var(--bright); font-weight:600;"></code></p>
        <label>Source vaults</label>
        <div id="vault-merge-sources" style="max-height:180px; overflow:auto; border:1px solid var(--border); border-radius:6px; padding:8px;"></div>
        <label><input type="checkbox" id="vault-merge-copy" checked> Copy records from sources</label>
        <label><input type="checkbox" id="vault-merge-dedup" checked> Smart deduplication</label>
        <label><input type="checkbox" id="vault-merge-delete-sources"> Delete sources after merge</label>
        <label for=\"vault-merge-backup-id\">Fresh backup filename (required to delete sources)</label>
        <input type=\"text\" id=\"vault-merge-backup-id\" autocomplete=\"off\" placeholder=\"Optional unless deleting sources\">
        <label><input type=\"checkbox\" id=\"vault-merge-manifest-reviewed\"> Operator reviewed the comparison manifest</label>
      </div>
      <div id="vault-fields-rename" class="vault-modal-fields" style="display:none;">
        <label for="vault-rename-from">Source id</label>
        <input type="text" id="vault-rename-from" readonly>
        <label for="vault-rename-to">New project id (filesystem-safe)</label>
        <input type="text" id="vault-rename-to" autocomplete="off">
        <div class="helper-text" id="vault-rename-hint">Rename the vault directory and migrate aliases.</div>
      </div>
      <div id="vault-fields-delete" class="vault-modal-fields" style="display:none;">
        <p>Type the exact project id to confirm deletion.</p>
        <p id="vault-delete-id" style="font-family:monospace; color:var(--bright);"></p>
        <label for="vault-delete-confirm">Project id</label>
        <input type="text" id="vault-delete-confirm" autocomplete="off">
      </div>
      <div id="vault-fields-sync" class="vault-modal-fields" style="display:none;">
        <p>Project: <code id="vault-sync-id"></code></p>
        <label>Direction</label>
        <label><input type="radio" name="vault-sync-direction" value="pull"> Pull (down)</label>
        <label><input type="radio" name="vault-sync-direction" value="push"> Push (up)</label>
        <label><input type="radio" name="vault-sync-direction" value="both" checked> Both</label>
        <label><input type="checkbox" id="vault-sync-dryrun"> dryRun</label>
        <label for="vault-sync-prefer">prefer</label>
        <select id="vault-sync-prefer">
          <option value="local" selected>local</option>
          <option value="remote">remote</option>
        </select>
      </div>
      <div class="modal-actions">
        <button type="button" id="btn-vault-modal-cancel" class="btn-secondary">Cancel</button>
        <button type="button" id="btn-vault-modal-submit" class="btn-primary">Submit</button>
      </div>
    </div>
  </div>

  <!-- TAB 5: Backups -->
  <section id="tab-backups" class="tab-content">
    <div class="prompts-container">
      <div class="filter-bar">
        <div class="filter-row">
          <div class="filter-group" style="max-width: 220px;">
            <label for="backup-vault-select">Vault:</label>
            <select id="backup-vault-select"><option value="">All vaults</option></select>
          </div>
          <button type="button" id="btn-create-backup" class="btn-primary" style="width:auto; margin-top:0; padding:6px 16px;">Create Backup</button>
          <button type="button" id="btn-backups-refresh" class="btn-secondary" style="width:auto; margin-top:0; padding:6px 14px;">Refresh</button>
          <div class="filter-group" style="max-width: 160px;">
            <label for="backup-q-input">Filename:</label>
            <input type="text" id="backup-q-input" placeholder="Search filename…">
          </div>
          <div class="filter-group" style="max-width: 130px;">
            <label for="backup-scope-select">Scope:</label>
            <select id="backup-scope-select">
              <option value="all">All</option>
              <option value="full">Full</option>
              <option value="project">Project</option>
            </select>
          </div>
          <div class="filter-group" style="max-width: 120px;">
            <label for="backup-encrypted-select">Encrypted:</label>
            <select id="backup-encrypted-select">
              <option value="">Any</option>
              <option value="true">Yes</option>
              <option value="false">No</option>
            </select>
          </div>
        </div>
        <div class="filter-row">
          <div class="filter-group" style="max-width: 140px;">
            <label for="backup-since-input">Since:</label>
            <input type="date" id="backup-since-input">
          </div>
          <div class="filter-group" style="max-width: 140px;">
            <label for="backup-until-input">Until:</label>
            <input type="date" id="backup-until-input">
          </div>
          <div class="filter-chips" id="backup-kind-chips" style="flex-wrap:wrap;">
            <span style="font-size:0.72rem; color:var(--muted); margin-right:4px;">Kinds:</span>
            <label class="chip" style="cursor:pointer;"><input type="checkbox" class="backup-kind-cb" value="trap" style="margin-right:4px;">trap</label>
            <label class="chip" style="cursor:pointer;"><input type="checkbox" class="backup-kind-cb" value="decision" style="margin-right:4px;">decision</label>
            <label class="chip" style="cursor:pointer;"><input type="checkbox" class="backup-kind-cb" value="spec" style="margin-right:4px;">spec</label>
            <label class="chip" style="cursor:pointer;"><input type="checkbox" class="backup-kind-cb" value="plan" style="margin-right:4px;">plan</label>
            <label class="chip" style="cursor:pointer;"><input type="checkbox" class="backup-kind-cb" value="state" style="margin-right:4px;">state</label>
            <label class="chip" style="cursor:pointer;"><input type="checkbox" class="backup-kind-cb" value="log" style="margin-right:4px;">log</label>
            <label class="chip" style="cursor:pointer;"><input type="checkbox" class="backup-kind-cb" value="scratch" style="margin-right:4px;">scratch</label>
            <label class="chip" style="cursor:pointer;"><input type="checkbox" class="backup-kind-cb" value="review" style="margin-right:4px;">review</label>
            <label class="chip" style="cursor:pointer;"><input type="checkbox" class="backup-kind-cb" value="prompt" style="margin-right:4px;">prompt</label>
            <label class="chip" style="cursor:pointer;"><input type="checkbox" class="backup-kind-cb" value="session" style="margin-right:4px;">session</label>
          </div>
          <button type="button" id="btn-backups-filter" class="btn-primary" style="width:auto; margin-top:0; padding:6px 14px; margin-left:auto;">Apply Filters</button>
        </div>
      </div>

      <div class="helper-text" id="backup-helper" style="margin-bottom:8px;">Create Backup is enabled for all vaults or a single project — full vault snapshots require confirmation.</div>

      <div class="data-table-container">
        <table class="data-table" id="backups-table">
          <thead>
            <tr>
              <th>Filename</th>
              <th style="width:150px;">Created</th>
              <th style="width:80px;">Size</th>
              <th style="width:70px;">Entries</th>
              <th style="width:80px;">Scope</th>
              <th style="width:70px;">Enc</th>
              <th style="width:200px;">Actions</th>
            </tr>
          </thead>
          <tbody id="backups-tbody">
            <tr><td colspan="7" style="text-align:center; padding:30px; color:var(--muted);">Loading backups…</td></tr>
          </tbody>
        </table>
      </div>
      <div id="backups-empty" class="helper-text" style="display:none; text-align:center; padding:20px;">
        No backups match the current filters. Click <strong>Create Backup</strong> to persist a snapshot under <code>$SPEC_MEMO_ROOT/backups/</code>.
      </div>
    </div>
  </section>

  <!-- TAB: Error logs viewer (spec 0058) -->
  <section id="tab-error-logs" class="tab-content">
    <div class="prompts-container">
      <div class="filter-bar">
        <div class="filter-row">
          <div class="filter-group" style="max-width: 160px;">
            <label for="errorlog-level-select">Level:</label>
            <select id="errorlog-level-select">
              <option value="">All</option>
              <option value="ERROR">ERROR</option>
              <option value="WARN">WARN</option>
              <option value="FATAL">FATAL</option>
            </select>
          </div>
          <div class="filter-group" style="max-width: 220px;">
            <label for="errorlog-subsystem-input">Subsystem:</label>
            <input type="text" id="errorlog-subsystem-input" placeholder="e.g. status-server" autocomplete="off">
          </div>
          <button type="button" id="btn-errorlog-refresh" class="btn-primary" style="width:auto; margin-top:0; padding:6px 14px; margin-left:auto;">Refresh</button>
          <button type="button" id="btn-errorlog-delete" class="btn-secondary" disabled style="width:auto; margin-top:0; padding:6px 14px; border-color:var(--err); color:#ffb4b0;">Delete</button>
          <button type="button" id="btn-errorlog-new-issue" class="btn-secondary" disabled style="width:auto; margin-top:0; padding:6px 14px;">New Issue</button>
        </div>
        <div id="errorlog-error" class="helper-text" style="display:none; color: var(--err);"></div>
      </div>

      <div class="data-table-container">
        <table class="data-table" id="errorlog-table">
          <thead>
            <tr>
              <th style="width: 36px;"><input type="checkbox" id="errorlog-select-all" aria-label="Select all error log rows on this page"></th>
              <th style="width: 170px;">Time</th>
              <th style="width: 80px;">Level</th>
              <th style="width: 140px;">Subsystem</th>
              <th>Error</th>
            </tr>
          </thead>
          <tbody id="errorlog-tbody">
            <tr><td colspan="5" style="text-align:center; padding:30px; color:var(--muted);">Open this tab to load error logs…</td></tr>
          </tbody>
        </table>
      </div>
      <div class="pagination-bar">
        <div><span id="errorlog-count-badge">0 entries</span></div>
        <div class="pagination-controls">
          <button type="button" id="btn-errorlog-prev" class="btn-secondary" disabled>&larr; Prev</button>
          <span id="errorlog-page-indicator">Page 1</span>
          <button type="button" id="btn-errorlog-next" class="btn-secondary" disabled>Next &rarr;</button>
        </div>
      </div>
    </div>
  </section>

  <div id="modal-errorlog-delete" class="modal-overlay">
    <div class="modal-card">
      <h3>Delete error log entries</h3>
      <p id="errorlog-delete-copy">Delete the selected error log entries from the vault file? This cannot be undone.</p>
      <p id="errorlog-delete-modal-error" style="display:none; color:var(--err); font-size:0.82rem;"></p>
      <div class="modal-actions">
        <button type="button" id="btn-errorlog-delete-cancel" class="btn-secondary">Cancel</button>
        <button type="button" id="btn-errorlog-delete-confirm" class="btn-primary" style="border-color:var(--err);">Delete</button>
      </div>
    </div>
  </div>
  <div id="modal-errorlog-issue" class="modal-overlay">
    <div class="modal-card modal-card-wide">
      <h3>New Issue draft</h3>
      <p>Copy this text into a GitHub issue. Nothing is sent to GitHub from this page.</p>
      <textarea id="errorlog-issue-text" readonly rows="14" style="width:100%; font-family:ui-monospace,monospace; font-size:0.78rem;"></textarea>
      <p id="errorlog-issue-copy-status" class="helper-text" style="display:none;"></p>
      <div class="modal-actions">
        <button type="button" id="btn-errorlog-issue-copy" class="btn-secondary">Copy</button>
        <button type="button" id="btn-errorlog-issue-close" class="btn-primary">Close</button>
      </div>
    </div>
  </div>

  </div><!-- /#status-main -->
  </div><!-- /.status-body -->

  <!-- Slide-out Side Details Drawer -->
  <div class="drawer-overlay" id="drawer-overlay"></div>
  <div class="drawer" id="prompt-drawer">
    <div class="drawer-header">
      <h3 id="drawer-title">Prompt Details</h3>
      <button type="button" class="drawer-close" id="drawer-close-btn">&times;</button>
    </div>
    <div class="drawer-body">
      <div class="metadata-card" id="drawer-metadata"></div>
      <div class="drawer-actions">
        <button type="button" id="btn-drawer-session" class="btn-secondary">View Full Session Story</button>
        <button type="button" id="btn-drawer-export" class="btn-secondary">Export Markdown Story</button>
        <button type="button" id="btn-drawer-derive" class="btn-primary">Derive Rules</button>
      </div>
      <div>
        <h4 style="font-size:0.8rem; color:var(--muted); text-transform:uppercase; margin-bottom:6px;">Prompt Content</h4>
        <div class="markdown-body" id="drawer-markdown"></div>
      </div>
    </div>
  </div>

  <!-- Memory Details Drawer -->
  <div class="drawer-overlay" id="memory-drawer-overlay"></div>
  <div class="drawer" id="memory-drawer">
    <div class="drawer-header">
      <h3 id="memory-drawer-title">Memory Details</h3>
      <button type="button" class="drawer-close" id="memory-drawer-close-btn">&times;</button>
    </div>
    <div class="drawer-body">
      <div class="metadata-card" id="memory-drawer-metadata"></div>
      <div class="drawer-actions" id="memory-drawer-actions" style="margin: 12px 0; display:flex; gap:8px;">
        <button type="button" id="btn-memory-helpful" class="btn-primary" style="width:auto;">Mark Helpful</button>
        <button type="button" id="btn-memory-stale" class="btn-secondary" style="width:auto;">Flag Stale</button>
      </div>
      <div id="memory-drawer-links" style="margin-bottom:12px;"></div>
      <div>
        <h4 style="font-size:0.8rem; color:var(--muted); text-transform:uppercase; margin-bottom:6px;">Record Body</h4>
        <div class="markdown-body" id="memory-drawer-body"></div>
      </div>
    </div>
  </div>

  <!-- Backup Details Drawer -->
  <div class="drawer-overlay" id="backup-drawer-overlay"></div>
  <div class="drawer" id="backup-drawer">
    <div class="drawer-header">
      <h3 id="backup-drawer-title">Backup Details</h3>
      <button type="button" class="drawer-close" id="backup-drawer-close">&times;</button>
    </div>
    <div class="drawer-body">
      <div class="metadata-card" id="backup-drawer-metadata"></div>
      <div class="drawer-actions">
        <button type="button" id="btn-backup-drawer-restore" class="btn-primary">Restore</button>
        <button type="button" id="btn-backup-drawer-download" class="btn-secondary">Download</button>
        <button type="button" id="btn-backup-drawer-delete" class="btn-secondary" style="border-color:var(--err); color:#ffb4b0;">Delete</button>
      </div>
      <div id="backup-drawer-password-row" style="display:none; margin-bottom:10px;">
        <label for="backup-inspect-password">Inspect password (encrypted archives):</label>
        <input type="password" id="backup-inspect-password" placeholder="Password" autocomplete="current-password" style="width:100%; margin-top:4px;">
        <button type="button" id="btn-backup-inspect-unlock" class="btn-secondary" style="width:auto; margin-top:6px;">Unlock details</button>
      </div>
      <div>
        <h4 style="font-size:0.8rem; color:var(--muted); text-transform:uppercase; margin-bottom:6px;">Records by kind</h4>
        <div id="backup-drawer-kinds" class="helper-text">—</div>
      </div>
      <div style="margin-top:12px;">
        <h4 style="font-size:0.8rem; color:var(--muted); text-transform:uppercase; margin-bottom:6px;">Manifest</h4>
        <pre id="backup-drawer-manifest" style="font-size:0.72rem; background:var(--code-bg); padding:10px; border-radius:6px; overflow:auto; max-height:240px;">—</pre>
      </div>
    </div>
  </div>

  <!-- Error Log Details Drawer -->
  <div class="drawer-overlay" id="errorlog-drawer-overlay"></div>
  <div class="drawer" id="errorlog-drawer">
    <div class="drawer-header">
      <h3 id="errorlog-drawer-title">Error Details</h3>
      <span id="errorlog-detail-title" style="display:none;"></span>
      <button type="button" class="drawer-close" id="errorlog-drawer-close">&times;</button>
    </div>
    <div class="drawer-body">
      <div class="metadata-card" id="errorlog-detail" style="display:none; margin:0 0 16px 0;">
        <div class="meta-item"><span class="meta-label">Timestamp</span><span class="meta-val" id="errorlog-detail-time">-</span></div>
        <div class="meta-item"><span class="meta-label">Level</span><span class="meta-val" id="errorlog-detail-level">-</span></div>
        <div class="meta-item"><span class="meta-label">Subsystem</span><span class="meta-val" id="errorlog-detail-subsystem">-</span></div>
        <div class="meta-item"><span class="meta-label">Endpoint</span><span class="meta-val" id="errorlog-detail-endpoint">-</span></div>
        <div class="meta-item"><span class="meta-label">Project</span><span class="meta-val" id="errorlog-detail-project">-</span></div>
      </div>
      <div class="drawer-actions" style="margin-bottom:16px;">
        <button type="button" id="btn-errorlog-detail-close" class="btn-secondary" style="width:auto;">Close</button>
      </div>
      <div style="margin-bottom:14px;">
        <h4 style="font-size:0.8rem; color:var(--muted); text-transform:uppercase; margin-bottom:6px;">Error</h4>
        <pre id="errorlog-detail-error" style="white-space: pre-wrap; word-break: break-word; font-size: 0.78rem; background: var(--code-bg); border: 1px solid var(--border); border-radius: 6px; padding: 10px; overflow-x: auto; margin:0;"></pre>
      </div>
      <div>
        <h4 style="font-size:0.8rem; color:var(--muted); text-transform:uppercase; margin-bottom:6px;">Stack / Context</h4>
        <pre id="errorlog-detail-stack" style="white-space: pre-wrap; word-break: break-word; font-size: 0.75rem; background: var(--code-bg); border: 1px solid var(--border); border-radius: 6px; padding: 10px; overflow-x: auto; margin:0;"></pre>
      </div>
    </div>
  </div>

  <!-- AI Ops Details Drawer -->
  <div class="drawer-overlay" id="aiops-drawer-overlay"></div>
  <div class="drawer" id="aiops-drawer">
    <div class="drawer-header">
      <h3 id="aiops-drawer-title">AI Operation Details</h3>
      <span id="aiops-detail-title" style="display:none;"></span>
      <button type="button" class="drawer-close" id="aiops-drawer-close">&times;</button>
    </div>
    <div class="drawer-body">
      <div class="metadata-card" id="aiops-detail" style="display:none; margin:0 0 16px 0;">
        <div class="meta-item"><span class="meta-label">Operation</span><span class="meta-val" id="aiops-detail-operation">-</span></div>
        <div class="meta-item"><span class="meta-label">Result</span><span class="meta-val" id="aiops-detail-ok">-</span></div>
        <div class="meta-item"><span class="meta-label">Duration</span><span class="meta-val" id="aiops-detail-duration">-</span></div>
        <div class="meta-item"><span class="meta-label">Timestamp</span><span class="meta-val" id="aiops-detail-time">-</span></div>
        <div class="meta-item"><span class="meta-label">Record</span><span class="meta-val" id="aiops-detail-record">-</span></div>
        <div class="meta-item"><span class="meta-label">Model</span><span class="meta-val" id="aiops-detail-model">-</span></div>
        <div class="meta-item"><span class="meta-label">Project</span><span class="meta-val" id="aiops-detail-project">-</span></div>
      </div>
      <div class="drawer-actions" style="margin-bottom:16px;">
        <button type="button" id="btn-aiops-detail-close" class="btn-secondary" style="width:auto;">Close</button>
      </div>
      <div style="margin-bottom:14px;">
        <details open>
          <summary style="cursor:pointer; color: var(--accent); font-size: 0.8rem; font-weight: 600; text-transform: uppercase; margin-bottom: 6px;">Input</summary>
          <pre id="aiops-detail-input" style="white-space: pre-wrap; word-break: break-word; font-size: 0.75rem; background: var(--code-bg); border: 1px solid var(--border); border-radius: 6px; padding: 10px; overflow-x: auto; margin-top: 6px;"></pre>
        </details>
      </div>
      <div style="margin-bottom:14px;">
        <details open>
          <summary style="cursor:pointer; color: var(--accent); font-size: 0.8rem; font-weight: 600; text-transform: uppercase; margin-bottom: 6px;">Output</summary>
          <pre id="aiops-detail-output" style="white-space: pre-wrap; word-break: break-word; font-size: 0.75rem; background: var(--code-bg); border: 1px solid var(--border); border-radius: 6px; padding: 10px; overflow-x: auto; margin-top: 6px;"></pre>
        </details>
      </div>
      <div>
        <details open>
          <summary style="cursor:pointer; color: var(--accent); font-size: 0.8rem; font-weight: 600; text-transform: uppercase; margin-bottom: 6px;">Metadata</summary>
          <pre id="aiops-detail-meta" style="white-space: pre-wrap; word-break: break-word; font-size: 0.75rem; background: var(--code-bg); border: 1px solid var(--border); border-radius: 6px; padding: 10px; overflow-x: auto; margin-top: 6px;"></pre>
        </details>
      </div>
    </div>
  </div>

  <!-- Export Password Modal -->
  <div id="modal-export" class="modal-overlay">
    <div class="modal-card">
      <h3 id="modal-export-title">Export Vault</h3>
      <p id="modal-export-desc">Download a backup .zip archive containing all structured memories for this project.</p>
      <label for="export-password">Optional encryption password:</label>
      <input type="password" id="export-password" placeholder="Leave empty for unencrypted" autocomplete="new-password">
      <div class="helper-text">If set, records are encrypted with AES-256-GCM before packaging.</div>
      <div class="modal-actions">
        <button type="button" id="btn-export-cancel" class="btn-secondary">Cancel</button>
        <button type="button" id="btn-export-confirm" class="btn-primary">Download Backup</button>
      </div>
    </div>
  </div>

  <!-- Full Backup Confirmation Modal -->
  <div id="modal-full-backup" class="modal-overlay">
    <div class="modal-card">
      <h3>Confirm Full Vault Backup</h3>
      <p id="modal-full-backup-desc" style="font-size: 0.85rem; color: var(--text); line-height: 1.4; margin-bottom: 10px;">
        This will snapshot <strong>all</strong> project vaults under the vault root.
      </p>
      <label for="full-backup-password">Optional encryption password:</label>
      <input type="password" id="full-backup-password" placeholder="Leave empty for unencrypted" autocomplete="new-password">
      <div class="modal-actions">
        <button type="button" id="btn-full-backup-cancel" class="btn-secondary">Cancel</button>
        <button type="button" id="btn-full-backup-confirm" class="btn-primary">Create Full Backup</button>
      </div>
    </div>
  </div>

  <!-- Project Backup Password Modal -->
  <div id="modal-create-backup" class="modal-overlay">
    <div class="modal-card">
      <h3 id="modal-create-backup-title">Create Project Backup</h3>
      <p id="modal-create-backup-desc" style="font-size: 0.85rem; color: var(--text); line-height: 1.4; margin-bottom: 10px;"></p>
      <label for="create-backup-password">Optional encryption password:</label>
      <input type="password" id="create-backup-password" placeholder="Leave empty for unencrypted" autocomplete="new-password">
      <div class="modal-actions">
        <button type="button" id="btn-create-backup-cancel" class="btn-secondary">Cancel</button>
        <button type="button" id="btn-create-backup-confirm" class="btn-primary">Create Backup</button>
      </div>
    </div>
  </div>

  <!-- Delete Backup Modal -->
  <div id="modal-delete-backup" class="modal-overlay">
    <div class="modal-card" style="border-color: var(--err);">
      <h3 style="color: var(--err);">Delete Backup</h3>
      <p style="font-size: 0.85rem; margin-bottom: 10px;">Type the exact filename to confirm deletion. This only removes the archive file — live vault records are not affected.</p>
      <p id="modal-delete-backup-fn" style="font-family:monospace; font-size:0.8rem; color:var(--bright); word-break:break-all; margin-bottom:8px;"></p>
      <label for="delete-backup-confirm-input">Filename:</label>
      <input type="text" id="delete-backup-confirm-input" placeholder="YYYY-MM-DD-HH-mm-ss-backup.zip" autocomplete="off">
      <div class="modal-actions">
        <button type="button" id="btn-delete-backup-cancel" class="btn-secondary">Cancel</button>
        <button type="button" id="btn-delete-backup-confirm" class="btn-primary" style="background:#da3633; border-color:#f85149;" disabled>Delete</button>
      </div>
    </div>
  </div>

  <!-- Import Confirmation Modal -->
  <div id="modal-import" class="modal-overlay">
    <div class="modal-card">
      <h3>Confirm Vault Import</h3>
      <p id="modal-import-summary">Target vault root: local vault.</p>
      <p style="color: #ffb4b0; font-size: 0.8rem;">Import will merge records from the archive into the local vault and overwrite existing records with the same paths. Continue?</p>
      <label for="import-password">Password (if archive is encrypted):</label>
      <input type="password" id="import-password" placeholder="Password (if encrypted)" autocomplete="current-password">
      <div class="modal-actions">
        <button type="button" id="btn-import-cancel" class="btn-secondary">Cancel</button>
        <button type="button" id="btn-import-confirm" class="btn-primary">Confirm & Restore</button>
      </div>
    </div>
  </div>

  <!-- Reset Modal -->
  <div id="modal-reset" class="modal-overlay">
    <div class="modal-card" style="border-color: var(--err);">
      <h3 style="color: var(--err);">Confirm Vault Reset</h3>
      <p style="font-size: 0.85rem; color: var(--text); line-height: 1.4; margin-bottom: 10px;">
        This action will <strong>completely wipe all memory records and SQLite search databases</strong>.
      </p>
      <div style="background: rgba(16, 185, 129, 0.1); border: 1px solid #10b981; border-radius: 6px; padding: 8px 10px; margin-bottom: 12px; font-size: 0.78rem; color: #a7f3d0;">
        <strong>Safety Guarantee:</strong> An automatic pre-wipe backup snapshot (<code>YYYY-MM-DD-HH-mm-ss-backup.zip</code>) will be created in <code>$SPEC_MEMO_ROOT/backups/</code> before wiping.
      </div>
      <label for="reset-password">Archive Encryption Password (optional):</label>
      <input type="password" id="reset-password" placeholder="Leave empty for unencrypted backup" autocomplete="new-password">
      <div class="modal-actions">
        <button type="button" id="btn-reset-cancel" class="btn-secondary">Cancel</button>
        <button type="button" id="btn-reset-confirm" class="btn-primary" style="background: #da3633; border-color: #f85149;">Confirm & Reset</button>
      </div>
    </div>
  </div>

  <!-- Restore Named Backup Modal -->
  <div id="modal-restore-named" class="modal-overlay">
    <div class="modal-card">
      <h3 id="modal-restore-named-title">Restore Backup</h3>
      <p id="modal-restore-named-desc" style="font-size: 0.85rem; color: var(--text); line-height: 1.4; margin-bottom: 10px;">
        Restore this backup archive into the local vault?
      </p>
      <label for="restore-named-password">Decryption Password (if encrypted):</label>
      <input type="password" id="restore-named-password" placeholder="Password (if encrypted)" autocomplete="current-password">
      <div class="modal-actions">
        <button type="button" id="btn-restore-named-cancel" class="btn-secondary">Cancel</button>
        <button type="button" id="btn-restore-named-confirm" class="btn-primary">Restore</button>
      </div>
    </div>
  </div>

  <script>
    const STORAGE_KEY = "spec-memo-status-project";
    const urlParams = new URLSearchParams(window.location.search);
    let vaults = [];
    let selectedProject = "";
    let lastSeq = 0;
    let eventSource = null;
    let pauseScroll = false;
    let reconnectTimer = null;

    // Prompts Explorer State
    let promptOffset = 0;
    let promptLimit = 20;
    let promptTotal = 0;
    let selectedIde = "";
    let selectedSessionId = "";
    let activePromptRecord = null;
    let lastDerivedRules = [];

    function showBanner(message, type = "info", timeoutMs = 6000) {
      const container = document.getElementById("banner-container");
      const banner = document.createElement("div");
      banner.className = "banner " + type;
      banner.innerHTML = '<span>' + escapeHtml(message) + '</span>' +
        '<button type="button" class="close-banner">&times;</button>';
      
      const closeBtn = banner.querySelector(".close-banner");
      let timer = null;
      function remove() {
        if (timer) clearTimeout(timer);
        if (banner.parentNode) banner.parentNode.removeChild(banner);
      }
      closeBtn.addEventListener("click", remove);
      if (timeoutMs > 0) timer = setTimeout(remove, timeoutMs);
      container.appendChild(banner);
    }

    function apiHeaders() {
      return {};
    }

    async function apiFetch(input, init = {}) {
      const headers = Object.assign({}, apiHeaders(), init.headers || {});
      const res = await fetch(input, Object.assign({}, init, {
        credentials: "same-origin",
        headers
      }));
      if (res.status === 401) {
        const probe = res.clone();
        try {
          const body = await probe.json();
          const msg = String(body && body.error ? body.error : "").toLowerCase();
          if (msg.indexOf("decryption failed") !== -1 || msg.indexOf("incorrect password") !== -1) {
            return res;
          }
        } catch {
          // fall through to auth redirect
        }
        const qs = new URLSearchParams(window.location.search);
        qs.delete("token");
        qs.delete("authToken");
        const rest = qs.toString();
        const next = window.location.pathname + (rest ? "?" + rest : "");
        const safeNext =
          next.startsWith("/") && !next.startsWith("//") && next.indexOf("\\\\") === -1
            ? next
            : "/";
        window.location.href = "/login?next=" + encodeURIComponent(safeNext);
        throw new Error("Unauthorized");
      }
      return res;
    }

    function streamUrl() {
      let u = "/api/events/stream?afterSeq=" + lastSeq;
      if (selectedProject) u += "&project=" + encodeURIComponent(selectedProject);
      return u;
    }

    function setStreamBadge(state) {
      const el = document.getElementById("stream-badge");
      el.className = "badge " + state;
      el.textContent = state === "live" ? "Live" : state === "reconnecting" ? "Reconnecting" : "Offline";
    }

    function formatUptime(ms) {
      const s = Math.floor(ms / 1000);
      const m = Math.floor(s / 60);
      const h = Math.floor(m / 60);
      if (h > 0) return h + "h " + (m % 60) + "m";
      if (m > 0) return m + "m " + (s % 60) + "s";
      return s + "s";
    }

    function clientFilterEvent(ev) {
      if (!selectedProject) return true;
      return !ev.projectId || ev.projectId === selectedProject;
    }

    function displayNameForProject(id) {
      const v = vaults.find(x => x.id === id);
      return v ? (v.displayName || v.id) : id;
    }

    function escapeHtml(s) {
      return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
    }

    function renderClients(clients) {
      const listEl = document.getElementById("client-list");
      const countEl = document.getElementById("client-count");
      if (!clients || clients.length === 0) {
        listEl.innerHTML = '<div class="helper-text">No clients connected yet</div>';
        countEl.textContent = "0";
        return;
      }
      const activeList = clients.filter(c => c.active);
      countEl.textContent = String(activeList.length);
      listEl.innerHTML = "";
      for (const c of clients) {
        const card = document.createElement("div");
        card.className = "client-card";
        const typeClass = c.clientType ? "badge-" + c.clientType : "badge-unknown";
        const typeLabel = c.clientType === "proxy" ? "PROXY" : c.clientType === "direct-remote" ? "DIRECT REMOTE" : (c.clientType || "CLIENT").toUpperCase();
        const dotClass = c.active ? "active" : "idle";
        const targetVault = c.projectId ? displayNameForProject(c.projectId) : "All vaults";
        const lastOp = c.lastOperation || "connected";
        card.innerHTML =
          '<div class="client-card-header">' +
            '<div><span class="status-dot ' + dotClass + '"></span><span class="client-name">' + escapeHtml(c.clientName || "MCP Client") + '</span></div>' +
            '<span class="badge ' + typeClass + '" style="font-size:0.62rem; padding:1px 6px;">' + escapeHtml(typeLabel) + '</span>' +
          '</div>' +
          '<div class="client-detail">' +
            '<span>IP: <code>' + escapeHtml(c.ip || "127.0.0.1") + '</code></span>' +
            '<span>Vault: <b>' + escapeHtml(targetVault) + '</b></span>' +
          '</div>' +
          '<div class="client-detail" style="color:var(--bright);">' +
            '<span>Op: <code>' + escapeHtml(lastOp) + '</code></span>' +
            (c.requestCount ? '<span>Reqs: ' + c.requestCount + '</span>' : '') +
            (c.lastSeenAt ? '<span>Seen: <code>' + escapeHtml(c.lastSeenAt.length >= 19 ? c.lastSeenAt.slice(0, 19).replace('T', ' ') : c.lastSeenAt) + '</code></span>' : '') +
          '</div>';
        listEl.appendChild(card);
      }
    }

    function renderLogLine(ev) {
      const line = document.createElement("div");
      const kindClass = ev.kind === "write" ? "write" : ev.type === "http" ? "http" : "";
      line.className = "log-line " + kindClass + (ev.ok ? " ok-line" : " error");
      const time = ev.ts ? (ev.ts.length >= 19 ? ev.ts.slice(0, 19).replace('T', ' ') : ev.ts) : "";
      const kind = ev.kind || ev.type;
      const typeClass = ev.clientType ? "badge-" + ev.clientType : "";
      const clientBadge = ev.clientName
        ? '<span class="badge ' + typeClass + '" style="font-size:0.65rem; padding:1px 6px; margin-right:4px;">' +
          escapeHtml(ev.clientName) +
          (ev.clientIp ? " (" + escapeHtml(ev.clientIp) + ")" : "") +
          '</span>'
        : (ev.clientIp ? '<span class="client-ip" style="margin-right:4px;">[' + escapeHtml(ev.clientIp) + ']</span>' : '');
      const detail = ev.tool
        ? ev.tool
        : (ev.method && ev.path ? ev.method + " " + ev.path : ev.type);
      const proj = ev.projectId && !selectedProject
        ? displayNameForProject(ev.projectId)
        : "";
      const opText = ev.operation && ev.operation !== detail ? " · op: " + escapeHtml(ev.operation) : "";
      line.innerHTML =
        '<span class="time" title="' + escapeHtml(ev.ts || "") + '">' + escapeHtml(time) + '</span>' +
        '<span class="kind-tag">' + kind + '</span>' +
        '<span class="ok-tag">' + (ev.ok ? "ok" : "err") + '</span>' +
        '<div>' +
        '<div class="log-summary" style="display:flex; align-items:center; flex-wrap:wrap; gap:4px;">' + clientBadge + '<span>' + escapeHtml(ev.summary || "") + '</span></div>' +
        '<div class="log-meta">' + escapeHtml(detail) +
        opText +
        (ev.durationMs != null ? " · " + ev.durationMs + "ms" : "") +
        (proj ? " · " + escapeHtml(proj) : "") + '</div></div>';
      return line;
    }

    function appendEvent(ev) {
      if (!clientFilterEvent(ev)) return;
      if (ev.seq > lastSeq) lastSeq = ev.seq;
      const log = document.getElementById("activity-log");
      log.appendChild(renderLogLine(ev));
      if (!pauseScroll) log.scrollTop = log.scrollHeight;
    }

    function hydrateEvents(events) {
      for (const ev of events) {
        if (ev.seq > lastSeq) appendEvent(ev);
      }
    }

    function updateFilterContext() {
      const el = document.getElementById("filter-context");
      const backupHelper = document.getElementById("backup-helper");
      if (!selectedProject) {
        el.textContent = "";
        if (backupHelper) {
          backupHelper.textContent = "All vaults — Create Backup includes every project (confirmation required). Select a vault to snapshot one project only.";
        }
        return;
      }
      const dName = displayNameForProject(selectedProject);
      el.textContent = "Showing: " + dName;
      if (backupHelper) {
        backupHelper.textContent = "Vault filter: " + dName + " — Create Backup on the Backups tab snapshots the selected vault only.";
      }
    }

    function renderVaultList() {
      const ul = document.getElementById("vault-list");
      ul.innerHTML = "";
      for (const v of vaults) {
        const li = document.createElement("li");
        if (v.id === selectedProject) li.classList.add("active");
        li.innerHTML = '<span class="name">' + escapeHtml(v.displayName || v.id) + '</span>' +
          '<span class="id">' + escapeHtml(v.id) + '</span>';
        li.addEventListener("click", () => setProjectFilter(v.id));
        ul.appendChild(li);
      }
    }

    function populateVaultSelectors() {
      const selectors = [
        document.getElementById("vault-filter"),
        document.getElementById("prompt-vault-select"),
        document.getElementById("memory-vault-select"),
        document.getElementById("invoicing-vault-select"),
        document.getElementById("rules-vault-select"),
        document.getElementById("backup-vault-select")
      ];
      for (const sel of selectors) {
        if (!sel) continue;
        const currentVal = sel.value;
        const allLabel = sel.id === "memory-vault-select" ? "All Vaults" : "All vaults";
        const allValue = sel.id === "memory-vault-select" ? "all" : "";
        sel.innerHTML = '<option value="' + allValue + '">' + allLabel + "</option>";
        for (const v of vaults) {
          const opt = document.createElement("option");
          opt.value = v.id;
          opt.textContent = v.displayName || v.id;
          if (v.id === currentVal) opt.selected = true;
          sel.appendChild(opt);
        }
      }
      const wikiSel = document.getElementById("wiki-vault-select");
      if (wikiSel) {
        const currentVal = wikiSel.value;
        wikiSel.innerHTML = '<option value="">Select a project</option>';
        for (const v of vaults) {
          const opt = document.createElement("option");
          opt.value = v.id;
          opt.textContent = v.displayName || v.id;
          if (v.id === currentVal) opt.selected = true;
          wikiSel.appendChild(opt);
        }
      }
    }

    function setProjectFilter(projectId) {
      selectedProject = projectId;
      sessionStorage.setItem(STORAGE_KEY, selectedProject);
      const sel = document.getElementById("vault-filter");
      if (sel) sel.value = selectedProject;
      const pSel = document.getElementById("prompt-vault-select");
      if (pSel) pSel.value = selectedProject;
      renderVaultList();
      updateFilterContext();
      lastSeq = 0;
      document.getElementById("activity-log").innerHTML = "";
      reconnectStream(false);
      const homeActive = document.getElementById("tab-home") && document.getElementById("tab-home").classList.contains("active");
      if (homeActive) loadDashboard();
    }

    function reconnectStream(initial = false) {
      if (eventSource) {
        eventSource.close();
        eventSource = null;
      }
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      setStreamBadge(initial ? "reconnecting" : "reconnecting");
      const es = new EventSource(streamUrl(), { withCredentials: true });
      eventSource = es;

      es.addEventListener("open", () => {
        setStreamBadge("live");
      });

      es.addEventListener("snapshot", (e) => {
        try {
          const data = JSON.parse(e.data);
          hydrateEvents(data);
        } catch {}
      });

      es.addEventListener("activity", (e) => {
        try {
          const ev = JSON.parse(e.data);
          appendEvent(ev);
        } catch {}
      });

      es.onerror = () => {
        setStreamBadge("reconnecting");
        es.close();
        eventSource = null;
        reconnectTimer = setTimeout(() => reconnectStream(false), 2000);
      };
    }

    async function loadVaults() {
      try {
        const res = await apiFetch("/api/vaults", {
          headers: apiHeaders()
        });
        if (!res.ok) return;
        const data = await res.json();
        vaults = Array.isArray(data) ? data : (data.vaults || []);
        populateVaultSelectors();
        renderVaultList();
        updateFilterContext();
      } catch {}
    }

    async function refreshStatus() {
      try {
        const res = await apiFetch("/api/status", {
          headers: apiHeaders()
        });
        if (!res.ok) {
          document.getElementById("server-badge").textContent = "Error";
          document.getElementById("server-badge").className = "badge offline";
          return;
        }
        const st = await res.json();
        document.getElementById("server-badge").textContent = "MCP :" + st.port;
        document.getElementById("server-badge").className = "badge live";
        document.getElementById("stat-status").textContent = st.status;
        document.getElementById("stat-mcp").textContent = st.mcp && st.mcp.available ? "Listening" : "Unavailable";
        document.getElementById("stat-vaults").textContent = String(st.projectsCount != null ? st.projectsCount : vaults.length);
        document.getElementById("stat-uptime").textContent = formatUptime(st.uptimeMs || 0);
        document.getElementById("stat-buffered").textContent = String(st.eventsBuffered || 0);
        document.getElementById("stat-clients").textContent = String(st.activeClientsCount || 0);
        renderClients(st.clients || []);

        if (st.topology) {
          const t = st.topology;
          const topBadge = document.getElementById("topology-badge");
          if (topBadge) {
            topBadge.className = "badge " + (
              t.role === 'final-remote' ? 'badge-indigo' :
              t.role === 'intermediary-proxy' ? 'badge-amber' :
              'badge-emerald'
            );
            if (t.role === 'intermediary-proxy' && t.upstreamRemoteUrl) {
              topBadge.textContent = "INTERMEDIARY PROXY → " + t.upstreamRemoteUrl.replace("https://", "").replace("http://", "");
            } else if (t.role === 'final-remote') {
              topBadge.textContent = "FINAL REMOTE MASTER VAULT";
            } else {
              topBadge.textContent = "LOCAL VAULT (Standalone)";
            }
          }

          const tierLocal = document.getElementById("tier-local");
          const tierProxy = document.getElementById("tier-proxy");
          const tierRemote = document.getElementById("tier-remote");
          const topSummary = document.getElementById("topology-summary");

          if (tierLocal) tierLocal.classList.toggle("active", t.role === 'local-vault');
          if (tierProxy) tierProxy.classList.toggle("active", t.role === 'intermediary-proxy');
          if (tierRemote) tierRemote.classList.toggle("active", t.role === 'final-remote');
          if (topSummary) topSummary.textContent = t.description + (t.syncSummary ? " (" + t.syncSummary + ")" : "");
          const statRole = document.getElementById("stat-role");
          if (statRole) statRole.textContent = t.roleLabel || t.role;
        }
      } catch {
        document.getElementById("server-badge").textContent = "Offline";
        document.getElementById("server-badge").className = "badge offline";
      }
    }

    const TAB_ID_TO_PARAM = {
      "tab-activity": "activity",
      "tab-memory": "memory",
      "tab-prompts": "prompts",
      "tab-invoicing": "invoicing",
      "tab-rules": "rules",
      "tab-backups": "backups",
      "tab-wiki": "wiki",
      "tab-vaults": "vaults",
      "tab-home": "home",
      "tab-error-logs": "error-logs",
      "tab-ai-config": "ai-config",
      "tab-ai-ops": "ai-ops"
    };
    const TAB_PARAM_TO_ID = {
      activity: "tab-activity",
      memory: "tab-memory",
      prompts: "tab-prompts",
      invoicing: "tab-invoicing",
      rules: "tab-rules",
      backups: "tab-backups",
      wiki: "tab-wiki",
      vaults: "tab-vaults",
      home: "tab-home",
      "error-logs": "tab-error-logs",
      "ai-config": "tab-ai-config",
      "ai-ops": "tab-ai-ops"
    };

    function syncTabToUrl(tabId) {
      try {
        const params = new URLSearchParams(window.location.search);
        const tabParam = TAB_ID_TO_PARAM[tabId];
        if (tabParam) {
          params.set("tab", tabParam);
        }
        const qs = params.toString();
        history.replaceState(null, "", window.location.pathname + (qs ? "?" + qs : "") + window.location.hash);
      } catch {}
    }

    function closeAllStatusDrawers() {
      if (typeof closeErrorLogDrawer === "function") {
        closeErrorLogDrawer();
      } else {
        const d = document.getElementById("errorlog-drawer");
        if (d) d.classList.remove("open");
        const o = document.getElementById("errorlog-drawer-overlay");
        if (o) o.classList.remove("open");
        const p = document.getElementById("errorlog-detail");
        if (p) p.style.display = "none";
      }
      if (typeof closeAiOpsDrawer === "function") {
        closeAiOpsDrawer();
      } else {
        const d = document.getElementById("aiops-drawer");
        if (d) d.classList.remove("open");
        const o = document.getElementById("aiops-drawer-overlay");
        if (o) o.classList.remove("open");
        const p = document.getElementById("aiops-detail");
        if (p) p.style.display = "none";
      }
      const memDrawer = document.getElementById("memory-drawer");
      if (memDrawer) memDrawer.classList.remove("open");
      const memOverlay = document.getElementById("memory-drawer-overlay");
      if (memOverlay) memOverlay.classList.remove("open");
      const backupDrawer = document.getElementById("backup-drawer");
      if (backupDrawer) backupDrawer.classList.remove("open");
      const backupOverlay = document.getElementById("backup-drawer-overlay");
      if (backupOverlay) backupOverlay.classList.remove("open");
      const promptDrawer = document.getElementById("prompt-drawer");
      if (promptDrawer) promptDrawer.classList.remove("open");
      const promptOverlay = document.getElementById("drawer-overlay");
      if (promptOverlay) promptOverlay.classList.remove("open");
    }

    function activateTab(tabId) {
      closeAllStatusDrawers();
      document.querySelectorAll(".tab-btn").forEach((b) => {
        b.classList.toggle("active", b.getAttribute("data-tab") === tabId);
      });
      document.querySelectorAll(".tab-content").forEach((c) => {
        c.classList.toggle("active", c.id === tabId);
      });
      syncTabToUrl(tabId);
      if (tabId === "tab-home") {
        loadDashboard();
      } else if (tabId === "tab-memory") {
        loadMemoryRecords();
      } else if (tabId === "tab-ai-ops") {
        loadAiOps(true);
      } else if (tabId === "tab-ai-config") {
        loadAiConfig();
      } else if (tabId === "tab-error-logs") {
        loadErrorLogs(true);
      } else if (tabId === "tab-prompts") {
        loadPrompts();
      } else if (tabId === "tab-invoicing") {
        loadActivityReport();
      } else if (tabId === "tab-backups") {
        loadBackups();
      } else if (tabId === "tab-wiki") {
        loadWiki();
      } else if (tabId === "tab-vaults") {
        loadVaultsManager();
      }
    }

    // Sidebar category expand/collapse (persisted in sessionStorage statusNavOpen).
    function readNavOpen() {
      try {
        const raw = sessionStorage.getItem("statusNavOpen");
        if (raw) return JSON.parse(raw);
      } catch {}
      return {};
    }
    function writeNavOpen(state) {
      try {
        sessionStorage.setItem("statusNavOpen", JSON.stringify(state));
      } catch {}
    }
    function initSidebarNav() {
      const sidebar = document.getElementById("status-sidebar");
      if (!sidebar) return;
      const openState = readNavOpen();
      sidebar.querySelectorAll(".nav-category").forEach((cat) => {
        const name = cat.getAttribute("data-category") || "";
        if (name && openState[name] === false) cat.classList.add("closed");
      });
      sidebar.querySelectorAll(".nav-cat-header").forEach((header) => {
        header.addEventListener("click", () => {
          const cat = header.closest(".nav-category");
          if (!cat) return;
          cat.classList.toggle("closed");
          const name = cat.getAttribute("data-category") || "";
          if (name) {
            const state = readNavOpen();
            state[name] = !cat.classList.contains("closed");
            writeNavOpen(state);
          }
        });
      });
      const collapseBtn = document.getElementById("sidebar-collapse");
      function applyCollapsed(collapsed) {
        sidebar.classList.toggle("collapsed", collapsed);
        try {
          sessionStorage.setItem("statusNavCollapsed", collapsed ? "1" : "0");
        } catch {}
        if (collapseBtn) collapseBtn.innerHTML = collapsed ? "&#9776;" : "&#9776; Collapse";
      }
      let collapsed = false;
      try {
        const stored = sessionStorage.getItem("statusNavCollapsed");
        if (stored === "1") collapsed = true;
        else if (stored === "0") collapsed = false;
        else if (window.matchMedia && window.matchMedia("(max-width: 900px)").matches) collapsed = true;
      } catch {
        if (window.matchMedia && window.matchMedia("(max-width: 900px)").matches) collapsed = true;
      }
      applyCollapsed(collapsed);
      if (collapseBtn) {
        collapseBtn.addEventListener("click", () => {
          applyCollapsed(!sidebar.classList.contains("collapsed"));
        });
      }
    }
    initSidebarNav();

    // Home dashboard cards activate their target tab like the sidebar.
    document.querySelectorAll(".home-card[data-tab]").forEach((card) => {
      card.addEventListener("click", () => {
        const targetId = card.getAttribute("data-tab");
        if (targetId) activateTab(targetId);
      });
    });

    // --- HOME DASHBOARD (spec 0058: counts and health, no live stream) ---
    function setHomeText(id, value) {
      const el = document.getElementById(id);
      if (el) el.textContent = value;
    }

    async function loadDashboard() {
      const errEl = document.getElementById("home-error");
      function showHomeError(message) {
        if (!errEl) return;
        errEl.textContent = message;
        errEl.style.display = "block";
      }
      function hideHomeError() {
        if (!errEl) return;
        errEl.textContent = "";
        errEl.style.display = "none";
      }
      hideHomeError();
      try {
        let u = "/api/dashboard";
        if (selectedProject) u += "?project=" + encodeURIComponent(selectedProject);
        const res = await fetch(u, { credentials: "same-origin" });
        if (!res.ok) {
          showHomeError("Dashboard unavailable (HTTP " + res.status + "). Other pages are unaffected.");
          return;
        }
        const d = await res.json();
        const num = (v) => (typeof v === "number" && isFinite(v) ? String(v) : (v == null ? "—" : String(v)));
        setHomeText("home-mcp", d.mcpAvailable ? "Listening" : "Unavailable");
        setHomeText("home-mcp-sub", d.uptimeMs != null ? ("uptime " + formatUptime(d.uptimeMs)) : "Activity & Status");
        setHomeText("home-events", num(d.eventsBuffered));
        setHomeText("home-events-sub", "active clients: " + num(d.activeClientsCount));
        setHomeText("home-vaults", num(d.projectsCount));
        setHomeText("home-memory", num(d.memoryRecords));
        setHomeText("home-prompts", num(d.promptRecords));
        setHomeText("home-backups", num(d.backupCount));
        setHomeText("home-wiki", num(d.wikiPresent));
        setHomeText("home-errors", num(d.errorLogCount));
        const aiVal = d.aiEnabled ? ("on" + (d.aiOpsCount ? " · " + d.aiOpsCount + " ops" : "")) : "off";
        setHomeText("home-ai", aiVal);
        const aiCard = document.getElementById("home-ai-card");
        if (aiCard) aiCard.setAttribute("data-tab", d.aiEnabled ? "tab-ai-ops" : "tab-ai-config");
        setHomeText("home-ai-sub", d.aiEnabled ? "AI Ops" : "Assistant");
      } catch (e) {
        showHomeError("Dashboard fetch failed. Other pages are unaffected.");
      }
    }

    // --- ERROR LOGS VIEWER (spec 0058 + 0061) ---
    let errorlogOffset = 0;
    const ERRORLOG_PAGE_SIZE = 50;
    let errorlogItems = [];

    function showErrorLogError(message) {
      const errEl = document.getElementById("errorlog-error");
      if (!errEl) return;
      errEl.textContent = message;
      errEl.style.display = "block";
    }

    function hideErrorLogError() {
      const errEl = document.getElementById("errorlog-error");
      if (!errEl) return;
      errEl.textContent = "";
      errEl.style.display = "none";
    }

    function openErrorLogDrawer() {
      const drawer = document.getElementById("errorlog-drawer");
      if (drawer) drawer.classList.add("open");
      const overlay = document.getElementById("errorlog-drawer-overlay");
      if (overlay) overlay.classList.add("open");
      const panel = document.getElementById("errorlog-detail");
      if (panel) panel.style.display = "grid";
    }

    function closeErrorLogDrawer() {
      const drawer = document.getElementById("errorlog-drawer");
      if (drawer) drawer.classList.remove("open");
      const overlay = document.getElementById("errorlog-drawer-overlay");
      if (overlay) overlay.classList.remove("open");
      const panel = document.getElementById("errorlog-detail");
      if (panel) panel.style.display = "none";
    }

    function hideErrorLogDetail() {
      closeErrorLogDrawer();
    }

    function setErrorLogActionEnabled(enabled) {
      const del = document.getElementById("btn-errorlog-delete");
      const issue = document.getElementById("btn-errorlog-new-issue");
      if (del) del.disabled = !enabled;
      if (issue) issue.disabled = !enabled;
    }

    function selectedErrorLogIds() {
      return Array.from(document.querySelectorAll(".errorlog-row-select:checked")).map((el) => el.getAttribute("data-id")).filter(Boolean);
    }

    function syncErrorLogActionButtons() {
      const ids = selectedErrorLogIds();
      setErrorLogActionEnabled(ids.length > 0);
      const selectAll = document.getElementById("errorlog-select-all");
      const boxes = document.querySelectorAll(".errorlog-row-select");
      if (selectAll) {
        selectAll.checked = boxes.length > 0 && ids.length === boxes.length;
      }
    }

    function clearErrorLogSelection() {
      document.querySelectorAll(".errorlog-row-select").forEach((el) => { el.checked = false; });
      const selectAll = document.getElementById("errorlog-select-all");
      if (selectAll) selectAll.checked = false;
      setErrorLogActionEnabled(false);
    }

    function errorlogLoadingRow(tbody, message) {
      tbody.textContent = "";
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.setAttribute("colspan", "5");
      td.setAttribute("style", "text-align:center; padding:30px; color:var(--muted);");
      td.textContent = message;
      tr.appendChild(td);
      tbody.appendChild(tr);
    }

    function renderErrorLogRows(items, total, truncated) {
      const tbody = document.getElementById("errorlog-tbody");
      if (!tbody) return;
      tbody.textContent = "";
      errorlogItems = items || [];
      clearErrorLogSelection();
      const badge = document.getElementById("errorlog-count-badge");
      if (badge) badge.textContent = total + " entr" + (total === 1 ? "y" : "ies") + (truncated ? " (truncated)" : "");
      const page = Math.floor(errorlogOffset / ERRORLOG_PAGE_SIZE) + 1;
      const maxPage = Math.max(1, Math.ceil(total / ERRORLOG_PAGE_SIZE));
      const indicator = document.getElementById("errorlog-page-indicator");
      if (indicator) indicator.textContent = "Page " + page + " of " + maxPage;
      const prevBtn = document.getElementById("btn-errorlog-prev");
      const nextBtn = document.getElementById("btn-errorlog-next");
      if (prevBtn) prevBtn.disabled = errorlogOffset <= 0;
      if (nextBtn) nextBtn.disabled = errorlogOffset + ERRORLOG_PAGE_SIZE >= total;
      if (!items || items.length === 0) {
        errorlogLoadingRow(tbody, "No error logs recorded yet.");
        return;
      }
      for (const item of items) {
        const tr = document.createElement("tr");
        tr.className = "master-row";
        const checkTd = document.createElement("td");
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.className = "errorlog-row-select";
        cb.setAttribute("data-id", item.id);
        cb.addEventListener("click", (ev) => { ev.stopPropagation(); });
        cb.addEventListener("change", () => syncErrorLogActionButtons());
        checkTd.appendChild(cb);
        const time = document.createElement("td");
        time.textContent = formatIsoShort(item.timestamp);
        const level = document.createElement("td");
        level.textContent = item.level || "-";
        level.setAttribute("style", "color:" + (item.level === "WARN" ? "var(--warn)" : "var(--err)") + "; font-weight:600;");
        const sub = document.createElement("td");
        sub.textContent = item.subsystem || "-";
        const err = document.createElement("td");
        err.textContent = item.error ? String(item.error).slice(0, 160) : "-";
        err.setAttribute("title", item.error || "");
        tr.appendChild(checkTd);
        tr.appendChild(time);
        tr.appendChild(level);
        tr.appendChild(sub);
        tr.appendChild(err);
        tr.addEventListener("click", (ev) => {
          if (ev.target && ev.target.closest && ev.target.closest(".errorlog-row-select")) return;
          loadErrorLogDetail(item.id);
        });
        tbody.appendChild(tr);
      }
    }

    async function loadErrorLogs(reset) {
      if (reset) errorlogOffset = 0;
      hideErrorLogError();
      hideErrorLogDetail();
      clearErrorLogSelection();
      const tbody = document.getElementById("errorlog-tbody");
      if (tbody) errorlogLoadingRow(tbody, "Loading error logs…");
      try {
        const params = new URLSearchParams();
        params.set("limit", String(ERRORLOG_PAGE_SIZE));
        params.set("offset", String(errorlogOffset));
        const levelSel = document.getElementById("errorlog-level-select");
        const subInput = document.getElementById("errorlog-subsystem-input");
        if (levelSel && levelSel.value) params.set("level", levelSel.value);
        if (subInput && subInput.value.trim()) params.set("subsystem", subInput.value.trim());
        const res = await fetch("/api/error-logs?" + params.toString(), { credentials: "same-origin" });
        if (!res.ok) {
          let msg = "Error logs unavailable (HTTP " + res.status + ").";
          try {
            const body = await res.json();
            if (body && body.error) msg = String(body.error);
          } catch {}
          showErrorLogError(msg);
          if (tbody) errorlogLoadingRow(tbody, msg);
          return;
        }
        const data = await res.json();
        renderErrorLogRows(data.items || [], data.total || 0, data.truncated === true);
      } catch (e) {
        const msg = "Error logs fetch failed.";
        showErrorLogError(msg);
        if (tbody) errorlogLoadingRow(tbody, msg);
      }
    }

    async function loadErrorLogDetail(id) {
      hideErrorLogError();
      try {
        const res = await fetch("/api/error-logs/" + encodeURIComponent(id), { credentials: "same-origin" });
        if (!res.ok) {
          showErrorLogError("Error detail unavailable (HTTP " + res.status + ").");
          return;
        }
        const data = await res.json();
        const entry = data.entry || data;
        const titleText = "Error " + (entry.id || id);
        const drawerTitle = document.getElementById("errorlog-drawer-title");
        if (drawerTitle) drawerTitle.textContent = titleText;
        const detailTitle = document.getElementById("errorlog-detail-title");
        if (detailTitle) detailTitle.textContent = titleText;
        setHomeText("errorlog-detail-time", entry.timestamp ? formatIsoShort(entry.timestamp) : "-");
        setHomeText("errorlog-detail-level", entry.level || "-");
        setHomeText("errorlog-detail-subsystem", entry.subsystem || "-");
        setHomeText("errorlog-detail-endpoint", entry.endpoint || entry.tool || "-");
        setHomeText("errorlog-detail-project", entry.projectId ? (typeof displayNameForProject === "function" ? displayNameForProject(entry.projectId) : entry.projectId) : "-");
        setHomeText("errorlog-detail-error", entry.error || "-");
        setHomeText("errorlog-detail-stack", entry.stack || (entry.context ? JSON.stringify(entry.context, null, 2) : "-"));
        openErrorLogDrawer();
      } catch (e) {
        showErrorLogError("Error detail fetch failed.");
      }
    }

    function openErrorLogModal(id) {
      const el = document.getElementById(id);
      if (el) el.classList.add("open");
    }
    function closeErrorLogModal(id) {
      const el = document.getElementById(id);
      if (el) el.classList.remove("open");
    }

    function formatErrorLogIssueEntry(listItem, detail, detailFailed) {
      const e = detail || listItem || {};
      const lines = [];
      lines.push("Timestamp: " + (e.timestamp || listItem.timestamp || "-"));
      lines.push("Level: " + (e.level || listItem.level || "-"));
      lines.push("Subsystem: " + (e.subsystem || listItem.subsystem || "-"));
      if (e.endpoint || listItem.endpoint) lines.push("Endpoint: " + (e.endpoint || listItem.endpoint));
      if (e.tool || listItem.tool) lines.push("Tool: " + (e.tool || listItem.tool));
      if (e.projectId || listItem.projectId) lines.push("Project: " + (e.projectId || listItem.projectId));
      lines.push("Error: " + (e.error || listItem.error || "-"));
      if (detailFailed) lines.push("(detail unavailable)");
      else if (e.stack) lines.push("Stack:\\n" + e.stack);
      return lines.join("\\n");
    }

    async function confirmDeleteErrorLogs() {
      const ids = selectedErrorLogIds();
      if (!ids.length) return;
      const copy = document.getElementById("errorlog-delete-copy");
      if (copy) copy.textContent = "Delete " + ids.length + " selected error log " + (ids.length === 1 ? "entry" : "entries") + " from the vault file? This cannot be undone.";
      const modalErr = document.getElementById("errorlog-delete-modal-error");
      if (modalErr) { modalErr.style.display = "none"; modalErr.textContent = ""; }
      openErrorLogModal("modal-errorlog-delete");
    }

    async function submitDeleteErrorLogs() {
      const ids = selectedErrorLogIds();
      if (!ids.length) return;
      const modalErr = document.getElementById("errorlog-delete-modal-error");
      try {
        const res = await fetch("/api/error-logs/delete", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ids: ids })
        });
        let body = null;
        try { body = await res.json(); } catch {}
        if (!res.ok) {
          const msg = (body && body.error) || ("Delete failed (HTTP " + res.status + ").");
          if (modalErr) { modalErr.textContent = msg; modalErr.style.display = "block"; }
          showErrorLogError(msg);
          return;
        }
        closeErrorLogModal("modal-errorlog-delete");
        clearErrorLogSelection();
        await loadErrorLogs(false);
      } catch (e) {
        const msg = "Delete failed.";
        if (modalErr) { modalErr.textContent = msg; modalErr.style.display = "block"; }
        showErrorLogError(msg);
      }
    }

    async function openNewIssueDraft() {
      const ids = selectedErrorLogIds();
      if (!ids.length) return;
      const parts = [];
      for (const id of ids) {
        const listItem = errorlogItems.find((it) => it.id === id) || { id: id };
        let detail = null;
        let detailFailed = false;
        try {
          const res = await fetch("/api/error-logs/" + encodeURIComponent(id), { credentials: "same-origin" });
          if (res.ok) {
            const data = await res.json();
            detail = data.entry || data;
          } else {
            detailFailed = true;
          }
        } catch (e) {
          detailFailed = true;
        }
        parts.push(formatErrorLogIssueEntry(listItem, detail, detailFailed));
      }
      const ta = document.getElementById("errorlog-issue-text");
      if (ta) ta.value = parts.join("\\n\\n----\\n\\n");
      const st = document.getElementById("errorlog-issue-copy-status");
      if (st) { st.style.display = "none"; st.textContent = ""; }
      openErrorLogModal("modal-errorlog-issue");
    }

    // --- AI ASSISTANT CONFIG (spec 0058: provider+model save, key stays in env) ---
    function showAiConfigStatus(message, isError) {
      const el = document.getElementById("ai-config-status");
      if (!el) return;
      el.textContent = message;
      el.style.display = "block";
      el.style.color = isError ? "var(--err)" : "var(--ok)";
    }

    function hideAiConfigStatus() {
      const el = document.getElementById("ai-config-status");
      if (!el) return;
      el.textContent = "";
      el.style.display = "none";
    }

    async function loadAiConfig() {
      hideAiConfigStatus();
      try {
        const res = await fetch("/api/config/ai", { credentials: "same-origin" });
        if (!res.ok) {
          showAiConfigStatus("AI config unavailable (HTTP " + res.status + ").", true);
          return;
        }
        const d = await res.json();
        const providerSel = document.getElementById("ai-provider-select");
        if (providerSel) {
          providerSel.value = d.provider === "cursor-sdk" ? "cursor-sdk" : "noop";
        }
        const modelInput = document.getElementById("ai-model-input");
        if (modelInput && d.model) modelInput.value = d.model;
        const keyEnv = document.getElementById("ai-key-env");
        if (keyEnv) keyEnv.textContent = d.apiKeyEnv || "CURSOR_API_KEY";
        setHomeText("ai-config-enabled", d.enabled ? "on" : "off");
        setHomeText("ai-config-provider", d.provider || "noop");
        setHomeText("ai-config-model", d.model || "composer-2.5");
        setHomeText("ai-config-haskey", d.hasApiKey ? "yes" : "no");
      } catch (e) {
        showAiConfigStatus("AI config fetch failed.", true);
      }
    }

    async function saveAiConfig() {
      hideAiConfigStatus();
      const providerSel = document.getElementById("ai-provider-select");
      const modelInput = document.getElementById("ai-model-input");
      const saveBtn = document.getElementById("btn-ai-config-save");
      const provider = providerSel ? providerSel.value : "noop";
      const model = modelInput ? modelInput.value.trim() : "composer-2.5";
      if (saveBtn) saveBtn.disabled = true;
      try {
        const res = await fetch("/api/config/ai", {
          method: "PUT",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ provider: provider, model: model })
        });
        let body = null;
        try {
          body = await res.json();
        } catch {}
        if (!res.ok) {
          showAiConfigStatus((body && body.error) || ("Save failed (HTTP " + res.status + ")."), true);
          return;
        }
        showAiConfigStatus("Saved.", false);
        await loadAiConfig();
      } catch (e) {
        showAiConfigStatus("Save failed.", true);
      } finally {
        if (saveBtn) saveBtn.disabled = false;
      }
    }

    // Tab Switching
    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const targetId = btn.getAttribute("data-tab");
        if (targetId) activateTab(targetId);
      });
    });

    const btnErrorlogRefresh = document.getElementById("btn-errorlog-refresh");
    if (btnErrorlogRefresh) {
      btnErrorlogRefresh.addEventListener("click", () => loadErrorLogs(true));
    }
    const btnErrorlogDelete = document.getElementById("btn-errorlog-delete");
    if (btnErrorlogDelete) {
      btnErrorlogDelete.addEventListener("click", () => confirmDeleteErrorLogs());
    }
    const btnErrorlogNewIssue = document.getElementById("btn-errorlog-new-issue");
    if (btnErrorlogNewIssue) {
      btnErrorlogNewIssue.addEventListener("click", () => openNewIssueDraft());
    }
    const btnErrorlogDeleteCancel = document.getElementById("btn-errorlog-delete-cancel");
    if (btnErrorlogDeleteCancel) {
      btnErrorlogDeleteCancel.addEventListener("click", () => closeErrorLogModal("modal-errorlog-delete"));
    }
    const btnErrorlogDeleteConfirm = document.getElementById("btn-errorlog-delete-confirm");
    if (btnErrorlogDeleteConfirm) {
      btnErrorlogDeleteConfirm.addEventListener("click", () => submitDeleteErrorLogs());
    }
    const btnErrorlogIssueClose = document.getElementById("btn-errorlog-issue-close");
    if (btnErrorlogIssueClose) {
      btnErrorlogIssueClose.addEventListener("click", () => closeErrorLogModal("modal-errorlog-issue"));
    }
    const btnErrorlogIssueCopy = document.getElementById("btn-errorlog-issue-copy");
    if (btnErrorlogIssueCopy) {
      btnErrorlogIssueCopy.addEventListener("click", async () => {
        const ta = document.getElementById("errorlog-issue-text");
        const st = document.getElementById("errorlog-issue-copy-status");
        const text = ta ? ta.value : "";
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(text);
            if (st) { st.textContent = "Copied."; st.style.display = "block"; }
          } else {
            throw new Error("clipboard unavailable");
          }
        } catch (e) {
          if (st) { st.textContent = "Clipboard denied. Select the text and copy manually."; st.style.display = "block"; }
        }
      });
    }
    const errorlogSelectAll = document.getElementById("errorlog-select-all");
    if (errorlogSelectAll) {
      errorlogSelectAll.addEventListener("change", () => {
        const on = errorlogSelectAll.checked;
        document.querySelectorAll(".errorlog-row-select").forEach((el) => { el.checked = on; });
        syncErrorLogActionButtons();
      });
    }
    const btnErrorlogPrev = document.getElementById("btn-errorlog-prev");
    if (btnErrorlogPrev) {
      btnErrorlogPrev.addEventListener("click", () => {
        errorlogOffset = Math.max(0, errorlogOffset - ERRORLOG_PAGE_SIZE);
        loadErrorLogs(false);
      });
    }
    const btnErrorlogNext = document.getElementById("btn-errorlog-next");
    if (btnErrorlogNext) {
      btnErrorlogNext.addEventListener("click", () => {
        errorlogOffset += ERRORLOG_PAGE_SIZE;
        loadErrorLogs(false);
      });
    }
    const btnErrorlogDetailClose = document.getElementById("btn-errorlog-detail-close");
    if (btnErrorlogDetailClose) {
      btnErrorlogDetailClose.addEventListener("click", () => closeErrorLogDrawer());
    }
    const btnErrorlogClose = document.getElementById("errorlog-drawer-close");
    if (btnErrorlogClose) {
      btnErrorlogClose.addEventListener("click", () => closeErrorLogDrawer());
    }
    const overlayErrorlog = document.getElementById("errorlog-drawer-overlay");
    if (overlayErrorlog) {
      overlayErrorlog.addEventListener("click", () => closeErrorLogDrawer());
    }
    const btnAiConfigSave = document.getElementById("btn-ai-config-save");
    if (btnAiConfigSave) {
      btnAiConfigSave.addEventListener("click", () => saveAiConfig());
    }
    const btnHomeRefresh = document.getElementById("btn-home-refresh");
    if (btnHomeRefresh) {
      btnHomeRefresh.addEventListener("click", () => loadDashboard());
    }

    // --- AI OPS TAB LOGIC (spec 0057: durable analysis journal) ---
    let aiopsOffset = 0;
    let aiopsTotal = 0;
    const AIOPS_PAGE_SIZE = 50;

    function showAiOpsError(message) {
      const errEl = document.getElementById("aiops-error");
      errEl.textContent = message;
      errEl.style.display = "block";
    }

    function hideAiOpsError() {
      const errEl = document.getElementById("aiops-error");
      errEl.textContent = "";
      errEl.style.display = "none";
    }

    function openAiOpsDrawer() {
      const drawer = document.getElementById("aiops-drawer");
      if (drawer) drawer.classList.add("open");
      const overlay = document.getElementById("aiops-drawer-overlay");
      if (overlay) overlay.classList.add("open");
      const detail = document.getElementById("aiops-detail");
      if (detail) detail.style.display = "grid";
    }

    function closeAiOpsDrawer() {
      const drawer = document.getElementById("aiops-drawer");
      if (drawer) drawer.classList.remove("open");
      const overlay = document.getElementById("aiops-drawer-overlay");
      if (overlay) overlay.classList.remove("open");
      const detail = document.getElementById("aiops-detail");
      if (detail) detail.style.display = "none";
    }

    function hideAiOpsDetail() {
      closeAiOpsDrawer();
    }

    function aiopsLoadingRow(tbody, message) {
      tbody.textContent = "";
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.setAttribute("colspan", "6");
      td.setAttribute("style", "text-align:center; padding:30px; color:var(--muted);");
      td.textContent = message;
      tr.appendChild(td);
      tbody.appendChild(tr);
    }

    function renderAiOpsRows(items, total) {
      const tbody = document.getElementById("aiops-tbody");
      tbody.textContent = "";
      aiopsTotal = total;
      document.getElementById("aiops-count-badge").textContent = total + " entr" + (total === 1 ? "y" : "ies");
      const page = Math.floor(aiopsOffset / AIOPS_PAGE_SIZE) + 1;
      const maxPage = Math.max(1, Math.ceil(total / AIOPS_PAGE_SIZE));
      document.getElementById("aiops-page-indicator").textContent = "Page " + page + " of " + maxPage;
      document.getElementById("btn-aiops-prev").disabled = aiopsOffset <= 0;
      document.getElementById("btn-aiops-next").disabled = aiopsOffset + AIOPS_PAGE_SIZE >= total;
      if (!items || items.length === 0) {
        aiopsLoadingRow(tbody, "No AI operations recorded yet.");
        return;
      }
      for (const item of items) {
        const tr = document.createElement("tr");
        tr.className = "master-row";
        const time = document.createElement("td");
        time.textContent = formatIsoShort(item.timestamp);
        const op = document.createElement("td");
        op.textContent = item.operation || "-";
        const ok = document.createElement("td");
        ok.textContent = item.ok ? "ok" : "fail";
        ok.setAttribute("style", "color:" + (item.ok ? "var(--ok)" : "var(--err)") + "; font-weight:600;");
        const dur = document.createElement("td");
        dur.textContent = (item.durationMs != null ? Math.round(item.durationMs) + "ms" : "-");
        const rec = document.createElement("td");
        const recCode = document.createElement("code");
        recCode.textContent = item.recordId || "-";
        rec.appendChild(recCode);
        const err = document.createElement("td");
        err.textContent = item.error ? String(item.error).slice(0, 120) : "-";
        err.setAttribute("title", item.error || "");
        tr.appendChild(time);
        tr.appendChild(op);
        tr.appendChild(ok);
        tr.appendChild(dur);
        tr.appendChild(rec);
        tr.appendChild(err);
        tr.addEventListener("click", () => loadAiOpsDetail(item.id));
        tbody.appendChild(tr);
      }
    }

    async function loadAiOps(reset) {
      if (reset) aiopsOffset = 0;
      const tbody = document.getElementById("aiops-tbody");
      hideAiOpsError();
      hideAiOpsDetail();
      aiopsLoadingRow(tbody, "Loading AI operations…");
      try {
        const params = new URLSearchParams();
        params.set("limit", String(AIOPS_PAGE_SIZE));
        params.set("offset", String(aiopsOffset));
        const op = document.getElementById("aiops-operation-select").value;
        if (op) params.set("operation", op);
        const ok = document.getElementById("aiops-ok-select").value;
        if (ok) params.set("ok", ok);
        if (typeof selectedProject !== "undefined" && selectedProject) {
          params.set("projectId", selectedProject);
        }
        // Plain fetch (not apiFetch): 401/500 must render inline on this tab
        // without redirecting or breaking the other tabs (AC22).
        const res = await fetch("/api/ai-ops?" + params.toString(), { credentials: "same-origin" });
        if (!res.ok) {
          throw new Error("AI ops request failed (" + res.status + ")");
        }
        const data = await res.json();
        renderAiOpsRows(data.items || [], data.total || 0);
      } catch (err) {
        aiopsLoadingRow(tbody, "No AI operations available.");
        showAiOpsError("Failed to load AI operations: " + (err && err.message ? err.message : String(err)));
      }
    }

    async function loadAiOpsDetail(id) {
      hideAiOpsError();
      try {
        const res = await fetch("/api/ai-ops/" + encodeURIComponent(id), { credentials: "same-origin" });
        if (res.status === 404) {
          showAiOpsError("AI operation not found.");
          return;
        }
        if (!res.ok) {
          throw new Error("AI ops detail request failed (" + res.status + ")");
        }
        const data = await res.json();
        const entry = data.entry || {};
        const titleText = "AI operation " + (entry.id || id);
        const drawerTitle = document.getElementById("aiops-drawer-title");
        if (drawerTitle) drawerTitle.textContent = titleText;
        const detailTitle = document.getElementById("aiops-detail-title");
        if (detailTitle) detailTitle.textContent = titleText;
        document.getElementById("aiops-detail-operation").textContent = entry.operation || "-";
        document.getElementById("aiops-detail-ok").textContent = entry.ok ? "ok" : "fail";
        document.getElementById("aiops-detail-duration").textContent =
          (entry.durationMs != null ? Math.round(entry.durationMs) + "ms" : "-");
        document.getElementById("aiops-detail-time").textContent = formatIsoShort(entry.timestamp);
        document.getElementById("aiops-detail-record").textContent = entry.recordId || "-";
        const projEl = document.getElementById("aiops-detail-project");
        if (projEl) {
          projEl.textContent = entry.projectId ? (typeof displayNameForProject === "function" ? displayNameForProject(entry.projectId) : entry.projectId) : "-";
        }
        const modelBits = [];
        if (entry.provider) modelBits.push(entry.provider);
        if (entry.model) modelBits.push(entry.model);
        if (entry.projectId) modelBits.push("project " + entry.projectId);
        document.getElementById("aiops-detail-model").textContent = modelBits.length > 0 ? modelBits.join(" · ") : "-";
        // textContent assignment: journal JSON is never parsed as HTML (AC20).
        document.getElementById("aiops-detail-input").textContent =
          JSON.stringify(entry.input !== undefined ? entry.input : null, null, 2);
        document.getElementById("aiops-detail-output").textContent =
          JSON.stringify(
            entry.error ? { error: entry.error, output: entry.output !== undefined ? entry.output : null } : (entry.output !== undefined ? entry.output : null),
            null,
            2
          );
        document.getElementById("aiops-detail-meta").textContent =
          JSON.stringify(entry.metadata !== undefined ? entry.metadata : null, null, 2);
        openAiOpsDrawer();
      } catch (err) {
        showAiOpsError("Failed to load AI operation detail: " + (err && err.message ? err.message : String(err)));
      }
    }

    async function testAiConnectivity() {
      const btn = document.getElementById("btn-aiops-test");
      btn.disabled = true;
      btn.textContent = "Testing…";
      try {
        const res = await fetch("/api/ai-ops/test", { method: "POST", credentials: "same-origin" });
        if (!res.ok) {
          throw new Error("AI test request failed (" + res.status + ")");
        }
        await loadAiOps(true);
      } catch (err) {
        showAiOpsError("AI connectivity test failed: " + (err && err.message ? err.message : String(err)));
      } finally {
        btn.disabled = false;
        btn.textContent = "Test AI";
      }
    }

    document.getElementById("btn-aiops-test").addEventListener("click", testAiConnectivity);
    document.getElementById("btn-aiops-refresh").addEventListener("click", () => loadAiOps(true));
    document.getElementById("aiops-operation-select").addEventListener("change", () => loadAiOps(true));
    document.getElementById("aiops-ok-select").addEventListener("change", () => loadAiOps(true));
    document.getElementById("btn-aiops-prev").addEventListener("click", () => {
      aiopsOffset = Math.max(0, aiopsOffset - AIOPS_PAGE_SIZE);
      loadAiOps(false);
    });
    document.getElementById("btn-aiops-next").addEventListener("click", () => {
      aiopsOffset = aiopsOffset + AIOPS_PAGE_SIZE;
      loadAiOps(false);
    });
    document.getElementById("btn-aiops-detail-close").addEventListener("click", closeAiOpsDrawer);
    const btnAiopsClose = document.getElementById("aiops-drawer-close");
    if (btnAiopsClose) btnAiopsClose.addEventListener("click", closeAiOpsDrawer);
    const overlayAiops = document.getElementById("aiops-drawer-overlay");
    if (overlayAiops) overlayAiops.addEventListener("click", closeAiOpsDrawer);

    // --- MEMORY TAB LOGIC ---
    let memoryRecordsCache = [];
    let memoryDrawerRecord = null;

    async function submitMemoryFeedbackAction(feedback) {
      if (!memoryDrawerRecord) return;
      try {
        const res = await fetch("/api/records/feedback", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: memoryDrawerRecord.id, feedback, projectId: memoryDrawerRecord.projectId })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Feedback failed");
        memoryDrawerRecord.helpfulCount = data.helpfulCount;
        memoryDrawerRecord.staleCount = data.staleCount;
        openMemoryDrawer(memoryDrawerRecord);
        await loadMemoryRecords();
      } catch (err) {
        alert(err.message || "Failed to submit feedback");
      }
    }

    function formatIsoShort(iso) {
      if (!iso) return "-";
      const s = String(iso);
      return s.length >= 19 ? s.slice(0, 19).replace("T", " ") : s;
    }

    async function loadMemoryRecords() {
      const tbody = document.getElementById("memory-tbody");
      tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; padding:30px; color:var(--muted);">Loading memory…</td></tr>';
      try {
        const params = new URLSearchParams();
        const vault = document.getElementById("memory-vault-select").value;
        if (vault && vault !== "all") params.set("project", vault);
        const kind = document.getElementById("memory-kind-select").value;
        if (kind) params.set("kind", kind);
        const sort = document.getElementById("memory-sort-select").value || "hits";
        params.set("sort", sort);
        params.set("limit", "200");
        const query = (document.getElementById("memory-query-input").value || "").trim();
        const explainOn = document.getElementById("memory-explain-toggle").checked;
        let records = [];
        if (query) {
          if (explainOn) params.set("explain", "true");
          params.set("q", query);
          params.set("sort", "relevance");
          const asOf = document.getElementById("memory-asof-input").value;
          if (asOf) params.set("asOf", asOf);
          if (!document.getElementById("memory-hide-expired").checked) params.set("includeExpired", "true");
          const res = await apiFetch("/api/records/search?" + params.toString(), { headers: apiHeaders() });
          const data = await res.json();
          records = data.hits || [];
        } else {
          const asOf = document.getElementById("memory-asof-input").value;
          if (asOf) params.set("asOf", asOf);
          if (!document.getElementById("memory-hide-expired").checked) params.set("hideExpired", "false");
          const res = await apiFetch("/api/records?" + params.toString(), { headers: apiHeaders() });
          const data = await res.json();
          records = data.records || [];
        }
        memoryRecordsCache = records;
        document.getElementById("memory-count-badge").textContent = records.length + " record(s)";

        if (records.length === 0) {
          tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; padding:30px; color:var(--muted);">No memory records match the current filters.</td></tr>';
          return;
        }

        tbody.innerHTML = "";
        for (const r of records) {
          const tr = document.createElement("tr");
          tr.className = "master-row";
          tr.dataset.id = r.id;
          let explainHtml = "";
          if (r.explain) {
            const e = r.explain;
            const factors = [
              { cls: "score-fts", value: e.ftsBm25 },
              { cls: "score-path", value: e.pathPatternBoost },
              { cls: "score-sev", value: e.severityMultiplier },
              { cls: "score-occ", value: e.occurrencesBoost },
              { cls: "score-hits", value: e.hitsBoost },
              { cls: "score-fb", value: e.feedbackMultiplier }
            ];
            const logSum = factors.reduce((s, f) => s + Math.log(Math.max(f.value, 0.01)), 0);
            const pct = (v) => Math.max(1, Math.round((Math.log(Math.max(v, 0.01)) / logSum) * 100));
            explainHtml =
              '<div class="score-bar" title="log-weighted factor contributions">' +
              factors.map((f) => '<span class="' + f.cls + '" style="width:' + pct(f.value) + '%"></span>').join("") +
              '</div>' +
              '<div class="explain-detail">score ' + escapeHtml(String(e.finalScore)) +
              ' · FTS ' + escapeHtml(String(e.ftsBm25)) +
              ' · path ×' + escapeHtml(String(e.pathPatternBoost)) +
              ' · sev ×' + escapeHtml(String(e.severityMultiplier)) +
              ' · occ ×' + escapeHtml(String(e.occurrencesBoost)) +
              ' · hits ×' + escapeHtml(String(e.hitsBoost)) +
              ' · fb ×' + escapeHtml(String(e.feedbackMultiplier)) +
              '</div>';
          }
          tr.innerHTML =
            "<td><code>" + escapeHtml(r.kind) + "</code>" + (r.expired ? ' <span class="chip chip-expired" title="Expired">Expired</span>' : "") + "</td>" +
            "<td>" + escapeHtml(r.title || r.id) + explainHtml + "</td>" +
            "<td>" + escapeHtml(String(r.hits != null ? r.hits : 0)) + "</td>" +
            "<td>" + escapeHtml(String(r.occurrences != null ? r.occurrences : 0)) + "</td>" +
            "<td>" + escapeHtml(formatIsoShort(r.lastHit)) + "</td>" +
            "<td>" + escapeHtml(formatIsoShort(r.updated)) + "</td>";
          tr.addEventListener("click", () => openMemoryDrawer(r));
          tbody.appendChild(tr);
        }
      } catch (err) {
        tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; padding:30px; color:var(--err);">Failed to load memory records.</td></tr>';
      }
    }

    async function openMemoryDrawer(record) {
      memoryDrawerRecord = record;
      try {
        const linkRes = await fetch("/api/records/links?id=" + encodeURIComponent(record.id) + "&project=" + encodeURIComponent(record.projectId || ""));
        if (linkRes.ok) {
          const linkData = await linkRes.json();
          record.links = linkData.outgoing || record.links || [];
          record.incomingLinks = linkData.incoming || [];
        }
      } catch {
        // fail-open
      }
      document.getElementById("memory-drawer-title").textContent = record.title || record.id || "Memory";
      const meta = document.getElementById("memory-drawer-metadata");
      meta.innerHTML =
        '<div class="meta-item"><span class="meta-label">Title</span><span class="meta-val">' + escapeHtml(record.title || record.id) + "</span></div>" +
        '<div class="meta-item"><span class="meta-label">Kind</span><span class="meta-val">' + escapeHtml(record.kind) + "</span></div>" +
        '<div class="meta-item"><span class="meta-label">Status</span><span class="meta-val">' + escapeHtml(record.status || "-") + "</span></div>" +
        '<div class="meta-item"><span class="meta-label">Hits</span><span class="meta-val">' + escapeHtml(String(record.hits != null ? record.hits : 0)) + "</span></div>" +
        '<div class="meta-item"><span class="meta-label">Helpful</span><span class="meta-val">' + escapeHtml(String(record.helpfulCount != null ? record.helpfulCount : 0)) + "</span></div>" +
        '<div class="meta-item"><span class="meta-label">Stale flags</span><span class="meta-val">' + escapeHtml(String(record.staleCount != null ? record.staleCount : 0)) + "</span></div>" +
        (record.flaggedStale ? '<div class="meta-item"><span class="meta-label">Salience</span><span class="meta-val" style="color:var(--warn);">Possibly stale</span></div>' : "") +
        (record.expired ? '<div class="meta-item"><span class="meta-label">Expiration</span><span class="meta-val"><span class="chip chip-expired">Expired</span></span></div>' : "") +
        '<div class="meta-item"><span class="meta-label">Occurrences</span><span class="meta-val">' + escapeHtml(String(record.occurrences != null ? record.occurrences : 0)) + "</span></div>" +
        '<div class="meta-item"><span class="meta-label">Last hit</span><span class="meta-val">' + escapeHtml(record.lastHit || "-") + "</span></div>" +
        '<div class="meta-item"><span class="meta-label">Updated</span><span class="meta-val">' + escapeHtml(record.updated || "-") + "</span></div>" +
        '<div class="meta-item"><span class="meta-label">Project</span><span class="meta-val">' + escapeHtml(displayNameForProject(record.projectId)) + "</span></div>";
      const linksEl = document.getElementById("memory-drawer-links");
      const outgoing = Array.isArray(record.links) ? record.links : [];
      const incoming = Array.isArray(record.incomingLinks) ? record.incomingLinks : [];
      let linksHtml = "";
      if (outgoing.length > 0 || incoming.length > 0) {
        linksHtml += '<h4 style="font-size:0.8rem; color:var(--muted); text-transform:uppercase; margin-bottom:6px;">Typed Links</h4><ul style="margin:0; padding-left:18px;">';
        for (const l of outgoing) {
          linksHtml += "<li><code>" + escapeHtml(l.type) + "</code> → " + escapeHtml(l.target) + " (outgoing)</li>";
        }
        for (const l of incoming) {
          linksHtml += "<li>" + escapeHtml(l.sourceId) + " → <code>" + escapeHtml(l.type) + "</code> (incoming)</li>";
        }
        linksHtml += "</ul>";
      }
      linksEl.innerHTML = linksHtml;
      const bodyEl = document.getElementById("memory-drawer-body");
      let bodyText = record.snippet || "(no body snippet)";
      if (record.explain) {
        const e = record.explain;
        bodyText += "\\n\\nScore breakdown:\\n" +
          "  FTS BM25: " + e.ftsBm25 + "\\n" +
          "  Path affinity: ×" + e.pathPatternBoost + "\\n" +
          "  Severity: ×" + e.severityMultiplier + "\\n" +
          "  Recurrence: ×" + e.occurrencesBoost + "\\n" +
          "  Hit frequency: ×" + e.hitsBoost + "\\n" +
          "  Feedback: ×" + e.feedbackMultiplier + "\\n" +
          "  Final: " + e.finalScore;
      }
      bodyEl.textContent = bodyText;
      document.getElementById("memory-drawer-overlay").classList.add("open");
      document.getElementById("memory-drawer").classList.add("open");
    }

    function closeMemoryDrawer() {
      document.getElementById("memory-drawer-overlay").classList.remove("open");
      document.getElementById("memory-drawer").classList.remove("open");
    }

    document.getElementById("memory-drawer-close-btn").addEventListener("click", closeMemoryDrawer);
    document.getElementById("memory-drawer-overlay").addEventListener("click", closeMemoryDrawer);
    document.getElementById("btn-memory-helpful").addEventListener("click", () => submitMemoryFeedbackAction("helpful"));
    document.getElementById("btn-memory-stale").addEventListener("click", () => submitMemoryFeedbackAction("stale"));
    document.getElementById("btn-memory-refresh").addEventListener("click", () => loadMemoryRecords());
    document.getElementById("memory-kind-select").addEventListener("change", () => loadMemoryRecords());
    document.getElementById("memory-sort-select").addEventListener("change", () => loadMemoryRecords());
    document.getElementById("memory-vault-select").addEventListener("change", () => loadMemoryRecords());
    document.getElementById("memory-query-input").addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") loadMemoryRecords();
    });
    document.getElementById("memory-explain-toggle").addEventListener("change", () => loadMemoryRecords());
    document.getElementById("memory-hide-expired").addEventListener("change", () => loadMemoryRecords());
    document.getElementById("memory-asof-input").addEventListener("change", () => loadMemoryRecords());

    // --- PROMPTS TAB LOGIC ---
    async function loadHandoffs() {
      const panel = document.getElementById("handoffs-panel");
      const list = document.getElementById("handoffs-list");
      if (!panel || !list) return;
      const vault = document.getElementById("prompt-vault-select").value;
      if (!vault || vault === "all") {
        panel.style.display = "none";
        return;
      }
      try {
        const res = await apiFetch("/api/handoffs?project=" + encodeURIComponent(vault), { headers: apiHeaders() });
        const data = await res.json();
        const items = data.items || [];
        panel.style.display = "block";
        if (items.length === 0) {
          list.innerHTML = '<span style="color:var(--muted);">No pending handoffs.</span>';
          return;
        }
        list.innerHTML = items.map(function(h) {
          const shared = h.shared ? ' <span class="chip">shared</span>' : '';
          return '<div style="border:1px solid var(--border); border-radius:6px; padding:8px; margin-bottom:6px;">'
            + '<div><strong>' + escapeHtml(h.owner) + '</strong> @ ' + escapeHtml(h.branch) + shared + '</div>'
            + '<div style="color:var(--muted); margin:4px 0;">' + escapeHtml((h.nextSteps || []).join(' · ')) + '</div>'
            + '<button type="button" class="btn-secondary handoff-dismiss" data-id="' + escapeHtml(h.id) + '" style="width:auto; margin:0; padding:2px 8px; font-size:0.75rem;">Dismiss</button>'
            + '</div>';
        }).join('');
        list.querySelectorAll(".handoff-dismiss").forEach(function(btn) {
          btn.addEventListener("click", async function() {
            const id = btn.getAttribute("data-id");
            await apiFetch("/api/handoffs/" + encodeURIComponent(id) + "?project=" + encodeURIComponent(vault), {
              method: "DELETE",
              headers: apiHeaders()
            });
            loadHandoffs();
          });
        });
      } catch (err) {
        panel.style.display = "block";
        list.innerHTML = '<span style="color:var(--err);">Failed to load handoffs.</span>';
      }
    }

    async function loadPrompts() {
      const tbody = document.getElementById("prompts-tbody");
      tbody.innerHTML = '<tr><td colspan="9" style="text-align:center; padding:30px; color:var(--muted);">Loading prompts…</td></tr>';
      
      const vault = document.getElementById("prompt-vault-select").value;
      const query = document.getElementById("prompt-query-input").value.trim();
      const model = document.getElementById("prompt-model-input").value.trim();
      const agent = document.getElementById("prompt-agent-input").value.trim();
      const client = document.getElementById("prompt-client-input").value.trim();
      const since = document.getElementById("prompt-since-input").value;
      const until = document.getElementById("prompt-until-input").value;

      const params = new URLSearchParams();
      if (vault && vault !== "all") params.set("project", vault);
      else params.set("crossProject", "true");
      if (query) params.set("query", query);
      if (selectedIde) params.set("ide", selectedIde);
      if (selectedSessionId) params.set("sessionId", selectedSessionId);
      if (model) params.set("model", model);
      if (agent) params.set("agent", agent);
      if (client) params.set("client", client);
      if (since) params.set("since", since);
      if (until) params.set("until", until);
      params.set("limit", String(promptLimit));
      params.set("offset", String(promptOffset));

      try {
        const res = await apiFetch("/api/prompts?" + params.toString(), { headers: apiHeaders() });
        const data = await res.json();
        promptTotal = data.total || 0;
        document.getElementById("prompt-count-badge").textContent = promptTotal + " prompt(s) found";

        const curPage = Math.floor(promptOffset / promptLimit) + 1;
        const totalPages = Math.max(1, Math.ceil(promptTotal / promptLimit));
        document.getElementById("prompt-page-indicator").textContent = "Page " + curPage + " of " + totalPages;
        document.getElementById("btn-prompt-prev").disabled = promptOffset === 0;
        document.getElementById("btn-prompt-next").disabled = !data.hasMore;

        const items = data.items || [];
        if (items.length === 0) {
          tbody.innerHTML = '<tr><td colspan="9" style="text-align:center; padding:30px; color:var(--muted);">No prompts match the current filters.</td></tr>';
          return;
        }

        tbody.innerHTML = "";
        for (const p of items) {
          const fm = p.frontmatter;
          const time = fm.created ? fm.created.slice(0, 19).replace('T', ' ') : '-';
          const ide = (fm.ide || 'generic').toUpperCase();
          const model = fm.model || '-';
          const sess = fm.sessionId ? fm.sessionId.slice(0, 16) : '-';
          const turn = fm.turn != null ? String(fm.turn) : '-';
          const snippet = p.body.replace(/\\n+/g, ' ').slice(0, 75);

          const tr = document.createElement("tr");
          tr.className = "master-row";
          tr.dataset.id = fm.id;

          tr.innerHTML =
            '<td><button type="button" class="expand-btn" data-id="' + escapeHtml(fm.id) + '">+</button></td>' +
            '<td><span style="font-family:monospace; font-size:0.75rem;">' + escapeHtml(time) + '</span></td>' +
            '<td><span class="badge" style="font-size:0.65rem;">' + escapeHtml(displayNameForProject(fm.project)) + '</span></td>' +
            '<td><span class="badge badge-cli" style="font-size:0.65rem;">' + escapeHtml(ide) + '</span></td>' +
            '<td><span style="color:var(--bright); font-size:0.75rem;">' + escapeHtml(model) + '</span></td>' +
            '<td><span style="font-family:monospace; font-size:0.72rem; color:var(--accent);">' + escapeHtml(sess) + '</span></td>' +
            '<td><span style="font-size:0.75rem;">' + escapeHtml(turn) + '</span></td>' +
            '<td><span style="color:var(--bright);">' + escapeHtml(snippet) + (p.body.length > 75 ? '…' : '') + '</span></td>' +
            '<td><button type="button" class="btn-secondary btn-inspect" style="padding:2px 8px; font-size:0.7rem; width:auto; margin:0;">Inspect</button></td>';

          const previewTr = document.createElement("tr");
          previewTr.className = "preview-row";
          previewTr.id = "prev-" + fm.id;
          previewTr.innerHTML = '<td colspan="9"><div class="preview-box">' + escapeHtml(p.body) + '</div></td>';

          tr.querySelector(".expand-btn").addEventListener("click", (e) => {
            e.stopPropagation();
            const isOpen = previewTr.classList.toggle("open");
            e.target.textContent = isOpen ? "-" : "+";
          });

          tr.addEventListener("click", () => {
            openDrawer(p);
          });

          tbody.appendChild(tr);
          tbody.appendChild(previewTr);
        }
      } catch (err) {
        tbody.innerHTML = '<tr><td colspan="9" style="text-align:center; padding:30px; color:var(--err);">Failed to load prompts: ' + escapeHtml(err.message || String(err)) + '</td></tr>';
      }
      loadHandoffs();
    }

    async function openDrawer(record) {
      activePromptRecord = record;
      const fm = record.frontmatter || {};
      document.getElementById("drawer-title").textContent = fm.id || "Prompt";
      document.getElementById("drawer-markdown").innerHTML = '<p style="color:var(--muted)">Loading full record…</p>';
      document.getElementById("drawer-overlay").classList.add("open");
      document.getElementById("prompt-drawer").classList.add("open");

      let full = record;
      let renderedHtml = null;
      let secretsRedacted = false;
      try {
        const params = new URLSearchParams();
        if (fm.project) params.set("project", fm.project);
        const res = await apiFetch("/api/prompts/" + encodeURIComponent(fm.id) + "?" + params.toString(), { headers: apiHeaders() });
        if (res.ok) {
          const data = await res.json();
          if (data.record) full = data.record;
          renderedHtml = data.renderedHtml || null;
          secretsRedacted = Boolean(data.secretsRedacted);
        }
      } catch (_) { /* keep list snippet */ }

      activePromptRecord = full;
      const ffm = full.frontmatter || fm;
      const tags = (ffm.tags || []).join(", ") || "-";
      const linked = (ffm.linkedPaths || []).join(", ") || "-";

      const metaContainer = document.getElementById("drawer-metadata");
      metaContainer.innerHTML =
        '<div class="meta-item"><span class="meta-label">Project</span><span class="meta-val">' + escapeHtml(displayNameForProject(ffm.project)) + '</span></div>' +
        '<div class="meta-item"><span class="meta-label">Session ID</span><span class="meta-val">' + escapeHtml(ffm.sessionId || '-') + '</span></div>' +
        '<div class="meta-item"><span class="meta-label">Turn #</span><span class="meta-val">' + escapeHtml(ffm.turn != null ? String(ffm.turn) : '-') + '</span></div>' +
        '<div class="meta-item"><span class="meta-label">Created</span><span class="meta-val">' + escapeHtml(ffm.created || '-') + '</span></div>' +
        '<div class="meta-item"><span class="meta-label">IDE / Model</span><span class="meta-val">' + escapeHtml((ffm.ide || 'generic').toUpperCase() + ' / ' + (ffm.model || 'default')) + '</span></div>' +
        '<div class="meta-item"><span class="meta-label">Client / Billable</span><span class="meta-val">' + escapeHtml((ffm.client || 'internal') + (ffm.billable !== false ? ' (Billable)' : ' (Non-billable)')) + '</span></div>' +
        '<div class="meta-item"><span class="meta-label">Task Slug</span><span class="meta-val">' + escapeHtml(ffm.taskSlug || '-') + '</span></div>' +
        '<div class="meta-item"><span class="meta-label">Branch / SHA</span><span class="meta-val">' + escapeHtml((ffm.branch || '-') + ' @ ' + (ffm.gitSha ? ffm.gitSha.slice(0, 7) : '-')) + '</span></div>' +
        '<div class="meta-item"><span class="meta-label">Tags</span><span class="meta-val">' + escapeHtml(tags) + '</span></div>' +
        '<div class="meta-item"><span class="meta-label">Linked Paths</span><span class="meta-val">' + escapeHtml(linked) + '</span></div>';

      const body = full.body || record.body || "";
      if (!secretsRedacted) secretsRedacted = body.includes("[REDACTED");
      const badge = secretsRedacted ? '<div class="secret-badge" id="drawer-secret-badge">Secrets redacted</div>' : '';
      const markdownContainer = document.getElementById("drawer-markdown");
      markdownContainer.innerHTML = badge + (renderedHtml || ('<pre>' + escapeHtml(body) + '</pre>'));

      document.getElementById("btn-drawer-session").disabled = !ffm.sessionId;
      document.getElementById("btn-drawer-export").disabled = !ffm.sessionId;
    }

    function closeDrawer() {
      document.getElementById("drawer-overlay").classList.remove("open");
      document.getElementById("prompt-drawer").classList.remove("open");
      activePromptRecord = null;
    }

    document.getElementById("drawer-close-btn").addEventListener("click", closeDrawer);
    document.getElementById("drawer-overlay").addEventListener("click", closeDrawer);

    document.getElementById("btn-drawer-session").addEventListener("click", () => {
      if (!activePromptRecord || !activePromptRecord.frontmatter.sessionId) return;
      document.getElementById("prompt-query-input").value = "";
      document.getElementById("prompt-vault-select").value = activePromptRecord.frontmatter.project;
      selectedSessionId = String(activePromptRecord.frontmatter.sessionId);
      promptOffset = 0;
      closeDrawer();
      loadPrompts();
    });

    document.getElementById("btn-drawer-export").addEventListener("click", () => {
      if (!activePromptRecord || !activePromptRecord.frontmatter.sessionId) return;
      const sessId = activePromptRecord.frontmatter.sessionId;
      const exportParams = new URLSearchParams();
      if (activePromptRecord.frontmatter.project) {
        exportParams.set("project", activePromptRecord.frontmatter.project);
      }
      const exportUrl =
        "/api/prompts/sessions/" + encodeURIComponent(sessId) + "/export" +
        (exportParams.toString() ? "?" + exportParams.toString() : "");
      window.open(exportUrl, "_blank");
    });

    document.getElementById("btn-drawer-derive").addEventListener("click", async () => {
      if (!activePromptRecord) return;
      const btn = document.getElementById("btn-drawer-derive");
      btn.disabled = true;
      btn.textContent = "Deriving…";
      try {
        const res = await apiFetch("/api/prompts/derive-rules", {
          method: "POST",
          headers: { ...apiHeaders(), "Content-Type": "application/json" },
          body: JSON.stringify({
            projectId: activePromptRecord.frontmatter.project,
            sessionId: activePromptRecord.frontmatter.sessionId
          })
        });
        const data = await res.json();
        if (data.ok && data.result) {
          showBanner("Derived " + data.result.rules.length + " candidate rules from prompt session", "success");
          // Switch to rules tab and render
          document.querySelector('.tab-btn[data-tab="tab-rules"]').click();
          renderDerivedRules(data.result.rules);
        }
      } catch (err) {
        showBanner("Derive failed: " + (err.message || String(err)), "error");
      } finally {
        btn.disabled = false;
        btn.textContent = "Derive Rules";
      }
    });

    document.querySelectorAll(".chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        document.querySelectorAll(".chip").forEach((c) => c.classList.remove("active"));
        chip.classList.add("active");
        selectedIde = chip.getAttribute("data-ide") || "";
        promptOffset = 0;
        loadPrompts();
      });
    });

    document.getElementById("btn-prompts-refresh").addEventListener("click", () => {
      promptOffset = 0;
      loadPrompts();
    });

    const btnHandoffsRefresh = document.getElementById("btn-handoffs-refresh");
    if (btnHandoffsRefresh) {
      btnHandoffsRefresh.addEventListener("click", () => loadHandoffs());
    }

    document.getElementById("btn-prompts-clear").addEventListener("click", () => {
      document.getElementById("prompt-query-input").value = "";
      document.getElementById("prompt-model-input").value = "";
      document.getElementById("prompt-agent-input").value = "";
      document.getElementById("prompt-client-input").value = "";
      document.getElementById("prompt-since-input").value = "";
      document.getElementById("prompt-until-input").value = "";
      document.querySelectorAll(".chip").forEach((c) => c.classList.remove("active"));
      document.querySelector('.chip[data-ide=""]').classList.add("active");
      selectedIde = "";
      selectedSessionId = "";
      promptOffset = 0;
      loadPrompts();
    });

    document.getElementById("prompt-limit-select").addEventListener("change", (e) => {
      promptLimit = Number(e.target.value);
      promptOffset = 0;
      loadPrompts();
    });

    document.getElementById("btn-prompt-prev").addEventListener("click", () => {
      promptOffset = Math.max(0, promptOffset - promptLimit);
      loadPrompts();
    });

    document.getElementById("btn-prompt-next").addEventListener("click", () => {
      promptOffset += promptLimit;
      loadPrompts();
    });

    // --- ACTIVITY & INVOICING TAB LOGIC ---
    async function loadActivityReport() {
      const tbody = document.getElementById("invoicing-tbody");
      tbody.innerHTML = '<tr><td colspan="9" style="text-align:center; padding:20px; color:var(--muted);">Calculating activity report…</td></tr>';

      const vault = document.getElementById("invoicing-vault-select").value;
      const client = document.getElementById("invoicing-client-input").value.trim();
      const since = document.getElementById("invoicing-since-input").value;
      const until = document.getElementById("invoicing-until-input").value;

      const params = new URLSearchParams();
      if (vault && vault !== "all") params.set("project", vault);
      else params.set("crossProject", "true");
      if (client) params.set("client", client);
      if (since) params.set("since", since);
      if (until) params.set("until", until);

      try {
        const res = await apiFetch("/api/activity?" + params.toString(), { headers: apiHeaders() });
        const data = await res.json();
        
        document.getElementById("inv-total-hours").textContent = (data.totalBillableHours || 0) + " hrs";
        document.getElementById("inv-total-sessions").textContent = String(data.totalSessions || 0);
        document.getElementById("inv-total-prompts").textContent = String(data.totalPrompts || 0);
        document.getElementById("inv-total-duration").textContent = (data.totalDurationMinutes || 0) + " min";

        const sessions = data.sessions || [];
        if (sessions.length === 0) {
          tbody.innerHTML = '<tr><td colspan="9" style="text-align:center; padding:20px; color:var(--muted);">No sessions recorded in this date range.</td></tr>';
          return;
        }

        tbody.innerHTML = "";
        for (const s of sessions) {
          const tr = document.createElement("tr");
          const delivs = s.deliverables || [];
          const delivHtml = delivs.length > 0
            ? delivs.map(d => '<span class="badge" style="font-size:0.65rem;">' + escapeHtml(d.type.toUpperCase()) + (d.url ? ' <a href="' + escapeHtml(d.url) + '" target="_blank" style="color:var(--accent);">Link</a>' : '') + '</span>').join(' ')
            : '-';

          tr.innerHTML =
            '<td><code style="color:var(--accent);">' + escapeHtml(s.sessionId) + '</code></td>' +
            '<td>' + escapeHtml(displayNameForProject(s.projectId)) + '</td>' +
            '<td>' + escapeHtml(s.client || 'internal') + '</td>' +
            '<td><b>' + escapeHtml(s.taskSlug || '-') + '</b></td>' +
            '<td>' + escapeHtml(s.startTime.slice(0, 16).replace('T', ' ')) + '</td>' +
            '<td>' + escapeHtml(s.durationMinutes + ' min') + '</td>' +
            '<td>' + delivHtml + '</td>' +
            '<td><span class="badge ' + (s.billable ? 'badge-cli' : '') + '" style="font-size:0.65rem;">' + (s.billable ? 'Billable' : 'Internal') + '</span></td>' +
            '<td style="color:var(--muted); font-size:0.75rem;">' + escapeHtml(s.summary || '-') + '</td>';
          tbody.appendChild(tr);
        }
      } catch (err) {
        tbody.innerHTML = '<tr><td colspan="9" style="text-align:center; padding:20px; color:var(--err);">Failed to generate report: ' + escapeHtml(err.message || String(err)) + '</td></tr>';
      }
    }

    document.getElementById("btn-invoicing-run").addEventListener("click", loadActivityReport);

    // --- DERIVED RULES TAB LOGIC ---
    function renderDerivedRules(rules) {
      lastDerivedRules = rules || [];
      const grid = document.getElementById("rules-grid");
      const saveBtn = document.getElementById("btn-rules-save-traps");
      saveBtn.disabled = lastDerivedRules.length === 0;

      if (lastDerivedRules.length === 0) {
        grid.innerHTML = '<div style="grid-column: 1 / -1; text-align: center; padding: 40px; color: var(--muted);">No candidate rules identified in prompt history.</div>';
        return;
      }

      grid.innerHTML = "";
      for (const r of lastDerivedRules) {
        const card = document.createElement("div");
        card.className = "rule-card";
        const confBadge = r.confidence >= 0.85 ? "badge-cli" : "badge-unknown";
        card.innerHTML =
          '<div class="rule-header">' +
            '<span class="rule-title">' + escapeHtml(r.ruleTitle) + '</span>' +
            '<span class="badge ' + confBadge + '" style="font-size:0.68rem;">' + Math.round(r.confidence * 100) + '% match</span>' +
          '</div>' +
          '<div style="font-size:0.72rem; color:var(--muted);">Category: <span class="badge" style="font-size:0.65rem;">' + escapeHtml(r.category) + '</span> · ' + (r.sourcePromptIds ? r.sourcePromptIds.length : 1) + ' signal(s)</div>' +
          '<div class="rule-pattern">' + escapeHtml(r.pattern) + '</div>' +
          '<div style="font-size:0.72rem; color:var(--muted); margin-top:auto;">Sources: ' + (r.sourcePromptIds ? r.sourcePromptIds.map(id => '<code>' + escapeHtml(id) + '</code>').join(', ') : '-') + '</div>';
        grid.appendChild(card);
      }
    }

    document.getElementById("btn-rules-scan").addEventListener("click", async () => {
      const btn = document.getElementById("btn-rules-scan");
      btn.disabled = true;
      btn.textContent = "Scanning prompts…";
      const vault = document.getElementById("rules-vault-select").value;
      const sess = document.getElementById("rules-session-input").value.trim();
      if (!vault || vault === "all") {
        showBanner("Select a specific vault/project before deriving rules.", "error");
        btn.disabled = false;
        btn.textContent = "Derive Rules from Prompts";
        return;
      }

      try {
        const res = await apiFetch("/api/prompts/derive-rules", {
          method: "POST",
          headers: { ...apiHeaders(), "Content-Type": "application/json" },
          body: JSON.stringify({
            projectId: vault,
            sessionId: sess || undefined
          })
        });
        const data = await res.json();
        if (!res.ok) {
          showBanner(data.error || "Scan failed", "error");
          return;
        }
        if (data.ok && data.result) {
          showBanner("Scan complete: " + data.result.rules.length + " candidate rules found across " + data.result.scannedPromptsCount + " prompts.", "success");
          renderDerivedRules(data.result.rules);
        }
      } catch (err) {
        showBanner("Scan failed: " + (err.message || String(err)), "error");
      } finally {
        btn.disabled = false;
        btn.textContent = "Derive Rules from Prompts";
      }
    });

    document.getElementById("btn-rules-save-traps").addEventListener("click", async () => {
      const btn = document.getElementById("btn-rules-save-traps");
      btn.disabled = true;
      btn.textContent = "Saving to vault…";
      const vault = document.getElementById("rules-vault-select").value;
      if (!vault || vault === "all") {
        showBanner("Select a specific vault/project before saving traps.", "error");
        btn.disabled = false;
        btn.textContent = "Save High Confidence as Traps";
        return;
      }

      try {
        const res = await apiFetch("/api/prompts/derive-rules", {
          method: "POST",
          headers: { ...apiHeaders(), "Content-Type": "application/json" },
          body: JSON.stringify({
            projectId: vault,
            saveTraps: true
          })
        });
        const data = await res.json();
        if (!res.ok) {
          showBanner(data.error || "Save failed", "error");
          return;
        }
        if (data.ok && data.result) {
          const count = data.result.savedTraps ? data.result.savedTraps.length : 0;
          showBanner("Successfully saved " + count + " derived rule(s) as active traps in vault!", "success");
        }
      } catch (err) {
        showBanner("Save failed: " + (err.message || String(err)), "error");
      } finally {
        btn.disabled = false;
        btn.textContent = "Save High Confidence as Traps";
      }
    });

    // --- BACKUPS TAB ---
    let backupInventory = [];
    let activeBackupFilename = null;
    let pendingDeleteFilename = null;

    function formatBytes(n) {
      if (n == null || n < 0) return "—";
      if (n < 1024) return n + " B";
      if (n < 1024 * 1024) return Math.round(n / 1024) + " KB";
      return (n / (1024 * 1024)).toFixed(1) + " MB";
    }

    function localDateStartIso(ymd) {
      const parts = ymd.split("-").map(Number);
      return new Date(parts[0], parts[1] - 1, parts[2], 0, 0, 0, 0).toISOString();
    }
    function localDateEndIso(ymd) {
      const parts = ymd.split("-").map(Number);
      return new Date(parts[0], parts[1] - 1, parts[2], 23, 59, 59, 999).toISOString();
    }

    function backupFilterParams() {
      const params = new URLSearchParams();
      const q = document.getElementById("backup-q-input").value.trim();
      if (q) params.set("q", q);
      const scope = document.getElementById("backup-scope-select").value;
      if (scope && scope !== "all") params.set("scope", scope);
      const vaultSel = document.getElementById("backup-vault-select");
      if (vaultSel && vaultSel.value) params.set("projectId", vaultSel.value);
      const enc = document.getElementById("backup-encrypted-select").value;
      if (enc) params.set("encrypted", enc);
      const since = document.getElementById("backup-since-input").value;
      if (since) params.set("since", localDateStartIso(since));
      const until = document.getElementById("backup-until-input").value;
      if (until) params.set("until", localDateEndIso(until));
      document.querySelectorAll(".backup-kind-cb:checked").forEach((cb) => {
        params.append("kind", cb.value);
      });
      return params;
    }

    async function loadBackups() {
      const tbody = document.getElementById("backups-tbody");
      const emptyEl = document.getElementById("backups-empty");
      if (!tbody) return;
      tbody.innerHTML = '<tr><td colspan="7" style="text-align:center; padding:30px; color:var(--muted);">Loading backups…</td></tr>';
      if (emptyEl) emptyEl.style.display = "none";
      try {
        const params = backupFilterParams();
        const qs = params.toString();
        const res = await apiFetch("/api/vaults/backups" + (qs ? "?" + qs : ""), { headers: apiHeaders() });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          tbody.innerHTML = '<tr><td colspan="7" style="text-align:center; padding:20px; color:var(--err);">' + escapeHtml(err.error || "Failed to load backups") + '</td></tr>';
          return;
        }
        const data = await res.json();
        backupInventory = data.backups || [];
        if (backupInventory.length === 0) {
          tbody.innerHTML = "";
          if (emptyEl) emptyEl.style.display = "block";
          return;
        }
        if (emptyEl) emptyEl.style.display = "none";
        tbody.innerHTML = "";
        for (const b of backupInventory) {
          const tr = document.createElement("tr");
          tr.className = "backup-row";
          tr.setAttribute("data-fn", b.filename);
          const dateStr = b.createdAt ? (b.createdAt.length >= 19 ? b.createdAt.slice(0, 19).replace("T", " ") : b.createdAt) : "—";
          const entries = b.recordCount != null ? String(b.recordCount) : "—";
          const scope = b.scope || "—";
          const enc = b.encrypted ? "yes" : "no";
          tr.innerHTML =
            '<td style="font-family:monospace; font-size:0.78rem; word-break:break-all;">' + escapeHtml(b.filename) + '</td>' +
            '<td>' + escapeHtml(dateStr) + '</td>' +
            '<td>' + escapeHtml(formatBytes(b.size)) + '</td>' +
            '<td>' + escapeHtml(entries) + '</td>' +
            '<td>' + escapeHtml(scope) + '</td>' +
            '<td>' + escapeHtml(enc) + '</td>' +
            '<td class="backup-actions">' +
              '<button type="button" class="btn-secondary btn-backup-restore" data-fn="' + escapeHtml(b.filename) + '" style="width:auto; margin:0 4px 0 0; padding:2px 8px; font-size:0.7rem;">Restore</button>' +
              '<button type="button" class="btn-secondary btn-backup-delete" data-fn="' + escapeHtml(b.filename) + '" style="width:auto; margin:0 4px 0 0; padding:2px 8px; font-size:0.7rem;">Delete</button>' +
              '<button type="button" class="btn-secondary btn-backup-download" data-fn="' + escapeHtml(b.filename) + '" style="width:auto; margin:0; padding:2px 8px; font-size:0.7rem;">Download</button>' +
            '</td>';
          tr.addEventListener("click", (e) => {
            if (e.target.closest(".backup-actions")) return;
            openBackupDrawer(b.filename);
          });
          tbody.appendChild(tr);
        }
        tbody.querySelectorAll(".btn-backup-restore").forEach((btn) => {
          btn.addEventListener("click", (e) => {
            e.stopPropagation();
            openRestoreModal(btn.getAttribute("data-fn"));
          });
        });
        tbody.querySelectorAll(".btn-backup-delete").forEach((btn) => {
          btn.addEventListener("click", (e) => {
            e.stopPropagation();
            openDeleteBackupModal(btn.getAttribute("data-fn"));
          });
        });
        tbody.querySelectorAll(".btn-backup-download").forEach((btn) => {
          btn.addEventListener("click", (e) => {
            e.stopPropagation();
            downloadBackupFile(btn.getAttribute("data-fn"));
          });
        });
      } catch (err) {
        tbody.innerHTML = '<tr><td colspan="7" style="text-align:center; padding:20px; color:var(--err);">Error loading backups</td></tr>';
      }
    }

    function closeBackupDrawer() {
      document.getElementById("backup-drawer").classList.remove("open");
      document.getElementById("backup-drawer-overlay").classList.remove("open");
      activeBackupFilename = null;
    }

    async function openBackupDrawer(filename, password) {
      if (!filename) return;
      activeBackupFilename = filename;
      const titleEl = document.getElementById("backup-drawer-title");
      const metaEl = document.getElementById("backup-drawer-metadata");
      const kindsEl = document.getElementById("backup-drawer-kinds");
      const manifestEl = document.getElementById("backup-drawer-manifest");
      const pwRow = document.getElementById("backup-drawer-password-row");
      titleEl.textContent = filename;
      metaEl.innerHTML = '<div class="helper-text">Loading…</div>';
      kindsEl.textContent = "—";
      manifestEl.textContent = "—";
      document.getElementById("backup-drawer").classList.add("open");
      document.getElementById("backup-drawer-overlay").classList.add("open");
      try {
        const res = await apiFetch("/api/vaults/backups/" + encodeURIComponent(filename) + "/inspect", {
          method: "POST",
          headers: Object.assign({}, apiHeaders(), { "Content-Type": "application/json" }),
          body: JSON.stringify(password ? { password: password } : {})
        });
        const data = await res.json();
        if (!res.ok) {
          showBanner(data.error || "Inspect failed", "error");
          if (res.status === 401 && pwRow) pwRow.style.display = "block";
          return;
        }
        if (data.encrypted && data.inspectable === false) {
          if (pwRow) pwRow.style.display = "block";
          metaEl.innerHTML =
            '<div><strong>Encrypted:</strong> yes</div>' +
            '<div><strong>Size:</strong> ' + escapeHtml(formatBytes(data.size)) + '</div>' +
            '<div class="helper-text" style="margin-top:6px;">Enter password to view record counts and manifest.</div>';
          return;
        }
        if (pwRow) pwRow.style.display = "none";
        metaEl.innerHTML =
          '<div><strong>Created:</strong> ' + escapeHtml(data.createdAt || "—") + '</div>' +
          '<div><strong>Size:</strong> ' + escapeHtml(formatBytes(data.size)) + '</div>' +
          '<div><strong>Entries:</strong> ' + escapeHtml(data.recordCount != null ? String(data.recordCount) : "—") + '</div>' +
          '<div><strong>Scope:</strong> ' + escapeHtml(data.scope || "—") + '</div>' +
          '<div><strong>Encrypted:</strong> ' + (data.encrypted ? "yes" : "no") + '</div>' +
          '<div><strong>Projects:</strong> ' + escapeHtml((data.projectIds || []).join(", ") || "—") + '</div>';
        const byKind = data.recordsByKind || {};
        const kindLines = Object.keys(byKind).sort().map((k) => k + ": " + byKind[k]).join(", ");
        kindsEl.textContent = kindLines || "—";
        manifestEl.textContent = JSON.stringify(data.manifest || { projects: data.projectIds, recordCount: data.recordCount }, null, 2);
      } catch (err) {
        showBanner("Inspect failed: " + (err.message || String(err)), "error");
      }
    }

    function downloadBackupFile(filename) {
      if (!filename) return;
      window.location.href = "/api/vaults/backups/" + encodeURIComponent(filename);
    }

    function openRestoreModal(filename) {
      if (!filename) return;
      selectedRestoreBackup = filename;
      const modal = document.getElementById("modal-restore-named");
      document.getElementById("modal-restore-named-title").textContent = "Restore " + filename;
      document.getElementById("modal-restore-named-desc").textContent =
        "Restore backup archive " + filename + " into the local vault? Records with matching paths will be overwritten.";
      document.getElementById("restore-named-password").value = "";
      modal.classList.add("open");
      document.getElementById("restore-named-password").focus();
    }

    function openDeleteBackupModal(filename) {
      pendingDeleteFilename = filename;
      document.getElementById("modal-delete-backup-fn").textContent = filename;
      const input = document.getElementById("delete-backup-confirm-input");
      input.value = "";
      document.getElementById("btn-delete-backup-confirm").disabled = true;
      document.getElementById("modal-delete-backup").classList.add("open");
      input.focus();
    }

    async function persistBackup(payload, btn) {
      const origText = btn ? btn.textContent : "";
      if (btn) {
        btn.disabled = true;
        btn.textContent = "Creating…";
      }
      try {
        const res = await apiFetch("/api/vaults/backups", {
          method: "POST",
          headers: { ...apiHeaders(), "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          showBanner(data.error || "Backup failed", "error");
          return;
        }
        showBanner("Backup created: " + data.filename + " (" + data.recordCount + " records)", "success");
        await loadBackups();
      } catch (err) {
        showBanner("Backup failed: " + (err.message || String(err)), "error");
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = origText;
        }
      }
    }

    document.getElementById("btn-create-backup").addEventListener("click", () => {
      const vaultSel = document.getElementById("backup-vault-select");
      const projectId = vaultSel ? vaultSel.value : "";
      if (!projectId) {
        document.getElementById("modal-full-backup-desc").innerHTML =
          "This will snapshot <strong>all " + vaults.length + " project vault(s)</strong> under the vault root into <code>$SPEC_MEMO_ROOT/backups/</code>.";
        document.getElementById("full-backup-password").value = "";
        document.getElementById("modal-full-backup").classList.add("open");
        return;
      }
      const dName = displayNameForProject(projectId);
      document.getElementById("modal-create-backup-title").textContent = "Create Backup — " + dName;
      document.getElementById("modal-create-backup-desc").textContent = "Persist a complete snapshot for project " + projectId + ".";
      document.getElementById("create-backup-password").value = "";
      document.getElementById("modal-create-backup").classList.add("open");
    });

    document.getElementById("btn-full-backup-cancel").addEventListener("click", () => {
      document.getElementById("modal-full-backup").classList.remove("open");
    });
    document.getElementById("btn-full-backup-confirm").addEventListener("click", async () => {
      const btn = document.getElementById("btn-full-backup-confirm");
      document.getElementById("modal-full-backup").classList.remove("open");
      const password = document.getElementById("full-backup-password").value || undefined;
      await persistBackup({ confirmFullBackup: true, password }, btn);
    });

    document.getElementById("btn-create-backup-cancel").addEventListener("click", () => {
      document.getElementById("modal-create-backup").classList.remove("open");
    });
    document.getElementById("btn-create-backup-confirm").addEventListener("click", async () => {
      const btn = document.getElementById("btn-create-backup-confirm");
      const vaultSel = document.getElementById("backup-vault-select");
      const projectId = vaultSel ? vaultSel.value : "";
      document.getElementById("modal-create-backup").classList.remove("open");
      if (!projectId) return;
      const password = document.getElementById("create-backup-password").value || undefined;
      await persistBackup({ projectId, password }, btn);
    });

    document.getElementById("btn-backups-refresh").addEventListener("click", () => loadBackups());
    document.getElementById("btn-backups-filter").addEventListener("click", () => loadBackups());

    document.getElementById("backup-drawer-close").addEventListener("click", closeBackupDrawer);
    document.getElementById("backup-drawer-overlay").addEventListener("click", closeBackupDrawer);
    document.getElementById("btn-backup-drawer-restore").addEventListener("click", () => {
      if (activeBackupFilename) openRestoreModal(activeBackupFilename);
    });
    document.getElementById("btn-backup-drawer-download").addEventListener("click", () => {
      if (activeBackupFilename) downloadBackupFile(activeBackupFilename);
    });
    document.getElementById("btn-backup-drawer-delete").addEventListener("click", () => {
      if (activeBackupFilename) openDeleteBackupModal(activeBackupFilename);
    });
    document.getElementById("btn-backup-inspect-unlock").addEventListener("click", () => {
      const pw = document.getElementById("backup-inspect-password").value;
      if (activeBackupFilename) openBackupDrawer(activeBackupFilename, pw);
    });

    document.getElementById("delete-backup-confirm-input").addEventListener("input", (e) => {
      const match = e.target.value === pendingDeleteFilename;
      document.getElementById("btn-delete-backup-confirm").disabled = !match;
    });
    document.getElementById("btn-delete-backup-cancel").addEventListener("click", () => {
      document.getElementById("modal-delete-backup").classList.remove("open");
      pendingDeleteFilename = null;
    });
    document.getElementById("btn-delete-backup-confirm").addEventListener("click", async () => {
      if (!pendingDeleteFilename) return;
      const btn = document.getElementById("btn-delete-backup-confirm");
      btn.disabled = true;
      btn.textContent = "Deleting…";
      document.getElementById("modal-delete-backup").classList.remove("open");
      try {
        const res = await apiFetch("/api/vaults/backups/" + encodeURIComponent(pendingDeleteFilename), {
          method: "DELETE",
          headers: { ...apiHeaders(), "Content-Type": "application/json" },
          body: JSON.stringify({ confirm: true })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          showBanner(data.error || "Delete failed", "error");
          return;
        }
        showBanner("Deleted backup " + pendingDeleteFilename, "success");
        if (activeBackupFilename === pendingDeleteFilename) closeBackupDrawer();
        await loadBackups();
      } catch (err) {
        showBanner("Delete failed: " + (err.message || String(err)), "error");
      } finally {
        btn.disabled = false;
        btn.textContent = "Delete";
        pendingDeleteFilename = null;
      }
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        const elDrawer = document.getElementById("errorlog-drawer");
        if (elDrawer && elDrawer.classList.contains("open")) {
          closeErrorLogDrawer();
        }
        const aiDrawer = document.getElementById("aiops-drawer");
        if (aiDrawer && aiDrawer.classList.contains("open")) {
          closeAiOpsDrawer();
        }
        const backupDrawer = document.getElementById("backup-drawer");
        if (backupDrawer && backupDrawer.classList.contains("open")) {
          closeBackupDrawer();
        }
        const memDrawer = document.getElementById("memory-drawer");
        if (memDrawer && memDrawer.classList.contains("open")) {
          closeMemoryDrawer();
        }
        const promptDrawer = document.getElementById("prompt-drawer");
        if (promptDrawer && promptDrawer.classList.contains("open")) {
          promptDrawer.classList.remove("open");
          const pdo = document.getElementById("drawer-overlay");
          if (pdo) pdo.classList.remove("open");
        }
      }
    });

    let selectedRestoreBackup = null;

    // Reset Vault Modal & Confirmation
    const modalReset = document.getElementById("modal-reset");
    const btnOpenReset = document.getElementById("btn-open-reset");
    const btnResetCancel = document.getElementById("btn-reset-cancel");
    const btnResetConfirm = document.getElementById("btn-reset-confirm");
    const resetPasswordInput = document.getElementById("reset-password");

    if (btnOpenReset) {
      btnOpenReset.addEventListener("click", () => {
        resetPasswordInput.value = "";
        modalReset.classList.add("open");
        resetPasswordInput.focus();
      });
    }
    if (btnResetCancel) {
      btnResetCancel.addEventListener("click", () => {
        modalReset.classList.remove("open");
      });
    }
    if (btnResetConfirm) {
      btnResetConfirm.addEventListener("click", async () => {
        btnResetConfirm.disabled = true;
        btnResetConfirm.textContent = "Resetting…";
        modalReset.classList.remove("open");
        try {
          const res = await apiFetch("/api/vaults/reset", {
            method: "POST",
            headers: { ...apiHeaders(), "Content-Type": "application/json" },
            body: JSON.stringify({
              confirm: true,
              password: resetPasswordInput.value || undefined
            })
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data.ok) {
            showBanner(data.error || "Vault reset failed", "error");
            return;
          }
          showBanner(
            "Vault reset complete: pre-wipe backup saved as " + data.backupFilename + " (wiped " + data.wipedRecordsCount + " records across " + data.wipedProjectsCount + " projects)",
            "success"
          );
          await loadVaults();
          await loadBackups();
          await refreshStatus();
        } catch (err) {
          showBanner("Reset failed: " + (err.message || String(err)), "error");
        } finally {
          btnResetConfirm.disabled = false;
          btnResetConfirm.textContent = "Confirm & Reset";
        }
      });
    }

    // Restore Named Backup Modal Handlers
    const modalRestoreNamed = document.getElementById("modal-restore-named");
    const btnRestoreNamedCancel = document.getElementById("btn-restore-named-cancel");
    const btnRestoreNamedConfirm = document.getElementById("btn-restore-named-confirm");
    const restoreNamedPassword = document.getElementById("restore-named-password");

    if (btnRestoreNamedCancel) {
      btnRestoreNamedCancel.addEventListener("click", () => {
        modalRestoreNamed.classList.remove("open");
        selectedRestoreBackup = null;
      });
    }
    if (btnRestoreNamedConfirm) {
      btnRestoreNamedConfirm.addEventListener("click", async () => {
        if (!selectedRestoreBackup) return;
        btnRestoreNamedConfirm.disabled = true;
        btnRestoreNamedConfirm.textContent = "Restoring…";
        modalRestoreNamed.classList.remove("open");
        try {
          const res = await apiFetch("/api/vaults/restore", {
            method: "POST",
            headers: { ...apiHeaders(), "Content-Type": "application/json" },
            body: JSON.stringify({
              backupFilename: selectedRestoreBackup,
              password: restoreNamedPassword.value || undefined
            })
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data.ok) {
            showBanner(data.error || "Restore failed", "error");
            return;
          }
          showBanner(
            "Restore successful: restored " + data.restoredRecordsCount + " records across " + data.restoredProjectsCount + " project(s)",
            "success"
          );
          await loadVaults();
          await loadBackups();
          await refreshStatus();
        } catch (err) {
          showBanner("Restore failed: " + (err.message || String(err)), "error");
        } finally {
          btnRestoreNamedConfirm.disabled = false;
          btnRestoreNamedConfirm.textContent = "Restore";
          selectedRestoreBackup = null;
        }
      });
    }

    document.getElementById("vault-filter").addEventListener("change", (e) => {
      setProjectFilter(e.target.value);
    });
    document.getElementById("prompt-vault-select").addEventListener("change", (e) => {
      promptOffset = 0;
      loadPrompts();
    });
    document.getElementById("btn-pause").addEventListener("click", () => {
      pauseScroll = !pauseScroll;
      document.getElementById("btn-pause").textContent = pauseScroll ? "Resume scroll" : "Pause scroll";
    });
    document.getElementById("btn-clear").addEventListener("click", () => {
      document.getElementById("activity-log").innerHTML = "";
    });

    function renderPromptMarkdownHtml(body) {
      const escaped = String(body || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
      const lines = escaped.split(String.fromCharCode(10));
      const out = [];
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.indexOf("## ") === 0) {
          out.push("<h2>" + line.slice(3) + "</h2>");
        } else if (line.indexOf("# ") === 0) {
          out.push("<h1>" + line.slice(2) + "</h1>");
        } else if (!line.trim()) {
          out.push("");
        } else {
          out.push("<p>" + line + "</p>");
        }
      }
      return out.join("");
    }

    function wrapWikiH2(html) {
      const parts = String(html || "").split("<h2>");
      if (parts.length < 2) return html;
      let out = parts[0];
      for (let i = 1; i < parts.length; i++) {
        const rest = parts[i];
        const closeIdx = rest.indexOf("</h2>");
        const title = closeIdx >= 0 ? rest.slice(0, closeIdx) : rest;
        const body = closeIdx >= 0 ? rest.slice(closeIdx + 5) : "";
        out += "<details><summary><h2>" + title + "</h2></summary>" + body + "</details>";
      }
      return out;
    }

    function slugifyWikiTitle(text) {
      return String(text || "")
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9._-]/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "");
    }

    function splitWikiMarkdownSections(markdown) {
      const lines = String(markdown || "").split(/\\r?\\n/);
      const sections = [];
      let current = null;
      for (const line of lines) {
        const h2 = line.match(/^##\\s+(.+)$/);
        if (h2) {
          if (current) {
            sections.push({
              id: slugifyWikiTitle(current.title),
              title: current.title,
              markdown: current.lines.join("\\n").trim()
            });
          }
          current = { title: h2[1].trim(), lines: [line] };
        } else if (current) {
          current.lines.push(line);
        }
      }
      if (current) {
        sections.push({
          id: slugifyWikiTitle(current.title),
          title: current.title,
          markdown: current.lines.join("\\n").trim()
        });
      }
      return sections;
    }

    function parseWikiCatalogTopics(markdown) {
      const sections = splitWikiMarkdownSections(markdown);
      const catalog = sections.find((s) => s.id === "topic-catalog");
      const topics = [];
      if (catalog) {
        const re = /\\[([^\\]]+)\\]\\(#([^)]+)\\)/g;
        let m;
        while ((m = re.exec(catalog.markdown)) !== null) {
          topics.push({ id: m[2], title: m[1] });
        }
      }
      if (topics.length === 0) {
        for (const s of sections) {
          if (s.id === "overview" || s.id === "topic-catalog") continue;
          topics.push({ id: s.id, title: s.title });
        }
      }
      return { sections, topics };
    }

    function buildWikiIndexMarkdown(markdown, sections) {
      const lines = String(markdown || "").split(/\\r?\\n/);
      const catalogIdx = sections.findIndex((s) => s.id === "topic-catalog");
      if (catalogIdx < 0) {
        const overview = sections.find((s) => s.id === "overview");
        if (overview) {
          const preamble = [];
          for (const line of lines) {
            if (/^##\\s+/.test(line)) break;
            preamble.push(line);
          }
          return (preamble.join("\\n").trim() + "\\n\\n" + overview.markdown).trim();
        }
        return markdown;
      }
      const rebuilt = [];
      let pastCatalogHeading = false;
      for (const line of lines) {
        const h2 = line.match(/^##\\s+(.+)$/);
        if (h2) {
          const id = slugifyWikiTitle(h2[1].trim());
          if (pastCatalogHeading) break;
          if (id === "topic-catalog") pastCatalogHeading = true;
        }
        rebuilt.push(line);
      }
      return rebuilt.join("\\n").trim();
    }

    let wikiState = { markdown: "", projectId: "", sectionId: "index", topics: [], sections: [] };

    function syncWikiSectionToUrl(sectionId) {
      try {
        const params = new URLSearchParams(window.location.search);
        params.set("tab", "wiki");
        if (wikiState.projectId) params.set("project", wikiState.projectId);
        if (sectionId && sectionId !== "index") params.set("section", sectionId);
        else params.delete("section");
        const qs = params.toString();
        history.replaceState(null, "", window.location.pathname + (qs ? "?" + qs : "") + window.location.hash);
      } catch {}
    }

    function renderWikiTopicNav() {
      const nav = document.getElementById("wiki-topic-nav");
      if (!nav) return;
      const items = [{ id: "index", title: "Index" }].concat(wikiState.topics || []);
      nav.innerHTML = '<div class="wiki-nav-title">Topics</div>' + items.map((t) => {
        const active = t.id === wikiState.sectionId ? " active" : "";
        return '<button type="button" class="wiki-nav-item' + active + '" data-wiki-section="' +
          escapeHtml(t.id) + '">' + escapeHtml(t.title) + "</button>";
      }).join("");
      nav.querySelectorAll("button.wiki-nav-item").forEach((btn) => {
        btn.addEventListener("click", () => {
          selectWikiSection(btn.getAttribute("data-wiki-section") || "index");
        });
      });
    }

    async function selectWikiSection(sectionId) {
      const view = document.getElementById("wiki-view");
      if (!view) return;
      const id = sectionId || "index";
      wikiState.sectionId = id;
      renderWikiTopicNav();
      syncWikiSectionToUrl(id);
      if (id === "index") {
        const indexMd = buildWikiIndexMarkdown(wikiState.markdown, wikiState.sections);
        view.innerHTML = renderPromptMarkdownHtml(indexMd);
        return;
      }
      const known = wikiState.topics.some((t) => t.id === id) || wikiState.sections.some((s) => s.id === id);
      if (!known) {
        wikiState.sectionId = "index";
        renderWikiTopicNav();
        syncWikiSectionToUrl("index");
        const indexMd = buildWikiIndexMarkdown(wikiState.markdown, wikiState.sections);
        view.innerHTML = renderPromptMarkdownHtml(indexMd);
        return;
      }
      try {
        const res = await apiFetch(
          "/api/wiki/section?project=" + encodeURIComponent(wikiState.projectId) + "&id=" + encodeURIComponent(id),
          { headers: apiHeaders() }
        );
        if (res.ok) {
          const data = await res.json();
          view.innerHTML = renderPromptMarkdownHtml(data.markdown || "");
          return;
        }
      } catch {}
      const local = wikiState.sections.find((s) => s.id === id);
      if (local) {
        view.innerHTML = renderPromptMarkdownHtml(local.markdown || "");
      } else {
        view.innerHTML = wrapWikiH2(renderPromptMarkdownHtml(wikiState.markdown || ""));
      }
    }

    async function loadWiki(preferredSection) {
      const sel = document.getElementById("wiki-vault-select");
      const view = document.getElementById("wiki-view");
      const empty = document.getElementById("wiki-empty");
      const layout = document.getElementById("wiki-layout");
      const projectId = sel ? sel.value : "";
      if (!projectId || projectId === "all") {
        if (view) view.innerHTML = "";
        if (layout) layout.style.display = "none";
        if (empty) {
          empty.style.display = "block";
          empty.textContent = "Select a project to view its wiki.";
        }
        return;
      }
      try {
        const res = await apiFetch("/api/wiki?project=" + encodeURIComponent(projectId), { headers: apiHeaders() });
        if (!res.ok) {
          if (view) view.innerHTML = "";
          if (layout) layout.style.display = "none";
          if (empty) {
            empty.style.display = "block";
            empty.textContent = "Unable to load wiki for this project.";
          }
          return;
        }
        const data = await res.json();
        if (!data.exists) {
          if (view) view.innerHTML = "";
          if (layout) layout.style.display = "none";
          if (empty) {
            empty.style.display = "block";
            empty.textContent = "No wiki has been generated for this project yet. Click Regenerate to create one.";
          }
          return;
        }
        if (empty) empty.style.display = "none";
        if (layout) layout.style.display = "grid";
        const md = data.markdown || "";
        const parsed = parseWikiCatalogTopics(md);
        wikiState = {
          markdown: md,
          projectId: projectId,
          sectionId: "index",
          topics: parsed.topics,
          sections: parsed.sections
        };
        if (!parsed.topics.length && !parsed.sections.length) {
          if (view) view.innerHTML = data.renderedHtml || wrapWikiH2(renderPromptMarkdownHtml(md));
          const nav = document.getElementById("wiki-topic-nav");
          if (nav) nav.innerHTML = '<div class="wiki-nav-title">Topics</div>';
          return;
        }
        const want = preferredSection || (typeof urlParams !== "undefined" ? urlParams.get("section") : null);
        await selectWikiSection(want || "index");
      } catch {
        if (view) view.innerHTML = "";
        if (layout) layout.style.display = "none";
        if (empty) {
          empty.style.display = "block";
          empty.textContent = "Unable to load wiki for this project.";
        }
      }
    }

    const wikiSelEl = document.getElementById("wiki-vault-select");
    if (wikiSelEl) {
      wikiSelEl.addEventListener("change", () => { loadWiki(); });
    }
    const wikiRegenBtn = document.getElementById("btn-wiki-regenerate");
    if (wikiRegenBtn) {
      wikiRegenBtn.addEventListener("click", async () => {
        const sel = document.getElementById("wiki-vault-select");
        const projectId = sel ? sel.value : "";
        if (!projectId || projectId === "all") return;
        wikiRegenBtn.disabled = true;
        try {
          const res = await apiFetch("/api/wiki/regenerate", {
            method: "POST",
            headers: Object.assign({ "Content-Type": "application/json" }, apiHeaders()),
            body: JSON.stringify({ projectId: projectId })
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data.ok) {
            showBanner((data && data.error) || "Wiki regenerate failed", "error");
            return;
          }
          if (data.aiError) {
            showBanner("Wiki saved (AI polish skipped: " + data.aiError + ")", "info");
          } else {
            showBanner("Wiki regenerated for " + data.projectId, "success");
          }
          await loadWiki(wikiState.sectionId);
        } catch (err) {
          showBanner("Wiki regenerate failed: " + (err.message || String(err)), "error");
        } finally {
          wikiRegenBtn.disabled = false;
        }
      });
    }

    let vaultsManagerBusy = false;
    let vaultModalAction = "";
    let vaultModalId = "";

    function setVaultsManagerBusy(busy) {
      vaultsManagerBusy = busy;
      document.querySelectorAll("#tab-vaults button[data-vault-action]").forEach((btn) => {
        btn.disabled = busy;
      });
      const submit = document.getElementById("btn-vault-modal-submit");
      if (submit && busy) submit.disabled = true;
    }

    async function vaultManagerApi(path, body, method) {
      const httpMethod = method || (body ? "POST" : "GET");
      const res = await apiFetch(path, {
        method: httpMethod,
        headers: Object.assign({}, apiHeaders(), body ? { "Content-Type": "application/json" } : {}),
        body: body ? JSON.stringify(body) : undefined
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || res.statusText || "Request failed");
      }
      return data;
    }

    function hideVaultModalFields() {
      document.querySelectorAll(".vault-modal-fields").forEach((el) => { el.style.display = "none"; });
    }

    function setVaultModalError(msg) {
      const errEl = document.getElementById("modal-vault-error");
      if (!errEl) return;
      if (msg) {
        errEl.style.display = "block";
        errEl.textContent = msg;
      } else {
        errEl.style.display = "none";
        errEl.textContent = "";
      }
    }

    function closeVaultModal() {
      const overlay = document.getElementById("modal-vault-action");
      if (overlay) overlay.classList.remove("open");
      vaultModalAction = "";
      vaultModalId = "";
      setVaultModalError("");
    }

    function vaultActionButton(action, id, label) {
      return '<button type="button" class="btn-secondary" data-vault-action="' + action + '" data-id="' + id + '">' + label + '</button>';
    }

    function renderVaultsManagerTable() {
      const tbody = document.getElementById("vaults-manager-tbody");
      if (!tbody) return;
      if (!vaults.length) {
        tbody.innerHTML = '<tr><td colspan="5" style="text-align:center; padding:30px; color:var(--muted);">No vault projects found</td></tr>';
        return;
      }
      tbody.innerHTML = vaults.map((v) => {
        const alias = v.aliasOf ? String(v.aliasOf) : "-";
        const count = v.recordCount != null ? String(v.recordCount) : "0";
        const safeId = String(v.id).replace(/"/g, "");
        const unalias = v.aliasOf ? vaultActionButton("unalias", safeId, "Remove alias") : "";
        return '<tr>' +
          '<td><code>' + safeId + '</code></td>' +
          '<td>' + (v.displayName || v.id) + '</td>' +
          '<td>' + alias + '</td>' +
          '<td style="text-align:right;">' + count + '</td>' +
          '<td class="vault-actions-col"><div class="vault-actions">' +
            vaultActionButton("edit", safeId, "Edit") +
            vaultActionButton("alias", safeId, "Alias") +
            vaultActionButton("merge", safeId, "Merge") +
            vaultActionButton("rename", safeId, "Rename") +
            unalias +
            '<button type="button" class="btn-secondary" data-vault-action="sync" data-id="' + safeId + '">Sync</button>' +
            vaultActionButton("delete", safeId, "Delete") +
          '</div></td>' +
        '</tr>';
      }).join("");
    }

    function updateVaultModalSubmitEnabled() {
      const submit = document.getElementById("btn-vault-modal-submit");
      if (!submit || vaultsManagerBusy) return;
      if (vaultModalAction === "alias") {
        const typed = (document.getElementById("vault-alias-typed").value || "").trim();
        const sel = (document.getElementById("vault-alias-to").value || "").trim();
        submit.disabled = !(typed || sel);
      } else if (vaultModalAction === "merge") {
        const hasSources = document.querySelectorAll("#vault-merge-sources input:checked").length >= 1;
        const copyEl = document.getElementById("vault-merge-copy");
        const delEl = document.getElementById("vault-merge-delete-sources");
        const copyChecked = copyEl ? copyEl.checked === true : false;
        const delChecked = delEl ? delEl.checked === true : false;
        submit.disabled = !hasSources || (delChecked && !copyChecked);
      } else if (vaultModalAction === "rename") {
        const toVal = (document.getElementById("vault-rename-to").value || "").trim();
        submit.disabled = !(toVal && toVal !== vaultModalId);
      } else if (vaultModalAction === "delete") {
        submit.disabled = document.getElementById("vault-delete-confirm").value !== vaultModalId;
      } else {
        submit.disabled = false;
      }
    }

    function openVaultModal(action, id) {
      vaultModalAction = action;
      vaultModalId = id || "";
      hideVaultModalFields();
      setVaultModalError("");
      const overlay = document.getElementById("modal-vault-action");
      const card = document.getElementById("modal-vault-card");
      const title = document.getElementById("modal-vault-title");
      const help = document.getElementById("modal-vault-help");
      const submit = document.getElementById("btn-vault-modal-submit");
      submit.textContent = "Submit";
      submit.disabled = false;
      card.style.borderColor = "";
      let focusEl = null;
      if (action === "create") {
        title.textContent = "Create project";
        help.textContent = "Choose a filesystem-safe id and display name.";
        document.getElementById("vault-fields-create").style.display = "block";
        document.getElementById("vault-create-id").value = "";
        document.getElementById("vault-create-name").value = "";
        focusEl = document.getElementById("vault-create-id");
      } else if (action === "edit") {
        title.textContent = "Edit display name";
        help.textContent = "Update the display name for this project.";
        document.getElementById("vault-fields-edit").style.display = "block";
        const row = vaults.find((v) => v.id === id);
        document.getElementById("vault-edit-name").value = (row && row.displayName) || id;
        focusEl = document.getElementById("vault-edit-name");
      } else if (action === "alias") {
        title.textContent = "Set alias";
        help.textContent = "Point this source id at a canonical vault.";
        document.getElementById("vault-fields-alias").style.display = "block";
        document.getElementById("vault-alias-from").value = id;
        document.getElementById("vault-alias-typed").value = "";
        const sel = document.getElementById("vault-alias-to");
        sel.innerHTML = '<option value="">Select target…</option>' + vaults.filter((v) => v.id !== id).map((v) =>
          '<option value="' + String(v.id).replace(/"/g, "") + '">' + String(v.id).replace(/"/g, "") + '</option>'
        ).join("");
        focusEl = sel;
        submit.disabled = true;
      } else if (action === "unalias") {
        title.textContent = "Remove alias";
        help.textContent = "Confirm removing the alias for this source id.";
        document.getElementById("vault-fields-unalias").style.display = "block";
        document.getElementById("vault-unalias-from").textContent = id;
        submit.textContent = "Confirm";
        focusEl = submit;
      } else if (action === "merge") {
        title.textContent = "Merge vaults";
        help.textContent = "Select one or more source vaults to merge into this destination target.";
        document.getElementById("vault-fields-merge").style.display = "block";
        const targetEl = document.getElementById("vault-merge-target-id");
        if (targetEl) targetEl.textContent = id;
        const copyEl = document.getElementById("vault-merge-copy");
        if (copyEl) copyEl.checked = true;
        const dedupEl = document.getElementById("vault-merge-dedup");
        if (dedupEl) dedupEl.checked = true;
        const delEl = document.getElementById("vault-merge-delete-sources");
        if (delEl) delEl.checked = false;
        document.getElementById("vault-merge-sources").innerHTML = vaults.filter((v) => v.id !== id).map((v) => {
          const sid = String(v.id).replace(/"/g, "");
          return '<label><input type="checkbox" value="' + sid + '"> ' + sid + '</label>';
        }).join("") || '<span class="helper-text">No other vaults</span>';
        submit.disabled = true;
        focusEl = document.querySelector("#vault-merge-sources input");
      } else if (action === "rename") {
        title.textContent = "Rename project";
        help.textContent = "Rename the vault directory and migrate aliases.";
        document.getElementById("vault-fields-rename").style.display = "block";
        document.getElementById("vault-rename-from").value = id;
        document.getElementById("vault-rename-to").value = "";
        submit.disabled = true;
        focusEl = document.getElementById("vault-rename-to");
      } else if (action === "delete") {
        title.textContent = "Delete project";
        help.textContent = "This removes the project vault. Type the id to confirm.";
        card.style.borderColor = "var(--err)";
        document.getElementById("vault-fields-delete").style.display = "block";
        document.getElementById("vault-delete-id").textContent = id;
        document.getElementById("vault-delete-confirm").value = "";
        submit.textContent = "Delete";
        submit.disabled = true;
        submit.style.background = "#da3633";
        submit.style.borderColor = "#f85149";
        focusEl = document.getElementById("vault-delete-confirm");
      } else if (action === "sync") {
        title.textContent = "Sync project";
        help.textContent = "Pull (down) fetches remote records. Push (up) sends this vault. Both is pull then push.";
        document.getElementById("vault-fields-sync").style.display = "block";
        document.getElementById("vault-sync-id").textContent = id;
        document.getElementById("vault-sync-dryrun").checked = false;
        document.getElementById("vault-sync-prefer").value = "local";
        document.querySelectorAll('input[name="vault-sync-direction"]').forEach((r) => {
          r.checked = r.value === "both";
        });
        submit.textContent = "Run sync";
        focusEl = document.querySelector('input[name="vault-sync-direction"]:checked');
      }
      if (action !== "delete") {
        submit.style.background = "";
        submit.style.borderColor = "";
      }
      overlay.classList.add("open");
      if (focusEl && focusEl.focus) focusEl.focus();
    }

    async function submitVaultModal() {
      if (vaultsManagerBusy) return;
      const submit = document.getElementById("btn-vault-modal-submit");
      const orig = submit.textContent;
      try {
        setVaultsManagerBusy(true);
        submit.disabled = true;
        submit.textContent = "Working…";
        const id = vaultModalId;
        if (vaultModalAction === "create") {
          const newId = document.getElementById("vault-create-id").value.trim();
          const displayName = document.getElementById("vault-create-name").value.trim() || newId;
          await vaultManagerApi("/api/vaults/create", { id: newId, displayName });
          showBanner("Created project " + newId, "success");
        } else if (vaultModalAction === "edit") {
          const displayName = document.getElementById("vault-edit-name").value;
          await vaultManagerApi("/api/vaults/update", { id, displayName });
          showBanner("Updated display name for " + id, "success");
        } else if (vaultModalAction === "alias") {
          const to = document.getElementById("vault-alias-typed").value.trim() || document.getElementById("vault-alias-to").value.trim();
          if (!to) {
            setVaultModalError("Select or type a target id");
            return;
          }
          await vaultManagerApi("/api/vaults/alias", { from: id, to });
          showBanner("Alias set: " + id + " -> " + to, "success");
        } else if (vaultModalAction === "unalias") {
          await vaultManagerApi("/api/vaults/alias", { from: id }, "DELETE");
          showBanner("Alias removed for " + id, "success");
        } else if (vaultModalAction === "merge") {
          const sources = Array.from(document.querySelectorAll("#vault-merge-sources input:checked")).map((el) => el.value);
          const copyRecords = document.getElementById("vault-merge-copy").checked === true;
          const dedupEl = document.getElementById("vault-merge-dedup");
          const delEl = document.getElementById("vault-merge-delete-sources");
          const dedup = dedupEl ? dedupEl.checked === true : true;
          const deleteSources = delEl ? delEl.checked === true : false;
          const backupEl = document.getElementById(\"vault-merge-backup-id\");
          const manifestEl = document.getElementById(\"vault-merge-manifest-reviewed\");
          const mergeResult = await vaultManagerApi("/api/vaults/merge", { sources, target: id, copyRecords, dedup, deleteSources, confirm: true, backupId: backupEl && backupEl.value.trim() ? backupEl.value.trim() : undefined, manifestReviewed: manifestEl ? manifestEl.checked === true : false });
          const copied = mergeResult && mergeResult.copied != null ? mergeResult.copied : 0;
          const deduplicated = mergeResult && mergeResult.deduplicated != null ? mergeResult.deduplicated : 0;
          const skipped = mergeResult && mergeResult.skipped != null ? mergeResult.skipped : 0;
          showBanner("Merged " + sources.join(", ") + " -> " + id + ": copied=" + copied + ", deduplicated=" + deduplicated + ", skipped=" + skipped, "success");
        } else if (vaultModalAction === "rename") {
          const from = document.getElementById("vault-rename-from").value.trim() || id;
          const to = document.getElementById("vault-rename-to").value.trim();
          if (!to) {
            setVaultModalError("Enter a new project id");
            return;
          }
          await vaultManagerApi("/api/vaults/rename", { from, to });
          showBanner("Renamed " + from + " -> " + to, "success");
        } else if (vaultModalAction === "delete") {
          const typed = document.getElementById("vault-delete-confirm").value;
          if (typed !== id) {
            setVaultModalError("Id did not match");
            return;
          }
          await vaultManagerApi("/api/vaults/delete", { id, confirm: true });
          showBanner("Deleted project " + id, "success");
        } else if (vaultModalAction === "sync") {
          const dirEl = document.querySelector('input[name="vault-sync-direction"]:checked');
          const direction = dirEl ? dirEl.value : "both";
          const dryRun = document.getElementById("vault-sync-dryrun").checked === true;
          const prefer = document.getElementById("vault-sync-prefer").value === "remote" ? "remote" : "local";
          const resData = await vaultManagerApi("/api/vaults/sync", { id, direction, dryRun, prefer });
          if (resData && resData.ok === false) {
            throw new Error(resData.error || "Sync failed");
          }
          showBanner("Sync finished for " + id, "success");
        }
        closeVaultModal();
        await loadVaultsManager();
      } catch (err) {
        const msg = String(err.message || err);
        setVaultModalError(msg);
        showBanner(msg, "error");
      } finally {
        setVaultsManagerBusy(false);
        submit.disabled = false;
        submit.textContent = orig;
        updateVaultModalSubmitEnabled();
      }
    }

    async function loadVaultsManager() {
      await loadVaults();
      renderVaultsManagerTable();
    }

    const vaultsTbody = document.getElementById("vaults-manager-tbody");
    if (vaultsTbody) {
      vaultsTbody.addEventListener("click", (ev) => {
        const btn = ev.target.closest("button[data-vault-action]");
        if (!btn || vaultsManagerBusy) return;
        const action = btn.getAttribute("data-vault-action");
        const id = btn.getAttribute("data-id");
        if (!action || !id) return;
        openVaultModal(action, id);
      });
    }

    const btnVaultsRefresh = document.getElementById("btn-vaults-refresh");
    if (btnVaultsRefresh) {
      btnVaultsRefresh.addEventListener("click", () => loadVaultsManager());
    }
    const btnVaultCreate = document.getElementById("btn-vault-create");
    if (btnVaultCreate) {
      btnVaultCreate.addEventListener("click", () => {
        if (vaultsManagerBusy) return;
        openVaultModal("create", "");
      });
    }
    const vaultModalOverlay = document.getElementById("modal-vault-action");
    if (vaultModalOverlay) {
      vaultModalOverlay.addEventListener("click", (ev) => {
        if (ev.target === vaultModalOverlay) closeVaultModal();
      });
    }
    const btnVaultModalCancel = document.getElementById("btn-vault-modal-cancel");
    if (btnVaultModalCancel) {
      btnVaultModalCancel.addEventListener("click", () => closeVaultModal());
    }
    const btnVaultModalSubmit = document.getElementById("btn-vault-modal-submit");
    if (btnVaultModalSubmit) {
      btnVaultModalSubmit.addEventListener("click", () => submitVaultModal());
    }
    const vaultAliasTyped = document.getElementById("vault-alias-typed");
    const vaultAliasTo = document.getElementById("vault-alias-to");
    if (vaultAliasTyped) vaultAliasTyped.addEventListener("input", () => updateVaultModalSubmitEnabled());
    if (vaultAliasTo) vaultAliasTo.addEventListener("change", () => updateVaultModalSubmitEnabled());
    const vaultMergeSources = document.getElementById("vault-merge-sources");
    if (vaultMergeSources) vaultMergeSources.addEventListener("change", () => updateVaultModalSubmitEnabled());
    const vaultMergeCopy = document.getElementById("vault-merge-copy");
    const vaultMergeDeleteSources = document.getElementById("vault-merge-delete-sources");
    if (vaultMergeCopy && vaultMergeDeleteSources) {
      vaultMergeDeleteSources.addEventListener("change", () => {
        if (vaultMergeDeleteSources.checked) {
          vaultMergeCopy.checked = true;
        }
        updateVaultModalSubmitEnabled();
      });
      vaultMergeCopy.addEventListener("change", () => {
        if (!vaultMergeCopy.checked && vaultMergeDeleteSources.checked) {
          vaultMergeDeleteSources.checked = false;
        }
        updateVaultModalSubmitEnabled();
      });
    }
    const vaultDeleteConfirm = document.getElementById("vault-delete-confirm");
    if (vaultDeleteConfirm) vaultDeleteConfirm.addEventListener("input", () => updateVaultModalSubmitEnabled());
    const vaultRenameTo = document.getElementById("vault-rename-to");
    if (vaultRenameTo) vaultRenameTo.addEventListener("input", () => updateVaultModalSubmitEnabled());
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && document.getElementById("modal-vault-action").classList.contains("open")) {
        closeVaultModal();
      }
    });

    loadVaults().then(() => {
      const tabParam = urlParams.get("tab");
      const hashTab = (window.location.hash || "").replace("#", "");
      if (tabParam === "backups" || hashTab === "tab-backups") {
        activateTab("tab-backups");
      } else if (tabParam === "wiki" || hashTab === "tab-wiki") {
        const wikiSel = document.getElementById("wiki-vault-select");
        const projectParam = urlParams.get("project");
        if (wikiSel && projectParam && vaults.some((v) => v.id === projectParam)) {
          wikiSel.value = projectParam;
        }
        activateTab("tab-wiki");
      } else if (tabParam === "vaults" || hashTab === "tab-vaults") {
        activateTab("tab-vaults");
      } else if (tabParam === "activity" || hashTab === "tab-activity") {
        activateTab("tab-activity");
      } else if (tabParam === "memory" || hashTab === "tab-memory") {
        activateTab("tab-memory");
      } else if (tabParam === "prompts" || hashTab === "tab-prompts") {
        activateTab("tab-prompts");
      } else if (tabParam === "invoicing" || hashTab === "tab-invoicing") {
        activateTab("tab-invoicing");
      } else if (tabParam === "rules" || hashTab === "tab-rules") {
        activateTab("tab-rules");
      } else if (tabParam === "home" || hashTab === "tab-home") {
        activateTab("tab-home");
      } else if (tabParam === "error-logs" || hashTab === "tab-error-logs") {
        activateTab("tab-error-logs");
      } else if (tabParam === "ai-config" || hashTab === "tab-ai-config") {
        activateTab("tab-ai-config");
      } else if (tabParam === "ai-ops" || hashTab === "tab-ai-ops") {
        activateTab("tab-ai-ops");
      } else {
        activateTab("tab-home");
      }
      reconnectStream(true);
      refreshStatus();
      setInterval(refreshStatus, 3000);
    });
  </script>
</body>
</html>`;
}
export function startStatusServer(options) {
    const vaultRoot = getVaultRoot(options.vaultRoot);
    const config = ensureVaultStructure(vaultRoot);
    const configuredPorts = resolveConfiguredPorts(vaultRoot, config);
    const port = options.port ?? configuredPorts.status;
    const host = options.host || "127.0.0.1";
    const authToken = options.authToken ||
        process.env.SPEC_MEMO_AUTH_TOKEN ||
        process.env.SPEC_MEMO_STATUS_TOKEN ||
        process.env.SPEC_MEMO_SSE_TOKEN;
    const bus = options.activityBus;
    const errorLogPath = options.errorLogPath;
    try {
        setAiActivityBus(bus);
    }
    catch {
        // fail-open
    }
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && !authToken) {
        const err = new Error("Refusing to bind status monitor to a non-loopback host without authentication token (--auth-token or SPEC_MEMO_AUTH_TOKEN / SPEC_MEMO_STATUS_TOKEN / SPEC_MEMO_SSE_TOKEN).");
        logErrorReport({
            subsystem: "status-server",
            port,
            host,
            error: err,
            level: "FATAL"
        }, { vaultRoot, logPath: errorLogPath });
        throw err;
    }
    const packageVersion = getPackageVersion();
    const html = generateStatusHtml(packageVersion);
    const loginHtml = generateLoginHtml(packageVersion);
    return new Promise((resolve, reject) => {
        const server = http.createServer(async (req, res) => {
            const started = Date.now();
            const url = new URL(req.url || "/", `http://${host}:${port}`);
            const pathname = url.pathname;
            const method = req.method || "GET";
            // Browser well-known noise: answer before telemetry/logging so
            // favicon, robots, and Chrome DevTools probes never pollute error.logs or telemetry.
            if (method === "GET" &&
                (pathname === "/favicon.ico" ||
                    pathname === "/robots.txt" ||
                    pathname === "/json/version" ||
                    pathname === "/.well-known/appspecific/com.chrome.devtools.json")) {
                res.writeHead(204);
                res.end();
                return;
            }
            setCorsHeaders(res);
            res.on("finish", () => {
                const durationMs = Date.now() - started;
                const statusCode = res.statusCode || 500;
                recordTelemetry({
                    category: 'http_endpoint',
                    operation: `${method} ${pathname}`,
                    durationMs,
                    success: statusCode < 400,
                    errorCode: statusCode >= 400 ? `HTTP_${statusCode}` : undefined,
                    vaultRoot,
                    metadata: {
                        method,
                        path: pathname,
                        statusCode
                    }
                });
            });
            if (req.method === "OPTIONS") {
                res.writeHead(204);
                res.end();
                return;
            }
            if (req.method === "GET" && pathname === "/login") {
                if (!authToken) {
                    res.writeHead(302, { Location: "/" });
                    res.end();
                    return;
                }
                if (isAuthorized(req, url, authToken)) {
                    res.writeHead(302, { Location: "/" });
                    res.end();
                    return;
                }
                res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
                res.end(loginHtml);
                return;
            }
            if (req.method === "POST" && pathname === "/api/auth/login") {
                if (!authToken) {
                    writeJson(res, 200, { ok: true, authRequired: false });
                    return;
                }
                let submitted = "";
                try {
                    const buf = await readBodyBuffer(req, 64 * 1024);
                    const raw = buf.toString("utf8").trim();
                    const ct = String(req.headers["content-type"] || "");
                    if (raw && ct.includes("application/json")) {
                        const parsed = JSON.parse(raw);
                        submitted = String(parsed.token || parsed.password || "").trim();
                    }
                    else if (raw) {
                        const params = new URLSearchParams(raw);
                        submitted = String(params.get("password") || params.get("token") || "").trim();
                    }
                }
                catch {
                    submitted = "";
                }
                const wantsJson = String(req.headers.accept || "").includes("application/json")
                    || String(req.headers["content-type"] || "").includes("application/json");
                if (submitted === authToken) {
                    if (wantsJson) {
                        res.writeHead(200, {
                            "Content-Type": "application/json; charset=utf-8",
                            "Set-Cookie": statusAuthCookie(submitted)
                        });
                        res.end(JSON.stringify({ ok: true }));
                    }
                    else {
                        res.writeHead(302, {
                            Location: "/",
                            "Set-Cookie": statusAuthCookie(submitted)
                        });
                        res.end();
                    }
                    return;
                }
                if (wantsJson) {
                    writeJson(res, 401, { error: "Unauthorized", ok: false });
                }
                else {
                    res.writeHead(302, { Location: "/login?error=1" });
                    res.end();
                }
                return;
            }
            if (req.method === "POST" && pathname === "/api/auth/logout") {
                const wantsJson = String(req.headers.accept || "").includes("application/json");
                if (wantsJson) {
                    res.writeHead(200, {
                        "Content-Type": "application/json; charset=utf-8",
                        "Set-Cookie": clearStatusAuthCookie()
                    });
                    res.end(JSON.stringify({ ok: true }));
                }
                else {
                    res.writeHead(302, {
                        Location: "/login",
                        "Set-Cookie": clearStatusAuthCookie()
                    });
                    res.end();
                }
                return;
            }
            if (pathname.startsWith("/api/")) {
                if (!isAuthorized(req, url, authToken)) {
                    const clientIp = clientIpFromRequest(req);
                    const decision = decideUnauthorizedLog(unauthorizedClientKey("status-server", clientIp));
                    if (decision.action === "full") {
                        logErrorReport({
                            subsystem: "status-server",
                            port,
                            host,
                            method: req.method,
                            endpoint: pathname,
                            error: "Unauthorized request: missing or invalid authorization token",
                            level: "WARN",
                            context: {
                                headers: req.headers,
                                query: Object.fromEntries(url.searchParams.entries()),
                                clientIp
                            }
                        }, { vaultRoot, logPath: errorLogPath });
                    }
                    else if (decision.action === "rollup") {
                        logErrorReport({
                            subsystem: "status-server",
                            port,
                            host,
                            method: req.method,
                            endpoint: pathname,
                            error: `Repeated unauthorized requests: ${decision.additionalAfterFirst} additional from ${clientIp} within ${UNAUTH_LOG_WINDOW_MS}ms`,
                            level: "WARN",
                            context: { clientIp, totalInWindow: decision.totalInWindow }
                        }, { vaultRoot, logPath: errorLogPath });
                    }
                    writeJson(res, 401, { error: "Unauthorized" });
                    return;
                }
            }
            // Lightweight health parity with SSE listener (us-87): unauthenticated,
            // no route-not-found WARN, no unauthorized WARN.
            if (req.method === "GET" && pathname === "/health") {
                const actualPort = server.address()?.port || port;
                writeJson(res, 200, {
                    status: "ok",
                    service: "spec-memo-status-monitor",
                    port: actualPort,
                    host
                });
                return;
            }
            if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
                if (authToken && !isAuthorized(req, url, authToken)) {
                    const base = pathname === "/index.html" ? "/index.html" : "/";
                    const cleanParams = new URLSearchParams(url.searchParams);
                    cleanParams.delete("token");
                    cleanParams.delete("authToken");
                    const qs = cleanParams.toString();
                    const next = safeStatusNextPath(base + (qs ? `?${qs}` : ""));
                    res.writeHead(302, { Location: "/login?next=" + encodeURIComponent(next) });
                    res.end();
                    return;
                }
                // Optional: promote ?token= into a cookie and strip from URL on next navigation
                const queryToken = url.searchParams.get("token") || url.searchParams.get("authToken");
                if (authToken && queryToken && queryToken === authToken) {
                    const cleanParams = new URLSearchParams(url.searchParams);
                    cleanParams.delete("token");
                    cleanParams.delete("authToken");
                    const qs = cleanParams.toString();
                    res.writeHead(302, {
                        Location: "/" + (qs ? `?${qs}` : ""),
                        "Set-Cookie": statusAuthCookie(queryToken)
                    });
                    res.end();
                    return;
                }
                res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
                res.end(html);
                return;
            }
            if (req.method === "GET" && pathname === "/api/status") {
                const projects = getVaultProjectList(vaultRoot);
                const mcp = options.getMcp?.();
                const clients = bus.listClients();
                const config = ensureVaultStructure(vaultRoot);
                const mode = config.mode || 'local';
                const isProxy = Boolean(options.isProxy || mode === 'remote');
                const isRemoteDaemon = Boolean(options.isDaemon || (mode === 'local' && mcp?.available));
                let role;
                let roleLabel;
                let description;
                let upstreamRemoteUrl = null;
                let syncSummary;
                if (mode === 'remote' || isProxy) {
                    role = 'intermediary-proxy';
                    roleLabel = 'Intermediary Proxy / Client Node';
                    upstreamRemoteUrl = config.remote?.url || null;
                    description = 'Intermediary proxy node forwarding MCP requests to upstream master daemon.';
                    syncSummary = upstreamRemoteUrl ? `Forwarding to ${upstreamRemoteUrl}` : 'Upstream remote not configured';
                }
                else if (mode === 'hybrid') {
                    role = 'intermediary-proxy';
                    roleLabel = 'Intermediary Proxy / Sync Node';
                    upstreamRemoteUrl = config.remote?.url || null;
                    description = 'Hybrid node caching memory locally and synchronizing deltas with remote master daemon.';
                    syncSummary = upstreamRemoteUrl ? `Syncing with ${upstreamRemoteUrl}` : 'Upstream sync origin not configured';
                }
                else {
                    if (options.isDaemon) {
                        role = 'final-remote';
                        roleLabel = 'Final Remote Master Vault';
                        description = 'Authoritative central master repository and ultimate backup source of memory.';
                    }
                    else {
                        role = 'local-vault';
                        roleLabel = 'Local Vault (Standalone)';
                        description = 'Self-contained local filesystem store with local FTS5 indexing.';
                    }
                }
                const topology = {
                    mode,
                    role,
                    roleLabel,
                    upstreamRemoteUrl,
                    isProxy,
                    isRemoteDaemon,
                    syncSummary,
                    description
                };
                writeJson(res, 200, {
                    status: "ok",
                    service: "spec-memo-status-monitor",
                    version: packageVersion,
                    host,
                    port: server.address()?.port ?? port,
                    mode,
                    role,
                    topology,
                    // Spec 0056 AC29: read-only AI assistance status (no 12th MCP tool).
                    ai: getVaultAiStatus(vaultRoot),
                    mcp: mcp?.available
                        ? {
                            host: mcp.host,
                            port: mcp.port,
                            activeTransports: mcp.activeTransports,
                            available: true
                        }
                        : { available: false, disconnected: true },
                    projectsCount: projects.length,
                    uptimeMs: Date.now() - bus.startedAt,
                    eventsBuffered: bus.list().length,
                    clients,
                    activeClientsCount: clients.filter((c) => c.active).length
                });
                return;
            }
            if (req.method === "GET" && pathname === "/api/clients") {
                writeJson(res, 200, {
                    clients: bus.listClients()
                });
                return;
            }
            if (req.method === "GET" && pathname === "/api/vaults") {
                writeJson(res, 200, getVaultProjectList(vaultRoot));
                return;
            }
            if (req.method === "POST" && pathname === "/api/vaults/alias") {
                const startTime = Date.now();
                try {
                    const rawBody = await readBodyBuffer(req, 64 * 1024);
                    let parsed = {};
                    if (rawBody.length > 0) {
                        try {
                            parsed = JSON.parse(rawBody.toString("utf8"));
                        }
                        catch {
                            writeJson(res, 400, sanitizeToolOutput({ error: "Invalid JSON body" }));
                            return;
                        }
                    }
                    const result = await setProjectAlias(String(parsed.from || ""), String(parsed.to || ""), vaultRoot);
                    bus.capture({
                        type: "system",
                        kind: "write",
                        ok: true,
                        durationMs: Date.now() - startTime,
                        summary: `vault alias ${result.from} -> ${result.to}`,
                        method: "POST",
                        path: "/api/vaults/alias",
                        statusCode: 200
                    });
                    writeJson(res, 200, sanitizeToolOutput({ ok: true, ...result }));
                }
                catch (err) {
                    const status = err instanceof VaultManagerError ? err.httpStatus : 500;
                    const msg = err instanceof Error ? err.message : String(err);
                    writeJson(res, status, sanitizeToolOutput({ error: msg }));
                }
                return;
            }
            if (req.method === "DELETE" && pathname === "/api/vaults/alias") {
                const startTime = Date.now();
                try {
                    const rawBody = await readBodyBuffer(req, 64 * 1024);
                    let parsed = {};
                    if (rawBody.length > 0) {
                        try {
                            parsed = JSON.parse(rawBody.toString("utf8"));
                        }
                        catch {
                            writeJson(res, 400, sanitizeToolOutput({ error: "Invalid JSON body" }));
                            return;
                        }
                    }
                    const result = await removeProjectAlias(String(parsed.from || ""), vaultRoot);
                    bus.capture({
                        type: "system",
                        kind: "write",
                        ok: true,
                        durationMs: Date.now() - startTime,
                        summary: `vault alias removed ${result.from}`,
                        method: "DELETE",
                        path: "/api/vaults/alias",
                        statusCode: 200
                    });
                    writeJson(res, 200, sanitizeToolOutput({ ok: true, ...result }));
                }
                catch (err) {
                    const status = err instanceof VaultManagerError ? err.httpStatus : 500;
                    const msg = err instanceof Error ? err.message : String(err);
                    writeJson(res, status, sanitizeToolOutput({ error: msg }));
                }
                return;
            }
            if (req.method === "POST" && pathname === "/api/vaults/merge") {
                const startTime = Date.now();
                try {
                    const rawBody = await readBodyBuffer(req, 256 * 1024);
                    let parsed = {};
                    if (rawBody.length > 0) {
                        try {
                            parsed = JSON.parse(rawBody.toString("utf8"));
                        }
                        catch {
                            writeJson(res, 400, sanitizeToolOutput({ error: "Invalid JSON body" }));
                            return;
                        }
                    }
                    const copyRecords = parsed.copyRecords === true;
                    const dedup = parsed.dedup === undefined ? true : parsed.dedup === true;
                    const deleteSources = parsed.deleteSources === true;
                    const result = await mergeVaultProjects({
                        sources: Array.isArray(parsed.sources) ? parsed.sources : [],
                        target: String(parsed.target || ""),
                        copyRecords,
                        dedup,
                        deleteSources,
                        vaultRoot,
                        confirm: parsed.confirm === true,
                        backupId: typeof parsed.backupId === "string" ? parsed.backupId : undefined,
                        manifestReviewed: parsed.manifestReviewed === true
                    });
                    bus.capture({
                        type: "system",
                        kind: "write",
                        ok: true,
                        durationMs: Date.now() - startTime,
                        summary: `vault merge -> ${result.target}`,
                        method: "POST",
                        path: "/api/vaults/merge",
                        statusCode: 200
                    });
                    writeJson(res, 200, sanitizeToolOutput(result));
                }
                catch (err) {
                    const status = err instanceof VaultManagerError ? err.httpStatus : 500;
                    const msg = err instanceof Error ? err.message : String(err);
                    writeJson(res, status, sanitizeToolOutput({ error: msg }));
                }
                return;
            }
            if (req.method === "POST" && pathname === "/api/vaults/rename") {
                const startTime = Date.now();
                try {
                    const rawBody = await readBodyBuffer(req, 64 * 1024);
                    let parsed = {};
                    if (rawBody.length > 0) {
                        try {
                            parsed = JSON.parse(rawBody.toString("utf8"));
                        }
                        catch {
                            writeJson(res, 400, sanitizeToolOutput({ error: "Invalid JSON body" }));
                            return;
                        }
                    }
                    const result = await renameVaultProject(String(parsed.from || ""), String(parsed.to || ""), vaultRoot);
                    bus.capture({
                        type: "system",
                        kind: "write",
                        ok: true,
                        durationMs: Date.now() - startTime,
                        summary: `vault rename ${result.from} -> ${result.to}`,
                        method: "POST",
                        path: "/api/vaults/rename",
                        statusCode: 200
                    });
                    writeJson(res, 200, sanitizeToolOutput(result));
                }
                catch (err) {
                    const status = err instanceof VaultManagerError ? err.httpStatus : 500;
                    const msg = err instanceof Error ? err.message : String(err);
                    writeJson(res, status, sanitizeToolOutput({ error: msg }));
                }
                return;
            }
            if (req.method === "POST" && pathname === "/api/vaults/create") {
                const startTime = Date.now();
                try {
                    const rawBody = await readBodyBuffer(req, 64 * 1024);
                    let parsed = {};
                    if (rawBody.length > 0) {
                        try {
                            parsed = JSON.parse(rawBody.toString("utf8"));
                        }
                        catch {
                            writeJson(res, 400, sanitizeToolOutput({ error: "Invalid JSON body" }));
                            return;
                        }
                    }
                    const result = await createVaultProject(String(parsed.id || ""), String(parsed.displayName || parsed.id || ""), vaultRoot);
                    bus.capture({
                        type: "system",
                        kind: "write",
                        ok: true,
                        durationMs: Date.now() - startTime,
                        summary: `vault create ${result.id}`,
                        method: "POST",
                        path: "/api/vaults/create",
                        statusCode: 201
                    });
                    writeJson(res, 201, sanitizeToolOutput({ ok: true, ...result }));
                }
                catch (err) {
                    const status = err instanceof VaultManagerError ? err.httpStatus : 500;
                    const msg = err instanceof Error ? err.message : String(err);
                    writeJson(res, status, sanitizeToolOutput({ error: msg }));
                }
                return;
            }
            if ((req.method === "PATCH" && pathname.startsWith("/api/vaults/")) ||
                (req.method === "POST" && pathname === "/api/vaults/update")) {
                const startTime = Date.now();
                try {
                    const rawBody = await readBodyBuffer(req, 64 * 1024);
                    let parsed = {};
                    if (rawBody.length > 0) {
                        try {
                            parsed = JSON.parse(rawBody.toString("utf8"));
                        }
                        catch {
                            writeJson(res, 400, sanitizeToolOutput({ error: "Invalid JSON body" }));
                            return;
                        }
                    }
                    let projectId = parsed.id;
                    if (!projectId && req.method === "PATCH") {
                        const parts = pathname.split("/").filter(Boolean);
                        if (parts.length >= 3)
                            projectId = decodeURIComponent(parts[2]);
                    }
                    const result = await updateVaultProject(String(projectId || ""), String(parsed.displayName || ""), vaultRoot);
                    bus.capture({
                        type: "system",
                        kind: "write",
                        ok: true,
                        durationMs: Date.now() - startTime,
                        summary: `vault update ${result.id}`,
                        method: req.method || "POST",
                        path: pathname,
                        statusCode: 200
                    });
                    writeJson(res, 200, sanitizeToolOutput({ ok: true, ...result }));
                }
                catch (err) {
                    const status = err instanceof VaultManagerError ? err.httpStatus : 500;
                    const msg = err instanceof Error ? err.message : String(err);
                    writeJson(res, status, sanitizeToolOutput({ error: msg }));
                }
                return;
            }
            if (req.method === "POST" && pathname === "/api/vaults/delete") {
                const startTime = Date.now();
                try {
                    const rawBody = await readBodyBuffer(req, 64 * 1024);
                    let parsed = {};
                    if (rawBody.length > 0) {
                        try {
                            parsed = JSON.parse(rawBody.toString("utf8"));
                        }
                        catch {
                            writeJson(res, 400, sanitizeToolOutput({ error: "Invalid JSON body" }));
                            return;
                        }
                    }
                    const result = await deleteVaultProject({
                        id: String(parsed.id || ""),
                        confirm: parsed.confirm === true,
                        force: parsed.force === true,
                        vaultRoot
                    });
                    bus.capture({
                        type: "system",
                        kind: "write",
                        ok: true,
                        durationMs: Date.now() - startTime,
                        summary: `vault delete ${result.id}`,
                        method: "POST",
                        path: "/api/vaults/delete",
                        statusCode: 200
                    });
                    writeJson(res, 200, sanitizeToolOutput(result));
                }
                catch (err) {
                    const status = err instanceof VaultManagerError ? err.httpStatus : 500;
                    const msg = err instanceof Error ? err.message : String(err);
                    writeJson(res, status, sanitizeToolOutput({ error: msg }));
                }
                return;
            }
            if (req.method === "POST" && pathname === "/api/vaults/sync") {
                const startTime = Date.now();
                try {
                    const rawBody = await readBodyBuffer(req, 64 * 1024);
                    let parsed = {};
                    if (rawBody.length > 0) {
                        try {
                            parsed = JSON.parse(rawBody.toString("utf8"));
                        }
                        catch {
                            writeJson(res, 400, sanitizeToolOutput({ error: "Invalid JSON body" }));
                            return;
                        }
                    }
                    const id = String(parsed.id || "").trim();
                    const direction = String(parsed.direction || "").trim();
                    const dryRun = parsed.dryRun === true;
                    const prefer = parsed.prefer === "remote" ? "remote" : "local";
                    if (!id || id.toLowerCase() === "all") {
                        writeJson(res, 400, sanitizeToolOutput({ error: "id is required and must not be all" }));
                        return;
                    }
                    if (direction !== "pull" && direction !== "push" && direction !== "both") {
                        writeJson(res, 400, sanitizeToolOutput({ error: "Invalid direction; expected pull, push, or both" }));
                        return;
                    }
                    const known = getVaultProjectList(vaultRoot).some((p) => p.id === id);
                    if (!known) {
                        writeJson(res, 400, sanitizeToolOutput({ error: "Unknown project id" }));
                        return;
                    }
                    const { config } = readVaultConfig(vaultRoot);
                    const hybridEnabled = config.mode === "hybrid" && Boolean(config.remote?.url);
                    const gitEnabled = Boolean(config.vaultGit?.enabled) && config.mode !== "remote";
                    if (!hybridEnabled && !gitEnabled) {
                        writeJson(res, 400, sanitizeToolOutput({
                            error: "Sync requires a hybrid remote or vaultGit.enabled"
                        }));
                        return;
                    }
                    let payload = { ok: true, id, direction };
                    let syncOk = true;
                    if (direction === "both") {
                        const report = await syncDual({
                            trigger: "sync",
                            projectId: id,
                            dryRun,
                            prefer,
                            vaultRoot
                        });
                        syncOk = report.ok;
                        const errs = [];
                        if (report.hybrid && !report.hybrid.ok && report.hybrid.error) {
                            errs.push(`Hybrid: ${report.hybrid.error}`);
                        }
                        if (report.vaultGit && !report.vaultGit.ok && report.vaultGit.error) {
                            errs.push(`Vault-git: ${report.vaultGit.error}`);
                        }
                        const syncError = errs.length > 0 ? errs.join("; ") : (!syncOk ? "Dual sync failed" : undefined);
                        payload = {
                            ok: syncOk,
                            id,
                            direction,
                            hybrid: report.hybrid,
                            vaultGit: report.vaultGit,
                            ...(syncError ? { error: syncError } : {})
                        };
                    }
                    else if (direction === "pull") {
                        if (!hybridEnabled) {
                            writeJson(res, 400, sanitizeToolOutput({ error: "Pull requires hybrid mode with a remote URL" }));
                            return;
                        }
                        try {
                            const pulled = await pullHybridProject(vaultRoot, id, undefined, undefined, dryRun, prefer);
                            payload = { ok: true, id, direction, hybrid: { ok: true, pulled } };
                        }
                        catch (err) {
                            syncOk = false;
                            const msg = err instanceof Error ? err.message : String(err);
                            payload = { ok: false, id, direction, hybrid: { ok: false, error: msg }, error: msg };
                        }
                    }
                    else {
                        if (hybridEnabled) {
                            try {
                                const pushed = await pushHybridProject(vaultRoot, id, undefined, undefined, dryRun, undefined, undefined, prefer);
                                payload.hybrid = { ok: true, pushed };
                            }
                            catch (err) {
                                syncOk = false;
                                const msg = err instanceof Error ? err.message : String(err);
                                payload.hybrid = { ok: false, error: msg };
                                payload.error = msg;
                            }
                        }
                        if (gitEnabled) {
                            const vg = await flushVaultGit(vaultRoot, { dryRun, trigger: "sync" });
                            payload.vaultGit = vg;
                            if (!vg.ok) {
                                syncOk = false;
                                const vgErr = vg.error || vg.message || "vault-git sync failed";
                                payload.error = payload.error ? `${String(payload.error)}; Vault-git: ${vgErr}` : vgErr;
                            }
                        }
                        payload.ok = syncOk;
                    }
                    const statusCode = syncOk ? 200 : 502;
                    bus.capture({
                        type: "system",
                        kind: "write",
                        ok: syncOk,
                        durationMs: Date.now() - startTime,
                        summary: `vault sync ${direction} ${id}`,
                        method: "POST",
                        path: "/api/vaults/sync",
                        statusCode
                    });
                    writeJson(res, statusCode, sanitizeToolOutput(payload));
                }
                catch (err) {
                    const status = err instanceof VaultManagerError ? err.httpStatus : 500;
                    const msg = err instanceof Error ? err.message : String(err);
                    writeJson(res, status, sanitizeToolOutput({ error: msg }));
                }
                return;
            }
            if (req.method === "GET" && pathname === "/api/records/search") {
                const project = url.searchParams.get("project") || undefined;
                const kind = url.searchParams.get("kind") || undefined;
                const sortRaw = url.searchParams.get("sort") || "relevance";
                const sort = sortRaw === "occurrences" || sortRaw === "updated" || sortRaw === "hits" || sortRaw === "relevance"
                    ? sortRaw
                    : "relevance";
                const limit = url.searchParams.get("limit")
                    ? Number(url.searchParams.get("limit"))
                    : 50;
                const query = url.searchParams.get("q") || "";
                const explain = url.searchParams.get("explain") === "true";
                const crossProject = url.searchParams.get("crossProject") === "true" || !project || project === "all";
                const includeExpired = url.searchParams.get("includeExpired") === "true";
                const asOf = url.searchParams.get("asOf") || undefined;
                const hits = searchIndex({
                    vaultRoot,
                    projectId: project && project !== "all" ? project : undefined,
                    crossProject,
                    kinds: kind ? [kind] : undefined,
                    sort: sort,
                    limit: Number.isFinite(limit) && limit > 0 ? limit : 50,
                    query,
                    explain,
                    includeExpired,
                    asOf
                });
                writeGuardedJson(res, 200, { hits });
                return;
            }
            if (req.method === "GET" && pathname === "/api/records") {
                const project = url.searchParams.get("project") || undefined;
                const kind = url.searchParams.get("kind") || undefined;
                const sortRaw = url.searchParams.get("sort") || "hits";
                const sort = sortRaw === "occurrences" || sortRaw === "updated" || sortRaw === "hits"
                    ? sortRaw
                    : "hits";
                const limit = url.searchParams.get("limit")
                    ? Number(url.searchParams.get("limit"))
                    : 200;
                const hideExpired = url.searchParams.get("hideExpired") !== "false";
                const asOf = url.searchParams.get("asOf") || undefined;
                const records = listMemoryRecords({
                    vaultRoot,
                    projectId: project && project !== "all" ? project : undefined,
                    kind: kind || undefined,
                    sort,
                    limit: Number.isFinite(limit) && limit > 0 ? limit : 200,
                    hideExpired,
                    asOf
                });
                writeGuardedJson(res, 200, { records });
                return;
            }
            if (req.method === "GET" && pathname === "/api/records/links") {
                const recordId = url.searchParams.get("id");
                if (!recordId) {
                    writeJson(res, 400, sanitizeToolOutput({ error: "Query parameter 'id' is required" }));
                    return;
                }
                const graph = getRecordLinkGraph(recordId, vaultRoot, url.searchParams.get("project") || undefined);
                writeJson(res, 200, sanitizeToolOutput({ id: recordId, ...graph }));
                return;
            }
            if (req.method === "POST" && pathname === "/api/records/feedback") {
                const startTime = Date.now();
                try {
                    const rawBody = await readBodyBuffer(req, 64 * 1024);
                    let parsed = {};
                    if (rawBody.length > 0) {
                        parsed = JSON.parse(rawBody.toString("utf8"));
                    }
                    if (!parsed.id || !parsed.feedback) {
                        writeJson(res, 400, sanitizeToolOutput({ error: "Body requires id and feedback" }));
                        return;
                    }
                    const result = await submitMemoryFeedback({
                        id: parsed.id,
                        feedback: parsed.feedback,
                        projectId: parsed.projectId,
                        vaultRoot
                    });
                    recordTelemetry({
                        category: "http_endpoint",
                        operation: "memory_feedback",
                        durationMs: Date.now() - startTime,
                        success: true,
                        vaultRoot,
                        metadata: { recordId: parsed.id, feedback: parsed.feedback }
                    });
                    writeJson(res, 200, sanitizeToolOutput(result));
                }
                catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    const status = msg.includes("Record not found") ? 404 : 400;
                    writeJson(res, status, sanitizeToolOutput({ error: msg }));
                }
                return;
            }
            if (req.method === "GET" && pathname === "/api/wiki") {
                try {
                    const project = url.searchParams.get("project");
                    const payload = readWikiFile(project, vaultRoot);
                    const sanitizedWiki = sanitizeToolOutput({ markdown: payload.markdown });
                    const safeMarkdown = typeof sanitizedWiki.markdown === "string" ? sanitizedWiki.markdown : "";
                    const renderedHtml = payload.exists
                        ? wrapWikiH2Html(renderPromptMarkdownHtml(safeMarkdown))
                        : "";
                    writeGuardedJson(res, 200, { ...payload, markdown: safeMarkdown, renderedHtml });
                }
                catch (err) {
                    if (err instanceof WikiError) {
                        writeJson(res, err.httpStatus, sanitizeToolOutput({ error: err.message }));
                        return;
                    }
                    writeJson(res, 500, sanitizeToolOutput({ error: err instanceof Error ? err.message : String(err) }));
                }
                return;
            }
            if (req.method === "GET" && pathname === "/api/wiki/section") {
                try {
                    const project = url.searchParams.get("project");
                    const sectionId = url.searchParams.get("id");
                    const payload = readWikiSection(project, sectionId, vaultRoot);
                    writeGuardedJson(res, 200, payload);
                }
                catch (err) {
                    if (err instanceof WikiError) {
                        writeJson(res, err.httpStatus, sanitizeToolOutput({ error: err.message }));
                        return;
                    }
                    writeJson(res, 500, sanitizeToolOutput({ error: err instanceof Error ? err.message : String(err) }));
                }
                return;
            }
            if (req.method === "POST" && pathname === "/api/wiki/regenerate") {
                const startTime = Date.now();
                try {
                    const rawBody = await readBodyBuffer(req, 1024 * 1024);
                    let parsed = {};
                    if (rawBody.length > 0) {
                        try {
                            parsed = JSON.parse(rawBody.toString("utf8"));
                        }
                        catch {
                            writeJson(res, 400, sanitizeToolOutput({ error: "Invalid JSON body" }));
                            return;
                        }
                    }
                    const result = await regenerateWiki({
                        projectId: parsed.projectId,
                        vaultRoot,
                        polishWikiMarkdown: resolveWikiPolishFromVault(vaultRoot)
                    });
                    bus.capture({
                        type: "system",
                        kind: "write",
                        ok: true,
                        durationMs: Date.now() - startTime,
                        summary: `wiki regenerated ${result.projectId}`,
                        projectId: result.projectId,
                        method: "POST",
                        path: "/api/wiki/regenerate",
                        statusCode: 200
                    });
                    // Single-observe: emitWikiOps already emitted ai.wiki.ok/fail via the
                    // activity bus; a second capture here would duplicate the event.
                    writeJson(res, 200, sanitizeToolOutput(result));
                }
                catch (err) {
                    if (err instanceof WikiError) {
                        writeJson(res, err.httpStatus, sanitizeToolOutput({ error: err.message }));
                        return;
                    }
                    writeJson(res, 500, sanitizeToolOutput({ error: err instanceof Error ? err.message : String(err) }));
                }
                return;
            }
            if (req.method === "POST" && pathname === "/api/vaults/export") {
                const startTime = Date.now();
                let targetProjectId = "";
                try {
                    const rawBody = await readBodyBuffer(req, 1024 * 1024);
                    let parsed = {};
                    if (rawBody.length > 0) {
                        try {
                            parsed = JSON.parse(rawBody.toString("utf8"));
                        }
                        catch {
                            logErrorReport({
                                subsystem: "status-server",
                                port,
                                host,
                                method: "POST",
                                endpoint: "/api/vaults/export",
                                error: "Invalid JSON body"
                            }, { vaultRoot, logPath: errorLogPath });
                            writeJson(res, 400, { error: "Invalid JSON body" });
                            return;
                        }
                    }
                    targetProjectId = parsed.projectId || "";
                    if (!targetProjectId) {
                        if (parsed.confirmFullBackup !== true) {
                            writeJson(res, 400, { error: "confirmFullBackup required for full backup" });
                            return;
                        }
                        const exportResult = await exportVault({
                            vaultRoot,
                            password: parsed.password || undefined
                        });
                        if (!exportResult.payload) {
                            throw new Error("Export yielded empty payload");
                        }
                        const zipBuffer = packVaultZip(exportResult.payload);
                        const timestamp = backupTimestampSuffix();
                        const filename = `spec-memo-vault-full-${timestamp}.zip`;
                        bus.capture({
                            type: "system",
                            kind: "write",
                            ok: true,
                            durationMs: Date.now() - startTime,
                            summary: `export full vault (${exportResult.recordsCount} records, ${exportResult.projectsCount} projects)`
                        });
                        setCorsHeaders(res);
                        res.writeHead(200, {
                            "Content-Type": "application/zip",
                            "Content-Disposition": `attachment; filename="${filename}"`,
                            "Content-Length": zipBuffer.length
                        });
                        res.end(zipBuffer);
                        return;
                    }
                    if (typeof targetProjectId !== "string") {
                        writeJson(res, 400, { error: "Unknown projectId" });
                        return;
                    }
                    const projects = getVaultProjectList(vaultRoot);
                    if (!projects.some((p) => p.id === targetProjectId)) {
                        logErrorReport({
                            subsystem: "status-server",
                            port,
                            host,
                            method: "POST",
                            endpoint: "/api/vaults/export",
                            error: `Unknown projectId: ${targetProjectId}`,
                            projectId: targetProjectId
                        }, { vaultRoot, logPath: errorLogPath });
                        writeJson(res, 400, { error: "Unknown projectId" });
                        return;
                    }
                    const exportResult = await exportVault({
                        vaultRoot,
                        projectId: targetProjectId,
                        password: parsed.password || undefined
                    });
                    if (!exportResult.payload) {
                        throw new Error("Export yielded empty payload");
                    }
                    const zipBuffer = packVaultZip(exportResult.payload);
                    const timestamp = backupTimestampSuffix();
                    const filename = `spec-memo-vault-${targetProjectId}-${timestamp}.zip`;
                    bus.capture({
                        type: "system",
                        kind: "write",
                        ok: true,
                        durationMs: Date.now() - startTime,
                        summary: `export vault ${targetProjectId} (${exportResult.recordsCount} records)`,
                        projectId: targetProjectId
                    });
                    setCorsHeaders(res);
                    res.writeHead(200, {
                        "Content-Type": "application/zip",
                        "Content-Disposition": `attachment; filename="${filename}"`,
                        "Content-Length": zipBuffer.length
                    });
                    res.end(zipBuffer);
                }
                catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    logErrorReport({
                        subsystem: "status-server",
                        port,
                        host,
                        method: "POST",
                        endpoint: "/api/vaults/export",
                        error: err,
                        projectId: targetProjectId || undefined
                    }, { vaultRoot, logPath: errorLogPath });
                    bus.capture({
                        type: "system",
                        kind: "write",
                        ok: false,
                        durationMs: Date.now() - startTime,
                        summary: `export vault ${targetProjectId || "unknown"} failed: ${msg}`,
                        projectId: targetProjectId || undefined
                    });
                    writeJson(res, 500, { error: msg });
                }
                return;
            }
            if (req.method === "POST" && pathname === "/api/vaults/import") {
                const startTime = Date.now();
                const maxImportBytes = 64 * 1024 * 1024; // 64 MiB
                const contentType = req.headers["content-type"] || "";
                const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
                if (!boundaryMatch) {
                    logErrorReport({
                        subsystem: "status-server",
                        port,
                        host,
                        method: "POST",
                        endpoint: "/api/vaults/import",
                        error: "Content-Type must be multipart/form-data with boundary."
                    }, { vaultRoot, logPath: errorLogPath });
                    writeJson(res, 400, { ok: false, error: "Content-Type must be multipart/form-data with boundary." });
                    return;
                }
                const boundary = (boundaryMatch[1] || boundaryMatch[2]).trim();
                try {
                    const rawBody = await readBodyBuffer(req, maxImportBytes);
                    const parsed = parseMultipartFormData(rawBody, boundary);
                    const archiveFile = parsed.files["archive"];
                    if (!archiveFile || !archiveFile.data || archiveFile.data.length === 0) {
                        logErrorReport({
                            subsystem: "status-server",
                            port,
                            host,
                            method: "POST",
                            endpoint: "/api/vaults/import",
                            error: "Missing archive file"
                        }, { vaultRoot, logPath: errorLogPath });
                        writeJson(res, 400, { ok: false, error: "Missing archive file" });
                        return;
                    }
                    const archiveBuf = archiveFile.data;
                    if (archiveBuf.length < 4 ||
                        archiveBuf[0] !== 0x50 ||
                        archiveBuf[1] !== 0x4b ||
                        archiveBuf[2] !== 0x03 ||
                        archiveBuf[3] !== 0x04) {
                        logErrorReport({
                            subsystem: "status-server",
                            port,
                            host,
                            method: "POST",
                            endpoint: "/api/vaults/import",
                            error: "Invalid archive format: expected ZIP file"
                        }, { vaultRoot, logPath: errorLogPath });
                        writeJson(res, 400, { ok: false, error: "Invalid archive format: expected ZIP file" });
                        return;
                    }
                    let jsonPayload;
                    try {
                        jsonPayload = unpackVaultZip(archiveBuf);
                    }
                    catch (e) {
                        const unpackMsg = e instanceof Error ? e.message : String(e);
                        logErrorReport({
                            subsystem: "status-server",
                            port,
                            host,
                            method: "POST",
                            endpoint: "/api/vaults/import",
                            error: unpackMsg
                        }, { vaultRoot, logPath: errorLogPath });
                        writeJson(res, 400, { ok: false, error: unpackMsg });
                        return;
                    }
                    const password = parsed.fields["password"] || undefined;
                    const importResult = await importVault({
                        vaultRoot,
                        payload: jsonPayload,
                        password,
                        overwrite: true
                    });
                    const isSingle = importResult.restoredProjects.length === 1;
                    const targetProj = isSingle ? importResult.restoredProjects[0] : undefined;
                    bus.capture({
                        type: "system",
                        kind: "write",
                        ok: true,
                        durationMs: Date.now() - startTime,
                        summary: `import vault (${importResult.restoredRecordsCount} records, ${importResult.restoredProjectsCount} projects)`,
                        projectId: targetProj
                    });
                    writeJson(res, 200, {
                        ok: true,
                        restoredProjectsCount: importResult.restoredProjectsCount,
                        restoredRecordsCount: importResult.restoredRecordsCount,
                        restoredProjects: importResult.restoredProjects
                    });
                }
                catch (err) {
                    const statusCode = err?.statusCode === 413 ? 413 : 400;
                    const msg = err instanceof Error ? err.message : String(err);
                    logErrorReport({
                        subsystem: "status-server",
                        port,
                        host,
                        method: "POST",
                        endpoint: "/api/vaults/import",
                        error: err
                    }, { vaultRoot, logPath: errorLogPath });
                    bus.capture({
                        type: "system",
                        kind: "write",
                        ok: false,
                        durationMs: Date.now() - startTime,
                        summary: `import vault failed: ${msg}`
                    });
                    writeJson(res, statusCode, { ok: false, error: msg });
                }
                return;
            }
            if (req.method === "GET" && pathname === "/api/vaults/backups") {
                try {
                    const parsedFilters = parseBackupListFilters(url);
                    if ("error" in parsedFilters) {
                        writeJson(res, 400, { ok: false, error: parsedFilters.error });
                        return;
                    }
                    const backups = listBackups(vaultRoot, parsedFilters);
                    writeJson(res, 200, sanitizeToolOutput({ ok: true, backups }));
                }
                catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    writeJson(res, 500, { ok: false, error: msg });
                }
                return;
            }
            const backupFileMatch = pathname.match(/^\/api\/vaults\/backups\/([^/]+)(\/inspect)?$/);
            if (backupFileMatch) {
                const rawFilename = decodeURIComponent(backupFileMatch[1]);
                const isInspect = backupFileMatch[2] === "/inspect";
                if ((req.method === "GET" || req.method === "POST") && isInspect) {
                    try {
                        let password;
                        if (req.method === "POST") {
                            const rawBody = await readBodyBuffer(req, 64 * 1024);
                            if (rawBody.length > 0) {
                                let parsed;
                                try {
                                    parsed = JSON.parse(rawBody.toString("utf8"));
                                }
                                catch {
                                    writeJson(res, 400, { ok: false, error: "Invalid JSON body" });
                                    return;
                                }
                                if (typeof parsed.password === "string" && parsed.password) {
                                    password = parsed.password;
                                }
                            }
                        }
                        else if (url.searchParams.has("password")) {
                            writeJson(res, 400, { ok: false, error: "Password must be sent in the POST JSON body, not the query string." });
                            return;
                        }
                        const result = inspectBackup(rawFilename, { vaultRoot, password });
                        writeJson(res, 200, sanitizeToolOutput(result));
                    }
                    catch (err) {
                        const code = err.code;
                        const msg = err instanceof Error ? err.message : String(err);
                        if (code === "BACKUP_DECRYPT_FAILED") {
                            writeJson(res, 401, { ok: false, error: msg });
                            return;
                        }
                        if (code === "BACKUP_NOT_FOUND") {
                            writeJson(res, 404, { ok: false, error: msg });
                            return;
                        }
                        if (msg.includes("Invalid backup filename") || msg.includes("escapes")) {
                            writeJson(res, 400, { ok: false, error: msg });
                            return;
                        }
                        writeJson(res, 400, { ok: false, error: msg });
                    }
                    return;
                }
                if (req.method === "GET" && !isInspect) {
                    try {
                        const fullPath = resolveBackupPath(vaultRoot, rawFilename);
                        if (!fs.existsSync(fullPath)) {
                            writeJson(res, 404, { ok: false, error: "Backup not found" });
                            return;
                        }
                        const safeName = path.basename(fullPath);
                        const contentType = safeName.endsWith(".json")
                            ? "application/json"
                            : "application/zip";
                        setCorsHeaders(res);
                        res.writeHead(200, {
                            "Content-Type": contentType,
                            "Content-Disposition": `attachment; filename="${safeName}"`
                        });
                        fs.createReadStream(fullPath).pipe(res);
                    }
                    catch (err) {
                        const msg = err instanceof Error ? err.message : String(err);
                        writeJson(res, 400, { ok: false, error: msg });
                    }
                    return;
                }
                if (req.method === "DELETE" && !isInspect) {
                    const startTime = Date.now();
                    try {
                        const rawBody = await readBodyBuffer(req, 64 * 1024);
                        let parsed = {};
                        if (rawBody.length > 0) {
                            try {
                                parsed = JSON.parse(rawBody.toString("utf8"));
                            }
                            catch {
                                writeJson(res, 400, { ok: false, error: "Invalid JSON body" });
                                return;
                            }
                        }
                        if (parsed.confirm !== true) {
                            writeJson(res, 400, { ok: false, error: "Delete confirmation required (confirm: true)." });
                            return;
                        }
                        const result = await deleteBackup(rawFilename, vaultRoot);
                        bus.capture({
                            type: "system",
                            kind: "write",
                            ok: true,
                            durationMs: Date.now() - startTime,
                            summary: `backup deleted ${result.filename}`
                        });
                        writeJson(res, 200, sanitizeToolOutput({ ok: true, filename: result.filename }));
                    }
                    catch (err) {
                        const code = err.code;
                        const msg = err instanceof Error ? err.message : String(err);
                        if (code === "BACKUP_NOT_FOUND") {
                            writeJson(res, 404, { ok: false, error: msg });
                            return;
                        }
                        writeJson(res, 400, { ok: false, error: msg });
                    }
                    return;
                }
            }
            if (req.method === "POST" && pathname === "/api/vaults/backups") {
                const startTime = Date.now();
                try {
                    const rawBody = await readBodyBuffer(req, 1024 * 1024);
                    let parsed = {};
                    if (rawBody.length > 0) {
                        try {
                            parsed = JSON.parse(rawBody.toString("utf8"));
                        }
                        catch {
                            writeJson(res, 400, { ok: false, error: "Invalid JSON body" });
                            return;
                        }
                    }
                    const targetProjectId = parsed.projectId || "";
                    if (!targetProjectId) {
                        if (parsed.confirmFullBackup !== true) {
                            writeJson(res, 400, { error: "confirmFullBackup required for full backup" });
                            return;
                        }
                    }
                    else {
                        const projects = getVaultProjectList(vaultRoot);
                        if (!projects.some((p) => p.id === targetProjectId)) {
                            writeJson(res, 400, { error: "Unknown projectId" });
                            return;
                        }
                    }
                    const result = await persistVaultBackup({
                        vaultRoot,
                        projectId: targetProjectId || undefined,
                        password: parsed.password || undefined
                    });
                    bus.capture({
                        type: "system",
                        kind: "write",
                        ok: true,
                        durationMs: Date.now() - startTime,
                        summary: `backup created ${result.filename} (${result.recordCount} records, ${result.projectIds.length} projects)`
                    });
                    writeJson(res, 200, sanitizeToolOutput({
                        ok: true,
                        filename: result.filename,
                        size: result.size,
                        recordCount: result.recordCount,
                        projectIds: result.projectIds,
                        encrypted: result.encrypted
                    }));
                }
                catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    logErrorReport({
                        subsystem: "status-server",
                        port,
                        host,
                        method: "POST",
                        endpoint: "/api/vaults/backups",
                        error: err
                    }, { vaultRoot, logPath: errorLogPath });
                    bus.capture({
                        type: "system",
                        kind: "write",
                        ok: false,
                        durationMs: Date.now() - startTime,
                        summary: `backup create failed: ${msg}`
                    });
                    writeJson(res, 500, { ok: false, error: msg });
                }
                return;
            }
            if (req.method === "POST" && pathname === "/api/vaults/reset") {
                const startTime = Date.now();
                try {
                    const rawBody = await readBodyBuffer(req, 1024 * 1024);
                    let parsed = {};
                    if (rawBody.length > 0) {
                        try {
                            parsed = JSON.parse(rawBody.toString("utf8"));
                        }
                        catch {
                            writeJson(res, 400, { ok: false, error: "Invalid JSON body" });
                            return;
                        }
                    }
                    if (parsed.confirm !== true) {
                        writeJson(res, 400, { ok: false, error: "Reset confirmation required (confirm: true)." });
                        return;
                    }
                    const resetResult = await resetVault({
                        vaultRoot,
                        projectId: parsed.projectId || undefined,
                        all: parsed.all ?? (!parsed.projectId),
                        password: parsed.password || undefined
                    });
                    bus.capture({
                        type: "system",
                        kind: "write",
                        ok: true,
                        durationMs: Date.now() - startTime,
                        summary: `vault reset: created backup ${resetResult.backupFilename}, wiped ${resetResult.wipedRecordsCount} records across ${resetResult.wipedProjectsCount} projects`,
                        projectId: resetResult.projectId
                    });
                    writeJson(res, 200, sanitizeToolOutput({
                        ok: true,
                        projectId: resetResult.projectId,
                        backupFilename: resetResult.backupFilename,
                        backupPath: resetResult.backupPath,
                        wipedProjectsCount: resetResult.wipedProjectsCount,
                        wipedRecordsCount: resetResult.wipedRecordsCount,
                        rebuiltFts: resetResult.rebuiltFts
                    }));
                }
                catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    logErrorReport({
                        subsystem: "status-server",
                        port,
                        host,
                        method: "POST",
                        endpoint: "/api/vaults/reset",
                        error: err
                    }, { vaultRoot, logPath: errorLogPath });
                    bus.capture({
                        type: "system",
                        kind: "write",
                        ok: false,
                        durationMs: Date.now() - startTime,
                        summary: `vault reset failed: ${msg}`
                    });
                    writeJson(res, 500, { ok: false, error: msg });
                }
                return;
            }
            if (req.method === "POST" && pathname === "/api/vaults/restore") {
                const startTime = Date.now();
                try {
                    const ct = String(req.headers["content-type"] || "");
                    let archivePath;
                    let payload;
                    let password;
                    let overwrite = true;
                    if (ct.includes("multipart/form-data")) {
                        const boundaryMatch = ct.match(/boundary=([^;]+)/i);
                        if (!boundaryMatch) {
                            writeJson(res, 400, { ok: false, error: "Missing multipart boundary" });
                            return;
                        }
                        const bodyBuf = await readBodyBuffer(req, 50 * 1024 * 1024);
                        const parsed = parseMultipartFormData(bodyBuf, boundaryMatch[1]);
                        const fileEntry = parsed.files["archive"] || parsed.files["file"] || Object.values(parsed.files)[0];
                        if (!fileEntry) {
                            writeJson(res, 400, { ok: false, error: "Missing archive file in multipart form" });
                            return;
                        }
                        const fileBuf = fileEntry.data;
                        if ((fileBuf.length >= 4 && fileBuf[0] === 0x50 && fileBuf[1] === 0x4b && fileBuf[2] === 0x03 && fileBuf[3] === 0x04) ||
                            (fileEntry.filename && fileEntry.filename.toLowerCase().endsWith(".zip"))) {
                            payload = unpackVaultZip(fileBuf);
                        }
                        else {
                            payload = fileBuf.toString("utf8");
                        }
                        password = parsed.fields["password"] || undefined;
                        if (parsed.fields["overwrite"] !== undefined) {
                            overwrite = parsed.fields["overwrite"] !== "false";
                        }
                    }
                    else {
                        const rawBody = await readBodyBuffer(req, 1024 * 1024);
                        let parsed = {};
                        if (rawBody.length > 0) {
                            try {
                                parsed = JSON.parse(rawBody.toString("utf8"));
                            }
                            catch {
                                writeJson(res, 400, { ok: false, error: "Invalid JSON body" });
                                return;
                            }
                        }
                        if (parsed.backupFilename) {
                            const safeFn = path.basename(parsed.backupFilename);
                            const backupsDir = path.join(vaultRoot, "backups");
                            archivePath = path.join(backupsDir, safeFn);
                        }
                        else if (parsed.archivePath) {
                            const resolved = path.resolve(parsed.archivePath);
                            const allowedRoots = [
                                path.join(vaultRoot, "backups"),
                                vaultRoot
                            ];
                            if (!allowedRoots.some((root) => isPathInside(resolved, root))) {
                                writeJson(res, 400, { ok: false, error: "archivePath must be inside the vault or backups directory" });
                                return;
                            }
                            archivePath = resolved;
                        }
                        else {
                            writeJson(res, 400, { ok: false, error: "Either backupFilename, archivePath, or multipart file must be provided." });
                            return;
                        }
                        password = parsed.password || undefined;
                        if (parsed.overwrite !== undefined) {
                            overwrite = parsed.overwrite;
                        }
                    }
                    const importResult = await importVault({
                        vaultRoot,
                        archivePath,
                        payload,
                        password,
                        overwrite
                    });
                    bus.capture({
                        type: "system",
                        kind: "write",
                        ok: true,
                        durationMs: Date.now() - startTime,
                        summary: `restore vault (${importResult.restoredRecordsCount} records across ${importResult.restoredProjectsCount} projects)`
                    });
                    writeJson(res, 200, {
                        ok: true,
                        restoredProjectsCount: importResult.restoredProjectsCount,
                        restoredRecordsCount: importResult.restoredRecordsCount,
                        restoredProjects: importResult.restoredProjects,
                        rebuiltFts: importResult.rebuiltFts
                    });
                }
                catch (err) {
                    const statusCode = err?.statusCode === 413 ? 413 : 400;
                    const msg = err instanceof Error ? err.message : String(err);
                    logErrorReport({
                        subsystem: "status-server",
                        port,
                        host,
                        method: "POST",
                        endpoint: "/api/vaults/restore",
                        error: err
                    }, { vaultRoot, logPath: errorLogPath });
                    bus.capture({
                        type: "system",
                        kind: "write",
                        ok: false,
                        durationMs: Date.now() - startTime,
                        summary: `restore vault failed: ${msg}`
                    });
                    writeJson(res, statusCode, { ok: false, error: msg });
                }
                return;
            }
            if (req.method === "GET" && pathname === "/api/events") {
                const projectFilter = url.searchParams.get("project") || undefined;
                const events = bus.list(projectFilter ? { projectId: projectFilter } : undefined);
                const maxSeq = events.reduce((m, e) => Math.max(m, e.seq), 0);
                writeJson(res, 200, { events, nextSeq: maxSeq + 1 });
                return;
            }
            if (req.method === "GET" && pathname === "/api/events/stream") {
                const projectFilter = url.searchParams.get("project") || undefined;
                const afterSeq = parseAfterSeq(url.searchParams.get("afterSeq"));
                res.writeHead(200, {
                    "Content-Type": "text/event-stream; charset=utf-8",
                    "Cache-Control": "no-cache, no-transform",
                    Connection: "keep-alive"
                });
                res.write("\n");
                const snapshot = filterEventsForSnapshot(bus.list(projectFilter ? { projectId: projectFilter } : undefined), projectFilter, afterSeq);
                res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);
                const unsubscribe = bus.subscribe((event) => {
                    if (event.seq <= afterSeq)
                        return;
                    if (!eventMatchesProjectFilter(event, projectFilter))
                        return;
                    try {
                        res.write(`event: activity\ndata: ${JSON.stringify(event)}\n\n`);
                    }
                    catch (streamErr) {
                        logErrorReport({
                            subsystem: "status-server",
                            port,
                            host,
                            endpoint: "/api/events/stream",
                            error: streamErr,
                            context: { phase: "sse_client_write" }
                        }, { vaultRoot, logPath: errorLogPath });
                        unsubscribe();
                    }
                }, projectFilter ? { projectId: projectFilter } : undefined);
                req.on("close", () => {
                    unsubscribe();
                });
                return;
            }
            // --- Handoff endpoints (AC16) ---
            if (req.method === "GET" && pathname === "/api/handoffs") {
                const project = url.searchParams.get("project") || undefined;
                if (!project || project === "all") {
                    writeJson(res, 400, { error: "project query parameter is required for handoffs" });
                    return;
                }
                const meta = getProjectMetadata(project, vaultRoot);
                const projectDir = path.join(vaultRoot, "projects", project);
                const { listPendingHandoffs } = await import("./handoff.js");
                const items = fs.existsSync(projectDir) ? listPendingHandoffs(projectDir) : [];
                writeJson(res, 200, sanitizeToolOutput({ items, total: items.length, projectId: project, lastSeenRoot: meta?.lastSeenRoot }));
                return;
            }
            if (req.method === "DELETE" && pathname.startsWith("/api/handoffs/")) {
                const handoffId = decodeURIComponent(pathname.slice("/api/handoffs/".length));
                const project = url.searchParams.get("project") || undefined;
                if (!project || project === "all") {
                    writeJson(res, 400, { error: "project query parameter is required for handoff dismiss" });
                    return;
                }
                const projectDir = path.join(vaultRoot, "projects", project);
                const { dismissHandoffById } = await import("./handoff.js");
                const dismissed = dismissHandoffById(projectDir, handoffId);
                writeJson(res, 200, sanitizeToolOutput({ dismissed, id: handoffId }));
                return;
            }
            // --- Prompt, Session, Activity & Rule Derivation Endpoints ---
            if (req.method === "GET" && pathname === "/api/prompts") {
                const project = url.searchParams.get("project") || undefined;
                const query = url.searchParams.get("query") || undefined;
                const ide = url.searchParams.get("ide") || undefined;
                const model = url.searchParams.get("model") || undefined;
                const agent = url.searchParams.get("agent") || undefined;
                const sessionId = url.searchParams.get("sessionId") || url.searchParams.get("session") || undefined;
                const taskSlug = url.searchParams.get("taskSlug") || url.searchParams.get("slug") || undefined;
                const client = url.searchParams.get("client") || undefined;
                const billable = url.searchParams.has("billable") ? url.searchParams.get("billable") === "true" : undefined;
                const since = url.searchParams.get("since") || undefined;
                const until = url.searchParams.get("until") || undefined;
                const tag = url.searchParams.get("tag") || undefined;
                const limit = url.searchParams.get("limit") ? Number(url.searchParams.get("limit")) : 20;
                const offset = url.searchParams.get("offset") ? Number(url.searchParams.get("offset")) : 0;
                const sort = url.searchParams.get("sort") || "date-desc";
                const crossProject = url.searchParams.get("crossProject") === "true" || !project || project === "all";
                const listOpts = {
                    vaultRoot,
                    projectId: project && project !== "all" ? project : undefined,
                    crossProject,
                    query,
                    ide,
                    model,
                    agent,
                    sessionId,
                    taskSlug,
                    client,
                    billable,
                    since,
                    until,
                    tags: tag ? [tag] : undefined,
                    limit,
                    offset,
                    sort
                };
                const result = query && query.trim() ? searchPrompts(listOpts) : listPrompts(listOpts);
                writeGuardedJson(res, 200, result);
                return;
            }
            if (req.method === "GET" && pathname.startsWith("/api/prompts/sessions/") && pathname.endsWith("/export")) {
                const parts = pathname.slice("/api/prompts/sessions/".length).split("/");
                const sessionId = parts[0];
                const project = url.searchParams.get("project") || undefined;
                if (!project || project === "all") {
                    writeJson(res, 400, { error: "project query parameter is required for session export" });
                    return;
                }
                const story = await exportSessionStory({
                    sessionId,
                    vaultRoot,
                    projectId: project
                });
                setCorsHeaders(res);
                res.writeHead(200, {
                    "Content-Type": "text/markdown; charset=utf-8",
                    "Content-Disposition": `attachment; filename="session-${sessionId}-story.md"`
                });
                res.end(story.markdown);
                return;
            }
            if (req.method === "GET" && pathname.startsWith("/api/prompts/sessions/")) {
                const sessionId = pathname.slice("/api/prompts/sessions/".length);
                const project = url.searchParams.get("project") || undefined;
                if (!project || project === "all") {
                    writeJson(res, 400, { error: "project query parameter is required for session turns" });
                    return;
                }
                const turns = getSessionTurns({
                    sessionId,
                    vaultRoot,
                    projectId: project
                });
                writeGuardedJson(res, 200, { sessionId, turns });
                return;
            }
            if (req.method === "GET" &&
                pathname.startsWith("/api/prompts/") &&
                !pathname.startsWith("/api/prompts/sessions") &&
                pathname !== "/api/prompts/derive-rules") {
                const id = pathname.slice("/api/prompts/".length);
                const project = url.searchParams.get("project") || undefined;
                if (!project || project === "all") {
                    writeJson(res, 400, { error: "project query parameter is required for prompt detail" });
                    return;
                }
                const record = (await getRecord({ id, kind: "prompt", vaultRoot, projectId: project })) ||
                    (await getRecord({ id, kind: "session", vaultRoot, projectId: project }));
                if (!record) {
                    writeJson(res, 404, { error: `Prompt or session '${id}' not found` });
                    return;
                }
                const redactedRecord = sanitizeToolOutput(record);
                const redactedBody = typeof redactedRecord.body === "string" ? redactedRecord.body : "";
                writeJson(res, 200, fenceStatusPayload({
                    ok: true,
                    record: redactedRecord,
                    renderedHtml: renderPromptMarkdownHtml(redactedBody),
                    secretsRedacted: redactedBody.includes("[REDACTED")
                }));
                return;
            }
            if (req.method === "GET" && pathname === "/api/sessions") {
                const project = url.searchParams.get("project") || undefined;
                const client = url.searchParams.get("client") || undefined;
                const taskSlug = url.searchParams.get("taskSlug") || url.searchParams.get("slug") || undefined;
                const since = url.searchParams.get("since") || undefined;
                const until = url.searchParams.get("until") || undefined;
                const limit = url.searchParams.get("limit") ? Number(url.searchParams.get("limit")) : 20;
                const offset = url.searchParams.get("offset") ? Number(url.searchParams.get("offset")) : 0;
                const crossProject = url.searchParams.get("crossProject") === "true" || !project || project === "all";
                const result = listSessions({
                    vaultRoot,
                    projectId: project && project !== "all" ? project : undefined,
                    crossProject,
                    client,
                    taskSlug,
                    since,
                    until,
                    limit,
                    offset
                });
                writeGuardedJson(res, 200, result);
                return;
            }
            if (req.method === "GET" && pathname === "/api/activity") {
                const project = url.searchParams.get("project") || undefined;
                const client = url.searchParams.get("client") || undefined;
                const since = url.searchParams.get("since") || undefined;
                const until = url.searchParams.get("until") || undefined;
                const crossProject = url.searchParams.get("crossProject") === "true" || !project || project === "all";
                const result = generateActivityReport({
                    vaultRoot,
                    projectId: project && project !== "all" ? project : undefined,
                    crossProject,
                    client,
                    since,
                    until
                });
                writeJson(res, 200, sanitizeToolOutput(result));
                return;
            }
            if (req.method === "POST" && pathname === "/api/prompts/derive-rules") {
                const rawBody = await readBodyBuffer(req, 1024 * 1024);
                let parsed = {};
                if (rawBody.length > 0) {
                    try {
                        parsed = JSON.parse(rawBody.toString("utf8"));
                    }
                    catch {
                        writeJson(res, 400, { error: "Invalid JSON body" });
                        return;
                    }
                }
                if (!parsed.projectId || typeof parsed.projectId !== "string") {
                    writeJson(res, 400, { error: "projectId is required for derive-rules" });
                    return;
                }
                const meta = getProjectMetadata(parsed.projectId, vaultRoot);
                if (!meta?.lastSeenRoot) {
                    writeJson(res, 400, {
                        error: "Project metadata missing lastSeenRoot; bind project via bootstrap first"
                    });
                    return;
                }
                const result = await deriveRulesFromPrompts({
                    vaultRoot,
                    projectId: parsed.projectId,
                    cwd: meta.lastSeenRoot,
                    sessionId: parsed.sessionId,
                    saveTraps: parsed.saveTraps,
                    promote: parsed.promote,
                    format: parsed.format
                });
                if (result.savedTraps?.length) {
                    scheduleHybridPush(vaultRoot, parsed.projectId);
                }
                writeJson(res, 200, { ok: true, result: fenceStatusPayload(sanitizeToolOutput(result)) });
                return;
            }
            // --- AI Ops journal (spec 0057): read-only list + detail, same auth as /api/* ---
            if (req.method === "POST" && pathname === "/api/ai-ops/test") {
                try {
                    const { config: vaultConfig } = readVaultConfig(vaultRoot);
                    const aiConfig = resolveAiConfig(vaultConfig);
                    // Raw (unjournaled) agent: the decorated resolveVaultAiAgent would
                    // emit a second refine row alongside our explicit test row.
                    const agent = aiConfig.enabled === true && aiConfig.provider === "cursor-sdk"
                        ? new CursorSdkVaultAiAgent(aiConfig)
                        : new NoopVaultAiAgent();
                    const collapse = (value) => value.replace(/\s+/g, " ").trim();
                    const started = Date.now();
                    const result = await agent.refineForSearch({
                        id: "hello",
                        kind: "trap",
                        title: "hello",
                        body: "hello",
                        tags: [],
                        pathPatterns: []
                    });
                    const durationMs = Date.now() - started;
                    const response = result.ok
                        ? collapse(JSON.stringify({
                            searchTerms: result.searchTerms ?? [],
                            summary: result.summary ?? null
                        })).slice(0, 2000)
                        : undefined;
                    const error = result.ok
                        ? undefined
                        : collapse(String(result.error || "unknown error")).slice(0, 500);
                    // Force-log through an explicit opsLogEnabled override so a disabled
                    // provider still produces a connectivity row instead of silence.
                    const entryId = recordAiOpsEvent({
                        vaultRoot,
                        config: { ...aiConfig, opsLogEnabled: true },
                        operation: "test",
                        ok: result.ok === true,
                        durationMs,
                        recordId: "hello",
                        provider: aiConfig.provider,
                        model: aiConfig.model,
                        input: { message: "hello" },
                        output: result.ok ? { response } : undefined,
                        error,
                        metadata: { provider: aiConfig.provider, model: aiConfig.model, test: "connectivity" }
                    });
                    writeJson(res, 200, sanitizeToolOutput({
                        ok: result.ok === true,
                        entryId,
                        operation: "test",
                        recordId: "hello",
                        provider: aiConfig.provider,
                        model: aiConfig.model,
                        ...(response !== undefined ? { response } : {}),
                        ...(error !== undefined ? { error } : {}),
                        durationMs
                    }));
                }
                catch (err) {
                    logErrorReport({
                        subsystem: "status-server",
                        port,
                        host,
                        method: req.method,
                        endpoint: "/api/ai-ops/test",
                        error: err
                    }, { vaultRoot, logPath: errorLogPath });
                    const msg = err instanceof Error ? err.message : String(err);
                    writeJson(res, 500, sanitizeToolOutput({ error: msg }));
                }
                return;
            }
            if (req.method === "GET" && pathname === "/api/ai-ops") {
                try {
                    const raw = {};
                    url.searchParams.forEach((value, key) => {
                        if (!(key in raw))
                            raw[key] = value;
                    });
                    const query = parseAiOpsListQuery(raw);
                    const result = listAiOpsEntries(vaultRoot, query);
                    writeJson(res, 200, sanitizeToolOutput({ items: result.items, total: result.total }));
                }
                catch (err) {
                    const statusCode = err instanceof Error && err.statusCode === 400 ? 400 : 500;
                    if (statusCode === 500) {
                        logErrorReport({
                            subsystem: "status-server",
                            port,
                            host,
                            method: req.method,
                            endpoint: "/api/ai-ops",
                            error: err
                        }, { vaultRoot, logPath: errorLogPath });
                    }
                    const msg = err instanceof Error ? err.message : String(err);
                    writeJson(res, statusCode, sanitizeToolOutput({ error: msg }));
                }
                return;
            }
            if (req.method === "GET" && pathname.startsWith("/api/ai-ops/")) {
                try {
                    const id = decodeURIComponent(pathname.slice("/api/ai-ops/".length));
                    if (!id || id.includes("/") || id.includes("\\")) {
                        writeJson(res, 400, sanitizeToolOutput({ error: "Invalid ai-ops id" }));
                        return;
                    }
                    const entry = getAiOpsEntry(vaultRoot, id);
                    if (!entry) {
                        writeJson(res, 404, sanitizeToolOutput({ error: `AI ops entry '${id}' not found` }));
                        return;
                    }
                    writeJson(res, 200, sanitizeToolOutput({ ok: true, entry: sanitizeAiOpsEntry(entry) }));
                }
                catch (err) {
                    logErrorReport({
                        subsystem: "status-server",
                        port,
                        host,
                        method: req.method,
                        endpoint: "/api/ai-ops",
                        error: err
                    }, { vaultRoot, logPath: errorLogPath });
                    const msg = err instanceof Error ? err.message : String(err);
                    writeJson(res, 500, sanitizeToolOutput({ error: msg }));
                }
                return;
            }
            // --- Error logs viewer (spec 0058 + 0061) ---
            if (req.method === "POST" && pathname === "/api/error-logs/delete") {
                try {
                    const rawBody = await readBodyBuffer(req, 64 * 1024);
                    let parsed = {};
                    try {
                        parsed = JSON.parse(rawBody.toString("utf8") || "{}");
                    }
                    catch {
                        writeJson(res, 400, sanitizeToolOutput({ error: "Invalid JSON body" }));
                        return;
                    }
                    const { ids } = parseErrorLogDeleteBody(parsed);
                    const result = await withVaultLock(vaultRoot, () => deleteErrorLogEntries(vaultRoot, ids, errorLogPath));
                    writeJson(res, 200, sanitizeToolOutput(result));
                }
                catch (err) {
                    const statusCode = err.statusCode === 400 ? 400 : 500;
                    if (statusCode === 500) {
                        logErrorReport({
                            subsystem: "status-server",
                            port,
                            host,
                            method: req.method,
                            endpoint: "/api/error-logs/delete",
                            error: err
                        }, { vaultRoot, logPath: errorLogPath });
                    }
                    const msg = err instanceof Error ? err.message : String(err);
                    writeJson(res, statusCode, sanitizeToolOutput({ error: msg }));
                }
                return;
            }
            if (req.method === "GET" && pathname === "/api/error-logs") {
                try {
                    const raw = {};
                    url.searchParams.forEach((value, key) => {
                        if (!(key in raw))
                            raw[key] = value;
                    });
                    const query = parseErrorLogListQuery(raw);
                    const result = listErrorLogEntries(vaultRoot, query, errorLogPath);
                    writeJson(res, 200, sanitizeToolOutput({ items: result.items, total: result.total, truncated: result.truncated }));
                }
                catch (err) {
                    const statusCode = err.statusCode === 400 ? 400 : 500;
                    if (statusCode === 500) {
                        logErrorReport({
                            subsystem: "status-server",
                            port,
                            host,
                            method: req.method,
                            endpoint: "/api/error-logs",
                            error: err
                        }, { vaultRoot, logPath: errorLogPath });
                    }
                    const msg = err instanceof Error ? err.message : String(err);
                    writeJson(res, statusCode, sanitizeToolOutput({ error: msg }));
                }
                return;
            }
            if (req.method === "GET" && pathname.startsWith("/api/error-logs/")) {
                try {
                    const id = decodeURIComponent(pathname.slice("/api/error-logs/".length));
                    if (!id || id.includes("/") || id.includes("\\")) {
                        writeJson(res, 400, sanitizeToolOutput({ error: "Invalid error-log id" }));
                        return;
                    }
                    const entry = getErrorLogEntry(vaultRoot, id, errorLogPath);
                    if (!entry) {
                        writeJson(res, 404, sanitizeToolOutput({ error: `Error log entry '${id}' not found` }));
                        return;
                    }
                    writeJson(res, 200, sanitizeToolOutput({ ok: true, entry }));
                }
                catch (err) {
                    logErrorReport({
                        subsystem: "status-server",
                        port,
                        host,
                        method: req.method,
                        endpoint: "/api/error-logs",
                        error: err
                    }, { vaultRoot, logPath: errorLogPath });
                    const msg = err instanceof Error ? err.message : String(err);
                    writeJson(res, 500, sanitizeToolOutput({ error: msg }));
                }
                return;
            }
            // --- AI assistant config (spec 0058): GET snapshot + PUT provider/model save ---
            if (req.method === "GET" && pathname === "/api/config/ai") {
                try {
                    writeJson(res, 200, sanitizeToolOutput(buildAiConfigSnapshot(vaultRoot)));
                }
                catch (err) {
                    logErrorReport({
                        subsystem: "status-server",
                        port,
                        host,
                        method: req.method,
                        endpoint: "/api/config/ai",
                        error: err
                    }, { vaultRoot, logPath: errorLogPath });
                    const msg = err instanceof Error ? err.message : String(err);
                    writeJson(res, 500, sanitizeToolOutput({ error: msg }));
                }
                return;
            }
            if (req.method === "PUT" && pathname === "/api/config/ai") {
                try {
                    const rawBody = await readBodyBuffer(req, 64 * 1024);
                    let parsed = {};
                    if (rawBody.length > 0) {
                        try {
                            parsed = JSON.parse(rawBody.toString("utf8"));
                        }
                        catch {
                            writeJson(res, 400, sanitizeToolOutput({ error: "Invalid JSON body" }));
                            return;
                        }
                    }
                    let patch;
                    try {
                        patch = parseAiConfigPutBody(parsed);
                    }
                    catch (validationErr) {
                        const msg = validationErr instanceof Error ? validationErr.message : String(validationErr);
                        writeJson(res, 400, sanitizeToolOutput({ error: msg }));
                        return;
                    }
                    // Disk schema only knows cursor-sdk: noop is the UI name for
                    // enabled:false (AC22), so a noop save flips enabled off and keeps
                    // the stored provider untouched. An omitted model preserves the
                    // stored value (updateVaultAiConfig skips undefined fields).
                    if (patch.provider === "noop") {
                        await updateVaultAiConfig(vaultRoot, patch.model === undefined ? { enabled: false } : { enabled: false, model: patch.model });
                    }
                    else {
                        await updateVaultAiConfig(vaultRoot, patch.model === undefined
                            ? { enabled: true, provider: "cursor-sdk" }
                            : { enabled: true, provider: "cursor-sdk", model: patch.model });
                    }
                    writeJson(res, 200, sanitizeToolOutput({ ok: true, ...buildAiConfigSnapshot(vaultRoot) }));
                }
                catch (err) {
                    logErrorReport({
                        subsystem: "status-server",
                        port,
                        host,
                        method: req.method,
                        endpoint: "/api/config/ai",
                        error: err
                    }, { vaultRoot, logPath: errorLogPath });
                    const msg = err instanceof Error ? err.message : String(err);
                    writeJson(res, 500, sanitizeToolOutput({ error: msg }));
                }
                return;
            }
            // --- Home dashboard (spec 0058): counts and health, no live stream ---
            if (req.method === "GET" && pathname === "/api/dashboard") {
                try {
                    const project = url.searchParams.get("project") || undefined;
                    const mcp = options.getMcp?.();
                    const clients = bus.listClients();
                    const payload = buildStatusDashboard(vaultRoot, {
                        projectId: project && project !== "all" ? project : undefined,
                        eventsBuffered: bus.list().length,
                        activeClientsCount: clients.filter((c) => c.active).length,
                        uptimeMs: Date.now() - bus.startedAt,
                        mcpAvailable: mcp?.available === true
                    });
                    writeJson(res, 200, sanitizeToolOutput(payload));
                }
                catch (err) {
                    logErrorReport({
                        subsystem: "status-server",
                        port,
                        host,
                        method: req.method,
                        endpoint: "/api/dashboard",
                        error: err
                    }, { vaultRoot, logPath: errorLogPath });
                    const msg = err instanceof Error ? err.message : String(err);
                    writeJson(res, 500, sanitizeToolOutput({ error: msg }));
                }
                return;
            }
            logErrorReport({
                subsystem: "status-server",
                port,
                host,
                method: req.method,
                endpoint: pathname,
                error: `Route not found: ${req.method} ${pathname}`,
                level: "WARN"
            }, { vaultRoot, logPath: errorLogPath });
            writeJson(res, 404, { error: "Not found" });
        });
        server.on("error", (err) => {
            logErrorReport({
                subsystem: "status-server",
                port,
                host,
                error: err,
                level: "FATAL",
                context: { phase: "server_listen_error" }
            }, { vaultRoot, logPath: errorLogPath });
            reject(err);
        });
        server.listen(port, host, () => {
            const actualPort = server.address().port;
            const serverUrl = `http://${host}:${actualPort}`;
            resolve({
                server,
                port: actualPort,
                host,
                url: serverUrl,
                close: () => new Promise((res) => {
                    if (typeof server.closeAllConnections === "function") {
                        server.closeAllConnections();
                    }
                    server.close(() => res());
                })
            });
        });
    });
}
//# sourceMappingURL=status.js.map