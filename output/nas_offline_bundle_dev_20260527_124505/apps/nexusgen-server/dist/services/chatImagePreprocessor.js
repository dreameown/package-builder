"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.buildPromptWithImageSummaries = buildPromptWithImageSummaries;
exports.buildPromptWithRecentConversationContext = buildPromptWithRecentConversationContext;
exports.shouldInjectRecentEntityReference = shouldInjectRecentEntityReference;
exports.normalizeHistoryForTextModel = normalizeHistoryForTextModel;
exports.normalizeAgentMessagesForTextModel = normalizeAgentMessagesForTextModel;
exports.shouldDropLastHistoryImageMessage = shouldDropLastHistoryImageMessage;
function buildPromptWithImageSummaries(prompt, summaries) {
    const safePrompt = prompt || '请分析这些图片';
    const summaryText = summaries.map((summary, index) => `图片 ${index + 1}：${summary}`).join('\n\n');
    return `用户原始问题：${safePrompt}\n\n请结合以下图片理解结果回答：\n\n${summaryText}`;
}
function buildPromptWithRecentConversationContext(prompt, history) {
    const safePrompt = prompt || '';
    const recentContext = history
        .slice(-4)
        .map((message) => {
        const role = message.role === 'assistant' ? '助手' : message.role === 'user' ? '用户' : message.role;
        const content = message.content || message.text || '';
        return content.trim() ? `${role}：${content.trim()}` : '';
    })
        .filter(Boolean)
        .join('\n');
    if (!recentContext) {
        return safePrompt;
    }
    return `最近对话上下文：\n${recentContext}\n\n当前用户最新请求：${safePrompt}`;
}
function shouldInjectRecentEntityReference(prompt) {
    const normalizedPrompt = (prompt || '').trim();
    if (!normalizedPrompt) {
        return false;
    }
    if (/创建日记|写一篇|写篇|生成|新建|创建待办|创建一个待办|新增待办|写文件|写入文件/.test(normalizedPrompt)) {
        return false;
    }
    return /^(改到|改成|改为|改下|改一下|把刚刚|把刚才|把那个|把这个|把它|删除它|删掉它|继续修改|都删了|全删了|全部删除|都删除|删除这些|把这些删了|删了吧|删掉吧|删除吧|这个待办.*过期|这个任务.*过期|这个待办是不是已经过期了|这个任务是不是已经过期了|^删除$|^删掉$)/.test(normalizedPrompt);
}
function normalizeHistoryForTextModel(history) {
    return history.map((message) => {
        const role = message.role === 'model' ? 'assistant' : message.role;
        const text = message.text || message.content || '';
        if (role === 'user' && Array.isArray(message.images) && message.images.length > 0) {
            return {
                role: 'user',
                content: `${text}\n\n【用户曾发送 ${message.images.length} 张图片。此前图片内容已在后续对话中处理，这里不重复附带原图。】`.trim(),
            };
        }
        return {
            role,
            content: text,
        };
    });
}
async function normalizeAgentMessagesForTextModel(agentMessages, analyzeImage) {
    const normalizedMessages = [];
    for (const message of agentMessages) {
        if (!Array.isArray(message?.content)) {
            normalizedMessages.push(message);
            continue;
        }
        const contentBlocks = [];
        for (const block of message.content) {
            if (block?.type !== 'tool_result' || !Array.isArray(block.content)) {
                contentBlocks.push(block);
                continue;
            }
            const textParts = block.content
                .filter((item) => item?.type === 'text')
                .map((item) => item.text ?? '')
                .filter(Boolean);
            const imageBlocks = block.content.filter((item) => item?.type === 'image' && item.source?.type === 'base64');
            if (imageBlocks.length === 0) {
                contentBlocks.push(block);
                continue;
            }
            const summaries = [];
            for (const imageBlock of imageBlocks) {
                const dataUrl = `data:${imageBlock.source.media_type};base64,${imageBlock.source.data}`;
                summaries.push(await analyzeImage('请详细描述这张图片，提取主体、场景、动作、文字和关键细节。', dataUrl));
            }
            contentBlocks.push({
                ...block,
                content: `${textParts.join('\n\n')}\n\n${summaries.map((summary, index) => `识图结果 ${index + 1}：${summary}`).join('\n\n')}`.trim(),
            });
        }
        normalizedMessages.push({
            ...message,
            content: contentBlocks,
        });
    }
    return normalizedMessages;
}
function shouldDropLastHistoryImageMessage(history, prompt, images) {
    if (!Array.isArray(images) || images.length === 0 || history.length === 0) {
        return false;
    }
    const lastMessage = history[history.length - 1];
    return lastMessage?.role === 'user'
        && Array.isArray(lastMessage.images)
        && lastMessage.images.length > 0
        && (lastMessage.text || '') === (prompt || '');
}
//# sourceMappingURL=chatImagePreprocessor.js.map