export interface InitCommandOptions {
    cwd?: string;
    projectId?: string;
    force?: boolean;
    json?: boolean;
    vaultRoot?: string;
}
export interface InitCommandResult {
    ok: true;
    path: string;
    projectId: string;
}
export declare function inferDefaultProjectId(root: string): string;
export declare function runInitCommand(options?: InitCommandOptions): Promise<InitCommandResult>;
//# sourceMappingURL=init-cmd.d.ts.map