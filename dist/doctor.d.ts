import { DoctorOptions, DoctorPollutionItem, DoctorResult } from './types.js';
export declare const DEFAULT_HEALTH_TIMEOUT_MS = 10000;
export declare function getHealthTimeoutMs(): number;
export declare function checkRemoteHealth(origin: string, token?: string): Promise<{
    reachable: boolean;
    statusCode?: number;
    message?: string;
}>;
export declare function scanForRepoPollution(rootPath: string, vaultRoot?: string, opts?: {
    projectId?: string;
}): {
    items: DoctorPollutionItem[];
    excludedByIgnoreCount: number;
    gitignoredCount: number;
    classifiedResidue: DoctorPollutionItem[];
};
/**
 * Run diagnostic checks on vault health, SQLite FTS index, and repository cleanliness.
 */
export declare function runDoctor(options?: DoctorOptions): Promise<DoctorResult>;
//# sourceMappingURL=doctor.d.ts.map