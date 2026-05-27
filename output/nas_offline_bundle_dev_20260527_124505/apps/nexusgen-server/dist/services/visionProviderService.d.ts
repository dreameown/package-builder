export interface VisionChatProviderConfig {
    provider: 'local-openai';
    apiBaseUrl: string;
    messagesPath: string;
    model: string;
    apiKey: string;
    protocol: 'openai';
}
export interface VisionAnalysisProviderConfig {
    provider: 'local-openai';
    apiBaseUrl: string;
    completionsPath: string;
    model: string;
    apiKey: string;
}
export declare function getVisionChatProviderConfig(): VisionChatProviderConfig;
export declare function getVisionAnalysisProviderConfig(): VisionAnalysisProviderConfig;
//# sourceMappingURL=visionProviderService.d.ts.map