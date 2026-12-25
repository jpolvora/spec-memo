import { DerivedRuleCandidate, MemoRecord } from './types.js';
export declare function extractRulesFromPrompts(prompts: MemoRecord[]): DerivedRuleCandidate[];
export declare function formatDerivedRulesForExport(rules: DerivedRuleCandidate[], format?: 'cursor' | 'copilot' | 'claude' | 'gemini' | 'markdown'): string;
//# sourceMappingURL=rules-engine.d.ts.map