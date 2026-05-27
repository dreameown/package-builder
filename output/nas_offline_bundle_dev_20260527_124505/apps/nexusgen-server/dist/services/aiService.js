"use strict";
/**
 * 文件摘要、标签和美学评分的本地模型接入点。
 *
 * 当前 master 的本地大模型链路已确认支持聊天识图，但还没有独立的
 * 文件索引标签/评分服务契约。这里保持无外部 API 的安全默认值，避免
 * 后台索引任务偷偷请求公网模型。
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.generateSummary = generateSummary;
exports.generateAestheticScore = generateAestheticScore;
exports.generateImageTags = generateImageTags;
async function generateSummary(_filename, _extractedText, _mimeType) {
    return '';
}
async function generateAestheticScore(_filePath, _mimeType) {
    return null;
}
async function generateImageTags(_filePath, _mimeType) {
    return [];
}
//# sourceMappingURL=aiService.js.map