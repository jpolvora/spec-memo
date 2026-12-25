import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ActivityBus } from './activity.js';
import { ToolName, ToolResponse, ClientType } from './types.js';
import { StatusServerInstance } from './status.js';
export declare function resolveToolProjectId(name: ToolName, args: Record<string, unknown>, vaultRoot?: string): string | undefined;
export declare function buildToolSummary(name: ToolName, args: Record<string, unknown>, response: ToolResponse): string;
export declare function createMcpServer(opts?: {
    defaultVaultRoot?: string;
    activityBus?: ActivityBus;
    errorLogPath?: string;
    clientIp?: string;
    clientName?: string;
    clientType?: ClientType;
    clientId?: string;
}): Server;
export declare function startMcpServer(options?: {
    vaultRoot?: string;
    errorLogPath?: string;
    enableStatus?: boolean;
    statusPort?: number;
    statusHost?: string;
    statusAuthToken?: string;
}): Promise<{
    server: Server;
    statusServer?: StatusServerInstance;
    activityBus?: ActivityBus;
    close: () => Promise<void>;
}>;
//# sourceMappingURL=mcp.d.ts.map