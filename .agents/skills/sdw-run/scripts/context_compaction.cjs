'use strict';

// Spec 00216 feasibility spike: agent-agnostic host session context check.
// The CLI cannot observe the host agent's session context; the host answers
// through the strict response contract in templates/context-response-contract.md.
// No vendor-specific compaction command is hardcoded here.

const fs = require('fs');
const path = require('path');

const DEFAULT_THRESHOLD_PERCENT = 50;
const RECOMMENDATIONS = ['proceed', 'compact_then_proceed', 'unknown'];
const RESPONSE_FIELDS = ['contextPercent', 'compactionAvailable', 'nativeCompactionCommand', 'recommendation'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function resolveConfig(config) {
  const section = config && isPlainObject(config.contextCompaction) ? config.contextCompaction : {};
  const threshold = typeof section.thresholdPercent === 'number'
    && Number.isFinite(section.thresholdPercent)
    && section.thresholdPercent >= 0
    && section.thresholdPercent <= 100
    ? section.thresholdPercent
    : DEFAULT_THRESHOLD_PERCENT;
  return {
    enabled: section.enabled === true,
    thresholdPercent: threshold,
    mode: typeof section.mode === 'string' && section.mode.trim() ? section.mode.trim() : 'contract'
  };
}

function isEnabled(config) {
  return resolveConfig(config).enabled === true;
}

// Reads a host answer from an inline JSON string, an object, or a project
// relative file path. Any read/parse failure stays fail-open via parseError.
function loadHostAnswer(answerInput, targetRoot) {
  if (answerInput === undefined || answerInput === null) return { raw: null, missing: true };
  if (isPlainObject(answerInput)) return { raw: answerInput };
  if (typeof answerInput !== 'string') return { raw: answerInput };
  const text = answerInput.trim();
  if (!text) return { raw: null, missing: true };
  if (text.startsWith('{') || text.startsWith('[') || text.startsWith('"')) {
    try {
      return { raw: JSON.parse(text) };
    } catch (err) {
      return { raw: null, parseError: `invalid JSON answer: ${err.message}` };
    }
  }
  const abs = path.isAbsolute(text) ? text : path.resolve(targetRoot || process.cwd(), text);
  if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
    try {
      return { raw: JSON.parse(fs.readFileSync(abs, 'utf8')) };
    } catch (err) {
      return { raw: null, parseError: `invalid JSON answer file: ${err.message}` };
    }
  }
  try {
    return { raw: JSON.parse(text) };
  } catch (err) {
    return { raw: null, parseError: `answer is neither inline JSON nor a readable JSON file: ${err.message}` };
  }
}

function validateContextResponse(raw) {
  const empty = {
    contextPercent: null,
    compactionAvailable: null,
    nativeCompactionCommand: null,
    recommendation: null
  };
  if (raw === undefined || raw === null) {
    return { status: 'missing', valid: false, issues: ['missing-answer'], data: empty };
  }
  if (!isPlainObject(raw)) {
    return { status: 'malformed', valid: false, issues: ['answer-not-object'], data: empty };
  }

  const issues = [];
  for (const field of RESPONSE_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(raw, field)) issues.push(`missing-field:${field}`);
  }
  for (const key of Object.keys(raw)) {
    if (!RESPONSE_FIELDS.includes(key)) issues.push(`unexpected-field:${key}`);
  }

  let contextPercent = null;
  if (Object.prototype.hasOwnProperty.call(raw, 'contextPercent')) {
    const value = raw.contextPercent;
    if (value === null) contextPercent = null;
    else if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) {
      issues.push('invalid-contextPercent');
    } else contextPercent = value;
  }

  let compactionAvailable = null;
  if (Object.prototype.hasOwnProperty.call(raw, 'compactionAvailable')) {
    if (typeof raw.compactionAvailable !== 'boolean') issues.push('invalid-compactionAvailable');
    else compactionAvailable = raw.compactionAvailable;
  }

  let nativeCompactionCommand = null;
  if (Object.prototype.hasOwnProperty.call(raw, 'nativeCompactionCommand')) {
    const value = raw.nativeCompactionCommand;
    if (value === null) nativeCompactionCommand = null;
    else if (typeof value !== 'string' || value.trim().length === 0) issues.push('invalid-nativeCompactionCommand');
    else nativeCompactionCommand = value.trim();
  }

  let recommendation = null;
  if (Object.prototype.hasOwnProperty.call(raw, 'recommendation')) {
    if (!RECOMMENDATIONS.includes(raw.recommendation)) issues.push('invalid-recommendation');
    else recommendation = raw.recommendation;
  }

  const data = { contextPercent, compactionAvailable, nativeCompactionCommand, recommendation };
  if (issues.length > 0) {
    return { status: 'malformed', valid: false, issues, data };
  }

  const contradictions = [];
  if (compactionAvailable === true && !nativeCompactionCommand) contradictions.push('available-without-command');
  if (compactionAvailable === false && nativeCompactionCommand) contradictions.push('command-without-availability');
  if (recommendation === 'compact_then_proceed' && compactionAvailable !== true) contradictions.push('compact-without-capability');
  if (recommendation === 'compact_then_proceed' && !nativeCompactionCommand) contradictions.push('compact-without-command');
  if (recommendation === 'compact_then_proceed' && contextPercent === null) contradictions.push('compact-without-contextPercent');
  if (contradictions.length > 0) {
    return {
      status: 'contradictory',
      valid: false,
      issues: contradictions.map((issue) => `contradictory:${issue}`),
      data
    };
  }
  return { status: 'valid', valid: true, issues: [], data };
}

// Within one threshold crossing at most one compaction request is made.
// A drop to/below the threshold ends the crossing; a step change starts a
// new checkpoint window as recorded by the ordering keys in spec 00216.
function hasOpenCompactionRequest(previousChecks, thresholdPercent, step) {
  if (!Array.isArray(previousChecks) || previousChecks.length === 0) return false;
  let lastRequestIndex = -1;
  for (let index = previousChecks.length - 1; index >= 0; index -= 1) {
    const check = previousChecks[index];
    if (check && check.compactionRequested === true) {
      lastRequestIndex = index;
      break;
    }
  }
  if (lastRequestIndex < 0) return false;
  for (let index = lastRequestIndex + 1; index < previousChecks.length; index += 1) {
    const check = previousChecks[index];
    if (check && typeof check.contextPercent === 'number'
      && Number.isFinite(check.contextPercent) && check.contextPercent <= thresholdPercent) {
      return false;
    }
  }
  const lastRequest = previousChecks[lastRequestIndex];
  const currentStep = step === undefined ? null : step;
  const requestStep = lastRequest && lastRequest.step !== undefined ? lastRequest.step : null;
  if (currentStep !== null && requestStep !== null && currentStep !== requestStep) return false;
  return true;
}

function evaluateContextCheck({
  raw,
  parseError,
  missing,
  config,
  previousChecks,
  checkpoint,
  step,
  at
}) {
  const resolved = resolveConfig(config);
  const thresholdPercent = resolved.thresholdPercent;
  let validation;
  if (parseError) {
    validation = { status: 'malformed', valid: false, issues: [`answer-parse-error:${parseError}`], data: null };
  } else if (missing === true) {
    validation = { status: 'missing', valid: false, issues: ['missing-answer'], data: null };
  } else {
    validation = validateContextResponse(raw);
  }

  const data = validation.data || {
    contextPercent: null,
    compactionAvailable: null,
    nativeCompactionCommand: null,
    recommendation: null
  };
  let action = 'proceed';
  let reason;
  let compactionRequested = false;

  if (validation.status === 'missing') reason = 'missing-answer';
  else if (validation.status === 'malformed') reason = 'malformed-answer';
  else if (validation.status === 'contradictory') reason = 'contradictory-answer';
  else {
    const { contextPercent, compactionAvailable, nativeCompactionCommand, recommendation } = data;
    if (contextPercent === null) reason = 'unknown-context';
    else if (contextPercent <= thresholdPercent) reason = 'below-or-at-threshold';
    else if (compactionAvailable !== true || !nativeCompactionCommand) reason = 'unknown-capability';
    else if (recommendation === 'proceed') reason = 'host-proceed';
    else if (recommendation === 'unknown') reason = 'unknown-recommendation';
    else if (recommendation === 'compact_then_proceed') {
      if (hasOpenCompactionRequest(previousChecks, thresholdPercent, step)) {
        reason = 'already-compacted-this-crossing';
      } else {
        action = 'compact_requested';
        reason = 'threshold-crossed';
        compactionRequested = true;
      }
    }
  }

  const entry = {
    at: at || new Date().toISOString(),
    checkpoint: checkpoint || 'unknown',
    step: step === undefined ? null : step,
    contextPercent: data.contextPercent,
    compactionAvailable: data.compactionAvailable,
    nativeCompactionCommand: data.nativeCompactionCommand,
    recommendation: data.recommendation,
    validation: validation.status,
    issues: validation.issues || [],
    thresholdPercent,
    action,
    reason,
    compactionRequested
  };
  return {
    action,
    reason,
    compactionRequested,
    nativeCompactionCommand: data.nativeCompactionCommand,
    validation,
    entry
  };
}

function runRunContextCheck({
  state,
  config,
  checkpoint,
  step,
  answer,
  parseError,
  missing,
  at
}) {
  const previousChecks = state && Array.isArray(state.contextChecks) ? state.contextChecks : [];
  const result = evaluateContextCheck({
    raw: answer,
    parseError,
    missing,
    config,
    previousChecks,
    checkpoint,
    step,
    at
  });
  if (state) {
    if (!Array.isArray(state.contextChecks)) state.contextChecks = [];
    state.contextChecks.push(result.entry);
  }
  return result;
}

function answerForItem(answerSource, item, index) {
  let value = answerSource;
  if (typeof answerSource === 'function') value = answerSource(item, index);
  else if (Array.isArray(answerSource)) value = answerSource[index];
  return value;
}

function runBatchContextCheck({
  manifest,
  config,
  checkpoint,
  step,
  answer,
  parseError,
  missing,
  at,
  item
}) {
  const previousChecks = manifest && Array.isArray(manifest.contextChecks) ? manifest.contextChecks : [];
  const result = evaluateContextCheck({
    raw: answer,
    parseError,
    missing,
    config,
    previousChecks,
    checkpoint,
    step,
    at
  });
  if (manifest) {
    if (!Array.isArray(manifest.contextChecks)) manifest.contextChecks = [];
    if (item) {
      result.entry.itemSlug = item.slug || null;
      result.entry.itemIndex = item.index !== undefined ? item.index : null;
    }
    manifest.contextChecks.push(result.entry);
  }
  return result;
}

module.exports = {
  DEFAULT_THRESHOLD_PERCENT,
  RECOMMENDATIONS,
  RESPONSE_FIELDS,
  resolveConfig,
  isEnabled,
  loadHostAnswer,
  validateContextResponse,
  evaluateContextCheck,
  hasOpenCompactionRequest,
  runRunContextCheck,
  answerForItem,
  runBatchContextCheck
};
