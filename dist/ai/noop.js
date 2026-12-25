/**
 * Default agent: identity / passthrough (AC2 slice).
 * `isAvailable()` is always false so upsert/search behave exactly as
 * the pre-AI lexical path. Unit tests never touch the network.
 */
export class NoopVaultAiAgent {
    isAvailable() {
        return false;
    }
    async refineForSearch(_input) {
        return { ok: false, error: 'ai disabled (noop agent)' };
    }
    async rankCandidates(input) {
        return { orderedIds: input.candidates.map((c) => c.id), error: 'ai disabled (noop agent)' };
    }
}
//# sourceMappingURL=noop.js.map