"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.buildOrchestratedPrompt = buildOrchestratedPrompt;
exports.persistConversationMemory = persistConversationMemory;
const contextService_1 = require("./contextService");
const memoryService_1 = require("./memoryService");
function normalizeTurn(turn) {
    return {
        role: turn.role,
        content: String(turn.content || '').trim(),
        timestamp: turn.timestamp || new Date().toISOString(),
    };
}
function estimateTokensFromTurns(turns) {
    return turns.reduce((sum, t) => sum + Math.ceil(String(t.content || '').length / 2), 0);
}
function detectFactFromUserInput(input) {
    const text = String(input || '').trim();
    if (!text)
        return [];
    const facts = [];
    const markers = ['我喜欢', '我不喜欢', '我的', '请记住', '记一下'];
    for (const m of markers) {
        if (text.includes(m)) {
            facts.push(text);
            break;
        }
    }
    return facts;
}
async function buildOrchestratedPrompt(userId, req) {
    const userInput = String(req.userInput || '').trim();
    if (!userInput) {
        throw new Error('userInput is required');
    }
    const sessionId = String(req.sessionId || '').trim() ||
        `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    const history = Array.isArray(req.history)
        ? req.history.map(normalizeTurn).filter((t) => t.content.length > 0)
        : [];
    const contextPolicy = req.contextPolicy || {};
    const memoryPolicy = req.memoryPolicy || {};
    const recent = (0, contextService_1.buildRecentContext)(history, contextPolicy);
    const memoryContext = await memoryService_1.memoryService.getMemoryContext(userId, memoryPolicy);
    const memoryAsSystemTurn = memoryContext.length
        ? {
            role: 'system',
            content: `用户长期记忆（仅作上下文参考，不要逐条复述）：\n${memoryContext.join('\n')}`,
            timestamp: new Date().toISOString(),
        }
        : null;
    const messages = [];
    if (memoryAsSystemTurn)
        messages.push(memoryAsSystemTurn);
    messages.push(...recent.turns);
    messages.push({
        role: 'user',
        content: userInput,
        timestamp: new Date().toISOString(),
    });
    return {
        sessionId,
        memoryContext,
        recentContext: recent.turns,
        messages,
        tokenEstimate: estimateTokensFromTurns(messages),
    };
}
async function persistConversationMemory(params) {
    const facts = detectFactFromUserInput(params.userInput);
    for (const fact of facts) {
        await memoryService_1.memoryService.upsertFact(params.userId, params.sessionId, fact, 1);
    }
    if (params.assistantOutput && String(params.assistantOutput).trim()) {
        const summary = `用户提问：${params.userInput}\n助手回复：${params.assistantOutput}`;
        await memoryService_1.memoryService.appendSummary(params.userId, params.sessionId, summary);
    }
}
//# sourceMappingURL=orchestratorService.js.map