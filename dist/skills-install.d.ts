import { InstallSkillsOptions, InstallSkillsResult } from './types.js';
import { InstallHost } from './install-wizard.js';
export declare const ALLOWED_SKILLS: readonly ["ws-memo", "ws-session-tracking"];
export type AllowedSkill = (typeof ALLOWED_SKILLS)[number];
export type GlobalSkillTargetKind = 'agents' | 'antigravity' | 'codex' | 'opencode' | 'claude';
export interface GlobalSkillTarget {
    kind: GlobalSkillTargetKind;
    /** Absolute skills directory (…/skills). */
    root: string;
}
export interface SkillInstallTarget {
    kind: GlobalSkillTargetKind | 'local';
    root: string;
    labelRoot: string;
}
/** Recursively list relative file paths under dir (posix separators). */
export declare function listRelativeFiles(dir: string): string[];
/**
 * Resolve global install roots.
 * - Always include `$HOME/.agents/skills` (created on write).
 * - Include `$HOME/.gemini/config/skills` only when Antigravity/Gemini config tree exists.
 */
export declare function resolveGlobalSkillTargets(homeDir?: string, hosts?: InstallHost[]): {
    targets: GlobalSkillTarget[];
    skipped: Array<{
        kind: GlobalSkillTargetKind;
        path: string;
        reason: string;
    }>;
};
export declare function resolveSkillInstallTargets(options: {
    scope: 'local' | 'global';
    productRoot?: string;
    cwd?: string;
    homeDir?: string;
    skillsRoot?: string;
    hosts?: string[];
}): SkillInstallTarget[];
/**
 * Copy packaged runtime skill(s) into a consumer product `{skillsRoot}`,
 * or with `global: true` into `$HOME/.agents/skills` (+ Antigravity if present).
 */
export declare function installSkills(options: InstallSkillsOptions): Promise<InstallSkillsResult>;
//# sourceMappingURL=skills-install.d.ts.map