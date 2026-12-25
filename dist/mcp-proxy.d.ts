import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { ToolResponse } from './types.js';
import { ActivityBus } from './activity.js';
import { StatusServerInstance } from './status.js';
export interface RemoteProxyOptions {
    vaultRoot?: string;
    remoteUrl?: string;
    authToken?: string;
    errorLogPath?: string;
    enableStatus?: boolean;
    statusPort?: number;
    statusHost?: string;
    statusAuthToken?: string;
    activityBus?: ActivityBus;
}
/**
 * Creates an authenticated SSE client connected to the remote daemon.
 */
export declare function createRemoteClient(options?: RemoteProxyOptions): Promise<{
    client: Client;
    transport: SSEClientTransport;
    close: () => Promise<void>;
}>;
/**
 * Direct helper to execute a tool on the remote daemon over SSE client.
 */
export declare function callRemoteTool(name: string, args: Record<string, unknown>, options?: RemoteProxyOptions): Promise<ToolResponse>;
/**
 * Creates stdio MCP Server proxying to remote daemon.
 */
export declare function createRemoteMcpProxyServer(options?: RemoteProxyOptions): Server;
export declare function startRemoteMcpProxyServer(options?: RemoteProxyOptions): Promise<{
    server: Server;
    statusServer?: StatusServerInstance;
    activityBus: ActivityBus;
    close: () => Promise<void>;
}>;
//# sourceMappingURL=mcp-proxy.d.ts.map