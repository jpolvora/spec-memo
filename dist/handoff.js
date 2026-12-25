import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { withVaultLockSync } from './vault.js';
import { recordTelemetry } from './telemetry.js';
import { createIoGuardError, inspectAgentIo, logIoGuardRefusal } from './io-guard.js';
const HANDOFFS_SUBDIR = '.sync/handoffs';
const OBJECTIVES_SUBDIR = '.sync/objectives';
const SHARED_FILENAME = '_shared.json';
export function resolveGitBranch(cwd) {
    try {
        const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
            cwd,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore']
        }).trim();
        return branch || 'unknown';
    }
    catch {
        return 'unknown';
    }
}
export function resolveOwner(cwd) {
    try {
        const email = execFileSync('git', ['config', 'user.email'], {
            cwd,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore']
        }).trim();
        if (email)
            return email;
        const name = execFileSync('git', ['config', 'user.name'], {
            cwd,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore']
        }).trim();
        if (name)
            return name;
    }
    catch {
        // fall through
    }
    try {
        return os.userInfo().username || 'local';
    }
    catch {
        return 'local';
    }
}
function sanitizeKeyPart(value) {
    return encodeURIComponent(value.replace(/[/\\]/g, '_')).slice(0, 120);
}
function handoffFileName(owner, branch, shared) {
    if (shared)
        return SHARED_FILENAME;
    return `${sanitizeKeyPart(owner)}__${sanitizeKeyPart(branch)}.json`;
}
function handoffsDir(projectDir) {
    const dir = path.join(projectDir, HANDOFFS_SUBDIR);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    return dir;
}
function objectivesDir(projectDir) {
    const dir = path.join(projectDir, OBJECTIVES_SUBDIR);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    return dir;
}
function objectiveFileName(owner, branch) {
    return `${sanitizeKeyPart(owner)}__${sanitizeKeyPart(branch)}.json`;
}
function readHandoffFile(filePath) {
    const parsed = readHandoffFileRaw(filePath);
    if (!parsed || parsed.claimed)
        return null;
    if (!Array.isArray(parsed.nextSteps) || parsed.nextSteps.length === 0)
        return null;
    return parsed;
}
function readHandoffFileRaw(filePath) {
    if (!fs.existsSync(filePath))
        return null;
    try {
        const raw = fs.readFileSync(filePath, 'utf8');
        return JSON.parse(raw);
    }
    catch {
        return null;
    }
}
function writeHandoffFile(filePath, record) {
    fs.writeFileSync(filePath, JSON.stringify(record, null, 2), 'utf8');
}
export function createHandoff(options) {
    const owner = options.payload.owner || resolveOwner(options.cwd);
    const branch = options.payload.branch || resolveGitBranch(options.cwd);
    const shared = Boolean(options.payload.shared);
    const nextSteps = options.payload.nextSteps.filter((s) => typeof s === 'string' && s.trim());
    if (nextSteps.length === 0) {
        throw new Error('handoff.nextSteps must contain at least one non-empty step.');
    }
    const failedApproaches = options.payload.failedApproaches?.filter(Boolean);
    const openQuestions = options.payload.openQuestions?.filter(Boolean);
    // PR#65 round 3: scan every free-text field that lands in the record or the
    // rendered markdown, including owner/branch/harness — not just the steps.
    const handoffText = JSON.stringify({
        nextSteps,
        failedApproaches,
        openQuestions,
        owner,
        branch,
        harness: options.harness,
        shared
    });
    const hit = inspectAgentIo(handoffText);
    if (!hit.ok) {
        logIoGuardRefusal({
            reason: 'handoff refused: prompt-injection tokens',
            flags: hit.flags,
            bodyChars: handoffText.length,
            projectId: options.projectId,
            tool: 'handoff',
            recordId: options.sessionId
        }, { vaultRoot: options.vaultRoot });
        throw createIoGuardError('prompt-injection tokens in handoff payload');
    }
    const record = {
        id: `handoff-${Date.now()}-${randomBytes(3).toString('hex')}`,
        owner,
        branch,
        shared,
        nextSteps,
        failedApproaches,
        openQuestions,
        harness: options.harness,
        createdAt: new Date().toISOString(),
        sessionId: options.sessionId,
        claimed: false
    };
    const dir = handoffsDir(options.projectDir);
    const filePath = path.join(dir, handoffFileName(owner, branch, shared));
    writeHandoffFile(filePath, record);
    recordTelemetry({
        category: 'handoff',
        operation: 'handoff_created',
        durationMs: 0,
        success: true,
        vaultRoot: options.vaultRoot,
        projectId: options.projectId,
        metadata: {
            sessionId: options.sessionId,
            branch,
            owner,
            shared,
            handoffId: record.id
        }
    });
    return record;
}
export function listPendingHandoffs(projectDir) {
    const dir = path.join(projectDir, HANDOFFS_SUBDIR);
    if (!fs.existsSync(dir))
        return [];
    const results = [];
    for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.json'))
            continue;
        const record = readHandoffFile(path.join(dir, name));
        if (record)
            results.push(record);
    }
    return results.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
export function matchEligibleHandoff(handoffs, owner, branch) {
    const ownerBranch = handoffs.filter((h) => !h.claimed &&
        !h.shared &&
        h.owner === owner &&
        h.branch === branch);
    if (ownerBranch.length > 0) {
        return ownerBranch.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    }
    const shared = handoffs.filter((h) => !h.claimed && h.shared);
    if (shared.length > 0) {
        return shared.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    }
    return null;
}
export function peekEligibleHandoff(options) {
    const owner = options.owner || resolveOwner(options.cwd);
    const branch = options.branch || resolveGitBranch(options.cwd);
    const pending = listPendingHandoffs(options.projectDir);
    return matchEligibleHandoff(pending, owner, branch);
}
export function findHandoffFile(projectDir, record) {
    const dir = path.join(projectDir, HANDOFFS_SUBDIR);
    const expected = handoffFileName(record.owner, record.branch, record.shared);
    const candidate = path.join(dir, expected);
    if (fs.existsSync(candidate))
        return candidate;
    for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.json'))
            continue;
        const filePath = path.join(dir, name);
        try {
            const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
            if (parsed.id === record.id)
                return filePath;
        }
        catch {
            // skip malformed
        }
    }
    return null;
}
export function claimHandoff(options) {
    const filePath = findHandoffFile(options.projectDir, options.record);
    if (!filePath) {
        throw new Error(`Handoff '${options.record.id}' not found or already claimed.`);
    }
    const onDisk = readHandoffFileRaw(filePath);
    if (!onDisk || onDisk.claimed) {
        throw new Error(`Handoff '${options.record.id}' not found or already claimed.`);
    }
    if (onDisk.id !== options.record.id) {
        throw new Error(`Handoff '${options.record.id}' was superseded by '${onDisk.id}'.`);
    }
    const now = new Date().toISOString();
    const claimed = {
        ...onDisk,
        claimed: true,
        claimedAt: now,
        claimedBySession: options.claimedBySession
    };
    writeHandoffFile(filePath, claimed);
    recordTelemetry({
        category: 'handoff',
        operation: 'handoff_claimed',
        durationMs: 0,
        success: true,
        vaultRoot: options.vaultRoot,
        projectId: options.projectId,
        metadata: {
            sessionId: options.claimedBySession,
            branch: claimed.branch,
            owner: claimed.owner,
            shared: claimed.shared,
            handoffId: claimed.id
        }
    });
    return claimed;
}
function readHandoffFileObject(filePath) {
    try {
        const raw = fs.readFileSync(filePath, 'utf8');
        return JSON.parse(raw);
    }
    catch {
        return null;
    }
}
/**
 * Roll a handoff claim back to pending (spec 0059, PR#65 round 2).
 * Used when an over-budget shed must drop already-claimed handoff content
 * from a brief: without the rollback the handoff would be marked consumed
 * but never delivered (lost to future sessions). Best-effort: returns false
 * when the file is missing, foreign, or unwritable — callers still shed.
 *
 * Runs under the vault lock (PR#65 round 3): claim and rollback are
 * read-modify-write cycles, and SSE serve plus CLI run as separate
 * processes, so an unlocked rollback could clobber a concurrent claim.
 */
export function rollbackHandoffClaim(projectDir, recordId) {
    const vaultRoot = path.resolve(projectDir, '..', '..');
    try {
        return withVaultLockSync(vaultRoot, () => doRollbackHandoffClaim(projectDir, recordId));
    }
    catch {
        return false;
    }
}
function doRollbackHandoffClaim(projectDir, recordId) {
    try {
        const dir = path.join(projectDir, HANDOFFS_SUBDIR);
        if (!fs.existsSync(dir))
            return false;
        let filePath = null;
        for (const name of fs.readdirSync(dir)) {
            if (!name.endsWith('.json'))
                continue;
            const candidate = path.join(dir, name);
            const parsed = readHandoffFileObject(candidate);
            if (parsed && parsed.id === recordId) {
                filePath = candidate;
                break;
            }
        }
        if (!filePath)
            return false;
        const raw = readHandoffFileObject(filePath);
        if (!raw || raw.id !== recordId || !raw.claimed)
            return false;
        const restored = { ...raw, claimed: false };
        delete restored.claimedAt;
        delete restored.claimedBySession;
        fs.writeFileSync(filePath, JSON.stringify(restored, null, 2), 'utf8');
        return true;
    }
    catch {
        return false;
    }
}
export function cancelHandoffForContext(options) {
    const owner = options.owner || resolveOwner(options.cwd);
    const branch = options.branch || resolveGitBranch(options.cwd);
    const dir = path.join(options.projectDir, HANDOFFS_SUBDIR);
    const filePath = path.join(dir, handoffFileName(owner, branch, false));
    if (!fs.existsSync(filePath))
        return false;
    fs.unlinkSync(filePath);
    return true;
}
export function dismissHandoffById(projectDir, handoffId) {
    const dir = path.join(projectDir, HANDOFFS_SUBDIR);
    if (!fs.existsSync(dir))
        return false;
    for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.json'))
            continue;
        const filePath = path.join(dir, name);
        try {
            const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
            if (parsed.id === handoffId && !parsed.claimed) {
                fs.unlinkSync(filePath);
                return true;
            }
        }
        catch {
            // skip
        }
    }
    return false;
}
export function getActiveHandoffForContext(options) {
    const owner = options.owner || resolveOwner(options.cwd);
    const branch = options.branch || resolveGitBranch(options.cwd);
    const pending = listPendingHandoffs(options.projectDir);
    return matchEligibleHandoff(pending, owner, branch);
}
export function renderHandoffMarkdown(record) {
    const lines = [
        '## 🤝 Active Session Handoff',
        '',
        `- **From:** ${record.harness || 'unknown harness'}`,
        `- **Owner:** ${record.owner}`,
        `- **Branch:** ${record.branch}${record.shared ? ' (shared)' : ''}`,
        '',
        '### Next steps',
        ...record.nextSteps.map((s) => `- ${s}`)
    ];
    if (record.failedApproaches && record.failedApproaches.length > 0) {
        lines.push('', '### Failed approaches', ...record.failedApproaches.map((s) => `- ${s}`));
    }
    if (record.openQuestions && record.openQuestions.length > 0) {
        lines.push('', '### Open questions', ...record.openQuestions.map((s) => `- ${s}`));
    }
    return lines.join('\n');
}
export function setSessionObjective(options) {
    const owner = options.owner || resolveOwner(options.cwd);
    const branch = options.branch || resolveGitBranch(options.cwd);
    const objective = options.objective.trim();
    const hit = inspectAgentIo(objective);
    if (!hit.ok) {
        logIoGuardRefusal({
            reason: 'objective refused: prompt-injection tokens',
            flags: hit.flags,
            bodyChars: objective.length,
            projectId: options.projectId,
            tool: 'session_start',
            recordId: options.sessionId
        }, { vaultRoot: options.vaultRoot });
        throw createIoGuardError('prompt-injection tokens in session objective');
    }
    const record = {
        owner,
        branch,
        objective,
        sessionId: options.sessionId,
        updatedAt: new Date().toISOString()
    };
    const dir = objectivesDir(options.projectDir);
    const filePath = path.join(dir, objectiveFileName(owner, branch));
    fs.writeFileSync(filePath, JSON.stringify(record, null, 2), 'utf8');
    return record;
}
export function getSessionObjective(options) {
    const owner = options.owner || resolveOwner(options.cwd);
    const branch = options.branch || resolveGitBranch(options.cwd);
    const filePath = path.join(objectivesDir(options.projectDir), objectiveFileName(owner, branch));
    if (!fs.existsSync(filePath))
        return null;
    try {
        const record = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (options.requireActiveSession !== false && record.sessionId) {
            const sessionPath = path.join(options.projectDir, 'sessions', `session-${record.sessionId}.md`);
            if (!fs.existsSync(sessionPath))
                return null;
        }
        return record;
    }
    catch {
        return null;
    }
}
export function clearSessionObjective(options) {
    const owner = options.owner || resolveOwner(options.cwd);
    const branch = options.branch || resolveGitBranch(options.cwd);
    const filePath = path.join(objectivesDir(options.projectDir), objectiveFileName(owner, branch));
    if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
    }
}
export function deliverAndClaimHandoff(options) {
    return withVaultLockSync(options.vaultRoot, () => {
        const owner = options.owner || resolveOwner(options.cwd);
        const branch = options.branch || resolveGitBranch(options.cwd);
        const pending = listPendingHandoffs(options.projectDir);
        const matched = matchEligibleHandoff(pending, owner, branch);
        if (!matched)
            return null;
        return claimHandoff({
            projectDir: options.projectDir,
            record: matched,
            claimedBySession: options.sessionId,
            vaultRoot: options.vaultRoot,
            projectId: options.projectId
        });
    });
}
export function writeHandoffOnSessionEnd(options) {
    if (!options.payload?.nextSteps?.length)
        return undefined;
    return withVaultLockSync(options.vaultRoot, () => createHandoff({
        projectDir: options.projectDir,
        cwd: options.cwd,
        payload: options.payload,
        sessionId: options.sessionId,
        harness: options.harness,
        vaultRoot: options.vaultRoot,
        projectId: options.projectId
    }));
}
//# sourceMappingURL=handoff.js.map