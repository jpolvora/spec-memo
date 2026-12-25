#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const emitter = require('./error_event_emitter.cjs');

const DEFAULT_INTERVAL_SECONDS = 10;
const MAX_TIMER_MS = 2147483647;

const LIFECYCLE_EVENTS = [
  'run_started',
  'step_changed',
  'task_completed',
  'run_paused',
  'run_failed',
  'run_finished',
  'batch_advanced',
  'batch_finished',
];

const LIFECYCLE_EVENT_SET = new Set(LIFECYCLE_EVENTS);
const TERMINAL_BATCH_STATUSES = new Set(['completed', 'completed_with_errors', 'failed', 'halted']);
const HOST_PROCESS_RE = /\b(node|opencode|agy|cursor)\b/i;

function compareByUpdatedDesc(a, b, idKey) {
  const ta = a.updatedAt ? Date.parse(a.updatedAt) : 0;
  const tb = b.updatedAt ? Date.parse(b.updatedAt) : 0;
  const na = Number.isFinite(ta) ? ta : 0;
  const nb = Number.isFinite(tb) ? tb : 0;
  if (nb !== na) return nb - na;
  return String(a[idKey] || '').localeCompare(String(b[idKey] || ''));
}

function normalizeRun(raw, fileName) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const runId = data.runId || fileName.replace(/\.state\.json$/, '');
  const rawStep = data.step !== undefined && data.step !== null ? data.step : data.currentStep;
  const stepNum = rawStep !== undefined && rawStep !== null && rawStep !== '' ? Number(rawStep) : NaN;
  const step = Number.isFinite(stepNum) ? stepNum : null;
  const step4 = data.steps && typeof data.steps === 'object' ? data.steps[4] : null;
  let rawTasks = [];
  if (Array.isArray(data.tasks)) {
    rawTasks = data.tasks;
  } else if (step4 && step4.tasks && typeof step4.tasks === 'object' && !Array.isArray(step4.tasks) && Object.keys(step4.tasks).length > 0) {
    const dagById = new Map();
    if (Array.isArray(data.dagTasks)) {
      for (const dt of data.dagTasks) {
        if (dt && typeof dt === 'object' && (dt.id || dt.taskId)) {
          dagById.set(dt.id || dt.taskId, dt);
        }
      }
    }
    rawTasks = Object.entries(step4.tasks).map(([id, task]) => {
      const live = task && typeof task === 'object' ? task : {};
      const planned = dagById.get(id) || {};
      return { ...planned, ...live, id };
    });
  } else if (Array.isArray(data.dagTasks)) {
    rawTasks = data.dagTasks;
  }
  const tasks = rawTasks
    .filter((t) => t && typeof t === 'object')
    .map((t) => ({
      id: t.id || t.taskId || '',
      status: String(t.status || 'unknown').toLowerCase(),
      title: t.title || null,
      startedAt: t.startedAt || t.dispatchedAt || null,
    }));

  let dispatchedTaskAgeMs = null;
  const activeTask = tasks.find((t) => t.status === 'in_progress' && t.startedAt);
  const dispatchedAt = (activeTask && activeTask.startedAt)
    || (step4 && step4.dispatch && step4.dispatch.dispatchedAt)
    || null;
  if (dispatchedAt) {
    const startedMs = Date.parse(dispatchedAt);
    if (Number.isFinite(startedMs)) {
      dispatchedTaskAgeMs = Math.max(0, Date.now() - startedMs);
    }
  }

  const parallelDag = data.parallelDag && typeof data.parallelDag === 'object' ? data.parallelDag : null;

  return {
    runId,
    specSlug: data.specSlug || data.spec || null,
    status: String(data.status || 'unknown').toLowerCase(),
    step,
    stepDisplay: step !== null ? `${step}/8` : null,
    branch: data.branch || null,
    batchId: data.batchId || null,
    execMode: data.execMode || (parallelDag && parallelDag.execMode) || data.mode || null,
    fallbackReason: data.fallbackReason || (parallelDag && parallelDag.fallbackReason) || null,
    score: data.score !== undefined ? data.score : null,
    parallelDag: data.parallelDag || null,
    updatedAt: data.updatedAt || null,
    startedAt: data.startedAt || data.createdAt || null,
    endedAt: data.endedAt || null,
    tasks,
    dispatchedTaskAgeMs,
    errors: Array.isArray(data.errors) ? data.errors : [],
    file: fileName,
  };
}

function normalizeBatch(raw, fileName) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const batchId = data.batchId || fileName.replace(/\.json$/, '');
  const rawItems = Array.isArray(data.items)
    ? data.items
    : (Array.isArray(data.queue) ? data.queue : []);
  const items = rawItems
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({
      slug: item.slug || null,
      spec: item.spec || item.specPath || null,
      status: String(item.status || 'unknown').toLowerCase(),
      runId: item.runId || null,
      error: item.error !== undefined ? item.error : null,
    }));

  return {
    batchId,
    status: String(data.status || 'unknown').toLowerCase(),
    currentIndex: Number.isFinite(Number(data.currentIndex)) ? Number(data.currentIndex) : 0,
    updatedAt: data.updatedAt || null,
    startedAt: data.startedAt || data.createdAt || null,
    endedAt: data.endedAt || null,
    items,
    file: fileName,
  };
}

function readJsonWithCache(fullPath, fileName, kind, cache, warnings) {
  let stat;
  try {
    stat = fs.statSync(fullPath);
  } catch (err) {
    warnings.push({ file: fileName, message: `Unable to stat state file: ${err.message}` });
    return null;
  }

  const cached = cache ? cache.get(fullPath) : null;
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    if (cached.error) {
      warnings.push({ file: fileName, message: cached.error });
      return null;
    }
    return cached.data;
  }

  try {
    const text = fs.readFileSync(fullPath, 'utf8');
    const parsed = JSON.parse(text);
    const normalized = kind === 'run'
      ? normalizeRun(parsed, fileName)
      : normalizeBatch(parsed, fileName);
    if (cache) {
      cache.set(fullPath, { mtimeMs: stat.mtimeMs, size: stat.size, kind, data: normalized, error: null });
    }
    return normalized;
  } catch (err) {
    const msg = `Failed to parse ${fileName}: ${err.message}`;
    if (cache) {
      cache.set(fullPath, { mtimeMs: stat.mtimeMs, size: stat.size, kind, data: null, error: msg });
    }
    warnings.push({ file: fileName, message: msg });
    return null;
  }
}

function collectState(stateDir, cache, warnings) {
  const runs = [];
  const batches = [];
  if (!fs.existsSync(stateDir)) {
    if (cache) cache.clear();
    return { runs, batches };
  }

  let entries;
  try {
    entries = fs.readdirSync(stateDir);
  } catch (err) {
    warnings.push({ file: path.basename(stateDir), message: `Unable to read state directory: ${err.message}` });
    return { runs, batches };
  }

  const seenPaths = new Set();
  for (const name of entries) {
    if (name.endsWith('.state.json')) {
      const fullPath = path.join(stateDir, name);
      seenPaths.add(fullPath);
      const run = readJsonWithCache(fullPath, name, 'run', cache, warnings);
      if (run) runs.push(run);
    } else if (name.startsWith('batch-') && name.endsWith('.json')) {
      const fullPath = path.join(stateDir, name);
      seenPaths.add(fullPath);
      const batch = readJsonWithCache(fullPath, name, 'batch', cache, warnings);
      if (batch) batches.push(batch);
    }
  }

  if (cache) {
    for (const key of cache.keys()) {
      if (!seenPaths.has(key)) cache.delete(key);
    }
  }

  runs.sort((a, b) => compareByUpdatedDesc(a, b, 'runId'));
  batches.sort((a, b) => compareByUpdatedDesc(a, b, 'batchId'));
  return { runs, batches };
}

function collectSandboxes(sandboxDir, warnings) {
  const sandboxes = [];
  if (!fs.existsSync(sandboxDir)) return sandboxes;

  let entries;
  try {
    entries = fs.readdirSync(sandboxDir, { withFileTypes: true });
  } catch (err) {
    warnings.push({ file: path.basename(sandboxDir), message: `Unable to read sandbox directory: ${err.message}` });
    return sandboxes;
  }

  const now = Date.now();
  for (const dirent of entries) {
    const fullPath = path.join(sandboxDir, dirent.name);
    try {
      const stat = fs.statSync(fullPath);
      let status = dirent.isDirectory() ? 'present' : 'file';
      let branch = null;
      if (dirent.isDirectory()) {
        const metaPath = path.join(fullPath, 'sandbox.json');
        if (fs.existsSync(metaPath)) {
          try {
            const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
            if (meta && typeof meta === 'object') {
              if (meta.status) status = String(meta.status).toLowerCase();
              if (meta.branch) branch = String(meta.branch);
            }
          } catch (err) {
            warnings.push({ file: path.join(dirent.name, 'sandbox.json'), message: `Unable to parse sandbox metadata: ${err.message}` });
          }
        }
      }
      sandboxes.push({
        name: dirent.name,
        isDirectory: dirent.isDirectory(),
        status,
        branch,
        ageMs: Math.max(0, now - stat.mtimeMs),
        mtimeMs: stat.mtimeMs,
      });
    } catch (err) {
      warnings.push({ file: dirent.name, message: `Unable to stat sandbox entry: ${err.message}` });
    }
  }

  sandboxes.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return sandboxes;
}

function runGit(root, args, { trim = true } = {}) {
  const out = execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 3000,
  });
  return trim ? out.trim() : out.trimEnd();
}

function collectGit(root) {
  try {
    const inside = runGit(root, ['rev-parse', '--is-inside-work-tree']);
    if (inside !== 'true') {
      return { available: false, branch: null, dirtyFiles: [], checkpoints: [], worktrees: [] };
    }
  } catch {
    return { available: false, branch: null, dirtyFiles: [], checkpoints: [], worktrees: [] };
  }

  let branch = null;
  let dirtyFiles = [];
  let checkpoints = [];
  let worktrees = [];

  try {
    branch = runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']) || null;
  } catch {
    branch = null;
  }

  try {
    const statusOut = runGit(root, ['status', '--porcelain'], { trim: false });
    dirtyFiles = statusOut
      ? statusOut.split(/\r?\n/).filter(Boolean).map((line) => line.slice(3).trim()).filter(Boolean)
      : [];
  } catch {
    dirtyFiles = [];
  }

  try {
    const logOut = runGit(root, ['log', '-n', '5', '--oneline']);
    checkpoints = logOut ? logOut.split(/\r?\n/).filter(Boolean) : [];
  } catch {
    checkpoints = [];
  }

  try {
    const wtOut = runGit(root, ['worktree', 'list', '--porcelain']);
    worktrees = wtOut
      ? wtOut.split(/\r?\n/).filter((line) => line.startsWith('worktree ')).map((line) => line.slice(9).trim())
      : [];
  } catch {
    worktrees = [];
  }

  return { available: true, branch, dirtyFiles, checkpoints, worktrees };
}

function collectProcesses() {
  try {
    let raw = '';
    if (process.platform === 'win32') {
      raw = execFileSync('tasklist', ['/FO', 'CSV', '/NH'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 3000,
      });
    } else {
      raw = execFileSync('ps', ['-eo', 'pid,ppid,comm,args'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 3000,
      });
    }

    const lines = raw.split(/\r?\n/).filter(Boolean);
    const items = [];
    for (const line of lines) {
      if (HOST_PROCESS_RE.test(line)) {
        items.push(line.trim());
      }
      if (items.length >= 25) break;
    }

    return { heuristic: true, available: true, items };
  } catch {
    return { heuristic: true, available: false, items: [] };
  }
}

function collectSnapshot(root, options = {}) {
  const resolvedRoot = path.resolve(root || process.cwd());
  const stateDir = options.stateDir
    ? path.resolve(resolvedRoot, options.stateDir)
    : path.join(resolvedRoot, '.sdw', 'state');
  const sandboxDir = options.sandboxDir
    ? path.resolve(resolvedRoot, options.sandboxDir)
    : path.join(resolvedRoot, '.sdw', 'sandbox');
  const cache = options.cache instanceof Map ? options.cache : null;
  const warnings = [];

  const { runs, batches } = collectState(stateDir, cache, warnings);
  const sandboxes = collectSandboxes(sandboxDir, warnings);
  const git = options.skipGit
    ? { available: false, branch: null, dirtyFiles: [], checkpoints: [], worktrees: [] }
    : collectGit(resolvedRoot);
  const processes = options.skipProcesses
    ? { heuristic: true, available: false, items: [] }
    : collectProcesses();

  return {
    timestamp: new Date().toISOString(),
    root: resolvedRoot,
    stateDir,
    sandboxDir,
    runs,
    batches,
    git,
    sandboxes,
    processes,
    warnings,
  };
}

function makeEvent(event, timestamp, details) {
  return {
    timestamp,
    event,
    type: event,
    ...details,
  };
}

function diffSnapshots(prev, next, options = {}) {
  const events = [];
  const timestamp = options.timestamp || (next && next.timestamp) || new Date().toISOString();

  const prevRuns = new Map(((prev && prev.runs) || []).map((r) => [r.runId, r]));
  const nextRuns = (next && next.runs) || [];

  for (const run of nextRuns) {
    const old = prevRuns.get(run.runId);
    if (!old) {
      events.push(makeEvent('run_started', timestamp, {
        runId: run.runId,
        specSlug: run.specSlug,
        status: run.status,
        step: run.step,
      }));
      if (run.status === 'paused') {
        events.push(makeEvent('run_paused', timestamp, { runId: run.runId, status: run.status }));
      } else if (run.status === 'failed') {
        events.push(makeEvent('run_failed', timestamp, { runId: run.runId, status: run.status }));
      } else if (run.status === 'completed' || run.status === 'finished') {
        events.push(makeEvent('run_finished', timestamp, { runId: run.runId, status: run.status }));
      }
      continue;
    }

    if (old.step !== run.step && run.step !== null) {
      events.push(makeEvent('step_changed', timestamp, {
        runId: run.runId,
        fromStep: old.step,
        toStep: run.step,
      }));
    }

    const oldTasks = new Map((old.tasks || []).map((t) => [t.id, t]));
    for (const task of (run.tasks || [])) {
      const oldTask = oldTasks.get(task.id);
      const wasCompleted = oldTask && oldTask.status === 'completed';
      if (task.status === 'completed' && !wasCompleted) {
        events.push(makeEvent('task_completed', timestamp, {
          runId: run.runId,
          taskId: task.id,
        }));
      }
    }

    if (old.status !== run.status) {
      if (run.status === 'paused') {
        events.push(makeEvent('run_paused', timestamp, { runId: run.runId, fromStatus: old.status, toStatus: run.status }));
      } else if (run.status === 'failed') {
        events.push(makeEvent('run_failed', timestamp, { runId: run.runId, fromStatus: old.status, toStatus: run.status }));
      } else if (run.status === 'completed' || run.status === 'finished') {
        events.push(makeEvent('run_finished', timestamp, { runId: run.runId, fromStatus: old.status, toStatus: run.status }));
      }
    }
  }

  const prevBatches = new Map(((prev && prev.batches) || []).map((b) => [b.batchId, b]));
  const nextBatches = (next && next.batches) || [];

  for (const batch of nextBatches) {
    const old = prevBatches.get(batch.batchId);
    if (!old) {
      if (TERMINAL_BATCH_STATUSES.has(batch.status)) {
        events.push(makeEvent('batch_finished', timestamp, { batchId: batch.batchId, status: batch.status }));
      }
      continue;
    }

    if (batch.currentIndex > old.currentIndex) {
      events.push(makeEvent('batch_advanced', timestamp, {
        batchId: batch.batchId,
        fromIndex: old.currentIndex,
        toIndex: batch.currentIndex,
      }));
    }

    if (old.status !== batch.status && TERMINAL_BATCH_STATUSES.has(batch.status)) {
      events.push(makeEvent('batch_finished', timestamp, {
        batchId: batch.batchId,
        fromStatus: old.status,
        toStatus: batch.status,
      }));
    }
  }

  return events;
}

function formatTable(snapshot) {
  const lines = [];
  if (snapshot.runs.length === 0 && snapshot.batches.length === 0) {
    lines.push('No active runs or batches.');
  } else {
    if (snapshot.runs.length > 0) {
      lines.push('RUNS:');
      lines.push('Run ID | Status | Step | Branch | Spec');
      for (const r of snapshot.runs) {
        lines.push(`${r.runId} | ${r.status} | ${r.stepDisplay || '-'} | ${r.branch || '-'} | ${r.specSlug || '-'}`);
      }
    }
    if (snapshot.batches.length > 0) {
      lines.push('BATCHES:');
      lines.push('Batch ID | Status | Index | Items');
      for (const b of snapshot.batches) {
        lines.push(`${b.batchId} | ${b.status} | ${b.currentIndex} | ${b.items.length}`);
      }
    }
  }

  if (snapshot.git && snapshot.git.available) {
    lines.push(`GIT: branch=${snapshot.git.branch || '-'} dirty=${snapshot.git.dirtyFiles.length} worktrees=${snapshot.git.worktrees.length}`);
  } else {
    lines.push('GIT: unavailable (not a git repository)');
  }

  if (snapshot.sandboxes.length > 0) {
    lines.push(`SANDBOXES: ${snapshot.sandboxes.map((s) => s.name).join(', ')}`);
  }

  if (snapshot.warnings.length > 0) {
    lines.push(`WARNINGS (${snapshot.warnings.length}):`);
    for (const w of snapshot.warnings) {
      lines.push(`  - ${w.file}: ${w.message}`);
    }
  }

  return lines.join('\n');
}

function parseArgs(argv) {
  const opts = {
    mode: 'once',
    intervalSeconds: DEFAULT_INTERVAL_SECONDS,
    intervalProvided: false,
    untilEvent: null,
    timeoutMs: null,
    json: false,
    ndjson: false,
    root: process.cwd(),
    stateDir: null,
    sandboxDir: null,
    captureErrors: false,
    captureOut: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--once') {
      opts.mode = 'once';
    } else if (arg === '--watch') {
      opts.mode = 'watch';
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--ndjson') {
      opts.ndjson = true;
    } else if (arg === '--capture-errors') {
      opts.captureErrors = true;
    } else if (arg === '--capture-out') {
      opts.captureOut = argv[++i];
      if (!opts.captureOut) return { error: 'Missing value for --capture-out.' };
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--interval') {
      const next = argv[++i];
      const num = Number(next);
      if (next === undefined || !Number.isFinite(num) || num <= 0) {
        return { error: `Invalid --interval value "${next}". Expected a positive number of seconds.` };
      }
      opts.intervalSeconds = num;
      opts.intervalProvided = true;
    } else if (arg === '--until') {
      const next = argv[++i];
      if (!next || !LIFECYCLE_EVENT_SET.has(next)) {
        return {
          error: `Invalid --until event "${next || ''}". Expected one of: ${LIFECYCLE_EVENTS.join(', ')}.`,
        };
      }
      opts.mode = 'until';
      opts.untilEvent = next;
    } else if (arg === '--timeout-ms') {
      const next = argv[++i];
      const num = Number(next);
      if (next === undefined || !Number.isFinite(num) || num <= 0) {
        return { error: `Invalid --timeout-ms value "${next}". Expected a positive number of milliseconds.` };
      }
      opts.timeoutMs = num;
    } else if (arg === '--root') {
      opts.root = argv[++i];
      if (!opts.root) return { error: 'Missing value for --root.' };
    } else if (arg === '--state-dir') {
      opts.stateDir = argv[++i];
      if (!opts.stateDir) return { error: 'Missing value for --state-dir.' };
    } else if (arg === '--sandbox-dir') {
      opts.sandboxDir = argv[++i];
      if (!opts.sandboxDir) return { error: 'Missing value for --sandbox-dir.' };
    } else {
      return { error: `Unknown argument "${arg}". Use --help for usage.` };
    }
  }

  if (opts.captureErrors && opts.mode === 'once') {
    return {
      error: '--capture-errors cannot be used with --once. Use --watch or --until <event>.',
    };
  }

  return opts;
}

function defaultCapturePath(stateDir, snapshot) {
  const runs = snapshot && Array.isArray(snapshot.runs) ? snapshot.runs : [];
  const label = runs.length === 1 && runs[0].runId ? runs[0].runId : 'session';
  const safeLabel = String(label).replace(/[^A-Za-z0-9._-]/g, '-');
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(stateDir, emitter.DEFAULT_EVENTS_SUBDIR, `${safeLabel}-${ts}.ndjson`);
}

function ensureCaptureFileWritable(filePath) {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  const fd = fs.openSync(resolved, 'a');
  fs.closeSync(fd);
  return resolved;
}

function createCaptureSession(captureOut) {
  const seenEventIds = new Set();
  const seenFingerprints = new Set();
  const seenDiffKeys = new Set();
  let lastOffset = 0;

  const syncFromFile = () => {
    try {
      if (!fs.existsSync(captureOut)) return;
      const stat = fs.statSync(captureOut);
      if (stat.size < lastOffset) {
        lastOffset = 0;
      }
      if (stat.size <= lastOffset) return;
      const length = stat.size - lastOffset;
      const fd = fs.openSync(captureOut, 'r');
      let chunk = '';
      try {
        const buf = Buffer.alloc(length);
        const bytesRead = fs.readSync(fd, buf, 0, length, lastOffset);
        chunk = buf.toString('utf8', 0, bytesRead);
      } finally {
        fs.closeSync(fd);
      }
      const lastNewline = chunk.lastIndexOf('\n');
      if (lastNewline === -1) return;
      const complete = chunk.slice(0, lastNewline);
      lastOffset += Buffer.byteLength(chunk.slice(0, lastNewline + 1), 'utf8');
      for (const line of complete.split(/\r?\n/)) {
        if (!line.trim()) continue;
        let existing;
        try {
          existing = JSON.parse(line);
        } catch {
          continue;
        }
        if (!existing || typeof existing !== 'object') continue;
        if (typeof existing.eventId === 'string' && existing.eventId.trim()) {
          seenEventIds.add(existing.eventId.trim());
        }
        seenFingerprints.add(emitter.computeEventFingerprint(existing));
        if (existing.context && typeof existing.context.diffKey === 'string' && existing.context.diffKey) {
          seenDiffKeys.add(existing.context.diffKey);
        }
        if (existing.skill === 'sdw-batch' && existing.batchId && existing.category === 'step_failure') {
          seenDiffKeys.add(`batch_content|${existing.batchId}|${existing.specSlug || existing.runId || ''}|${emitter.redactSecrets(existing.message || '')}`);
        }
      }
    } catch {
      // Fail-open on unreadable events file or corrupt lines.
    }
  };

  syncFromFile();

  const append = (rawEvent, diffKey = null, extraKeys = []) => {
    try {
      syncFromFile();
      const explicitEventId = rawEvent && typeof rawEvent === 'object'
        && typeof rawEvent.eventId === 'string' && rawEvent.eventId.trim()
        ? rawEvent.eventId.trim()
        : null;
      const eventWithDiffKey = (diffKey && rawEvent && typeof rawEvent === 'object')
        ? {
          ...rawEvent,
          context: {
            ...(rawEvent.context && typeof rawEvent.context === 'object' && !Array.isArray(rawEvent.context)
              ? rawEvent.context
              : {}),
            diffKey,
          },
        }
        : rawEvent;
      const record = emitter.buildEventRecord(eventWithDiffKey);
      const recordFp = emitter.computeEventFingerprint(record);
      const effectiveDiffKey = (record.context && typeof record.context.diffKey === 'string' && record.context.diffKey)
        ? record.context.diffKey
        : null;
      const effectiveExtraKeys = extraKeys.map((k) => (k ? emitter.redactSecrets(k) : null)).filter(Boolean);

      if (explicitEventId) {
        if (seenEventIds.has(explicitEventId)) return false;
      } else {
        if (record.eventId && seenEventIds.has(record.eventId)) return false;
        if (seenFingerprints.has(recordFp)) return false;
      }
      if (effectiveDiffKey && seenDiffKeys.has(effectiveDiffKey)) return false;
      for (const k of effectiveExtraKeys) {
        if (seenDiffKeys.has(k)) return false;
      }

      if (record.eventId) seenEventIds.add(record.eventId);
      seenFingerprints.add(recordFp);
      if (effectiveDiffKey) seenDiffKeys.add(effectiveDiffKey);
      for (const k of effectiveExtraKeys) {
        seenDiffKeys.add(k);
      }

      fs.appendFileSync(captureOut, `${JSON.stringify(record)}\n`, 'utf8');
      return true;
    } catch {
      return false;
    }
  };

  const diffSnapshotErrors = (prev, next) => {
    const ts = (next && next.timestamp) || new Date().toISOString();

    for (const warning of (next && next.warnings) || []) {
      const file = warning && warning.file ? String(warning.file) : '';
      const message = warning && warning.message ? String(warning.message) : '';
      if (/Failed to parse\b/i.test(message) && (/\.state\.json/i.test(file) || /^batch-.*\.json$/i.test(file))) {
        const fp = `state_unreadable|${file}|${emitter.redactSecrets(message)}`;
        append({
          timestamp: ts,
          skill: 'sdw-monitor',
          eventType: 'state_unreadable',
          severity: 'error',
          category: 'state_unreadable',
          message,
          files: file ? [file] : [],
          context: { evidenceRef: file || null },
        }, fp);
      }
    }

    const prevRuns = new Map(((prev && prev.runs) || []).map((r) => [r.runId, r]));
    for (const run of (next && next.runs) || []) {
      const oldRun = prevRuns.get(run.runId);
      const oldErrors = new Set(
        ((oldRun && oldRun.errors) || []).map((e) => JSON.stringify(e)),
      );
      for (const err of run.errors || []) {
        const serialized = JSON.stringify(err);
        if (oldErrors.has(serialized)) continue;
        const isObj = err && typeof err === 'object';
        const message = isObj ? String(err.message || err.error || serialized) : String(err);
        const category = (isObj && err.category) || (isObj && err.warning ? 'warning' : 'step_failure');
        const severity = (isObj && err.severity) || (category === 'warning' ? 'warning' : 'error');
        const step = isObj && err.step !== undefined ? err.step : run.step;
        const taskId = isObj && err.taskId !== undefined ? err.taskId : null;
        const fp = `run_error|${run.runId}|${step}|${taskId || ''}|${emitter.redactSecrets(serialized)}`;
        append({
          timestamp: (isObj && err.timestamp) || ts,
          skill: (isObj && err.skill) || 'sdw-run',
          eventType: category,
          runId: run.runId,
          batchId: run.batchId || null,
          specSlug: run.specSlug || null,
          branch: run.branch || null,
          step: step !== undefined ? step : null,
          taskId,
          severity,
          category,
          message,
          files: run.file ? [run.file] : [],
          context: { evidenceRef: run.file || null },
        }, fp);
      }
    }

    const prevBatches = new Map(((prev && prev.batches) || []).map((b) => [b.batchId, b]));
    for (const batch of (next && next.batches) || []) {
      const oldBatch = prevBatches.get(batch.batchId);
      const oldItems = new Map(((oldBatch && oldBatch.items) || []).map((it, idx) => [it.slug || it.spec || it.runId || `idx:${idx}`, it]));
      const items = batch.items || [];
      for (let idx = 0; idx < items.length; idx++) {
        const item = items[idx];
        if (!item || !item.error) continue;
        const key = item.slug || item.spec || item.runId || `idx:${idx}`;
        const oldItem = oldItems.get(key);
        const errText = typeof item.error === 'string' ? item.error : JSON.stringify(item.error);
        const oldErrText = oldItem && oldItem.error
          ? (typeof oldItem.error === 'string' ? oldItem.error : JSON.stringify(oldItem.error))
          : null;
        if (errText === oldErrText) continue;
        const specSlug = item.slug || item.spec || null;
        const redactedErr = emitter.redactSecrets(errText);
        const fp = `batch_error|${batch.batchId}|${key}|${redactedErr}`;
        const contentKey = `batch_content|${batch.batchId}|${specSlug || item.runId || ''}|${redactedErr}`;
        append({
          timestamp: ts,
          skill: 'sdw-batch',
          eventType: 'step_failure',
          runId: item.runId || null,
          batchId: batch.batchId,
          specSlug,
          severity: 'error',
          category: 'step_failure',
          message: errText,
          files: batch.file ? [batch.file] : [],
          context: { evidenceRef: batch.file || null },
        }, fp, [contentKey]);
      }
    }
  };

  return { append, diffSnapshotErrors, seenEventIds };
}

function preserveTransientMissing(prev, next) {
  if (!prev || !next) return next;
  const warningFiles = new Set((next.warnings || []).map((w) => w.file));
  const dirWarning = warningFiles.has(path.basename(next.stateDir));

  const nextRunIds = new Set((next.runs || []).map((r) => r.runId));
  let runsChanged = false;
  const runs = (next.runs || []).slice();
  for (const oldRun of (prev.runs || [])) {
    if (!nextRunIds.has(oldRun.runId) && (dirWarning || (oldRun.file && warningFiles.has(oldRun.file)))) {
      runs.push(oldRun);
      runsChanged = true;
    }
  }
  if (runsChanged) runs.sort((a, b) => compareByUpdatedDesc(a, b, 'runId'));

  const nextBatchIds = new Set((next.batches || []).map((b) => b.batchId));
  let batchesChanged = false;
  const batches = (next.batches || []).slice();
  for (const oldBatch of (prev.batches || [])) {
    if (!nextBatchIds.has(oldBatch.batchId) && (dirWarning || (oldBatch.file && warningFiles.has(oldBatch.file)))) {
      batches.push(oldBatch);
      batchesChanged = true;
    }
  }
  if (batchesChanged) batches.sort((a, b) => compareByUpdatedDesc(a, b, 'batchId'));

  return (runsChanged || batchesChanged) ? { ...next, runs, batches } : next;
}

function clampTimerMs(ms, minMs = 1) {
  return Math.min(MAX_TIMER_MS, Math.max(minMs, Math.round(ms)));
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.error) {
    process.stderr.write(`Error: ${opts.error}\n`);
    process.exit(1);
  }
  if (opts.help) {
    process.stdout.write(
      'Usage: sdw_monitor.cjs [--once | --watch | --until <event>] [--interval <s>] [--timeout-ms <ms>] [--json | --ndjson] [--capture-errors [--capture-out <path>]] [--root <path>] [--state-dir <path>] [--sandbox-dir <path>]\n'
    );
    process.exit(0);
  }

  const cache = new Map();
  const eventOnly = opts.mode === 'until' || opts.ndjson;
  const collectOpts = {
    cache,
    stateDir: opts.stateDir,
    sandboxDir: opts.sandboxDir,
    skipGit: eventOnly,
    skipProcesses: eventOnly,
  };

  if (opts.mode === 'once') {
    const snap = collectSnapshot(opts.root, collectOpts);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(snap, null, 2)}\n`);
    } else if (opts.ndjson) {
      const events = diffSnapshots({ runs: [], batches: [] }, snap);
      for (const evt of events) {
        process.stdout.write(`${JSON.stringify(evt)}\n`);
      }
    } else {
      process.stdout.write(`${formatTable(snap)}\n`);
    }
    process.exitCode = 0;
    return;
  }

  const intervalMs = clampTimerMs(opts.intervalSeconds * 1000, 10);
  let prev = collectSnapshot(opts.root, collectOpts);
  let stopped = false;
  let timer = null;
  let timeoutTimer = null;
  let captureSession = null;
  let sentinelCreated = false;
  const resolvedStateDir = prev.stateDir;

  if (opts.captureErrors) {
    const targetPath = opts.captureOut
      ? path.resolve(opts.captureOut)
      : defaultCapturePath(resolvedStateDir, prev);
    let initPhase = 'capture-out';
    let initTarget = targetPath;
    try {
      const writablePath = ensureCaptureFileWritable(targetPath);
      initPhase = 'sentinel';
      initTarget = emitter.getSentinelPath(resolvedStateDir);
      emitter.writeSentinel(resolvedStateDir, writablePath, { pid: process.pid });
      sentinelCreated = true;
      initPhase = 'capture-out';
      initTarget = writablePath;
      captureSession = createCaptureSession(writablePath);
      captureSession.diffSnapshotErrors({ runs: [], batches: [], warnings: [] }, prev);
    } catch (err) {
      if (sentinelCreated) emitter.removeSentinel(resolvedStateDir, process.pid);
      const label = initPhase === 'sentinel' ? 'sentinel' : '--capture-out';
      process.stderr.write(`Error: Unable to initialize ${label} "${initTarget}": ${err.message}\n`);
      process.exit(1);
    }
  }

  const cleanup = () => {
    stopped = true;
    if (timer) clearInterval(timer);
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (sentinelCreated) {
      emitter.removeSentinel(resolvedStateDir, process.pid);
      sentinelCreated = false;
    }
  };

  process.on('exit', () => {
    if (sentinelCreated) {
      emitter.removeSentinel(resolvedStateDir, process.pid);
      sentinelCreated = false;
    }
  });

  process.on('SIGINT', () => {
    cleanup();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    cleanup();
    process.exit(0);
  });

  if (opts.mode === 'watch' && !opts.ndjson) {
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(prev)}\n`);
    } else {
      process.stdout.write(`${formatTable(prev)}\n`);
    }
  }

  if (opts.mode === 'until' && opts.timeoutMs !== null) {
    const timeoutMs = clampTimerMs(opts.timeoutMs, 1);
    timeoutTimer = setTimeout(() => {
      cleanup();
      process.stderr.write(`Timed out after ${opts.timeoutMs}ms waiting for event "${opts.untilEvent}".\n`);
      process.exit(124);
    }, timeoutMs);
  }

  timer = setInterval(() => {
    if (stopped) return;
    const rawNext = collectSnapshot(opts.root, collectOpts);
    const next = preserveTransientMissing(prev, rawNext);
    if (captureSession) {
      captureSession.diffSnapshotErrors(prev, next);
    }
    const events = diffSnapshots(prev, next);

    if (opts.mode === 'until') {
      const matched = events.find((e) => e.event === opts.untilEvent);
      if (matched) {
        cleanup();
        process.stdout.write(`${JSON.stringify(matched)}\n`);
        process.exit(0);
      }
    } else if (opts.ndjson) {
      for (const evt of events) {
        process.stdout.write(`${JSON.stringify(evt)}\n`);
      }
    } else if (opts.json) {
      process.stdout.write(`${JSON.stringify(next)}\n`);
    } else {
      process.stdout.write(`${formatTable(next)}\n`);
    }

    prev = next;
  }, intervalMs);
}

if (require.main === module) {
  main();
}

module.exports = {
  DEFAULT_INTERVAL_SECONDS,
  MAX_TIMER_MS,
  LIFECYCLE_EVENTS,
  clampTimerMs,
  collectSnapshot,
  createCaptureSession,
  defaultCapturePath,
  diffSnapshots,
  ensureCaptureFileWritable,
  formatTable,
  parseArgs,
  preserveTransientMissing,
};
