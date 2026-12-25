import { ProjectStorageStatus, StatusOptions, StatusResult } from './types.js';
export declare const DEFAULT_PROBE_TIMEOUT_MS = 1500;
export declare const DEFAULT_REMOTE_PROBE_TIMEOUT_MS = 3000;
export declare function probeHttpService(url: string, timeoutMs?: number, authToken?: string, opts?: {
    requireOk?: boolean;
}): Promise<{
    running: boolean;
    statusCode?: number;
    latencyMs?: number;
    error?: string;
}>;
export declare function countProjectRecords(projectDir: string): ProjectStorageStatus['counts'];
export declare function runStatusCheck(options?: StatusOptions): Promise<StatusResult>;
export declare function formatStatusDashboard(result: StatusResult, options?: StatusOptions): string;
//# sourceMappingURL=status-cmd.d.ts.map