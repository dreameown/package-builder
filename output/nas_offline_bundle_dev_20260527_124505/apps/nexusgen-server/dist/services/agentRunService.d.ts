import type { ConfirmAgentRunRequest, StartAgentRunRequest } from '../types';
interface StartRunOptions extends StartAgentRunRequest {
    userId: string;
    maxSteps?: number;
    maxToolCalls?: number;
}
export declare const agentRunService: {
    createRun(options: StartRunOptions): Promise<{
        runId: string;
        status: string;
    }>;
    startRun(runId: string): Promise<void>;
    cancelRun(runId: string, reason?: string): Promise<{
        runId: string;
        status: string;
    }>;
    confirmRun(runId: string, request: ConfirmAgentRunRequest): Promise<{
        runId: string;
        status: string;
    }>;
};
export {};
//# sourceMappingURL=agentRunService.d.ts.map