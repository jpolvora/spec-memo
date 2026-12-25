'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SENTINEL_FILENAME = 'monitor-capture.active.json';
const DEFAULT_EVENTS_SUBDIR = 'monitor-events';

const EVENT_CATEGORIES = new Set([
  'tool_call_error',
  'step_failure',
  'warning',
  'unexpected_mistake',
  'skill_anomaly',
  'workflow_gap',
  'retry',
  'issue_draft_opportunity',
  'improvement_opportunity',
  'state_unreadable',
]);

let memoryRedactor = null;
try {
  const sdwMemory = require(path.join(__dirname, '..', '..', 'sdw-memory', 'scripts', 'sdw_memory.cjs'));
  if (sdwMemory && typeof sdwMemory.redactHistorySecrets === 'function') {
    memoryRedactor = sdwMemory.redactHistorySecrets;
  }
} catch {
  memoryRedactor = null;
}

const FALLBACK_KEY_ASSIGN_RE = /\b([A-Za-z0-9_.-]*(?:token|secret|password|passwd|pwd|api[_-]?key|private[_-]?key|access[_-]?key|credential|authorization)[A-Za-z0-9_.-]*)(\\*["']?)(?:\s*[:=]){1,3}\s*>*\s*/gi;

function isMatchingEscapedQuote(slashCount, baseSlashCount) {
  const step = 2 * (baseSlashCount + 1);
  return slashCount >= baseSlashCount && (slashCount - baseSlashCount) % step === 0;
}

function findEscapedQuotedValueEnd(text, valueStart, slashCount, quoteChar) {
  let i = valueStart + slashCount + 1;
  while (i < text.length) {
    if (text[i] === quoteChar) {
      let count = 0;
      let j = i - 1;
      while (j >= valueStart && text[j] === '\\') {
        count += 1;
        j -= 1;
      }
      if (isMatchingEscapedQuote(count, slashCount)) {
        return i + 1;
      }
    }
    i += 1;
  }
  return -1;
}

function findLineEnd(text, from) {
  let end = text.length;
  const lf = text.indexOf('\n', from);
  const cr = text.indexOf('\r', from);
  if (lf !== -1 && lf < end) end = lf;
  if (cr !== -1 && cr < end) end = cr;
  return end;
}

function findBalancedCompositeEnd(text, start) {
  let depth = 0;
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      const openEsc = text.slice(i).match(/^(\\*)(["'])/);
      if (openEsc) {
        const end = findEscapedQuotedValueEnd(text, i, openEsc[1].length, openEsc[2]);
        if (end === -1) return -1;
        i = end;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const end = findEscapedQuotedValueEnd(text, i, 0, ch);
      if (end === -1) return -1;
      i = end;
      continue;
    }
    if (ch === '{' || ch === '[') {
      depth += 1;
    } else if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth === 0) return i + 1;
      if (depth < 0) return -1;
    }
    i += 1;
  }
  return -1;
}

function redactFallbackKeyValueAssignments(text) {
  let out = '';
  let cursor = 0;
  FALLBACK_KEY_ASSIGN_RE.lastIndex = 0;
  let match;
  while ((match = FALLBACK_KEY_ASSIGN_RE.exec(text)) !== null) {
    const valueStart = FALLBACK_KEY_ASSIGN_RE.lastIndex;
    const keyQuoteMatch = (match[2] || '').match(/(\\*)(["'])$/);
    const qPrefix = keyQuoteMatch ? `${keyQuoteMatch[1]}${keyQuoteMatch[2]}` : '';
    const rest = text.slice(valueStart);
    const openMatch = rest.match(/^(\\*)(["'])/);
    if (openMatch) {
      const slashPrefix = openMatch[1];
      const quoteChar = openMatch[2];
      const closeSlashCount = slashPrefix.length;
      const valueEnd = findEscapedQuotedValueEnd(text, valueStart, closeSlashCount, quoteChar);
      out += text.slice(cursor, valueStart);
      if (valueEnd !== -1) {
        const inner = text.slice(valueStart + closeSlashCount + 1, valueEnd - 1 - closeSlashCount);
        if (inner === '[redacted]') {
          out += text.slice(valueStart, valueEnd);
        } else {
          out += `${slashPrefix}${quoteChar}[redacted]${slashPrefix}${quoteChar}`;
        }
        cursor = valueEnd;
        FALLBACK_KEY_ASSIGN_RE.lastIndex = valueEnd;
      } else {
        const lineEnd = findLineEnd(text, valueStart);
        out += `${slashPrefix}${quoteChar}[redacted]`;
        cursor = lineEnd;
        FALLBACK_KEY_ASSIGN_RE.lastIndex = lineEnd;
      }
      continue;
    }
    let bracketDepth = 0;
    for (let p = 0; p < match.index; p += 1) {
      if (text[p] === '[') bracketDepth += 1;
      else if (text[p] === ']' && bracketDepth > 0) bracketDepth -= 1;
    }
    if (
      /^\[redacted\](?:\\*["']|[\s,;}]|$)/.test(rest)
      || (bracketDepth > 0 && /^\[redacted\]\](?:\\*["']|[\s,;}\]]|$)/.test(rest))
    ) {
      out += text.slice(cursor, valueStart);
      cursor = valueStart;
      continue;
    }
    if (rest.startsWith('[') || rest.startsWith('{')) {
      const compositeEnd = findBalancedCompositeEnd(text, valueStart);
      out += text.slice(cursor, valueStart) + `${qPrefix}[redacted]${qPrefix}`;
      if (compositeEnd !== -1) {
        let valueEnd = compositeEnd;
        if (!qPrefix) {
          const tailMatch = text.slice(compositeEnd).match(/^(?:(?!\\+["'])[^\s,;}"'])+/);
          if (tailMatch) valueEnd += tailMatch[0].length;
        }
        cursor = valueEnd;
        FALLBACK_KEY_ASSIGN_RE.lastIndex = valueEnd;
      } else {
        const lineEnd = findLineEnd(text, valueStart);
        cursor = lineEnd;
        FALLBACK_KEY_ASSIGN_RE.lastIndex = lineEnd;
      }
      continue;
    }
    const unquotedMatch = rest.match(/^(?:(?!\\+["'])[^\s,;}"'\]])+/);
    if (unquotedMatch) {
      const valueEnd = valueStart + unquotedMatch[0].length;
      out += text.slice(cursor, valueStart) + '[redacted]';
      cursor = valueEnd;
      FALLBACK_KEY_ASSIGN_RE.lastIndex = valueEnd;
      continue;
    }
    out += text.slice(cursor, valueStart);
    cursor = valueStart;
  }
  out += text.slice(cursor);
  return out;
}

function redactFallbackAuthHeaders(text) {
  const re = /\bAuthorization\s*:\s*/gi;
  let out = '';
  let cursor = 0;
  let match;
  while ((match = re.exec(text)) !== null) {
    const valueStart = re.lastIndex;
    const rest = text.slice(valueStart);
    if (/^\[redacted\](?:\\*["']|[\s,;}\]]|$)/.test(rest)) continue;
    let valueEnd = -1;
    const digestMatch = rest.match(/^Digest\s+/i);
    if (digestMatch) {
      let i = valueStart + digestMatch[0].length;
      let inQuoted = false;
      let paramSlashCount = -1;
      while (i < text.length) {
        const ch = text[i];
        if (ch === '\r' || ch === '\n') break;
        if (ch === '\\' || ch === '"') {
          let slashStart = i;
          while (i < text.length && text[i] === '\\') i += 1;
          const slashCount = i - slashStart;
          if (i < text.length && text[i] === '"') {
            if (inQuoted) {
              if (isMatchingEscapedQuote(slashCount, paramSlashCount)) {
                inQuoted = false;
                paramSlashCount = -1;
              }
              i += 1;
              continue;
            }
            let prevIdx = slashStart - 1;
            const tabSlashCount = slashCount > 0 ? (slashCount + 1) / 2 : 0;
            while (prevIdx >= valueStart) {
              if (text[prevIdx] === ' ' || text[prevIdx] === '\t') {
                prevIdx -= 1;
                continue;
              }
              if (
                tabSlashCount > 0
                && Number.isInteger(tabSlashCount)
                && text[prevIdx] === 't'
                && prevIdx - tabSlashCount >= valueStart
              ) {
                let allSlashes = true;
                for (let k = 1; k <= tabSlashCount; k += 1) {
                  if (text[prevIdx - k] !== '\\') {
                    allSlashes = false;
                    break;
                  }
                }
                if (allSlashes) {
                  prevIdx -= tabSlashCount + 1;
                  continue;
                }
              }
              break;
            }
            const prev = prevIdx >= valueStart ? text[prevIdx] : '';
            if (prev === '=') {
              inQuoted = true;
              paramSlashCount = slashCount;
              i += 1;
              continue;
            }
            i = slashStart;
            break;
          }
          continue;
        }
        i += 1;
      }
      valueEnd = i;
    } else {
      const simpleMatch = rest.match(/^(?:(?:Basic|Bearer)\s+)?(?:(?!\\+["'])[^\s,;}"'\]])+/i);
      if (simpleMatch) valueEnd = valueStart + simpleMatch[0].length;
    }
    if (valueEnd > valueStart) {
      out += text.slice(cursor, valueStart) + '[redacted]';
      cursor = valueEnd;
      re.lastIndex = valueEnd;
    }
  }
  out += text.slice(cursor);
  return out;
}

function fallbackRedactSecrets(text) {
  let out = String(text || '');
  out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[redacted]');
  out = out.replace(/\bBearer\s+(?!\[redacted\])[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]');
  out = redactFallbackAuthHeaders(out);
  out = redactFallbackKeyValueAssignments(out);
  out = out.replace(/(\/\/[^:\s/@"'<>]+:)(?!\[redacted\]@)[^\s/"'<>]+@/gi, '$1[redacted]@');
  out = out.replace(/\bsk-[A-Za-z0-9_-]{4,}/g, '[redacted]');
  out = out.replace(/\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]+|\bxox[baprs]-[A-Za-z0-9-]+|\bAKIA[0-9A-Z]{16}\b/g, '[redacted]');
  return out;
}

function redactSecrets(text, options = {}) {
  const input = String(text === undefined || text === null ? '' : text);
  if (options.forceFallback || typeof memoryRedactor !== 'function') {
    return fallbackRedactSecrets(input);
  }
  try {
    return memoryRedactor(input);
  } catch {
    return fallbackRedactSecrets(input);
  }
}

function redactValue(value, options = {}, seen = new WeakSet()) {
  if (typeof value === 'string') {
    return redactSecrets(value, options);
  }
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return '[circular]';
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, options, seen));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = redactValue(v, options, seen);
  }
  return out;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function resolveStateDir(options = {}) {
  if (options.stateDir && typeof options.stateDir === 'string') {
    return path.resolve(options.stateDir);
  }
  const root = options.root ? path.resolve(options.root) : process.cwd();
  try {
    const configPath = path.join(root, '.sdw', 'config.json');
    if (fs.existsSync(configPath)) {
      const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (raw && typeof raw.stateDir === 'string' && raw.stateDir.trim()) {
        const expanded = raw.stateDir.trim().replaceAll('{projectRoot}', root);
        return path.resolve(root, expanded);
      }
    }
  } catch {
    // Fail-open to default .sdw/state.
  }
  return path.join(root, '.sdw', 'state');
}

function getSentinelPath(stateDir) {
  return path.join(stateDir, SENTINEL_FILENAME);
}

function resolveEventsFile(options = {}) {
  const envFile = process.env.SDW_MONITOR_EVENTS_FILE;
  if (typeof envFile === 'string' && envFile.trim().length > 0) {
    return envFile.trim();
  }

  let sentinelPath;
  try {
    sentinelPath = getSentinelPath(resolveStateDir(options));
    if (!fs.existsSync(sentinelPath)) return null;
    const raw = fs.readFileSync(sentinelPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    if (!isPidAlive(parsed.pid)) return null;
    if (typeof parsed.eventsFile !== 'string' || parsed.eventsFile.trim().length === 0) return null;
    return parsed.eventsFile.trim();
  } catch {
    return null;
  }
}

function buildEventRecord(event = {}, options = {}) {
  const src = event && typeof event === 'object' ? event : {};
  const category = typeof src.category === 'string' && src.category.trim()
    ? src.category.trim()
    : (typeof src.eventType === 'string' && src.eventType.trim() ? src.eventType.trim() : 'skill_anomaly');
  const eventType = typeof src.eventType === 'string' && src.eventType.trim()
    ? src.eventType.trim()
    : category;

  const rawRecord = {
    eventId: typeof src.eventId === 'string' && src.eventId.trim() ? src.eventId.trim() : crypto.randomUUID(),
    timestamp: typeof src.timestamp === 'string' && src.timestamp.trim() ? src.timestamp.trim() : new Date().toISOString(),
    skill: typeof src.skill === 'string' && src.skill.trim() ? src.skill.trim() : 'unknown',
    eventType,
    runId: src.runId !== undefined ? src.runId : null,
    batchId: src.batchId !== undefined ? src.batchId : null,
    specSlug: src.specSlug !== undefined ? src.specSlug : null,
    branch: src.branch !== undefined ? src.branch : null,
    step: src.step !== undefined ? src.step : null,
    taskId: src.taskId !== undefined ? src.taskId : null,
    severity: typeof src.severity === 'string' && src.severity.trim() ? src.severity.trim() : 'error',
    category,
    message: src.message !== undefined && src.message !== null ? String(src.message) : '',
    commandOrTool: src.commandOrTool !== undefined ? src.commandOrTool : null,
    exitCode: src.exitCode !== undefined ? src.exitCode : null,
    files: Array.isArray(src.files) ? src.files.slice() : [],
    context: src.context && typeof src.context === 'object' && !Array.isArray(src.context) ? src.context : {},
  };

  return redactValue(rawRecord, options);
}

function computeEventFingerprint(record = {}) {
  const src = record && typeof record === 'object' ? record : {};
  const parts = [
    src.runId === undefined || src.runId === null ? '' : String(src.runId),
    src.batchId === undefined || src.batchId === null ? '' : String(src.batchId),
    src.specSlug === undefined || src.specSlug === null ? '' : String(src.specSlug),
    src.step === undefined || src.step === null ? '' : String(src.step),
    src.taskId === undefined || src.taskId === null ? '' : String(src.taskId),
    src.category === undefined || src.category === null ? '' : String(src.category).trim(),
    src.severity === undefined || src.severity === null ? '' : String(src.severity).trim(),
    src.message === undefined || src.message === null ? '' : String(src.message),
    src.timestamp === undefined || src.timestamp === null ? '' : String(src.timestamp).trim(),
  ];
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function hasDuplicateInFile(target, explicitEventId, fingerprint) {
  if (!fs.existsSync(target)) return false;
  const content = fs.readFileSync(target, 'utf8');
  if (!content) return false;
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let existing;
    try {
      existing = JSON.parse(line);
    } catch {
      continue;
    }
    if (!existing || typeof existing !== 'object') continue;
    if (explicitEventId) {
      if (existing.eventId === explicitEventId) return true;
    } else if (computeEventFingerprint(existing) === fingerprint) {
      return true;
    }
  }
  return false;
}

function emitErrorEvent(event, options = {}) {
  try {
    const target = (options && typeof options.eventsFile === 'string' && options.eventsFile.trim())
      ? options.eventsFile.trim()
      : resolveEventsFile(options);
    if (!target) return false;

    const explicitEventId = event && typeof event === 'object'
      && typeof event.eventId === 'string' && event.eventId.trim()
      ? event.eventId.trim()
      : null;
    const record = buildEventRecord(event, options);
    const fingerprint = computeEventFingerprint(record);
    try {
      if (hasDuplicateInFile(target, explicitEventId, fingerprint)) {
        return false;
      }
    } catch {
      // Fail-open on unreadable existing target; let mkdir/append handle write errors.
    }
    const dir = path.dirname(target);
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(target, `${JSON.stringify(record)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

function writeSentinel(stateDir, eventsFile, meta = {}) {
  const sentinelPath = getSentinelPath(stateDir);
  const payload = {
    pid: Number.isInteger(meta.pid) ? meta.pid : process.pid,
    eventsFile: path.resolve(eventsFile),
    startedAt: typeof meta.startedAt === 'string' ? meta.startedAt : new Date().toISOString(),
  };
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(sentinelPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return sentinelPath;
}

function removeSentinel(stateDir, ownerPid = process.pid) {
  try {
    const sentinelPath = getSentinelPath(stateDir);
    if (!fs.existsSync(sentinelPath)) return false;
    const raw = fs.readFileSync(sentinelPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || parsed.pid !== ownerPid) {
      return false;
    }
    fs.unlinkSync(sentinelPath);
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  SENTINEL_FILENAME,
  DEFAULT_EVENTS_SUBDIR,
  EVENT_CATEGORIES,
  fallbackRedactSecrets,
  redactSecrets,
  redactValue,
  isPidAlive,
  getSentinelPath,
  resolveEventsFile,
  buildEventRecord,
  computeEventFingerprint,
  emitErrorEvent,
  writeSentinel,
  removeSentinel,
};
