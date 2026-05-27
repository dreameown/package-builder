type AgentToolSchema = {
    name: string;
    description: string;
    parameters: Record<string, any>;
    enabled?: boolean;
    promptHint?: string;
};
type AgentPromptPack = {
    tools: AgentToolSchema[];
    toolRules: string[];
    manifest?: {
        version?: string;
        etag?: string;
        nextPollSec?: number;
        updatedAt?: string;
    };
};
type AgentPromptManifestMeta = {
    version: string;
    etag: string;
    nextPollSec: number;
    updatedAt: string;
};
export declare function executeAgentToolViaSystem(toolName: string, parameters: any, userId?: string): Promise<any>;
export declare function getAgentToolsViaSystem(): Promise<AgentToolSchema[]>;
export declare function triggerAgentToolsManualUpdate(): Promise<any>;
export declare function getAgentPromptPackViaSystem(): Promise<AgentPromptPack>;
export declare function getAgentPromptManifestMetaViaSystem(): Promise<AgentPromptManifestMeta>;
export {};
//# sourceMappingURL=agentToolsSystemClient.d.ts.map