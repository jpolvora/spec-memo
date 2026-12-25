import http from "node:http";
import { ActivityBus } from "./activity.js";
import { ClientType } from "./types.js";
export interface SseServerOptions {
    port?: number;
    host?: string;
    vaultRoot?: string;
    authToken?: string;
    statusPort?: number;
    statusHost?: string;
    statusAuthToken?: string;
    enableStatus?: boolean;
    activityBus?: ActivityBus;
    errorLogPath?: string;
}
export interface SseServerInstance {
    server: http.Server;
    port: number;
    host: string;
    url: string;
    statusUrl?: string;
    statusPort?: number;
    activityBus: ActivityBus;
    close: () => Promise<void>;
}
export declare function getClientIp(req: http.IncomingMessage): string;
export declare function parseClientInfo(req: http.IncomingMessage, pathname?: string): {
    clientName: string;
    clientType: ClientType;
};
export declare function resolveRequestOperation(method: string, pathname: string): string;
export declare function startSseServer(options?: SseServerOptions): Promise<SseServerInstance>;
//# sourceMappingURL=server.d.ts.map