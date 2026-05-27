import { OrchestratedChatRequest, OrchestratedPrompt } from '../types';
export declare function buildOrchestratedPrompt(userId: string, req: OrchestratedChatRequest): Promise<OrchestratedPrompt>;
export declare function persistConversationMemory(params: {
    userId: string;
    sessionId: string;
    userInput: string;
    assistantOutput?: string;
}): Promise<void>;
//# sourceMappingURL=orchestratorService.d.ts.map