"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.shouldSummarizeByConfiguredUserTurns = shouldSummarizeByConfiguredUserTurns;
exports.summarizeChatToGraphMemory = summarizeChatToGraphMemory;
exports.searchGraphMemory = searchGraphMemory;
exports.normalizeMessagesForGraphMemory = normalizeMessagesForGraphMemory;
const node_path_1 = __importDefault(require("node:path"));
const nasConfigClient_1 = require("./nasConfigClient");
const serviceRegistryClient_1 = require("./serviceRegistryClient");
const unixSocketJson_1 = require("../utils/unixSocketJson");
const summarizedTurnCache = new Map();
function summarizeEveryUserTurns() {
    const n = Number(process.env.GRAPH_MEMORY_SUMMARIZE_EVERY_TURNS || '10');
    if (!Number.isFinite(n) || n <= 0)
        return 10;
    return Math.floor(n);
}
function normalizeSocketPath(raw, runDir) {
    const s = String(raw || '').trim();
    if (!s)
        return null;
    if (node_path_1.default.isAbsolute(s))
        return s;
    return node_path_1.default.join(String(runDir || '').trim() || '/run/nas', s);
}
async function resolveMemoryIndexSocket() {
    const [configured, runDir] = await Promise.all([
        (0, nasConfigClient_1.getNasModuleConfigValue)('nas_mm_memory_index', 'listen_unix_socket'),
        (0, nasConfigClient_1.getNasConfigValue)('NAS_RUN_DIR'),
    ]);
    const fromConfig = normalizeSocketPath(configured, runDir);
    if (fromConfig)
        return fromConfig;
    return ((await (0, serviceRegistryClient_1.resolveServiceSocket)('memory-index-module')) ||
        (await (0, serviceRegistryClient_1.resolveServiceSocket)('nas-mm-memory-index')) ||
        null);
}
function shouldSummarizeByConfiguredUserTurns(userId, sessionId, userTurnCount) {
    if (!userId || !sessionId)
        return false;
    if (!Number.isFinite(userTurnCount) || userTurnCount <= 0)
        return false;
    const everyTurns = summarizeEveryUserTurns();
    if (userTurnCount % everyTurns !== 0)
        return false;
    const key = `${userId}:${sessionId}`;
    const previous = summarizedTurnCache.get(key) || 0;
    if (previous >= userTurnCount)
        return false;
    summarizedTurnCache.set(key, userTurnCount);
    return true;
}
async function summarizeChatToGraphMemory(params) {
    const socketPath = await resolveMemoryIndexSocket();
    if (!socketPath) {
        console.warn('[graph-memory] memory-index-module socket not found; skip chat summarize');
        return;
    }
    const messages = params.messages
        .map((m) => ({ role: String(m.role || 'user'), content: String(m.content || '').trim() }))
        .filter((m) => m.content.length > 0);
    if (!messages.length)
        return;
    const out = await (0, unixSocketJson_1.unixSocketJson)({
        socketPath,
        method: 'POST',
        path: '/invoke',
        timeoutMs: 30000,
        body: {
            action: 'memory.chat.summarize',
            input: {
                owner_user_id: params.userId,
                conversation_id: params.sessionId,
                messages,
                max_messages: params.maxMessages || 30,
                visibility: params.visibility || 'private',
            },
        },
    });
    if (out.status < 200 || out.status >= 300 || out.data?.ok === false) {
        console.warn('[graph-memory] chat summarize failed', {
            status: out.status,
            error: out.data?.error,
            raw: String(out.rawText || '').slice(0, 300),
        });
    }
}
async function searchGraphMemory(params) {
    const socketPath = await resolveMemoryIndexSocket();
    if (!socketPath) {
        return null;
    }
    const out = await (0, unixSocketJson_1.unixSocketJson)({
        socketPath,
        method: 'POST',
        path: '/invoke',
        timeoutMs: 8000,
        body: {
            action: 'memory.search',
            input: {
                owner_user_id: params.userId,
                query: String(params.query || '').trim(),
                limit: params.limit || 12,
                offset: params.offset || 0,
                ...(params.sourceTypes?.length ? { source_types: params.sourceTypes } : {}),
            },
        },
    });
    if (out.status < 200 || out.status >= 300 || out.data?.ok === false) {
        console.warn('[graph-memory] search failed', {
            status: out.status,
            error: out.data?.error,
            raw: String(out.rawText || '').slice(0, 300),
        });
        return null;
    }
    const output = out.data?.output || {};
    const hits = Array.isArray(output.hits) ? output.hits : [];
    return {
        hits,
        total: Number(output.total || hits.length) || hits.length,
        query: String(output.query || params.query || ''),
        mode: String(output.mode || 'memory_graph'),
    };
}
function normalizeMessagesForGraphMemory(rawMessages) {
    const out = [];
    for (const msg of rawMessages) {
        if (!msg || typeof msg !== 'object')
            continue;
        const m = msg;
        const rawRole = String(m.role || '').trim();
        const role = rawRole === 'model' ? 'assistant' : rawRole || 'user';
        const content = typeof m.content === 'string'
            ? m.content
            : typeof m.text === 'string'
                ? m.text
                : '';
        const clean = String(content || '').trim();
        if (!clean)
            continue;
        if (role !== 'user' && role !== 'assistant' && role !== 'system')
            continue;
        out.push({ role, content: clean });
    }
    return out;
}
//# sourceMappingURL=graphMemoryClient.js.map