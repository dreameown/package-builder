type HistoryMessage = {
    role: string;
    text?: string;
    content?: string;
    images?: string[];
};
type AnalyzerFn = (prompt: string, dataUrl: string) => Promise<string>;
export declare function buildPromptWithImageSummaries(prompt: string, summaries: string[]): string;
export declare function buildPromptWithRecentConversationContext(prompt: string, history: Array<{
    role: string;
    content?: string;
    text?: string;
}>): string;
export declare function shouldInjectRecentEntityReference(prompt: string): boolean;
export declare function normalizeHistoryForTextModel(history: HistoryMessage[]): {
    role: string;
    content: string;
}[];
export declare function normalizeAgentMessagesForTextModel(agentMessages: any[], analyzeImage: AnalyzerFn): Promise<any[]>;
export declare function shouldDropLastHistoryImageMessage(history: HistoryMessage[], prompt: string, images: string[]): boolean;
export {};
//# sourceMappingURL=chatImagePreprocessor.d.ts.map