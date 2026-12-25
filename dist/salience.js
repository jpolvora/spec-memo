export const RECORD_LINK_TYPES = ['fixes', 'contradicts', 'causes'];
export const STALE_BADGE = '⚠️ [POSSIBLY STALE]';
export function helpfulCountOf(fm) {
    const value = Number(fm.helpfulCount);
    return Number.isInteger(value) && value >= 0 ? value : 0;
}
export function staleCountOf(fm) {
    const value = Number(fm.staleCount);
    return Number.isInteger(value) && value >= 0 ? value : 0;
}
export function parseRecordLinks(fm) {
    const raw = fm.links;
    if (!Array.isArray(raw))
        return [];
    const out = [];
    for (const item of raw) {
        if (!item || typeof item !== 'object')
            continue;
        const target = typeof item.target === 'string' ? item.target.trim() : '';
        const type = item.type;
        if (target && RECORD_LINK_TYPES.includes(type)) {
            out.push({ target, type: type });
        }
    }
    return out;
}
export function isFlaggedStale(fm) {
    const stale = staleCountOf(fm);
    const helpful = helpfulCountOf(fm);
    return stale >= 3 && stale > helpful;
}
/** Returns 1 when not demoted; otherwise 1 / (1 + staleCount - helpfulCount). */
export function salienceMultiplier(fm) {
    const stale = staleCountOf(fm);
    const helpful = helpfulCountOf(fm);
    if (stale <= helpful)
        return 1;
    return 1 / (1 + stale - helpful);
}
export function applyStaleBadgeToTitle(title, fm) {
    if (!isFlaggedStale(fm))
        return title || String(fm.id || '');
    const base = title || String(fm.id || '');
    if (base.startsWith(STALE_BADGE))
        return base;
    return `${STALE_BADGE} ${base}`;
}
export function cloneRecordWithStaleBadge(record) {
    if (!isFlaggedStale(record.frontmatter))
        return record;
    return {
        ...record,
        frontmatter: {
            ...record.frontmatter,
            title: applyStaleBadgeToTitle(typeof record.frontmatter.title === 'string' ? record.frontmatter.title : undefined, record.frontmatter)
        }
    };
}
//# sourceMappingURL=salience.js.map