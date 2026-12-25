'use strict';

const fs = require('fs');
const path = require('path');
const { isTestFile } = require('./evidence_validator.cjs');
const { splitCanonical } = require('../../sdw-spec/scripts/validate_spec.cjs');

// Shared section/fence/code helpers used by every specification scan in both
// this module and dag_planner.cjs, so all ingress parsers agree on what is a
// fenced or indented example and which headings are descriptive.
const COMMON_NON_NORMATIVE_TITLES = [
  'evidence', 'why', 'description', 'out of scope', 'negative scenarios',
  'negative scenario', 'negative failing test scenarios', 'negative test scenarios',
  'memory reconciliation', 'validation commands',
  'validation command', 'prior work sweep', 'prior work', 'background',
  // Spec 00202 AC5: descriptive prose sections mention paths without declaring
  // work. Notes sections stay normative (legacy specifications declare
  // surfaces there); clauses that mark their own mentions prose-only are
  // filtered per token below. The last group names the canonical human-area
  // headings (spec_standard: between the H1 title and `## Implementation
  // Plan` is plain human prose) and the validation/verification headings,
  // which likewise only describe or check work another section declares.
  'architectural design', 'assumptions open questions', 'definition of ready',
  'invariants edge cases', 'validation observation notes', 'model evaluation',
  'compatibility analysis', 'design intent', 'user visible change', 'scope',
  'human owned decisions', 'summary', 'context', 'problem', 'proposed fix',
  'suggested fix', 'validation', 'validation notes', 'verification', 'test plan'
];

const normalizeHeadingTitle = (title) => String(title || '')
  .toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();

function matchesExcludedHeading(normalized, titles) {
  if (!normalized) return false;
  return titles.some((title) =>
    normalized === title || normalized.startsWith(title + ' ') || normalized.startsWith(title + ':'));
}

// Canonical specs (spec_standard) split at the single level-2
// `## Implementation Plan` heading: everything before it is the human area,
// plain prose with no normative statement, whatever heading (or none) names
// the paragraph. Scans that only run on legacy specs without that heading
// keep their previous behaviour (-1), so the boundary is a shared gate
// rather than another per-title lexicon entry.
function implementationPlanLineIndex(lines) {
  const fenceState = createFenceState();
  for (let index = 0; index < lines.length; index += 1) {
    if (trackFenceLine(fenceState, lines[index]).inFence) continue;
    const heading = String(lines[index] || '').match(/^\s{0,3}(#{1,6})\s+(.+?)\s*$/);
    if (heading && heading[1].length === 2 && normalizeHeadingTitle(heading[2]) === 'implementation plan') {
      return index;
    }
  }
  return -1;
}

// A fence marker is three or more backticks or tildes, optionally inside a
// blockquote prefix. Opening stores char and length so a mismatched marker or
// a shorter nested marker never closes an open fence.
function parseFenceMarker(line) {
  const match = String(line || '').match(/^[ \t]*(?:>[ \t]*)*(`{3,}|~{3,})([\s\S]*)$/);
  if (!match) return null;
  const run = match[1];
  const char = run[0];
  const info = match[2] || '';
  // CommonMark: a backtick fence's info string may not contain a backtick.
  if (char === '`' && info.includes('`')) return null;
  return { char, length: run.length, info };
}

function createFenceState() {
  return { open: null };
}

function trackFenceLine(state, line) {
  const marker = parseFenceMarker(line);
  if (state.open) {
    if (marker && marker.char === state.open.char
      && marker.length >= state.open.length
      && /^[ \t]*$/.test(marker.info)) {
      state.open = null;
    }
    return { inFence: true, fenceLine: true };
  }
  if (marker) {
    state.open = { char: marker.char, length: marker.length };
    return { inFence: true, fenceLine: true };
  }
  return { inFence: false, fenceLine: false };
}

// Markdown indented code block: a non-list line indented four or more spaces
// (or a tab) is illustrative, not a declaration or a heading.
function isIndentedCodeLine(line) {
  const raw = String(line || '');
  if (!/^(?: {4,}|\t)/.test(raw)) return false;
  if (/^(?: {4,}|\t)*(?:[-*+]|\d+[.)])[ \t]+/.test(raw)) return false;
  return true;
}

// Action verbs that edit a file. Inflections cover passive, gerund, and noun
// phrasings ("never updated", "do not create", "missing removal") so clause
// prohibition and prose-only detection share one vocabulary.
const EDIT_VERB_PATTERN = '(?:'
  + 'load(?:s|ed|ing)?'
  + '|updat(?:e|es|ed|ing)'
  + '|modify|modifies|modified|modifying'
  + '|edit(?:s|ed|ing)?'
  + '|touch(?:es|ed|ing)?'
  + '|chang(?:e|es|ed|ing)'
  + '|delet(?:e|es|ed|ing)'
  + '|writ(?:e|es|ing|ten)|wrote'
  + '|duplicat(?:e|es|ed|ing)'
  + '|read(?:s|ing)?'
  + '|add(?:s|ed|ing)?'
  + '|creat(?:e|es|ed|ing|ion)'
  + '|document(?:s|ed|ing|ation)?'
  + '|remov(?:e|es|ed|ing|al)'
  + '|renam(?:e|es|ed|ing)'
  + '|extend(?:s|ed|ing)?'
  + '|synchroniz(?:e|es|ed|ing|ation)'
  + '|synchronis(?:e|es|ed|ing|ation)'
  + '|sync(?:s|ed|ing)?'
  + '|refresh(?:es|ed|ing)?'
  + '|preserv(?:e|es|ed|ing)'
  + '|maintain(?:s|ed|ing)?'
  + '|keep(?:s|ing)?|kept'
  + '|leav(?:e|es|ing)|left'
  + '|alter(?:s|ed|ing)?'
  + '|rewrit(?:e|es|ing|ten)'
  + '|replac(?:e|es|ed|ing)'
  + '|overwrit(?:e|es|ing|ten)|overwrote'
  + '|insert(?:s|ed|ing)?'
  + '|append(?:s|ed|ing)?'
  + ')';
// Write-edit verbs for the prose-only affirmative check (CR-702): the
// read-only/load verbs and the documentation noun never govern an edit, so
// "Read `X` only as context" stays prose-only while "Document `X` for
// context" (round 6) remains an affirmative declaration.
const AFFIRMATIVE_EDIT_VERB_PATTERN = '(?:'
  + 'updat(?:e|es|ed|ing)'
  + '|modify|modifies|modified|modifying'
  + '|edit(?:s|ed|ing)?'
  + '|touch(?:es|ed|ing)?'
  + '|chang(?:e|es|ed|ing)'
  + '|delet(?:e|es|ed|ing)'
  + '|writ(?:e|es|ing|ten)|wrote'
  + '|duplicat(?:e|es|ed|ing)'
  + '|add(?:s|ed|ing)?'
  + '|creat(?:e|es|ed|ing|ion)'
  + '|document(?:s|ed|ing)?'
  + '|remov(?:e|es|ed|ing|al)'
  + '|renam(?:e|es|ed|ing)'
  + '|extend(?:s|ed|ing)?'
  + '|synchroniz(?:e|es|ed|ing|ation)'
  + '|synchronis(?:e|es|ed|ing|ation)'
  + '|sync(?:s|ed|ing)?'
  + '|refresh(?:es|ed|ing)?'
  + '|preserv(?:e|es|ed|ing)'
  + '|maintain(?:s|ed|ing)?'
  + '|keep(?:s|ing)?|kept'
  + '|leav(?:e|es|ing)|left'
  + '|alter(?:s|ed|ing)?'
  + '|rewrit(?:e|es|ing|ten)'
  + '|replac(?:e|es|ed|ing)'
  + '|overwrit(?:e|es|ing|ten)|overwrote'
  + '|insert(?:s|ed|ing)?'
  + '|append(?:s|ed|ing)?'
  + ')';
const MENTION_VERB_PATTERN = '(?:mention(?:s|ed|ing)?|referenc(?:e|es|ed|ing)|list(?:s|ed|ing)?|note(?:s|d|ing)?|cit(?:e|es|ed|ing)|quot(?:e|es|ed|ing))';
// Prohibition verbs extend the edit set with mention-type verbs a clause can
// negate ("do not mention `X`", "never reference `X`", "do not list `X`").
// They stay out of EDIT_VERB_PATTERN so the prose-only affirmative-edit check
// never treats a mention verb as an edit governing the token.
const PROHIBITION_VERB_PATTERN = '(?:'
  + EDIT_VERB_PATTERN
  + '|mention(?:s|ed|ing)?'
  + '|referenc(?:e|es|ed|ing)'
  + '|list(?:s|ed|ing)?'
  + '|includ(?:e|es|ed|ing)'
  + '|quot(?:e|es|ed|ing)'
  + '|cit(?:e|es|ed|ing)'
  + '|describ(?:e|es|ed|ing)'
  + '|nam(?:e|es|ed|ing)'
  + '|discuss(?:es|ed|ing)?'
  + ')';
// Filler adverbs may sit between a clause separator and the fresh verb that
// opens the next clause ("and also update", "instead please check"); they do
// not change which clause a token belongs to.
const CLAUSE_FILLER_PATTERN = '(?:also|then|instead|please|always|still|again|simply|just|now|actually|directly|additionally|subsequently|finally|next|meanwhile|however|likewise|similarly|conversely|thereafter|yet|so)';
const IMPERATIVE_NEGATION_RE = new RegExp(`\\b(?:(?:(?:do|does|did)\\s+not|(?:don|doesn|didn|couldn|wouldn|can)['’]t|(?:can|could)\\s+not|cannot|(?:shall|must|will|should)n['’]t|won['’]t|never)\\s+(?:(?:ever|again|also|directly|actually|manually|normally|usually|simply|just)\\s+){0,2}|(?:avoid|refrain\\s+from)\\s+(?:(?:ever|again|also|directly|actually|manually|normally|usually|simply|just)\\s+){0,2})${PROHIBITION_VERB_PATTERN}\\b`, 'i');
const PASSIVE_NEGATION_RE = new RegExp(`\\b(?:(?:is|are|was|were|has|have|had)\\s+(?:not|never)|(?:isn|aren|wasn|weren|hasn|haven|hadn)['’]t|cannot|(?:can|could)\\s+not|(?:can|couldn|wouldn)['’]t)\\s+(?:(?:been|(?:to\\s+)?be)\\s+)?${PROHIBITION_VERB_PATTERN}\\b`, 'i');
const NEVER_EDIT_RE = new RegExp(`\\bnever\\s+(?:be\\s+)?${PROHIBITION_VERB_PATTERN}\\b`, 'i');
// "instead of modifying `X`", "rather than modify `X`": the instead-of phrase
// governs the token even though an affirmative edit precedes it in the clause.
const INSTEAD_OF_EDIT_RE = new RegExp(`\\b(?:instead\\s+of|rather\\s+than)\\s+(?:(?:the\\s+system\\s+)?${PROHIBITION_VERB_PATTERN}\\s*)?$`, 'i');
// Exclusion verbs (skip/exclude/omit/avoid) govern their object directly:
// "Skip `X`", "and exclude `X`", "Avoid `X`" leave the token out even without
// a do-not/never negation. A negated exclusion ("do not skip `X`") keeps it.
const NEGATED_OBJECT_PREFIX_RE = /\b(?:(?:and|but|yet|so)\s*,?\s*(?:(?:also|then|instead|please|always|still|again|simply|just|now|actually|directly)\s+)*)?(?:not|never|without(?:\s+(?:(?:all|any|both)\s+)?(?:[A-Za-z]+ing|changes?|edits?|modifications?|updates?|writes?|removal))?(?:\s+to)?|except|excluding|besides|other\s+than|save\s+for|skip(?:s|ped|ping)?|exclud(?:e|es|ed|ing)|omit(?:s|ted|ting)?|avoid(?:s|ed|ing)?|ignor(?:e|es|ed|ing))\s*(?:(?:all|any|both|also|then)\s*)?$/i;
const NEGATED_EXCLUSION_RE = new RegExp(`\\b(?:(?:do|does|did)\\s+not|(?:don|doesn|didn|couldn|wouldn|can)['’]t|(?:can|could)\\s+not|cannot|(?:shall|must|will|should)\\s+(?:not|never)|(?:shall|must|will|should)n['’]t|won['’]t|never)\\s+(?:(?:ever|again|also|directly|actually|manually|normally|usually|simply)\\s+){0,2}(?:skip|exclud|omit|ignor)\\w*(?:\\s+${PROHIBITION_VERB_PATTERN})?\\s*$`, 'i');
// "Skip updating `X`" still governs `X` with the exclusion verb; the gerund
// between the exclusion verb and the token does not make it a declaration.
const EXCLUSION_GERUND_PREFIX_RE = new RegExp(`\\b(?:skip(?:s|ped|ping)?|exclud(?:e|es|ed|ing)|omit(?:s|ted|ting)?|ignor(?:e|es|ed|ing))\\s+(?:(?:all|any|both)\\s+)?${PROHIBITION_VERB_PATTERN}\\s*$`, 'i');
const NO_CHANGES_TO_RE = /\bno\s+(?:changes?|edits?|modifications?|updates?|writes?)\s+(?:to|in|of)\s*$/i;
const AVOID_CHANGES_TO_RE = /\b(?:avoid|refrain\s+from)\s+(?:(?:all|any|both)\s+)?(?:making\s+)?(?:(?:all|any|both)\s+)?(?:changes?|edits?|modifications?|updates?|writes?|removal)\s+(?:to|in|of)\s*$/i;
const NOTHING_IN_RE = /\b(?:nothing|no\s+thing)\s+(?:in|of|about)\s*$/i;
// A fronted subject whose own predicate says it stays unchanged or excluded
// ("`X` remains unchanged", "`X` should stay unchanged", "`X` is excluded")
// is governed by that predicate: anchored to the start of the remainder so
// "update `Y` so the guide remains unchanged" cannot taint `Y`.
const UNCHANGED_AFTER_RE = /^\s*,?\s*(?:(?:shall|must|will|should|is|are|was|were|has|have|had)\s+(?:to\s+)?)?(?:(?:remains?|stays?|be\s+left|is\s+left|are\s+left|was\s+left|were\s+left|left)\s+)?(?:unchanged|untouched|the\s+same|as[- ]is|as\s+it\s+is)\b|^\s*,?\s*(?:(?:is|are|was|were|shall|must|will|should)\s+)?(?:out[- ]of[- ]scope|outside\s+(?:the\s+)?scope|not\s+in\s+scope)\b/i;
const EXCLUDED_AFTER_RE = /^\s*,?\s*(?:(?:shall|must|will|should|is|are|was|were|has|have|had)\s+(?:be\s+)?)?(?:excluded|skipped|omitted|ignored)\b/i;

// A newline opens a fresh clause unless the previous line ends mid-phrase
// (comma/semicolon/colon or a conjunction/preposition/article awaiting its
// object), in which case the wrapped line continues the same clause.
function isLineContinuationBefore(text, index) {
  const before = String(text.slice(0, index)).replace(/\s+$/, '');
  if (!before) return false;
  if (/[,;:]$/.test(before)) return true;
  const lastWord = (before.match(/([A-Za-z]+)$/) || [])[1];
  if (!lastWord) return false;
  const lower = lastWord.toLowerCase();
  if (['and', 'or', 'but', 'yet', 'so', 'of', 'to', 'in', 'for', 'with', 'the', 'a', 'an', 'as', 'by', 'on', 'at', 'from', 'into', 'than', 'then', 'while', 'when', 'nor',
    'shall', 'must', 'will', 'should', 'can', 'could', 'cannot', 'may', 'might', 'not', 'never', 'no', 'do', 'does', 'did', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'has', 'have', 'had', 'am'].includes(lower)) return true;
  // A transitive verb awaiting its object ("Do not modify\n`X`") also
  // continues the clause on the next line.
  return new RegExp(`^(?:${PROHIBITION_VERB_PATTERN})$`, 'i').test(lastWord);
}

// A line that is only a fronted path subject awaiting its predicate
// ("`AGENTS.md`", "The file `AGENTS.md`") does not end the clause: the
// predicate on the next line still governs the token (CR-701).
function isFrontedSubjectBefore(text, index) {
  const before = String(text.slice(0, index)).replace(/\s+$/, '');
  if (!/`[^`\n]*`[.,;:]?$/.test(before)) return false;
  const line = before.slice(before.lastIndexOf('\n') + 1);
  const masked = line.replace(/`[^`\n]*`/g, ' ');
  if (/\b(?:shall|must|will|should|can|could|cannot|is|are|was|were|has|have|had|be|been|being|do|does|did|not|never)\b/i.test(masked)) return false;
  return !new RegExp(`\\b(?:${PROHIBITION_VERB_PATTERN})\\b`, 'i').test(masked);
}

// A sentence-initial reference-only qualifier ("For reference only, load
// `X`") governs the fresh clause after its comma; a comma-starter boundary
// must not split the qualifier from the token it governs (CR-710).
function isSoleReferenceQualifierBefore(text, index) {
  const before = String(text.slice(0, index));
  const segmentStart = Math.max(before.lastIndexOf('.'), before.lastIndexOf(';'), before.lastIndexOf('\n')) + 1;
  const segment = before.slice(segmentStart).replace(/^\s*(?:[-*+]|\d+[.)])?[ \t]*/, '');
  return /^(?:for|as)\s+reference\s+only\s*,?\s*$/i.test(segment);
}

function starterIsIncluding(text, position) {
  return /^including\b/i.test(String(text.slice(position, position + 24)));
}

// A list item whose content is a bare path (or "including <path>") continues
// the lead-in clause instead of opening a new one; a verb-led item opens one.
function isBareListItemContent(text, contentStart) {
  const rest = String(text.slice(contentStart, contentStart + 80));
  return /^(?:including\b|(?:and\s+)?`)/i.test(rest);
}

// Length-preserving masking so verb searches never match inside backticked
// paths (`update.cjs`) or bare slash paths (CR-702).
function maskPathsForVerbSearch(text) {
  const backticked = String(text).replace(/`[^`\n]*`/g, (span) => (
    span.length > 1 ? '`' + ' '.repeat(Math.max(0, span.length - 2)) + '`' : span
  ));
  return backticked.replace(/[A-Za-z0-9_.\-]+(?:\/[A-Za-z0-9_.\-]+)+/g, (token) => ' '.repeat(token.length));
}

// Separators may carry filler/quantifier tokens between the conjunction and
// the next item ("and also `B`", ", and then `B`", "`A` as well as `B`")
// without ending the governor's shared list (CR-708).
const SHARED_LIST_FILLER = '(?:(?:also|then|both|any|all|either)\\s+)*';
const SHARED_LIST_TAIL_RE = new RegExp(`^\\s*(?:\`[^\`\\n]*\`\\s*(?:,\\s*(?:(?:and|or)\\s+)?${SHARED_LIST_FILLER}|\\b(?:and|or)\\b\\s*${SHARED_LIST_FILLER}|\\b(?:also|then|both|any|all|either)\\s+(?:and|or)\\b\\s*${SHARED_LIST_FILLER}|&\\s*${SHARED_LIST_FILLER}|\\bas\\s+well\\s+as\\b\\s*${SHARED_LIST_FILLER}|\\r?\\n[ \\t]*(?:[-*+]|\\d+[.)])[ \\t]+)?)*$`, 'i');

function remainderIsSharedList(remainder) {
  if (!/`/.test(remainder)) return false;
  // Allow a lead-in phrase before the first item ("the following files:\n-"),
  // quantifiers before it ("both `A`"), and a change phrase ("any changes to").
  const preamble = remainder.match(/^\s*(?:(?:make|making)[ \t]+)?(?:(?:all|any|both)[ \t]+)?(?:(?:changes?|edits?|modifications?|updates?|writes?|removal)[ \t]+(?:to|in|of)[ \t]+)?(?:(?:the|following|these|those|this|that|files?|items?|paths?|names?|both|any|all|either|also|then)[ \t]+)*(?:the|following|these|those|this|that|files?|items?|paths?|names?|both|any|all|either|also|then)?[ \t]*:?\s*(?:(?:[-*+]|\d+[.)])[ \t]+)?/i);
  return SHARED_LIST_TAIL_RE.test(remainder.slice(preamble[0].length));
}

function negationBeforeGovernor(text, index) {
  const prior = String(text.slice(0, index));
  return /\b(?:(?:do|does|did)\s+not|(?:don|doesn|didn|couldn|wouldn|can)['’]t|(?:can|could)\s+not|cannot|(?:shall|must|will|should)\s+(?:not|never)|(?:shall|must|will|should)n['’]t|won['’]t|not|never)\s*(?:(?:ever|again|also|directly|actually|manually|normally|usually|simply|just)\s+)*$/i.test(prior);
}

function exclusionGovernorPattern() {
  // A quantifier may sit between the exclusion verb and its object or change
  // noun ("Skip both `A`", "Avoid any changes to `A` and `B`", CR-708).
  return new RegExp(`\\b(?:skip(?:s|ped|ping)?|exclud(?:e|es|ed|ing)|omit(?:s|ted|ting)?|avoid(?:s|ed|ing)?|ignor(?:e|es|ed|ing))\\b\\s*(?:(?:all|any|both)\\s+)?(?:(?:making\\s+)?(?:(?:all|any|both)\\s+)?(?:changes?|edits?|modifications?|updates?|writes?|removal)\\s+(?:to|in|of)\\s+|${PROHIBITION_VERB_PATTERN}\\b\\s*)?`, 'gi');
}

// A negated exclusion governing this token, directly ("do not skip `X`",
// "cannot ignore `X`") or across a shared list ("do not skip `A` and `B`"):
// the token stays declared (CR-703/CR-704).
function isNegatedExclusionGoverning(before, tokenText = '') {
  if (NEGATED_EXCLUSION_RE.test(before)) return true;
  for (const match of before.matchAll(exclusionGovernorPattern())) {
    if (!negationBeforeGovernor(before, match.index)) continue;
    if (remainderIsSharedList(before.slice(match.index + match[0].length) + tokenText)) return true;
  }
  return false;
}

// An exclusion / instead-of / negated-prefix governor at clause level
// prohibits every item in its shared backticked list, not only the first
// (CR-703). A fresh verb after the list ends the governor (the clause
// boundaries already split there), and a negated exclusion never prohibits.
function sharedListProhibited(before, tokenText = '') {
  const patterns = [
    new RegExp(`\\b(?:instead\\s+of|rather\\s+than)\\s+(?:(?:the\\s+system\\s+)?${PROHIBITION_VERB_PATTERN}\\b\\s*)?`, 'gi'),
    exclusionGovernorPattern(),
    /\bno\s+(?:(?:all|any|both)\s+)?(?:changes?|edits?|modifications?|updates?|writes?)\s+(?:to|in|of)\s*/gi,
    /\b(?:avoid|refrain\s+from)\s+(?:(?:all|any|both)\s+)?(?:making\s+)?(?:(?:all|any|both)\s+)?(?:changes?|edits?|modifications?|updates?|writes?|removal)\s+(?:to|in|of)\s*/gi,
    /\b(?:nothing|no\s+thing)\s+(?:in|of|about)\s*/gi,
    /\bwithout\b\s*(?:(?:(?:all|any|both)\s+)?(?:[A-Za-z]+ing|changes?|edits?|modifications?|updates?|writes?|removal)\s+)?(?:to\s+)?/gi,
    /\b(?:not|never|except|excluding|besides|other\s+than|save\s+for)\b\s*/gi
  ];
  for (let patternIndex = 0; patternIndex < patterns.length; patternIndex += 1) {
    const pattern = patterns[patternIndex];
    const isExclusionPattern = patternIndex === 1;
    for (const match of before.matchAll(pattern)) {
      if (!remainderIsSharedList(before.slice(match.index + match[0].length) + tokenText)) continue;
      if (isExclusionPattern && negationBeforeGovernor(before, match.index)) continue;
      return true;
    }
  }
  return false;
}

/**
 * True when the clause governing the token negates the edit, before or after it.
 * Commas do not open a clause for a shared list ("shall not update `AGENTS.md`,
 * `README.md`") unless a fresh verb follows; semicolons, sentence periods, and
 * fresh conjunction clauses ("and update ...", "but preserve ...") reset it.
 */
function isProhibitedByClause(text, tokenIndex, tokenEnd) {
  const modal = /\b(?:shall|must|will|should|cannot|can|could)\b/i;
  const boundaries = [0];
  for (const match of text.matchAll(/;/g)) boundaries.push(match.index + 1);
  // Requiring trailing whitespace keeps the dot in a `README.md` token from
  // opening a clause.
  for (const match of text.matchAll(/\.\s+/g)) {
    // A numbered-list marker ("1. `X`") is not a sentence end when the item
    // is a bare path continuing a lead-in clause (CR-701).
    const lineStart = text.lastIndexOf('\n', match.index - 1) + 1;
    if (/^\s*\d+$/.test(text.slice(lineStart, match.index))
      && isBareListItemContent(text, match.index + match[0].length)) continue;
    boundaries.push(match.index + match[0].length);
  }
  // Newline, blank-line, and list-item boundaries mirror the prose-only guard:
  // a prohibition on one line or bullet never leaks into the next. A generic
  // newline before a capital/backtick opener counts unless the previous line
  // ends mid-phrase (see isLineContinuationBefore); a newline before a fresh
  // clause starter counts unconditionally.
  for (const match of text.matchAll(/\r?\n[ \t]*(?:[-*+]|\d+[.)])[ \t]+|\r?\n[ \t]*\r?\n/g)) {
    // A lead-in ending mid-phrase ("Do not modify the following files:\n-")
    // and a bare-path list item continue the governing clause (CR-701).
    const isListBoundary = /(?:[-*+]|\d+[.)])[ \t]+$/.test(match[0]);
    if (!isListBoundary) {
      // A blank line separates paragraphs; only a mid-phrase lead-in whose
      // bare list follows it continues across the blank.
      const nextIsBareList = /^\s*(?:[-*+]|\d+[.)])[ \t]+(?:including\b|(?:and\s+)?`)/i.test(text.slice(match.index + match[0].length, match.index + match[0].length + 80));
      const beforeBlank = text.slice(0, match.index).replace(/\s+$/, '');
      const prevLine = beforeBlank.slice(beforeBlank.lastIndexOf('\n') + 1);
      if (isLineContinuationBefore(text, match.index)) continue;
      if (nextIsBareList && !prevLine.includes('`')) continue;
      boundaries.push(match.index + match[0].length);
      continue;
    }
    if (isLineContinuationBefore(text, match.index) || isFrontedSubjectBefore(text, match.index)) continue;
    if (isBareListItemContent(text, match.index + match[0].length)) continue;
    boundaries.push(match.index + match[0].length);
  }
  for (const match of text.matchAll(new RegExp(`\\r?\\n[ \\t]*(?:${CLAUSE_FILLER_PATTERN}[ \\t]+)*(?:the\\s+system\\s+)?(?=${PROSE_CLAUSE_STARTERS}\\b)`, 'gi'))) {
    if (starterIsIncluding(text, match.index + match[0].length)) continue;
    if (isLineContinuationBefore(text, match.index) || isFrontedSubjectBefore(text, match.index)) continue;
    boundaries.push(match.index + match[0].length);
  }
  for (const match of text.matchAll(/\r?\n[ \t]*(?=[A-Z`*_(])/g)) {
    if (!isLineContinuationBefore(text, match.index) && !isFrontedSubjectBefore(text, match.index)) boundaries.push(match.index + match[0].length);
  }
  for (const match of text.matchAll(new RegExp(`\\b(?:and|but|yet|so)\\s*,?\\s+(?:${CLAUSE_FILLER_PATTERN}\\s+)*(?:the\\s+system\\s+)?(?:shall|must|will|should)\\b`, 'gi'))) {
    boundaries.push(match.index);
  }
  const priorModal = (index) => {
    const prior = Math.max(...boundaries.filter((boundary) => boundary <= index));
    return modal.test(text.slice(prior, index));
  };
  for (const match of text.matchAll(new RegExp(`,\\s+(?:${CLAUSE_FILLER_PATTERN}\\s+)*(?:the\\s+system\\s+)?(?:shall|must|will|should)\\b`, 'gi'))) {
    if (priorModal(match.index)) boundaries.push(match.index);
  }
  for (const match of text.matchAll(new RegExp(`\\b(?:and|but|yet|so)\\s*,?\\s+(?:${CLAUSE_FILLER_PATTERN}\\s+)*\`[^\`\\n]+\`\\s+(?:the\\s+system\\s+)?(?:shall|must|will|should)\\b`, 'gi'))) {
    if (priorModal(match.index)) boundaries.push(match.index);
  }
  // A conjunction followed by a fresh verb or clause starter opens a new
  // clause even without a second modal ("shall not update A and update B",
  // "Never update A, but preserve B"). A shared list has no verb after the
  // conjunction and stays in one clause. Filler adverbs between the
  // separator and the fresh verb ("and also update", "instead please
  // check") belong to the fresh clause, not the negated one.
  for (const match of text.matchAll(new RegExp(`\\b(?:and|but|yet|so)\\s*,?\\s+(?:${CLAUSE_FILLER_PATTERN}\\s+)*(?=${PROSE_CLAUSE_STARTERS}\\b)`, 'gi'))) {
    if (starterIsIncluding(text, match.index + match[0].length)) continue;
    if (isFrontedSubjectBefore(text, match.index)) continue;
    boundaries.push(match.index);
  }
  for (const match of text.matchAll(new RegExp(`,\\s*(?:${CLAUSE_FILLER_PATTERN}\\s+)*(?=${PROSE_CLAUSE_STARTERS}\\b)`, 'gi'))) {
    if (starterIsIncluding(text, match.index + match[0].length)) continue;
    if (isFrontedSubjectBefore(text, match.index)) continue;
    boundaries.push(match.index);
  }
  boundaries.sort((a, b) => a - b);
  let start = 0;
  let end = text.length;
  for (const boundary of boundaries) {
    if (boundary <= tokenIndex) start = boundary;
    else { end = boundary; break; }
  }

  const before = text.slice(start, tokenIndex);
  // Only a directly negated modal prohibits the token. A bare negation
  // negating another phrase ("shall, without exposing secrets, update
  // `README.md`") leaves the token's own edit mandated.
  const tokenText = tokenEnd === undefined ? '' : text.slice(tokenIndex, tokenEnd);
  const negatedExclusion = isNegatedExclusionGoverning(before, tokenText);
  if (!negatedExclusion && /\b(?:(?:shall|must|will|should)\s+(?:not|never)|(?:shall|must|will|should)n['’]t|won['’]t|cannot|(?:can|could)\s+not|(?:can|couldn|wouldn)['’]t)\b/i.test(before)) return true;
  if (!negatedExclusion && IMPERATIVE_NEGATION_RE.test(before)) return true;
  if (INSTEAD_OF_EDIT_RE.test(before)) return true;
  if (sharedListProhibited(before, tokenText)) return true;
  if (!negatedExclusion && (NEGATED_OBJECT_PREFIX_RE.test(before) || EXCLUSION_GERUND_PREFIX_RE.test(before))) return true;
  if (NO_CHANGES_TO_RE.test(before)) return true;
  if (AVOID_CHANGES_TO_RE.test(before)) return true;
  if (NOTHING_IN_RE.test(before)) return true;
  if (tokenEnd === undefined) return false;

  // A fronted subject ("`README.md` shall not be updated") carries its negation
  // after the token, so inspect the rest of its clause.
  const after = text.slice(tokenEnd, end);
  if (/^\s*,?\s*(?:the\s+system\s+)?(?:(?:shall|must|will|should)\s+(?:not|never)|cannot|(?:can|could)\s+not|(?:can|couldn|wouldn)['’]t)\b/i.test(after)) return true;
  if (/^\s*,?\s*(?:the\s+system\s+)?(?:(?:shall|must|will|should)n['’]t|won['’]t)\b/i.test(after)) return true;
  if (/^\s*,?\s*(?:(?:is|are|was|were|has|have|had)\s+(?:not|never)|(?:isn|aren|wasn|weren|hasn|haven|hadn)['’]t)\s+(?:been\s+|(?:to\s+)?be\s+)?/i.test(after)) return true;
  if (UNCHANGED_AFTER_RE.test(after)) return true;
  if (EXCLUDED_AFTER_RE.test(after)) return true;
  if (/^\s*,?\s*(?:unchanged|untouched|alone|intact|as\s+it\s+is|as[- ]is)\b/i.test(after)
    && /\b(?:leave|leaves|leaving|keep|keeps|keeping|kept|hold|holds)\b/i.test(before)) return true;
  // Without a modal before the token it is a fronted subject, so a later
  // "not be" or passive "is never updated" negates it; an object token is
  // already governed by its own modal.
  return !modal.test(before)
    && (/\b(?:not|never)\s+(?:to\s+)?be\b/i.test(after) || PASSIVE_NEGATION_RE.test(after));
}

// Starter words that open a fresh clause after a conjunction, comma, list
// marker, or newline: a prose-only or negation marker there governs only its
// own segment, leaving an affirmative sibling on the same line intact.
const PROSE_CLAUSE_STARTERS = '(?:prose(?:[- ]only)?|historical|prior|earlier|previous|background|contextual|never|do|does|did|shall|must|will|should|cannot|can|could'
  + '|load(?:s|ed|ing)?|updat(?:e|es|ed|ing)|modif(?:y|ies|ied|ying)|edit(?:s|ed|ing)?|touch(?:es|ed|ing)?'
  + '|chang(?:e|es|ed|ing)|delet(?:e|es|ed|ing)|writ(?:e|es|ing|ten)|wrote|duplicat(?:e|es|ed|ing)|read(?:s|ing)?'
  + '|add(?:s|ed|ing)?|creat(?:e|es|ed|ing|ion)|document(?:s|ed|ing|ation)?|remov(?:e|es|ed|ing|al)'
  + '|renam(?:e|es|ed|ing)|extend(?:s|ed|ing)?|synchroniz(?:e|es|ed|ing)|synchronis(?:e|es|ed|ing)'
  + '|sync(?:s|ed|ing)?|refresh(?:es|ed|ing)?|preserv(?:e|es|ed|ing)|keep(?:s|ing)?|kept|leav(?:e|es|ing)'
  + '|ensure(?:s|d|ing)?|fix(?:es|ed|ing)?|generat(?:e|es|ed|ing)|implement(?:s|ed|ing)?|refactor(?:s|ed|ing)?'
  + '|migrat(?:e|es|ed|ing)|maintain(?:s|ed|ing)?|alter(?:s|ed|ing)?|rewrit(?:e|es|ing|ten)'
  + '|check(?:s|ed|ing)?(?![ \\t]+of\\b)|inspect(?:s|ed|ing)?(?![ \\t]+of\\b)|review(?:s|ed|ing)?(?![ \\t]+of\\b)|verif(?:y|ies|ied|ying)|confirm(?:s|ed|ing)?(?![ \\t]+of\\b)'
  + '|skip(?:s|ped|ping)?|exclud(?:e|es|ed|ing)|omit(?:s|ted|ting)?'
  // "review of `X`" stays inside a shared noun phrase ("mentions of `A` and
  // review of `B`"); the lookahead above keeps the of-phrase in its clause
  // while a direct-object "review `B`" still opens a fresh clause.
  + '|mention(?:s|ed|ing)?|referenc(?:e|es|ed|ing)|list(?:s|ed|ing)?|includ(?:e|es|ed|ing)|ignor(?:e|es|ed|ing)'
  + '|replac(?:e|es|ed|ing)|insert(?:s|ed|ing)?|append(?:s|ed|ing)?|overwrit(?:e|es|ing|ten)|quot(?:e|es|ed|ing)|cit(?:e|es|ed|ing))';

// A mention word governs a token only as a verb. The same spelling as a noun
// ("Add a note to `X`", "Update the reference in `X`", CR-706) is preceded by
// a determiner/adjective and followed by a prepositional phrase, so the edit
// verb before it ("add", "update") is the governor and the token stays a
// declaration. A demonstrative subject pronoun with the 3sg verb form ("that
// notes `X`") is a verb, not a determiner-noun pair.
function mentionMatchIsNounHomograph(maskedBeforeToken, mentionMatch) {
  const prevWords = String(maskedBeforeToken.slice(0, mentionMatch.index)).match(/[A-Za-z]+/g) || [];
  if (prevWords.length === 0) return false;
  const immediatePrev = prevWords[prevWords.length - 1].toLowerCase();
  const strongDeterminers = new Set(['a', 'an', 'the', 'any', 'each', 'every']);
  const demonstratives = new Set(['this', 'that', 'these', 'those']);
  const adjectives = new Set([
    'new', 'brief', 'short', 'passing', 'incidental', 'historical', 'prior',
    'earlier', 'previous', 'contextual', 'background', 'prose', 'informational',
    'quick', 'final', 'existing', 'old'
  ]);
  if (strongDeterminers.has(immediatePrev)) return true;
  if (adjectives.has(immediatePrev)) return true;
  if (demonstratives.has(immediatePrev)) {
    const singularVerb = (immediatePrev === 'this' || immediatePrev === 'that')
      && /s$/i.test(String(mentionMatch[0] || ''));
    return !singularVerb;
  }
  return false;
}

// The masked tail between a mention verb and the token must be only the
// complementizer/adverb/article bridge or shared-list separators (masked
// sibling paths, commas, conjunctions with fillers, "as well as", list
// markers). An intervening preposition ("to `X`", "in `X`", "about `X`")
// makes the mention word a noun whose object is the token, so the token
// belongs to the earlier edit verb (CR-706); "that" keeps "notes that `X`"
// mention-governed (CR-707).
function mentionVerbGovernsBeforeToken(maskedBeforeToken, mentionMatch) {
  if (mentionMatchIsNounHomograph(maskedBeforeToken, mentionMatch)) return false;
  const tail = String(maskedBeforeToken.slice(mentionMatch.index + mentionMatch[0].length));
  const filler = '(?:(?:also|then|both|any|all|either|just|simply)\\s+)*';
  const separator = `(?:,\\s*(?:(?:and|or)\\s*)?${filler}|\\b(?:and|or)\\b\\s*${filler}|\\b(?:also|then|both|any|all|either)\\s+(?:and|or)\\b\\s*${filler}|&\\s*${filler}|\\bas\\s+well\\s+as\\b\\s*${filler}|\\r?\\n[ \\t]*(?:[-*+]|\\d+[.)])[ \\t]+)`;
  const shared = `(?:\`[^\`\\n]*\`\\s*(?:${separator})?)*`;
  const pattern = new RegExp(
    `^[\\s:,]*(?:(?:that|briefly|also|just|simply|please|again|only|directly|merely|actually)\\s+)*[\\s:,]*`
    + `(?:(?:the|a|an|this|that|these|those)\\s+(?:[A-Za-z]+\\s+)?)?${filler}${shared}`
    + `(?:(?:[-*+]|\\d+[.)])[ \\t]+)*[\\s:,]*$`,
    'i'
  );
  return pattern.test(tail);
}

function isProseOnlyMentionClause(text, tokenIndex, tokenEnd) {
  const source = String(text || '');
  // Mask sentence punctuation inside backticked paths (`README.md`,
  // `a/b.cjs`) so a period or semicolon in a sibling path never opens a new
  // clause; the slice itself keeps the original text.
  const masked = source.replace(/`[^`\n]*`/g, (span) => span.replace(/[.;,]/g, ' '));
  const boundaries = [];
  for (const boundary of ['.', ';']) {
    let at = masked.indexOf(boundary);
    while (at !== -1) {
      // A numbered-list marker before a bare path is not a sentence end.
      const lineStart = masked.lastIndexOf('\n', at - 1) + 1;
      const isNumberedBare = boundary === '.'
        && /^\s*\d+$/.test(masked.slice(lineStart, at))
        && isBareListItemContent(masked, at + boundary.length + (masked.slice(at + boundary.length).match(/^\s*/)?.[0].length || 0));
      if (!isNumberedBare) boundaries.push({ start: at, end: at + boundary.length });
      at = masked.indexOf(boundary, at + boundary.length);
    }
  }
  for (const match of masked.matchAll(/\r?\n[ \t]*\r?\n/g)) {
    const nextIsBareList = /^\s*(?:[-*+]|\d+[.)])[ \t]+(?:including\b|(?:and\s+)?`)/i.test(masked.slice(match.index + match[0].length, match.index + match[0].length + 80));
    const beforeBlank = masked.slice(0, match.index).replace(/\s+$/, '');
    const prevLine = beforeBlank.slice(beforeBlank.lastIndexOf('\n') + 1);
    if (isLineContinuationBefore(masked, match.index)) continue;
    if (nextIsBareList && !prevLine.includes('`')) continue;
    boundaries.push({ start: match.index, end: match.index + match[0].length });
  }
  // Independent list items, clause-leading markers, and conjunctions/comma
  // starters each open a new clause, so a marker in one clause never drops a
  // declaration in its sibling. Conjunctions without a comma ("and never
  // update") split too, while a shared list ("and `README.md`") stays whole.
  // Lead-ins ending mid-phrase, fronted subjects awaiting a predicate, bare
  // path items, and participial "including" do not open a clause (CR-701).
  for (const match of masked.matchAll(/\r?\n[ \t]*(?:[-*+]|\d+[.)])[ \t]+/g)) {
    const contentStart = match.index + match[0].length;
    if (isLineContinuationBefore(masked, match.index) || isFrontedSubjectBefore(masked, match.index)) continue;
    if (isSoleReferenceQualifierBefore(masked, match.index)) continue;
    if (isBareListItemContent(masked, contentStart)) continue;
    boundaries.push({ start: match.index, end: contentStart });
  }
  for (const match of masked.matchAll(new RegExp(`\\r?\\n[ \\t]*(?:${CLAUSE_FILLER_PATTERN}[ \\t]+)*(?:the\\s+system\\s+)?(?=${PROSE_CLAUSE_STARTERS}\\b)`, 'gi'))) {
    const contentStart = match.index + match[0].length;
    if (starterIsIncluding(masked, contentStart)) continue;
    if (isLineContinuationBefore(masked, match.index) || isFrontedSubjectBefore(masked, match.index)) continue;
    if (isSoleReferenceQualifierBefore(masked, match.index)) continue;
    boundaries.push({ start: match.index, end: contentStart });
  }
  for (const pattern of [
    new RegExp(`\\b(?:and|but|yet|so)\\s*,?\\s+(?:${CLAUSE_FILLER_PATTERN}\\s+)*(?=${PROSE_CLAUSE_STARTERS}\\b)`, 'gi'),
    new RegExp(`,\\s*(?:${CLAUSE_FILLER_PATTERN}\\s+)*(?=${PROSE_CLAUSE_STARTERS}\\b)`, 'gi')
  ]) {
    for (const match of masked.matchAll(pattern)) {
      if (starterIsIncluding(masked, match.index + match[0].length)) continue;
      if (isFrontedSubjectBefore(masked, match.index)) continue;
      if (isSoleReferenceQualifierBefore(masked, match.index)) continue;
      boundaries.push({ start: match.index, end: match.index + match[0].length });
    }
  }
  // Generic newline before a capital/backtick opener, unless the previous
  // line ends mid-phrase; mirrors the prohibition guard so both agree on
  // where a clause starts.
  for (const match of masked.matchAll(/\r?\n[ \t]*(?=[A-Z`*_(])/g)) {
    if (!isLineContinuationBefore(masked, match.index) && !isFrontedSubjectBefore(masked, match.index)
      && !isSoleReferenceQualifierBefore(masked, match.index)) {
      boundaries.push({ start: match.index, end: match.index + match[0].length });
    }
  }
  let start = 0;
  let end = source.length;
  for (const boundary of boundaries) {
    if (boundary.end <= tokenIndex && boundary.end > start) start = boundary.end;
    if (boundary.start >= tokenEnd && boundary.start < end) end = boundary.start;
  }
  const clause = source.slice(start, end);
  const matches = (pattern) => pattern.test(clause);
  // A marker classifies only the token it governs. A marker directly before
  // the token ("prose mention of `X`", "historical reference to `X`", a
  // shared list under one marker) or directly predicated of it after the
  // token ("`X` is referenced incidentally", "`X` was mentioned, not
  // edited") is prose-only even when an edit verb elsewhere in the clause
  // governs a different object. Markers that merely co-occur in the clause
  // ("Update `README.md` with a prose mention of the flag") already have
  // their governing object elsewhere, so the token stays a declaration.
  const beforeToken = tokenEnd === undefined ? '' : source.slice(start, tokenIndex);
  const afterToken = tokenEnd === undefined ? '' : source.slice(tokenEnd, end);
  // Verb searches run over text with backticked spans and bare slash paths
  // masked, so a verb substring inside a path token (`update.cjs`) never
  // counts as governing this token (CR-702).
  const maskedBeforeToken = maskPathsForVerbSearch(beforeToken);
  const listTail = '(?:`[^`\\n]*`\\s*(?:,\\s*(?:(?:and|or)\\s*)?(?:(?:also|then|both|any|all|either)\\s+)*|\\b(?:and|or)\\b\\s*(?:(?:also|then|both|any|all|either)\\s+)*|\\b(?:also|then|both|any|all|either)\\s+(?:and|or)\\b\\s*(?:(?:also|then|both|any|all|either)\\s+)*|&\\s*(?:(?:also|then|both|any|all|either)\\s+)*|\\bas\\s+well\\s+as\\b\\s*(?:(?:also|then|both|any|all|either)\\s+)*))*';
  const markerAdjectiveGoverns = new RegExp(
    `(?:prose[- ]only|prose|historical|prior|earlier|previous|contextual|background|incidental|passing|informational)(?:\\s+(?:prose|historical|prior|earlier|previous|contextual|background|incidental|passing|informational|only))*\\s+(?:mentions?|references?|noted?|notes?)\\s*(?:(?:of|to)\\s*)?:?\\s*${listTail}$`,
    'i'
  );
  const mentionNounPhraseGoverns = new RegExp(
    `\\b(?:mentions?|references?)\\s+(?:of|to)\\s*:?\\s*${listTail}$`,
    'i'
  );
  // An edit verb directly governing the mention noun as its object, with
  // the token as the reference destination ("Add a reference to `X`",
  // CR-706), edited the token's file; a mention noun buried after another
  // object ("Update the guide with a mention of `X`") is still a prose
  // mention of the token. The topic preposition "of" never suppresses.
  const editGovernedReferenceDestination = new RegExp(
    `\\b(?:${AFFIRMATIVE_EDIT_VERB_PATTERN}|includ(?:e|es|ed|ing))\\b\\s*(?:(?:a|an|the|this|that|any|each|every|its|their|new|brief|short|passing|incidental|historical|prior|earlier|previous|contextual|background|prose|informational|quick|final|existing|old|also)\\s+){0,4}(?:mentions?|references?)\\s+to\\s*:?\\s*${listTail}$`,
    'i'
  ).test(maskedBeforeToken);
  if ((markerAdjectiveGoverns.test(beforeToken) || mentionNounPhraseGoverns.test(beforeToken))
    && !editGovernedReferenceDestination) return true;
  if (/\b(?:for\s+reference\s+only|as\s+reference\s+only|informational(?:\s+only)?|context\s+only|only\s+as\s+context|prose[- ]only|in\s+passing|incidental(?:ly)?)\s*[:;,]?\s*$/i.test(beforeToken)) return true;
  // A plain mention verb governing the token ("Mention `X` in the guide",
  // "Update the guide to mention `X`") classifies it prose-only: the edited
  // object is elsewhere and no later edit verb governs this token (CR-705).
  // A fronted subject with a normative predicate after it ("Note `X` shall
  // be updated" shapes) is a declaration, not a mention object.
  const combinedVerbs = [...maskedBeforeToken.matchAll(new RegExp(`\\b(?:${AFFIRMATIVE_EDIT_VERB_PATTERN}|${MENTION_VERB_PATTERN})\\b`, 'gi'))];
  if (combinedVerbs.length > 0 && tokenEnd !== undefined) {
    const lastVerb = combinedVerbs[combinedVerbs.length - 1];
    const lastIsMention = new RegExp(`^${MENTION_VERB_PATTERN}$`, 'i').test(lastVerb[0]);
    if (lastIsMention && mentionVerbGovernsBeforeToken(maskedBeforeToken, lastVerb)) {
      const normativeAfter = /^\s*,?\s*(?:(?:shall|must|will|should|is|are|was|were)\b(?!\s+(?:not|never))|(?:can|could)\b)/i.test(afterToken);
      if (!normativeAfter) return true;
    }
  }
  // An affirmative edit verb governing this token ("Update `README.md` for
  // context ...") keeps it a declaration: trailing context/passing phrases
  // describe the edit, they do not reclassify its object. A mention-type verb
  // after the last edit verb that directly governs the token ("update the
  // guide to mention `X`") governs instead, so it does not count. Read-only
  // verbs (load/read) never count as affirmative edits here (CR-702).
  const editMatches = [...maskedBeforeToken.matchAll(new RegExp(`\\b${AFFIRMATIVE_EDIT_VERB_PATTERN}\\b`, 'gi'))];
  let affirmativeEditBefore = editMatches.length > 0;
  if (affirmativeEditBefore) {
    const lastEdit = editMatches[editMatches.length - 1];
    const tailAfterEdit = maskedBeforeToken.slice(lastEdit.index + lastEdit[0].length);
    const mentionVerbs = [...tailAfterEdit.matchAll(new RegExp(`\\b${MENTION_VERB_PATTERN}\\b`, 'gi'))];
    if (mentionVerbs.length > 0) {
      const lastMention = mentionVerbs[mentionVerbs.length - 1];
      const afterMention = tailAfterEdit.slice(lastMention.index + lastMention[0].length);
      const absoluteMention = { index: lastEdit.index + lastEdit[0].length + lastMention.index, 0: lastMention[0] };
      // A mention noun after the edit verb ("Add a note to `X`") does not
      // cancel the edit; only a verb governing the token does (CR-706).
      if (mentionVerbGovernsBeforeToken(maskedBeforeToken, absoluteMention)
        || (!mentionMatchIsNounHomograph(maskedBeforeToken, absoluteMention)
          && new RegExp(`^\\s*(?:of|to)?\\s*${listTail}$`, 'i').test(afterMention))) {
        affirmativeEditBefore = false;
      }
    }
  }
  if (!affirmativeEditBefore && /^\s*,?\s*(?:only\s+as\s+context|context\s+only|incidental(?:ly)?\b|in\s+passing\b|in\s+prose\s+only\b|for\s+context\b)/i.test(afterToken)) return true;
  // A passive reference-only predicate ("`X` is loaded as reference only",
  // CR-710) may carry the participle between the be-verb and the qualifier;
  // the intervening-word allowance stays scoped to the reference-only
  // family so a passive edit ("`X` is updated for context") stays declared.
  if (!affirmativeEditBefore && /^\s*,?\s*(?:(?:is|are|was|were|be|been)\s+(?:\w+\s+){0,2})?(?:for\s+reference\s+only|as\s+reference\s+only)\b/i.test(afterToken)) return true;
  // Passive mention predicates classify the fronted token prose-only on
  // their own ("`X` is mentioned in the guide", CR-707); no extra qualifier
  // is required. An affirmative edit governing the token, handled above,
  // still wins, and a passive edit participle ("is updated") is not a
  // mention verb, so "Note that `X` is updated" stays declared.
  if (!affirmativeEditBefore && /^\s*,?\s*(?:(?:(?:is|are|was|were|be|been|being|has|have|had|shall|must|will|should|can|could)\s+(?:(?:only|briefly|also|just|simply|merely|incidentally)\s+)?)?(?:(?:to\s+be|be|been|being)\s+)?)?(?:mentioned|referenced|noted|cited|listed|quoted)\b/i.test(afterToken)) return true;
  if (!affirmativeEditBefore && /^\s*,?\s*(?:appears?|seems?)\s+only\b/i.test(afterToken)) return true;
  if (!affirmativeEditBefore && /^\s*,?\s*(?:is|are|was|were|be|been)\s+(?:(?:for|as)\s+)?(?:context|reference)\s+only\b/i.test(afterToken)) return true;
  if (!affirmativeEditBefore && /^\s*,?\s*stays?\s+out\b/i.test(afterToken)) return true;
  if (matches(NEVER_EDIT_RE)) return true;
  // Clause-wide markers are a fallback for shapes whose marker does not sit
  // beside the token. They never override an affirmative edit verb that
  // governs this token ("shall update `README.md`", "Add ... in `README.md`").
  if (affirmativeEditBefore) return false;
  if (matches(/\bprose[- ]only\b/i)) return true;
  if (matches(/\bprose\b/i) && matches(/\bmention/i)) return true;
  if (matches(/\b(?:historical|prior|earlier|previous|contextual|background)\b/i)
    && matches(/\b(?:mention(?:s|ed|ing)?|references?|referenced|noted|noting)\b/i)) return true;
  if (matches(/\b(?:for\s+reference\s+only|as\s+reference\s+only|only\s+in\s+passing|in\s+passing)\b/i)) return true;
  if (matches(/\bappears?\s+only\b|\bonly\s+in\s+(?:this|the)\s+narrative\b/i)) return true;
  if (matches(/\bmention/i) && matches(/\bcontext[- ]only\b|\bfor context\b/i)) return true;
  if (matches(/\b(?:only\s+as\s+context|context\s+only|incidental(?:ly)?|passing\s+mention|informational(?:\s+only)?|mentioned\s*,?\s+not\s+(?:edited|updated|modified|changed))\b/i)) return true;
  return matches(/\bstays?\s+out\b/i)
    && matches(/\b(?:prose|mention|write sets?)\b/i);
}

const DECISION_DIMENSIONS = [
  {
    name: 'input_validation',
    question: 'How should invalid or malformed inputs be handled?',
    check: (content) => /invalid|malformed|bounds|validation|sanitiz/i.test(content),
    options: [
      '(Recommended) Fail-fast with descriptive error message and non-zero exit code',
      'Ignore invalid input and continue with safe defaults',
      'Prompt user interactively to correct the input'
    ]
  },
  {
    name: 'error_recovery',
    question: 'What strategy should be used when an unrecoverable failure occurs in a task?',
    check: (content) => /unrecoverable|failure|fallback|abort|rollback/i.test(content),
    options: [
      '(Recommended) Persist failure state to run state file and halt execution immediately',
      'Roll back changes to base commit and exit',
      'Skip the failing task and proceed to next task'
    ]
  },
  {
    name: 'concurrency_and_ordering',
    question: 'How should task execution ordering be scheduled?',
    check: (content) => /concurrency|parallel|paralel|sequential|ordering|dependency|single execution unit/i.test(content),
    options: [
      '(Recommended) Execute sequentially by default, parallelizing only independent DAG tasks',
      'Execute all tasks sequentially without parallelization',
      'Execute all tasks concurrently with independent workers'
    ]
  },
  {
    name: 'state_persistence',
    question: 'Where should session state be persisted across runs?',
    check: (content) => /\.sdw\/state|state file|session state|\.state\.json/i.test(content),
    options: [
      '(Recommended) Persist to .sdw/state/{runId}.state.json',
      'Store ephemeral state in memory without writing to disk',
      'Persist state to repo root .state.json'
    ]
  }
];

function looksLikeProjectPath(rawToken) {
  const token = String(rawToken || '').replace(/^[("'`\[]+/, '').replace(/[)"'`\],.;:]+$/, '');
  if (!token) return null;
  if (/\s/.test(token)) return null;
  if (/[()'"`<>{}*]/.test(token)) return null;
  if (/^(https?:|git@)/i.test(token)) return null;
  if (/^[a-zA-Z]:[\\/]/.test(token)) return null;
  if (token.startsWith('/') || token.startsWith('-') || token.startsWith('~')) return null;
  const normalized = token.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized.includes('/')) return null;
  if (!/\.[a-zA-Z0-9]{1,6}$/.test(normalized)) return null;
  if (normalized.split('/').includes('..')) return null;
  return normalized;
}

// Command-like spans name paths to execute, not to edit (spec 00176 AC5).
// The starter set mirrors the DAG planner's ordered-step command starters so
// both classifiers agree on what a command span is.
const COMMAND_SPAN_STARTERS = new Set(['node', 'npm', 'npx', 'yarn', 'pnpm', 'bash', 'sh', 'git', 'gh', 'az', 'curl', 'jq']);

function isCommandLikeSpan(span) {
  const trimmed = String(span || '').trim();
  if (!trimmed) return false;
  const firstToken = trimmed.split(/\s+/)[0].toLowerCase().replace(/^[("'`\[]+/, '');
  return COMMAND_SPAN_STARTERS.has(firstToken) || /(^|\s)--/.test(trimmed);
}

// A specification file is read-only input, so the generic scan never seeds
// `.sdw/specs/*.md` as a target. It counts only when an Exact-files
// declaration names it, which the planner resolves separately.
function isSpecFilePath(candidate) {
  return /^\.sdw\/specs\/[^/]+\.md$/i.test(candidate);
}

/**
 * Extracts project-relative file paths named in backticked spans outside
 * fenced examples and indented code blocks. Command-like spans are skipped by
 * default (spec 00176 AC5: their arguments are executed, not edited), so
 * declared-target consumers count only the paths a specification declares.
 * Planning surfaces that resolve the files a step or blueprint names pass
 * includeCommandSpans: true.
 */
function extractTargetFiles(specContent, options = {}) {
  if (!specContent) return [];
  const includeCommandSpans = Boolean(options.includeCommandSpans);
  const files = new Set();
  const push = (raw) => {
    const candidate = looksLikeProjectPath(raw);
    if (candidate && !isSpecFilePath(candidate)) files.add(candidate);
  };
  // Fenced examples (including blockquote and four-backtick fences) and
  // indented code blocks are illustrative, never declarations.
  const fenceState = createFenceState();
  for (const line of String(specContent).split(/\r?\n/)) {
    if (trackFenceLine(fenceState, line).inFence) continue;
    if (isIndentedCodeLine(line)) continue;
    // Backticked spans hold either one path or a command line that names paths.
    // Command-like spans are skipped whole unless the planning scan asks for
    // them: their arguments are validation or regeneration inputs.
    for (const match of line.matchAll(/`([^`\n]+)`/g)) {
      const span = match[1].trim();
      if (!includeCommandSpans && isCommandLikeSpan(span)) continue;
      push(span);
      for (const token of span.split(/\s+/)) push(token);
    }
  }
  return Array.from(files);
}

/**
 * A `New files` note declares paths the author intends to create. The
 * declaration is a promise, not a check: the path is carried into the plan even
 * though it does not exist yet. Fenced examples, indented code, descriptive
 * sections (with their ancestors), and prohibited/prose-only clauses never
 * declare a new file.
 */
function extractDeclaredNewFiles(specContent) {
  const files = new Set();
  const collect = (text) => {
    const source = String(text || '');
    for (const match of source.matchAll(/`([^`\n]+)`/g)) {
      if (isProhibitedByClause(source, match.index, match.index + match[0].length)) continue;
      if (isProseOnlyMentionClause(source, match.index, match.index + match[0].length)) continue;
      for (const token of match[1].trim().split(/\s+/)) {
        const candidate = looksLikeProjectPath(token);
        if (candidate) files.add(candidate);
      }
    }
  };
  let mode = null;
  const headingStack = [];
  let excluded = false;
  const fenceState = createFenceState();
  const declaredLines = String(specContent || '').split(/\r?\n/);
  const planLineIndex = implementationPlanLineIndex(declaredLines);
  for (let lineIndex = 0; lineIndex < declaredLines.length; lineIndex += 1) {
    const line = declaredLines[lineIndex];
    if (trackFenceLine(fenceState, line).inFence) continue;
    // Canonical human area before `## Implementation Plan` declares nothing.
    if (planLineIndex >= 0 && lineIndex < planLineIndex) continue;
    if (isIndentedCodeLine(line)) continue;
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*$/);
    if (heading) {
      const level = heading[1].length;
      const title = heading[2].trim();
      while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) headingStack.pop();
      if (level === 1) {
        excluded = false;
      } else {
        const excludedByAncestor = headingStack.some((entry) =>
          matchesExcludedHeading(normalizeHeadingTitle(entry.title), COMMON_NON_NORMATIVE_TITLES));
        excluded = excludedByAncestor
          || matchesExcludedHeading(normalizeHeadingTitle(title), COMMON_NON_NORMATIVE_TITLES);
        headingStack.push({ level, title });
      }
      if (excluded) {
        mode = null;
      } else if (/^new files\b/i.test(title.trim())) {
        mode = 'section';
        collect(line);
      } else {
        mode = null;
      }
      continue;
    }
    if (excluded) {
      mode = null;
      continue;
    }
    if (/^\s*(?:[-*+]\s+)?New files\b/i.test(line)) {
      mode = 'inline';
      collect(line);
      continue;
    }
    if (mode === 'section') {
      collect(line);
      continue;
    }
    if (mode === 'inline') {
      if (!line.trim()) {
        mode = null;
      } else if (/^\s*(?:[-*+]\s+|\d+\.\s+)/.test(line) || /^\s+\S/.test(line)) {
        collect(line);
      } else {
        mode = null;
      }
    }
  }
  return [...files];
}

// Spec 00166 canonical format: the human area is between the H1 title and
// `## Implementation Plan`, and the agent area is everything after that
// heading. The canonical parser is the single format authority.
function dualLayerAreas(content) {
  const split = splitCanonical(content);
  if (!split.h1 || split.planOffset < 0 || split.planCount !== 1) return null;
  if (split.legacyHeadings.length > 0 || split.malformedHeadings.length > 0) return null;
  return {
    area1: split.humanBody,
    area2: split.planBody
  };
}

function firstProseLine(text) {
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim().replace(/^[-*+]\s+/, '').trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('|')) continue;
    return trimmed;
  }
  return null;
}

function extractArchitecturalApproach(specContent) {
  if (!specContent) return 'Implement canonical architecture conforming strictly to specification acceptance criteria.';
  const dual = dualLayerAreas(specContent);
  if (dual) {
    const goalLine = dual.area1.split(/\r?\n/).map((line) => line.trim().replace(/^[-*+]\s+/, '').trim())
      .find((line) => /^goal\s*:/i.test(line));
    const approach = goalLine || firstProseLine(dual.area1);
    if (approach) return approach;
  }
  return 'Implement canonical architecture conforming strictly to specification acceptance criteria.';
}

function extractTestPlan(specContent) {
  if (!specContent) return 'Execute native automated test suite verifying all acceptance criteria and negative failure scenarios.';
  const dual = dualLayerAreas(specContent);
  if (dual) {
    const lines = dual.area2.split(/\r?\n/);
    const headingIndex = lines.findIndex((line) => /^\s*#{2,6}\s+Negative\b/i.test(line));
    if (headingIndex >= 0) {
      for (let i = headingIndex + 1; i < lines.length; i++) {
        if (/^\s*#{1,6}\s+/.test(lines[i])) break;
        const text = lines[i].trim().replace(/^[-*+]\s+/, '').trim();
        if (text) return text;
      }
    }
  }
  return 'Execute native automated test suite verifying all acceptance criteria and negative failure scenarios.';
}

function generateRefinementBlueprint(specContent, options = {}) {
  const enableTestingFeatures = options.enableTestingFeatures !== undefined
    ? Boolean(options.enableTestingFeatures)
    : (options.config && options.config.enableTestingFeatures !== undefined
        ? Boolean(options.config.enableTestingFeatures)
        : true);

  const testPatterns = (options.testPatterns && Array.isArray(options.testPatterns))
    ? options.testPatterns
    : ((options.config && options.config.implementation && Array.isArray(options.config.implementation.testPatterns))
      ? options.config.implementation.testPatterns
      : undefined);

  // Only paths the specification names, plus the files it declares new. A
  // pathless specification resolves no target file here: the planner falls back
  // to a verified bucket or refuses, and never synthesizes `skills/<slug>/...`
  // from the slug.
  let targetFiles = options.targetFiles || extractTargetFiles(specContent, { includeCommandSpans: true });
  if (!targetFiles || targetFiles.length === 0) {
    targetFiles = extractDeclaredNewFiles(specContent);
  }

  if (!enableTestingFeatures && targetFiles && targetFiles.length > 0) {
    targetFiles = targetFiles.filter(f => !isTestFile(f, testPatterns));
  }

  return {
    targetFiles,
    architecturalApproach: extractArchitecturalApproach(specContent),
    testPlan: enableTestingFeatures ? extractTestPlan(specContent) : null
  };
}

function analyzeSpecificationGaps(specContent, options = {}) {
  const gaps = [];

  for (const dim of DECISION_DIMENSIONS) {
    const covered = dim.check(specContent);
    if (!covered) {
      gaps.push({
        dimension: dim.name,
        question: dim.question,
        options: dim.options,
        defaultChoice: dim.options[0]
      });
    }
  }

  const blueprint = generateRefinementBlueprint(specContent, options);

  return {
    hasGaps: gaps.length > 0,
    gapsCount: gaps.length,
    gaps,
    blueprint,
    decisionTreeWalk: {
      totalDimensionsChecked: DECISION_DIMENSIONS.length,
      coveredDimensions: DECISION_DIMENSIONS.length - gaps.length
    }
  };
}

function applyDecision(specContent, dimension, chosenOption) {
  const decisionNote = `\n<!-- Decision Gate: [${dimension}] -> ${chosenOption} -->\n`;
  if (specContent.includes('## Assumptions & Open Questions')) {
    return specContent.replace(
      '## Assumptions & Open Questions',
      `## Assumptions & Open Questions\n| ${dimension} | ${chosenOption.replace(/^\(Recommended\)\s*/, '')} | Grilling decision confirmed | y |\n`
    );
  }
  return specContent + decisionNote;
}

/**
 * Loads project instruction markdown files (AGENTS.md, CLAUDE.md) or config instructions (Spec 00076 AC5).
 *
 * @param {string} targetRoot
 * @param {object} [config={}]
 * @returns {string}
 */
function loadProjectInstructions(targetRoot, config = {}) {
  if (config && typeof config.instructions === 'string' && config.instructions.trim()) {
    return config.instructions.trim();
  }
  const root = targetRoot || process.cwd();
  const candidates = ['AGENTS.md', path.join('.agents', 'AGENTS.md'), 'CLAUDE.md'];
  for (const c of candidates) {
    const full = path.join(root, c);
    try {
      if (fs.existsSync(full)) {
        const content = fs.readFileSync(full, 'utf8').trim();
        if (content) return content;
      }
    } catch (_) {}
  }
  return '';
}

module.exports = {
  DECISION_DIMENSIONS,
  analyzeSpecificationGaps,
  applyDecision,
  generateRefinementBlueprint,
  extractDeclaredNewFiles,
  extractTargetFiles,
  loadProjectInstructions,
  looksLikeProjectPath,
  COMMON_NON_NORMATIVE_TITLES,
  normalizeHeadingTitle,
  matchesExcludedHeading,
  implementationPlanLineIndex,
  parseFenceMarker,
  createFenceState,
  trackFenceLine,
  isIndentedCodeLine,
  isProhibitedByClause,
  isProseOnlyMentionClause
};
