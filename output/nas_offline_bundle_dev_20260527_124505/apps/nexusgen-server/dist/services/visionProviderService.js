"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getVisionChatProviderConfig = getVisionChatProviderConfig;
exports.getVisionAnalysisProviderConfig = getVisionAnalysisProviderConfig;
const aiProviderConfig_1 = require("./aiProviderConfig");
function getVisionChatProviderConfig() {
    return {
        provider: 'local-openai',
        apiBaseUrl: (0, aiProviderConfig_1.getLocalChatApiBaseUrl)(),
        messagesPath: '/chat/completions',
        model: (0, aiProviderConfig_1.getLocalChatModel)(),
        apiKey: (0, aiProviderConfig_1.getLocalChatApiKey)(),
        protocol: 'openai',
    };
}
function getVisionAnalysisProviderConfig() {
    return {
        provider: 'local-openai',
        apiBaseUrl: (0, aiProviderConfig_1.getLocalChatApiBaseUrl)(),
        completionsPath: '/chat/completions',
        model: (0, aiProviderConfig_1.getLocalChatModel)(),
        apiKey: (0, aiProviderConfig_1.getLocalChatApiKey)(),
    };
}
//# sourceMappingURL=visionProviderService.js.map