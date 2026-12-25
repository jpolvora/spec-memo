import { z } from 'zod';
import { ToolName, ToolResponse } from './types.js';
export interface ToolDefinition {
    name: ToolName;
    description: string;
    inputSchema: {
        type: 'object';
        properties: Record<string, unknown>;
        required?: string[];
    };
    zodSchema: z.ZodTypeAny;
}
export declare const TOOL_DEFINITIONS: Record<ToolName, ToolDefinition>;
export declare function executeTool(name: string, args: unknown): Promise<ToolResponse>;
//# sourceMappingURL=tools.d.ts.map