"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.resolveChatProvider = resolveChatProvider;
const aiProviderConfig_1 = require("./aiProviderConfig");
function resolveChatProvider(hasVisionInput) {
    return {
        provider: 'local-openai',
        apiBaseUrl: (0, aiProviderConfig_1.getLocalChatApiBaseUrl)(),
        messagesPath: '/chat/completions',
        model: (0, aiProviderConfig_1.getLocalChatModel)(),
        apiKey: (0, aiProviderConfig_1.getLocalChatApiKey)(),
        protocol: 'openai',
        supportsVisionInput: hasVisionInput,
    };
}
//# sourceMappingURL=chatProviderService.js.map