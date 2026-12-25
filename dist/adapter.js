import { compileBootstrapBrief } from './bootstrap.js';
import { upsertRecord, appendEvent } from './store.js';
import { getVaultRoot } from './vault.js';
import { sanitizeToolOutput } from './safety.js';
export class MemoryAdapter {
    vaultRoot;
    constructor(vaultRoot = getVaultRoot()) {
        this.vaultRoot = vaultRoot;
    }
    /**
     * AC1: Session bootstrap loading path-relevant traps within the configured byte budget
     */
    async readMemoryBootstrap(cwd, query) {
        const brief = await compileBootstrapBrief({
            cwd,
            query,
            vaultRoot: this.vaultRoot
        });
        return sanitizeToolOutput(brief);
    }
    /**
     * AC2: Anti-regression trap recording using upsert engine
     */
    async updateMemoryTrap(cwd, trap) {
        const slug = `trap-${trap.scenario.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '')}`;
        const body = `## Scenario\n${trap.scenario}\n\n## DO NOT\n${trap.doNot}\n\n## INSTEAD DO\n${trap.insteadDo}\n`;
        const result = await upsertRecord({
            cwd,
            vaultRoot: this.vaultRoot,
            kind: 'trap',
            slug,
            frontmatter: {
                title: trap.scenario,
                pathPatterns: trap.pathPatterns || [],
                severity: trap.severity || 'medium',
                layer: trap.layer,
                module: trap.module,
                tags: trap.tags || []
            },
            body
        });
        return sanitizeToolOutput(result);
    }
    /**
     * AC3: Task completion changelog appending using write-only append log engine
     */
    async updateMemoryLog(cwd, logMessage, details) {
        const result = await appendEvent({
            cwd,
            vaultRoot: this.vaultRoot,
            event: logMessage,
            details
        });
        return sanitizeToolOutput(result);
    }
}
//# sourceMappingURL=adapter.js.map