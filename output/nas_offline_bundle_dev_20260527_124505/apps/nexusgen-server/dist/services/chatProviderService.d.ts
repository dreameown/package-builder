export interface ChatProviderConfig {
    provider: 'local-openai';
    apiBaseUrl: string;
    messagesPath: string;
    model: string;
    apiKey: string;
    protocol: 'openai';
    supportsVisionInput: boolean;
}
export declare function resolveChatProvider(hasVisionInput: boolean): ChatProviderConfig;
//# sourceMappingURL=chatProviderService.d.ts.map