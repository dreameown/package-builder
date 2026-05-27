import { MemoryPolicy } from '../types';
export declare class MemoryService {
    private store;
    constructor();
    private buildKey;
    private listByKind;
    appendSummary(userId: string, sessionId: string, content: string): Promise<void>;
    upsertFact(userId: string, sessionId: string, content: string, score?: number): Promise<void>;
    getMemoryContext(userId: string, policy?: MemoryPolicy): Promise<string[]>;
}
export declare const memoryService: MemoryService;
//# sourceMappingURL=memoryService.d.ts.map