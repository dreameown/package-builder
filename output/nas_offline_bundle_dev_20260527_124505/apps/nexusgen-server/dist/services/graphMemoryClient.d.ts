type ChatMemoryMessage = {
    role: string;
    content: string;
};
type SummarizeChatParams = {
    userId: string;
    sessionId: string;
    messages: ChatMemoryMessage[];
    maxMessages?: number;
    visibility?: 'private' | 'public';
};
export type GraphMemoryHit = {
    artifact_id?: string;
    asset_id?: string;
    path?: string;
    source_type?: string;
    kind?: string;
    title?: string;
    summary?: string;
    topics?: unknown[];
    facts?: Array<Record<string, unknown>>;
    index_links?: Array<Record<string, unknown>>;
    score?: number;
    updated_at?: number;
};
export type GraphMemorySearchResult = {
    hits: GraphMemoryHit[];
    total: number;
    query: string;
    mode?: string;
};
export declare function shouldSummarizeByConfiguredUserTurns(userId: string, sessionId: string, userTurnCount: number): boolean;
export declare function summarizeChatToGraphMemory(params: SummarizeChatParams): Promise<void>;
export declare function searchGraphMemory(params: {
    userId: string;
    query?: string;
    limit?: number;
    offset?: number;
    sourceTypes?: string[];
}): Promise<GraphMemorySearchResult | null>;
export declare function normalizeMessagesForGraphMemory(rawMessages: unknown[]): ChatMemoryMessage[];
export {};
//# sourceMappingURL=graphMemoryClient.d.ts.map