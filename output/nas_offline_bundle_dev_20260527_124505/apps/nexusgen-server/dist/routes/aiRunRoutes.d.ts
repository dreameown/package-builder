import { Response } from 'express';
import type { AgentRunEventEnvelope, AgentRunStatus } from '../types';
declare const router: import("express-serve-static-core").Router;
export declare function initializeAgentRunSseResponse(res: Response): void;
export declare function formatAgentRunEventsSnapshot(run: {
    id: string;
    status: AgentRunStatus | string;
    error_message?: string | null;
}, events: AgentRunEventEnvelope[]): {
    runId: string;
    status: AgentRunStatus | string;
    events: AgentRunEventEnvelope[];
    errorMessage?: string;
};
export default router;
//# sourceMappingURL=aiRunRoutes.d.ts.map