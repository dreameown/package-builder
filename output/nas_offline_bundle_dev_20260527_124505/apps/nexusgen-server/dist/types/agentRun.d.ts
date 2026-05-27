export type AgentRunStatus = 'queued' | 'running' | 'awaiting_confirmation' | 'completed' | 'failed' | 'cancelled';
export type AgentRunKind = 'primary' | 'child_draft_file' | 'child_draft_diary' | 'child_expand_image_prompt';
export type AgentStepStatus = 'running' | 'completed' | 'failed' | 'skipped';
export type AgentActionType = 'model_response' | 'tool_call' | 'confirmation' | 'final_response';
export type AgentRunEventType = 'run_started' | 'step_started' | 'context_compacted' | 'thinking_delta' | 'text_delta' | 'provider_retrying' | 'tool_called' | 'tool_succeeded' | 'tool_failed' | 'awaiting_confirmation' | 'child_run_started' | 'child_run_completed' | 'child_run_failed' | 'run_completed' | 'run_failed';
export interface AgentRunImageInput {
    url: string;
    mimeType?: string;
    name?: string;
}
export interface AgentRunFileReference {
    id: string;
    path: string;
    name: string;
    originalName: string;
    mimeType: string;
    size: number;
    isDirectory: boolean;
}
export interface AgentRunHistoryMessage {
    role: 'user' | 'assistant';
    content: string;
}
export interface StartAgentRunRequest {
    prompt: string;
    sessionId?: string;
    history: AgentRunHistoryMessage[];
    images: AgentRunImageInput[];
    fileReferences?: AgentRunFileReference[];
    attachments?: AgentRunFileReference[];
    agentMessages?: any[];
}
export interface StartAgentRunResponse {
    runId: string;
    status: AgentRunStatus;
}
export interface ConfirmAgentRunRequest {
    approved: boolean;
    selectedEntityId?: string;
    note?: string;
}
export interface ConfirmAgentRunResponse {
    runId: string;
    status: AgentRunStatus;
}
export interface AgentRunEventEnvelope {
    type: AgentRunEventType;
    runId: string;
    stepId?: string;
    timestamp: string;
    message?: string;
    payload?: Record<string, unknown>;
}
export interface AgentRunInsertInput {
    id: string;
    sessionId: string | null;
    parentRunId: string | null;
    parentStepId: string | null;
    runKind: AgentRunKind;
    userId: string;
    status: AgentRunStatus;
    goal: string;
    provider: string;
    model: string;
    maxSteps: number;
    maxToolCalls: number;
    currentStepIndex: number;
    confirmationPayload: string | null;
    errorMessage: string | null;
    startedAt: string | null;
    finishedAt: string | null;
}
export interface AgentRunCompleteInput {
    status: Extract<AgentRunStatus, 'completed' | 'failed' | 'cancelled'>;
    finishedAt: string;
    errorMessage: string | null;
}
export interface AgentRunConfirmationStateUpdateInput {
    confirmationPayload: string | null;
    status: Extract<AgentRunStatus, 'running' | 'awaiting_confirmation' | 'failed' | 'cancelled'>;
}
export interface AgentStepInsertInput {
    id: string;
    runId: string;
    stepIndex: number;
    role: 'assistant' | 'user' | 'system' | 'tool';
    actionType: AgentActionType;
    status: AgentStepStatus;
    thoughtSummary: string | null;
    textOutput: string | null;
    startedAt: string;
    finishedAt: string | null;
}
export interface AgentStepCompleteInput {
    status: Exclude<AgentStepStatus, 'running'>;
    thoughtSummary: string | null;
    textOutput: string | null;
    finishedAt: string;
}
export interface AgentToolCallInsertInput {
    id: string;
    runId: string;
    stepId: string;
    toolName: string;
    toolArgsJson: string;
    toolResultJson: string | null;
    status: AgentStepStatus;
    latencyMs: number | null;
    errorMessage: string | null;
    createdAt: string;
}
export interface AgentToolCallCompleteInput {
    status: Exclude<AgentStepStatus, 'skipped'>;
    toolResultJson: string | null;
    latencyMs: number | null;
    errorMessage: string | null;
}
export interface AgentRunEventInsertInput {
    id: string;
    runId: string;
    stepId: string | null;
    eventType: AgentRunEventType;
    payloadJson: string;
    createdAt: string;
}
//# sourceMappingURL=agentRun.d.ts.map