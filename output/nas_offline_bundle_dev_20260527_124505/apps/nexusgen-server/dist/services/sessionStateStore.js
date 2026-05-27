"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.sessionStateStore = void 0;
const db_2 = require("../database/db");
const COMPACT_TRIGGER_MESSAGE_COUNT = 20;
const COMPACT_TAIL_MESSAGE_COUNT = 6;
const MAX_SUMMARY_FACTS = 6;
const MAX_SUMMARY_OPEN_INTENTS = 3;
const MAX_SUMMARY_TOOL_OUTCOMES = 6;
const MAX_SUMMARY_ENTITY_REFS = 3;
function nowIso() {
    return new Date().toISOString();
}
function trimSummaryText(text, maxLength = 120) {
    const normalized = text.replace(/\s+/g, ' ').trim();
    if (normalized.length <= maxLength) {
        return normalized;
    }
    return `${normalized.slice(0, maxLength)}...`;
}
function mergeSummaryItems(existing, incoming, limit) {
    const merged = [...existing, ...incoming].filter(Boolean);
    return [...new Set(merged)].slice(-limit);
}
function buildSummary(compactedMessages, previousSummary, recentEntityReferences) {
    const assistantFacts = compactedMessages
        .filter((message) => message.role === 'assistant' && message.type === 'assistant_text')
        .map((message) => `助手曾说明：${trimSummaryText(message.content)}`)
        .slice(-MAX_SUMMARY_FACTS);
    const userIntents = compactedMessages
        .filter((message) => message.role === 'user' && message.type === 'user_text')
        .map((message) => `用户曾请求：${trimSummaryText(message.content)}`)
        .slice(-MAX_SUMMARY_OPEN_INTENTS);
    const toolOutcomes = compactedMessages
        .filter((message) => message.role === 'tool' && message.type === 'tool_result')
        .map((message) => trimSummaryText(message.content))
        .slice(-MAX_SUMMARY_TOOL_OUTCOMES);
    return {
        facts: mergeSummaryItems(previousSummary?.facts || [], assistantFacts, MAX_SUMMARY_FACTS),
        openIntents: mergeSummaryItems(previousSummary?.openIntents || [], userIntents, MAX_SUMMARY_OPEN_INTENTS),
        recentToolOutcomes: mergeSummaryItems(previousSummary?.recentToolOutcomes || [], toolOutcomes, MAX_SUMMARY_TOOL_OUTCOMES),
        recentEntityReferences: recentEntityReferences.slice(0, MAX_SUMMARY_ENTITY_REFS),
        styleNotes: previousSummary?.styleNotes || [],
        sourceMessageCount: (previousSummary?.sourceMessageCount || 0) + compactedMessages.length,
        updatedAt: nowIso(),
    };
}
exports.sessionStateStore = {
    async getOrCreate(sessionId, userId) {
        const row = await db_2.chatSessionQueries.getCanonicalStateRaw(sessionId, userId);
        if (!row) {
            throw new Error(`聊天会话不存在: ${sessionId}`);
        }
        return {
            messages: row.canonical_messages_json ? JSON.parse(row.canonical_messages_json) : [],
            recentEntityReferences: row.recent_entity_refs_json ? JSON.parse(row.recent_entity_refs_json) : [],
            summary: row.canonical_summary_json ? JSON.parse(row.canonical_summary_json) : null,
            pendingAction: row.pending_action_json ? JSON.parse(row.pending_action_json) : null,
            updatedAt: row.updated_at || nowIso(),
        };
    },
    async saveState(sessionId, userId, state) {
        await db_2.chatSessionQueries.updateCanonicalStateRaw(sessionId, userId, JSON.stringify(state.messages), JSON.stringify(state.recentEntityReferences), state.summary ? JSON.stringify(state.summary) : null, state.summary?.updatedAt || null, state.pendingAction ? JSON.stringify(state.pendingAction) : null);
    },
    async appendMessages(sessionId, userId, messages) {
        const state = await this.getOrCreate(sessionId, userId);
        state.messages.push(...messages);
        state.updatedAt = nowIso();
        await this.saveState(sessionId, userId, state);
    },
    async upsertRecentEntityReference(sessionId, userId, reference) {
        const state = await this.getOrCreate(sessionId, userId);
        state.recentEntityReferences = [
            reference,
            ...state.recentEntityReferences.filter((item) => !(item.entityType === reference.entityType && item.entityId === reference.entityId)),
        ].slice(0, 10);
        state.updatedAt = nowIso();
        await this.saveState(sessionId, userId, state);
    },
    async savePendingAction(sessionId, userId, pendingAction) {
        const state = await this.getOrCreate(sessionId, userId);
        state.pendingAction = pendingAction;
        state.updatedAt = nowIso();
        await this.saveState(sessionId, userId, state);
    },
    async clearPendingAction(sessionId, userId) {
        const state = await this.getOrCreate(sessionId, userId);
        state.pendingAction = null;
        state.updatedAt = nowIso();
        await this.saveState(sessionId, userId, state);
    },
    async maybeCompact(sessionId, userId) {
        const state = await this.getOrCreate(sessionId, userId);
        if (state.messages.length < COMPACT_TRIGGER_MESSAGE_COUNT) {
            return false;
        }
        const compactCount = Math.max(0, state.messages.length - COMPACT_TAIL_MESSAGE_COUNT);
        if (compactCount === 0) {
            return false;
        }
        const compactedMessages = state.messages.slice(0, compactCount);
        const remainingMessages = state.messages.slice(-COMPACT_TAIL_MESSAGE_COUNT);
        state.summary = buildSummary(compactedMessages, state.summary, state.recentEntityReferences);
        state.messages = remainingMessages;
        state.updatedAt = nowIso();
        await this.saveState(sessionId, userId, state);
        return true;
    },
};
//# sourceMappingURL=sessionStateStore.js.map