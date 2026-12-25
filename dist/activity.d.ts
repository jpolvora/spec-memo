import { ClientType, VaultClientInfo } from "./types.js";
export type ActivityEventType = "http" | "tool" | "system";
export type ActivityEventKind = "read" | "write" | "meta";
export interface ActivityEvent {
    id: string;
    seq: number;
    ts: string;
    type: ActivityEventType;
    kind: ActivityEventKind;
    ok: boolean;
    durationMs: number;
    summary: string;
    tool?: string;
    method?: string;
    path?: string;
    statusCode?: number;
    projectId?: string;
    clientIp?: string;
    clientName?: string;
    clientType?: ClientType;
    operation?: string;
}
export type ActivityCaptureInput = {
    type: ActivityEventType;
    kind: ActivityEventKind;
    ok: boolean;
    durationMs: number;
    summary: string;
    tool?: string;
    method?: string;
    path?: string;
    statusCode?: number;
    projectId?: string;
    clientIp?: string;
    clientName?: string;
    clientType?: ClientType;
    operation?: string;
};
export interface ActivityFilter {
    projectId?: string;
}
export interface ActivityBus {
    capture(input: ActivityCaptureInput): ActivityEvent | null;
    list(filter?: ActivityFilter): ActivityEvent[];
    subscribe(listener: (event: ActivityEvent) => void, filter?: ActivityFilter): () => void;
    registerClient(info: Partial<VaultClientInfo> & {
        ip: string;
    }): VaultClientInfo;
    updateClientActivity(id: string, update: {
        operation?: string;
        projectId?: string;
        clientName?: string;
    }): void;
    disconnectClient(id: string): void;
    listClients(): VaultClientInfo[];
    close(): void;
    readonly startedAt: number;
    readonly capacity: number;
}
export declare function eventMatchesProjectFilter(event: ActivityEvent, projectId?: string): boolean;
export declare function createActivityBus(options?: {
    capacity?: number;
}): ActivityBus;
//# sourceMappingURL=activity.d.ts.map