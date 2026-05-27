import type { AgentRunEventEnvelope } from '../types';
type RunEventListener = (event: AgentRunEventEnvelope) => void;
declare class RunEventStream {
    private listeners;
    subscribe(runId: string, listener: RunEventListener): () => void;
    publish(event: AgentRunEventEnvelope): Promise<void>;
    getReplayEvents(runId: string): Promise<AgentRunEventEnvelope[]>;
}
export declare const runEventStream: RunEventStream;
export {};
//# sourceMappingURL=runEventStream.d.ts.map