import http from "node:http";
import { MemoRecord, RecordKind, RecordStatus } from "./types.js";
export interface GraphNode {
    id: string;
    kind: RecordKind;
    slug?: string;
    title: string;
    status: RecordStatus;
    severity?: string;
    updated: string;
    project: string;
    pathPatterns?: string[];
    tags?: string[];
    /** Retrieval hit count (0 when missing). */
    hits: number;
    occurrences?: number;
}
export interface GraphEdge {
    source: string;
    target: string;
    relation: "supersedes" | "related" | "links" | "shares-tag";
}
export interface ProjectGraph {
    projectId: string;
    nodes: GraphNode[];
    edges: GraphEdge[];
}
/** Tags marking vault logs intended for the MCP status monitor (not canvas topology). */
export declare const CANVAS_MONITOR_LOG_TAGS: readonly ["activity", "monitor", "mcp-activity"];
export interface CanvasGraphOptions {
    /** When true, include append/audit log records in the graph (default: hidden). */
    includeLogs?: boolean;
}
/** True when a record is an operational log meant for the status monitor, not canvas topology. */
export declare function isMonitorActivityLogRecord(record: MemoRecord): boolean;
export declare function shouldIncludeInCanvasGraph(record: MemoRecord, options?: CanvasGraphOptions): boolean;
export declare function listProjectRecordsInternal(vaultRoot: string, projectId: string): MemoRecord[];
export declare function getVaultProjectList(vaultRoot: string): Array<{
    id: string;
    displayName?: string;
    aliasOf?: string | null;
    recordCount?: number;
}>;
export declare function generateProjectGraph(vaultRoot: string, projectId: string, options?: CanvasGraphOptions): ProjectGraph;
export declare function generateCanvasHtml(): string;
export interface CanvasServerOptions {
    vaultRoot?: string;
    port?: number;
    host?: string;
    project?: string;
    authToken?: string;
}
export interface CanvasServerInstance {
    server: http.Server;
    port: number;
    host: string;
    url: string;
    close: () => Promise<void>;
}
export declare function startCanvasServer(options?: CanvasServerOptions): Promise<CanvasServerInstance>;
//# sourceMappingURL=canvas.d.ts.map