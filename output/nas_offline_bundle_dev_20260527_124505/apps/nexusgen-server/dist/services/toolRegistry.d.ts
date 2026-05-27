export type ToolProvider = 'openai';
export interface ToolExecutionContext {
    userId: string;
    readFileDedupeCache?: Map<string, Record<string, any>>;
}
export interface ToolDefinition {
    name: string;
    description: string;
    inputSchema: Record<string, any>;
    handler?: (args: Record<string, any>, context: ToolExecutionContext) => Promise<any>;
    timeoutMs?: number;
    requiresConfirmation?: boolean;
    pauseOnAmbiguousEntity?: boolean;
    syntheticFinalText?: (args: Record<string, any>, result: any) => string | null;
    visibleInProvider?: ToolProvider[];
}
interface ModelToolDefinition {
    name: string;
    description: string;
    input_schema: Record<string, any>;
}
export declare function getToolDefinition(toolName: string): ToolDefinition | undefined;
export declare function getModelToolDefinitions(): ModelToolDefinition[];
export declare function getModelToolDefinitionsByNames(toolNames: string[]): ModelToolDefinition[];
export declare function executeRegisteredToolCall(toolName: string, args: Record<string, any>, context: ToolExecutionContext): Promise<any>;
export {};
//# sourceMappingURL=toolRegistry.d.ts.map