export declare const INTENT_KIND_BOOST = 1.5;
export type SearchIntent = 'decision' | 'trap' | 'log' | 'none';
export type TaskLens = 'bugfix' | 'feature' | 'release' | 'onboarding' | 'refactor' | 'docs' | 'test' | 'general';
/**
 * Tokenize query: lowercase, strip apostrophes, split on non-alphanumeric runs.
 */
export declare function tokenizeQuery(query: string): string[];
export declare function inferSearchIntent(query: string): SearchIntent;
export declare function intentKindBoost(intent: SearchIntent, kind: string): number;
export declare function inferTaskLens(query?: string): TaskLens;
export declare function taskLensTrapMultiplier(lens: TaskLens): number;
export declare function taskLensDecisionMultiplier(lens: TaskLens): number;
export declare function releaseDecisionScore(decision: {
    frontmatter: {
        status?: string;
        updated?: string;
    };
}): number;
export declare function releaseLensNotice(): string;
/** Whole-token check used in tests (e.g. spec vs spec-memo). */
export declare function taskLensMatchesToken(query: string, token: string): boolean;
export declare function hyphenApostropheIntentProbe(query: string): boolean;
//# sourceMappingURL=retrieval-lens.d.ts.map