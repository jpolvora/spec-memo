import { UpsertResult } from './store.js';
import { BootstrapBrief, AppendResult } from './types.js';
export interface RecordTrapInput {
    scenario: string;
    doNot: string;
    insteadDo: string;
    pathPatterns?: string[];
    severity?: 'low' | 'medium' | 'high' | 'critical';
    tags?: string[];
    layer?: string;
    module?: string;
}
export declare class MemoryAdapter {
    private vaultRoot;
    constructor(vaultRoot?: string);
    /**
     * AC1: Session bootstrap loading path-relevant traps within the configured byte budget
     */
    readMemoryBootstrap(cwd: string, query?: string): Promise<BootstrapBrief>;
    /**
     * AC2: Anti-regression trap recording using upsert engine
     */
    updateMemoryTrap(cwd: string, trap: RecordTrapInput): Promise<UpsertResult>;
    /**
     * AC3: Task completion changelog appending using write-only append log engine
     */
    updateMemoryLog(cwd: string, logMessage: string, details?: Record<string, unknown>): Promise<AppendResult>;
}
//# sourceMappingURL=adapter.d.ts.map