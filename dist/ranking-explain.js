import { hitCountOf, occurrenceOf } from './recurrence.js';
import { salienceMultiplier } from './salience.js';
import { matchesAnyPattern } from './indexer.js';
import { inferSearchIntent, intentKindBoost } from './retrieval-lens.js';
export function roundExplain(n) {
    if (!Number.isFinite(n))
        return 1;
    return Math.round(n * 100) / 100;
}
export function safeExplainNum(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}
export function severityMultiplierOf(severity) {
    const map = {
        critical: 1.4,
        high: 1.3,
        medium: 1,
        low: 0.9
    };
    return map[String(severity || 'medium').toLowerCase()] ?? 1;
}
export function pathPatternBoostOf(pathFilter, patterns) {
    if (!pathFilter || !patterns?.length)
        return 1;
    return matchesAnyPattern(pathFilter, patterns) ? 1.25 : 1;
}
export function hitsBoostOf(fm) {
    const hits = safeExplainNum(hitCountOf(fm), 0);
    return roundExplain(1 + Math.min(hits, 20) * 0.02);
}
export function occurrencesBoostOf(fm) {
    const occ = safeExplainNum(occurrenceOf(fm), 1);
    return roundExplain(1 + Math.min(Math.max(occ - 1, 0), 20) * 0.03);
}
/**
 * Ephemeral scoring breakdown for search diagnostics (does not alter FTS ranking).
 */
export function computeSearchExplain(fm, options = {}) {
    let rawRank = safeExplainNum(options.ftsRank, 0);
    if (rawRank === 0 && options.sort === 'hits') {
        rawRank = -(options.hit?.hits ?? 0);
    }
    else if (rawRank === 0 && options.sort === 'occurrences') {
        rawRank = -(options.hit?.occurrences ?? 1);
    }
    const feedbackMultiplier = roundExplain(salienceMultiplier(fm));
    const applyFeedbackToScore = !options.sort || options.sort === 'relevance';
    const effectiveRank = rawRank * (applyFeedbackToScore && feedbackMultiplier < 1 ? feedbackMultiplier : 1);
    const ftsBm25 = roundExplain(Math.abs(rawRank));
    const pathPatternBoost = roundExplain(pathPatternBoostOf(options.pathFilter, options.pathPatterns));
    const severityMultiplier = roundExplain(severityMultiplierOf(typeof fm.severity === 'string' ? fm.severity : undefined));
    const hitsBoost = hitsBoostOf(fm);
    const occurrencesBoost = occurrencesBoostOf(fm);
    const intentLens = options.intentLens ?? (options.query ? inferSearchIntent(options.query) : 'none');
    const kind = typeof fm.kind === 'string' ? fm.kind : options.hit?.kind || '';
    const kindBoost = intentKindBoost(intentLens, kind);
    const finalScore = roundExplain(Math.abs(effectiveRank) * kindBoost);
    const explain = {
        ftsBm25,
        pathPatternBoost,
        severityMultiplier,
        hitsBoost,
        occurrencesBoost,
        feedbackMultiplier,
        finalScore
    };
    if (options.includeLensFields) {
        explain.intentLens = intentLens;
        explain.intentKindBoost = kindBoost;
    }
    return explain;
}
export function formatSearchExplainTree(explain, indent = '  ') {
    const lines = [
        `${indent}├─ FTS BM25: ${explain.ftsBm25}`,
        `${indent}├─ Path affinity: ×${explain.pathPatternBoost}`,
        `${indent}├─ Severity: ×${explain.severityMultiplier}`,
        `${indent}├─ Recurrence (occurrences): ×${explain.occurrencesBoost}`,
        `${indent}├─ Hit frequency: ×${explain.hitsBoost}`,
        `${indent}├─ Feedback salience: ×${explain.feedbackMultiplier}`
    ];
    if (explain.intentLens !== undefined) {
        lines.push(`${indent}├─ Intent lens: ${explain.intentLens} (×${explain.intentKindBoost ?? 1})`);
    }
    lines.push(`${indent}└─ Final score: ${explain.finalScore}`);
    return lines.join('\n');
}
//# sourceMappingURL=ranking-explain.js.map