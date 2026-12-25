import { PromoteOptions, PromoteResult, MemoRecord } from './types.js';
/**
 * Format a decision record into standard Nygard / ADR format.
 */
export declare function formatAsAdr(record: MemoRecord): string;
/**
 * Format a decision record into MADR (Markdown Architectural Decision Records) format.
 */
export declare function formatAsMadr(record: MemoRecord): string;
/**
 * Promote a vault record (e.g. decision, spec) into the consumer product repository.
 * Enforces a strict default-deny boundary: the target path MUST reside inside the product root.
 */
export declare function promoteRecord(options: PromoteOptions): Promise<PromoteResult>;
//# sourceMappingURL=promote.d.ts.map