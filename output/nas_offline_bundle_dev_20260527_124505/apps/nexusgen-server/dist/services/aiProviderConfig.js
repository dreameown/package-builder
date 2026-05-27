"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getLocalChatApiBaseUrl = getLocalChatApiBaseUrl;
exports.getLocalChatModel = getLocalChatModel;
exports.getLocalChatApiKey = getLocalChatApiKey;
exports.getLocalChatTimeoutMs = getLocalChatTimeoutMs;
exports.getLocalChatMaxTokens = getLocalChatMaxTokens;
const DEFAULT_LOCAL_CHAT_API_BASE_URL = 'http://127.0.0.1:82/v1';
const DEFAULT_LOCAL_CHAT_MODEL = 'private/llm-main';
const DEFAULT_LOCAL_CHAT_TIMEOUT_MS = 120000;
const DEFAULT_LOCAL_CHAT_MAX_TOKENS = 1024;
function trimEnv(value) {
    return value?.trim() || '';
}
function parsePositiveInt(value, fallback) {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
function getLocalChatApiBaseUrl() {
    return trimEnv(process.env.CHAT_API_BASE_URL) || DEFAULT_LOCAL_CHAT_API_BASE_URL;
}
function getLocalChatModel() {
    return trimEnv(process.env.AI_CHAT_MODEL_NAME)
        || trimEnv(process.env.CHAT_MODEL_NAME)
        || DEFAULT_LOCAL_CHAT_MODEL;
}
function getLocalChatApiKey() {
    return trimEnv(process.env.LOCAL_CHAT_API_KEY) || trimEnv(process.env.CHAT_API_KEY);
}
function getLocalChatTimeoutMs() {
    return parsePositiveInt(trimEnv(process.env.LOCAL_CHAT_TIMEOUT_MS), DEFAULT_LOCAL_CHAT_TIMEOUT_MS);
}
function getLocalChatMaxTokens() {
    const wanted = parsePositiveInt(trimEnv(process.env.AI_AGENT_RUN_MAX_TOKENS)
        || trimEnv(process.env.AI_CHAT_MAX_TOKENS)
        || trimEnv(process.env.CHAT_MAX_TOKENS), DEFAULT_LOCAL_CHAT_MAX_TOKENS);
    const upstreamMaxModelLen = parsePositiveInt(trimEnv(process.env.AI_UPSTREAM_MAX_MODEL_LEN)
        || trimEnv(process.env.AI_LLM_VLLM_MAX_MODEL_LEN), 0);
    if (upstreamMaxModelLen > 0) {
        return Math.max(1, Math.min(wanted, upstreamMaxModelLen));
    }
    return Math.min(wanted, 8192);
}
//# sourceMappingURL=aiProviderConfig.js.map