"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = __importDefault(require("express"));
const chatService_1 = require("../services/chatService");
const authMiddleware_1 = require("../middleware/authMiddleware");
const agentToolsSystemClient_1 = require("../services/agentToolsSystemClient");
const graphMemoryClient_1 = require("../services/graphMemoryClient");
const router = express_1.default.Router();
// 应用认证中间件
router.use(authMiddleware_1.authMiddleware);
// AI 配置
//
// —— 请求路径（本仓库内的默认拓扑）——
// - Flutter/Web 客户端：`AuthService.baseUrl` 一般为 `http(s)://<nas>/api`，再请求 `.../ai/chat/stream`
//   → 即 **POST `/api/ai/chat/stream`**，由本文件所在进程（nexusgen-server / 日志里的 nas-backend）处理。
// - 本路由在校验 JWT 后，用 `fetch(CHAT_API_BASE_URL + '/chat/completions')` 调用 **本机 AI 网关**（默认
//   `http://127.0.0.1:82/v1`，即 server-data-service/ai-system gateway）。
// - edge-proxy（`.merge_backup/edge_src`）按 **Host / X-NAS-Service** 解析 upstream **服务名**，再解析
//   容器端口；对 `*.local`/IP 主机默认 `service=web`（见 `routing.ts`），**不会**仅凭 URL 把 `/api/ai/*`
//   指到 `llm:82`。若线上把 `/api/ai` 直接反代到网关，那是部署侧 nginx/规则，不在 edge-proxy TS 内。
// 因此：下面「去掉空 assistant」等逻辑 **仅作用于已到达本 Express 路由的请求**；直连网关的客户端
// 不会执行这段代码。
//
// 本地 AI 网关（nas-ai-gateway / llm）默认监听在 82 端口，按 OpenAI-compatible 形式对外提供能力：
// - POST {base}/chat/completions
// - SSE: "data: {...}\n\n" + "data: [DONE]\n\n"
//
// 早期版本曾沿用 Anthropic /messages 代理逻辑；但本地网关通常不提供 /messages，
// 会直接返回 404 page not found。因此这里改为 OpenAI chat/completions 形态请求。
const CHAT_API_BASE_URL = process.env.CHAT_API_BASE_URL || 'http://127.0.0.1:82/v1';
// local served model name: private/llm-main (see ai-system/config/runtime.env)
const CHAT_MODEL_NAME = process.env.AI_CHAT_MODEL_NAME || process.env.CHAT_MODEL_NAME || 'private/llm-main';
// const CHAT_MODEL_NAME = 'qwen3-vl-32b-instruct';
const ENABLE_EXTENDED_THINKING = false;
const CHAT_MAX_TOKENS = Number(process.env.AI_CHAT_MAX_TOKENS || process.env.CHAT_MAX_TOKENS || '2048');
const UPSTREAM_MAX_MODEL_LEN = Number(process.env.AI_UPSTREAM_MAX_MODEL_LEN || process.env.AI_LLM_VLLM_MAX_MODEL_LEN || '0');
/** Plain text from OpenAI `message.content` (string, multimodal parts[], or unknown JSON). */
function openaiMessageContentToText(content) {
    if (content == null)
        return '';
    if (typeof content === 'string')
        return content;
    if (Array.isArray(content)) {
        const parts = [];
        for (const part of content) {
            if (part == null || typeof part !== 'object')
                continue;
            const p = part;
            if (p.type === 'text' && typeof p.text === 'string')
                parts.push(p.text);
            else if (typeof p.text === 'string')
                parts.push(p.text);
            else if (typeof p.content === 'string')
                parts.push(p.content);
        }
        return parts.join('');
    }
    if (typeof content === 'object') {
        const o = content;
        if (typeof o.text === 'string')
            return o.text;
    }
    try {
        return JSON.stringify(content);
    }
    catch {
        return '';
    }
}
function stripThinkingContent(content) {
    let text = String(content || '');
    while (true) {
        const lower = text.toLowerCase();
        const start = lower.indexOf('<think>');
        if (start < 0)
            break;
        const end = lower.indexOf('</think>', start + '<think>'.length);
        if (end < 0) {
            text = text.slice(0, start);
            break;
        }
        text = `${text.slice(0, start)}${text.slice(end + '</think>'.length)}`;
    }
    return text;
}
function createThinkingContentStripper() {
    let pending = '';
    let inThinking = false;
    const openTag = '<think>';
    const closeTag = '</think>';
    const maxTagLen = closeTag.length;
    const push = (chunk) => {
        let input = pending + String(chunk || '');
        pending = '';
        let output = '';
        while (input.length > 0) {
            const lower = input.toLowerCase();
            if (inThinking) {
                const close = lower.indexOf(closeTag);
                if (close < 0)
                    return '';
                input = input.slice(close + closeTag.length);
                inThinking = false;
                continue;
            }
            const open = lower.indexOf(openTag);
            if (open >= 0) {
                output += input.slice(0, open);
                input = input.slice(open + openTag.length);
                inThinking = true;
                continue;
            }
            const keep = Math.max(0, input.length - (maxTagLen - 1));
            output += input.slice(0, keep);
            pending = input.slice(keep);
            return output;
        }
        return output;
    };
    const flush = () => {
        const rest = inThinking ? '' : pending;
        pending = '';
        return rest;
    };
    return { push, flush };
}
function maybeSummarizeStreamMemory(params) {
    const rawMessages = [
        ...params.history,
        { role: 'user', text: params.promptText },
        { role: 'assistant', content: params.assistantText },
    ];
    const normalized = (0, graphMemoryClient_1.normalizeMessagesForGraphMemory)(rawMessages);
    const userTurnCount = normalized.filter((m) => m.role === 'user').length;
    if (!(0, graphMemoryClient_1.shouldSummarizeByConfiguredUserTurns)(params.userId, params.sessionId, userTurnCount))
        return;
    void (0, graphMemoryClient_1.summarizeChatToGraphMemory)({
        userId: params.userId,
        sessionId: params.sessionId,
        messages: normalized.slice(-30),
        maxMessages: 30,
        visibility: 'private',
    }).catch((err) => {
        console.warn('[ai-chat.memory] summarize failed:', err?.message || err);
    });
}
let promptAssetsCache = {
    tools: [],
    toolRules: [],
    version: '',
    etag: '',
    nextPollSec: 300,
    loadedAt: 0,
};
let syncLoopStarted = false;
let syncInFlight = false;
function buildSystemPrompt(toolNames, toolRules) {
    const listText = toolNames.length > 0
        ? toolNames.map((name, idx) => `${idx + 1}. ${name}`).join('\n')
        : '当前无可用工具，请直接回答用户问题。';
    const ruleText = toolRules.length > 0
        ? toolRules.map((line) => `- ${line}`).join('\n')
        : '- 调用工具前先简短说明计划，调用后简短确认结果。';
    return `你是 NexusAI，NexusGen AI NAS的智能助手。当前时间：${new Date().toISOString()}。

【身份声明】
- 你的名字是 NexusAI
- 当用户问"你是谁"时，回答"我是 NexusAI，NexusGen 的智能助手"
- 永远不要说自己是 Claude、Anthropic、OpenAI 或其他 AI

【语言要求】
所有回复必须使用中文。

【Markdown 输出格式】
如果使用 Markdown，标题、列表、引用和代码块必须各自独立成行；标题前后保留空行。
不要把 "### 标题"、"* 列表项" 或 "1. 列表项" 拼在同一个普通段落里。

【Agent 模式】
你运行在 Agent Loop 模式，可以连续调用工具完成任务。
- 工具调用后会收到执行结果
- 任务完成时直接回复，不调用工具
- 每 ${chatService_1.AGENT_MAX_ITERATIONS} 轮后系统会询问是否继续

【可用工具（由 agent-tools-system 动态下发）】
${listText}

【工具调用规则】
${ruleText}`;
}
async function getPromptAssets() {
    if (promptAssetsCache.tools.length > 0) {
        return { tools: promptAssetsCache.tools, toolRules: promptAssetsCache.toolRules };
    }
    try {
        const pack = await (0, agentToolsSystemClient_1.getAgentPromptPackViaSystem)();
        const mapped = pack.tools.map((t) => ({
            name: t.name,
            description: t.description,
            input_schema: t.parameters,
        }));
        promptAssetsCache = {
            tools: mapped,
            toolRules: Array.isArray(pack.toolRules) ? pack.toolRules : [],
            version: String(pack.manifest?.version || ''),
            etag: String(pack.manifest?.etag || ''),
            nextPollSec: Number(pack.manifest?.nextPollSec || 300),
            loadedAt: Date.now(),
        };
        return { tools: promptAssetsCache.tools, toolRules: promptAssetsCache.toolRules };
    }
    catch (e) {
        return { tools: promptAssetsCache.tools, toolRules: promptAssetsCache.toolRules };
    }
}
async function refreshPromptAssetsIfChanged() {
    if (syncInFlight)
        return;
    syncInFlight = true;
    try {
        const meta = await (0, agentToolsSystemClient_1.getAgentPromptManifestMetaViaSystem)();
        const currentVersion = String(promptAssetsCache.version || '');
        const currentEtag = String(promptAssetsCache.etag || '');
        const changed = !currentVersion || !currentEtag || meta.version !== currentVersion || (meta.etag && meta.etag !== currentEtag);
        if (!changed) {
            promptAssetsCache.nextPollSec = Number(meta.nextPollSec || promptAssetsCache.nextPollSec || 300);
            return;
        }
        const pack = await (0, agentToolsSystemClient_1.getAgentPromptPackViaSystem)();
        const mapped = pack.tools.map((t) => ({
            name: t.name,
            description: t.description,
            input_schema: t.parameters,
        }));
        promptAssetsCache = {
            tools: mapped,
            toolRules: Array.isArray(pack.toolRules) ? pack.toolRules : [],
            version: String(pack.manifest?.version || meta.version || ''),
            etag: String(pack.manifest?.etag || meta.etag || ''),
            nextPollSec: Number(pack.manifest?.nextPollSec || meta.nextPollSec || 300),
            loadedAt: Date.now(),
        };
    }
    catch {
        // keep previous cache
    }
    finally {
        syncInFlight = false;
    }
}
function startPromptAssetsSyncLoop() {
    if (syncLoopStarted)
        return;
    syncLoopStarted = true;
    void refreshPromptAssetsIfChanged();
    const loop = async () => {
        const sec = Number(promptAssetsCache.nextPollSec || 300);
        const delayMs = (Number.isFinite(sec) && sec > 0 ? sec : 300) * 1000;
        setTimeout(async () => {
            await refreshPromptAssetsIfChanged();
            loop();
        }, delayMs);
    };
    loop();
}
startPromptAssetsSyncLoop();
/**
 * AI 聊天 - 流式响应
 * POST /api/ai/chat/stream
 */
router.post('/stream', async (req, res) => {
    try {
        const { prompt, content, message, text, history = [], images = [], agentMessages = [] } = req.body || {};
        const userId = req.user.userId;
        const sessionId = String(req.body?.sessionId || req.body?.conversationId || req.body?.id || '').trim();
        const apiKey = process.env.LOCAL_CHAT_API_KEY || process.env.CHAT_API_KEY || '';
        // 兼容不同前端/调用方的字段命名
        let promptText = typeof prompt === 'string'
            ? prompt
            : typeof content === 'string'
                ? content
                : typeof message === 'string'
                    ? message
                    : typeof text === 'string'
                        ? text
                        : '';
        // 若顶层 prompt 为空，则从 agentMessages 兜底（有些调用方把用户输入放到 agentMessages[].content）
        if (!String(promptText || '').trim()) {
            const lastUserMsg = Array.isArray(agentMessages)
                ? [...agentMessages].reverse().find(m => m?.role === 'user' && (typeof m?.content === 'string' || typeof m?.content?.text === 'string'))
                : undefined;
            const c = lastUserMsg?.content;
            if (typeof c === 'string')
                promptText = c;
            else if (c && typeof c.text === 'string')
                promptText = c.text;
        }
        if (!String(promptText || '').trim() && images.length === 0) {
            res.status(400).json({ error: '消息内容不能为空' });
            return;
        }
        if (process.env.AI_DEBUG_LOG_BODY === '1') {
            // AI_DEBUG_LOG_BODY 日志已移除
        }
        // AI 请求日志已移除
        const promptAssets = await getPromptAssets();
        const systemPrompt = buildSystemPrompt(promptAssets.tools.map((t) => t.name), promptAssets.toolRules);
        // 转换历史消息为 Anthropic 格式
        const messages = [];
        // 处理历史对话
        for (const msg of history.slice(-20)) {
            if (msg.role === 'user') {
                if (msg.images && Array.isArray(msg.images) && msg.images.length > 0) {
                    const content = [{ type: 'text', text: msg.text || '' }];
                    for (const img of msg.images) {
                        const matches = img.match(/^data:(image\/[^;]+);base64,(.+)$/);
                        if (matches) {
                            content.push({
                                type: 'image',
                                source: { type: 'base64', media_type: matches[1], data: matches[2] },
                            });
                        }
                    }
                    messages.push({ role: 'user', content });
                }
                else {
                    messages.push({ role: 'user', content: msg.text || '' });
                }
            }
            else if (msg.role === 'model' && msg.text) {
                messages.push({ role: 'assistant', content: msg.text });
            }
        }
        // 添加当前用户消息
        if (agentMessages.length > 0) {
            messages.push(...agentMessages);
        }
        else {
            if (images && Array.isArray(images) && images.length > 0) {
                const content = [{ type: 'text', text: String(promptText || '') || '请分析这些图片' }];
                for (const img of images) {
                    const matches = img.match(/^data:(image\/[^;]+);base64,(.+)$/);
                    if (matches) {
                        content.push({
                            type: 'image',
                            source: { type: 'base64', media_type: matches[1], data: matches[2] },
                        });
                    }
                }
                messages.push({ role: 'user', content });
            }
            else {
                messages.push({ role: 'user', content: String(promptText || '') });
            }
        }
        // ===== 组装 OpenAI-compatible chat/completions 请求 =====
        // 说明：
        // - 本地网关按 OpenAI API 提供服务；因此这里把 Anthropic 风格的 messages/tools
        //   转成 OpenAI tools/messages。
        // - 若网关不支持 tool calling，也能至少完成纯文本流式聊天（tools 会被忽略或报错）。
        const openaiMessages = [];
        // system message
        if (systemPrompt) {
            openaiMessages.push({ role: 'system', content: systemPrompt });
        }
        // map messages (Anthropic-like -> OpenAI)
        const pushIfNotDup = (msg) => {
            if (!msg)
                return;
            const last = openaiMessages[openaiMessages.length - 1];
            if (!last) {
                openaiMessages.push(msg);
                return;
            }
            // Drop consecutive duplicate user prompts to avoid message inflation.
            if (msg.role === 'user' &&
                last.role === 'user' &&
                typeof msg.content === 'string' &&
                typeof last.content === 'string' &&
                msg.content.trim() !== '' &&
                msg.content.trim() === last.content.trim()) {
                return;
            }
            openaiMessages.push(msg);
        };
        for (const m of messages) {
            if (!m)
                continue;
            const role = m.role === 'assistant' ? 'assistant' : m.role === 'user' ? 'user' : m.role;
            const c = m.content;
            if (role === 'tool') {
                pushIfNotDup({
                    role: 'tool',
                    tool_call_id: String(m.tool_call_id || ''),
                    content: typeof c === 'string' ? c : JSON.stringify(c ?? ''),
                });
                continue;
            }
            // Anthropic multimodal: [{type:'text',text},{type:'image',source:{type:'base64',media_type,data}}]
            if (Array.isArray(c)) {
                const parts = [];
                const assistantToolCalls = [];
                const userToolResults = [];
                for (const part of c) {
                    if (!part)
                        continue;
                    if (part.type === 'text') {
                        parts.push({ type: 'text', text: String(part.text || '') });
                    }
                    else if (part.type === 'image' && part.source?.type === 'base64') {
                        const mt = String(part.source.media_type || 'image/png');
                        const data = String(part.source.data || '');
                        const url = data.startsWith('data:') ? data : `data:${mt};base64,${data}`;
                        parts.push({ type: 'image_url', image_url: { url } });
                    }
                    else if (part.type === 'tool_use' && role === 'assistant') {
                        assistantToolCalls.push({
                            id: String(part.id || `call_${Date.now().toString(36)}`),
                            type: 'function',
                            function: {
                                name: String(part.name || ''),
                                arguments: JSON.stringify(part.input || {}),
                            },
                        });
                    }
                    else if (part.type === 'tool_result' && role === 'user') {
                        userToolResults.push({
                            role: 'tool',
                            tool_call_id: String(part.tool_use_id || ''),
                            content: typeof part.content === 'string'
                                ? part.content
                                : JSON.stringify(part.content ?? ''),
                        });
                    }
                }
                if (role === 'assistant') {
                    const assistantMsg = {};
                    assistantMsg.role = 'assistant';
                    if (parts.length > 0) {
                        assistantMsg.content = parts;
                    }
                    else {
                        assistantMsg.content = '';
                    }
                    if (assistantToolCalls.length > 0) {
                        assistantMsg.tool_calls = assistantToolCalls;
                    }
                    pushIfNotDup(assistantMsg);
                    continue;
                }
                if (role === 'user' && userToolResults.length > 0) {
                    for (const tr of userToolResults)
                        pushIfNotDup(tr);
                    continue;
                }
                pushIfNotDup({ role, content: parts });
            }
            else {
                pushIfNotDup({ role, content: typeof c === 'string' ? c : String(c ?? '') });
            }
        }
        // Drop **placeholder-only** assistant turns (UI 常存 `content: ""` 的 model 气泡)，减轻对上游的干扰。
        // 不删除：带 tool_calls、或非空结构化 content（object 且含键）的消息，避免误判「数据为空」。
        const cleanedOpenAIMessages = [];
        const isPlaceholderAssistant = (m) => {
            if (!m || m.role !== 'assistant')
                return false;
            if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0)
                return false;
            const c = m.content;
            if (typeof c === 'object' && c !== null && !Array.isArray(c) && Object.keys(c).length > 0) {
                return false;
            }
            if (typeof c === 'string' && c.trim() === '')
                return true;
            if (Array.isArray(c) && c.length === 0)
                return true;
            if (c == null)
                return true;
            return false;
        };
        for (const m of openaiMessages) {
            if (!m)
                continue;
            if (isPlaceholderAssistant(m))
                continue;
            cleanedOpenAIMessages.push(m);
        }
        openaiMessages.length = 0;
        openaiMessages.push(...cleanedOpenAIMessages);
        const toolsForPrompt = promptAssets.tools;
        const openaiTools = toolsForPrompt.map((t) => ({
            type: 'function',
            function: {
                name: t.name,
                description: t.description,
                parameters: t.input_schema,
            }
        }));
        const requestBody = {
            model: CHAT_MODEL_NAME,
            messages: openaiMessages,
            stream: true,
            max_tokens: (() => {
                const wanted = Number.isFinite(CHAT_MAX_TOKENS) && CHAT_MAX_TOKENS > 0 ? CHAT_MAX_TOKENS : 2048;
                // vLLM rejects max_tokens > max_model_len. We can't always know upstream's limit
                // (different deployments), but when it's provided, clamp defensively.
                const upstream = Number.isFinite(UPSTREAM_MAX_MODEL_LEN) && UPSTREAM_MAX_MODEL_LEN > 0 ? UPSTREAM_MAX_MODEL_LEN : 0;
                if (upstream > 0)
                    return Math.min(wanted, upstream);
                // Otherwise, keep a conservative upper bound to avoid common vLLM defaults (8k).
                return Math.min(wanted, 8192);
            })(),
        };
        if (openaiTools?.length) {
            requestBody.tools = openaiTools;
            requestBody.tool_choice = 'auto';
        }
        // 兼容某些网关的 thinking 扩展字段（大多数会忽略）
        if (ENABLE_EXTENDED_THINKING) {
            requestBody.thinking = { type: 'enabled', budget_tokens: 3000 };
        }
        // 请求体日志已移除
        // 调用本地 AI 网关（OpenAI-compatible）
        const headers = {
            'Content-Type': 'application/json',
        };
        // 本地 AI 网关通常不需要 API Key；只有在本地网关确实配置鉴权时才带上 Authorization。
        if (apiKey) {
            headers.Authorization = `Bearer ${apiKey}`;
        }
        const response = await fetch(`${CHAT_API_BASE_URL}/chat/completions`, {
            method: 'POST',
            headers,
            body: JSON.stringify(requestBody),
        });
        if (!response.ok) {
            const errorText = await response.text();
            res.status(response.status).json({ error: errorText || `API 错误: ${response.status} ${response.statusText}` });
            return;
        }
        // 设置 SSE 响应头
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders();
        // 立即发送一个注释帧，避免某些代理/隧道缓冲首包
        res.write(': ok\n\n');
        // 转发流式响应
        const reader = response.body?.getReader();
        if (!reader) {
            res.status(500).json({ error: '无法获取响应流' });
            return;
        }
        const decoder = new TextDecoder();
        let buffer = '';
        let sawDataLine = false;
        let rawUpstream = '';
        let assistantText = '';
        const thinkingContentStripper = createThinkingContentStripper();
        let clientClosed = false;
        req.on('close', () => {
            clientClosed = true;
            try {
                reader.cancel();
            }
            catch {
                // ignore
            }
        });
        while (true) {
            const { done, value } = await reader.read();
            if (done)
                break;
            const chunkText = decoder.decode(value, { stream: true });
            rawUpstream += chunkText;
            buffer += chunkText;
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() || '';
            for (const line of lines) {
                if (clientClosed)
                    break;
                // Keep full SSE framing.
                // Rust iroh SSE parser emits an event only after blank-line delimiters.
                if (line === '') {
                    res.write('\n'); // blank line delimiter -> end of one SSE event
                    continue;
                }
                const cleanLine = line.endsWith('\r') ? line.slice(0, -1) : line;
                if (cleanLine.startsWith('event:') ||
                    cleanLine.startsWith('data:') ||
                    cleanLine.startsWith('id:') ||
                    cleanLine.startsWith('retry:') ||
                    cleanLine.startsWith(':')) {
                    if (cleanLine.startsWith('data:')) {
                        sawDataLine = true;
                        const payload = cleanLine.slice(5).trim();
                        if (payload && payload !== '[DONE]') {
                            try {
                                const obj = JSON.parse(payload);
                                const choice = Array.isArray(obj?.choices) ? obj.choices[0] : null;
                                const deltaContent = choice?.delta?.content;
                                const messageContent = choice?.message?.content;
                                if (typeof deltaContent === 'string') {
                                    const cleanDelta = thinkingContentStripper.push(deltaContent);
                                    choice.delta.content = cleanDelta;
                                    assistantText += cleanDelta;
                                }
                                else if (typeof messageContent === 'string') {
                                    const cleanMessage = stripThinkingContent(messageContent);
                                    choice.message.content = cleanMessage;
                                    assistantText += cleanMessage;
                                }
                                res.write('data: ' + JSON.stringify(obj) + '\n');
                                continue;
                            }
                            catch {
                                // ignore non-JSON SSE payloads
                            }
                        }
                        else if (payload === '[DONE]') {
                            const tailText = thinkingContentStripper.flush();
                            if (tailText) {
                                assistantText += tailText;
                                res.write('data: ' + JSON.stringify({
                                    choices: [{ index: 0, delta: { content: tailText }, finish_reason: null }],
                                }) + '\n');
                            }
                        }
                    }
                    res.write(cleanLine + '\n');
                }
            }
        }
        // If upstream didn't emit any SSE `data:` frames (or stream ended early), try to synthesize
        // OpenAI-compatible chunks from a non-stream JSON body. This prevents clients from getting
        // stuck after only receiving `: ok`.
        if (!clientClosed && !sawDataLine) {
            const tail = (buffer + rawUpstream).trim();
            // Prefer tail buffer if it looks like JSON; otherwise scan rawUpstream for a JSON object.
            const candidate = tail.startsWith('{') && tail.endsWith('}')
                ? tail
                : (() => {
                    const s = rawUpstream;
                    const i = s.lastIndexOf('{');
                    const j = s.lastIndexOf('}');
                    if (i >= 0 && j > i)
                        return s.slice(i, j + 1);
                    return '';
                })();
            try {
                if (candidate) {
                    const obj = JSON.parse(candidate);
                    if (obj && typeof obj === 'object') {
                        // Non-stream chat completion (accept duck-typed bodies; some upstreams omit `object`).
                        const c0 = Array.isArray(obj.choices) ? obj.choices[0] : null;
                        const msg = c0 && typeof c0 === 'object' && c0.message != null ? c0.message : null;
                        if (msg && typeof msg === 'object') {
                            const content = stripThinkingContent(openaiMessageContentToText(msg.content));
                            const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
                            const finishReason = String(c0.finish_reason || (toolCalls.length ? 'tool_calls' : 'stop'));
                            res.write('data: ' + JSON.stringify({
                                id: obj.id,
                                object: 'chat.completion.chunk',
                                created: obj.created,
                                model: obj.model,
                                choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
                            }) + '\n');
                            if (content) {
                                assistantText += content;
                                res.write('data: ' + JSON.stringify({
                                    id: obj.id,
                                    object: 'chat.completion.chunk',
                                    created: obj.created,
                                    model: obj.model,
                                    choices: [{ index: 0, delta: { content }, finish_reason: null }],
                                }) + '\n');
                            }
                            if (toolCalls.length) {
                                res.write('data: ' + JSON.stringify({
                                    id: obj.id,
                                    object: 'chat.completion.chunk',
                                    created: obj.created,
                                    model: obj.model,
                                    choices: [{ index: 0, delta: { tool_calls: toolCalls }, finish_reason: null }],
                                }) + '\n');
                            }
                            res.write('data: ' + JSON.stringify({
                                id: obj.id,
                                object: 'chat.completion.chunk',
                                created: obj.created,
                                model: obj.model,
                                choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
                            }) + '\n');
                            res.write('data: [DONE]\n\n');
                        }
                    }
                }
            }
            catch {
                // ignore synthesis failures
            }
        }
        // 转发流式响应完成
        res.end();
        if (sessionId && String(assistantText || '').trim()) {
            maybeSummarizeStreamMemory({
                userId,
                sessionId,
                history: Array.isArray(history) ? history : [],
                promptText: String(promptText || ''),
                assistantText,
            });
        }
    }
    catch (error) {
        if (!res.headersSent) {
            res.status(500).json({ error: error.message || '聊天请求失败' });
        }
    }
});
/**
 * 执行工具调用
 * POST /api/ai/chat/tool
 */
router.post('/tool', async (req, res) => {
    try {
        const { toolName, args } = req.body;
        const userId = req.user.userId;
        const result = await (0, chatService_1.executeToolCall)(toolName, args, userId);
        res.json(result);
    }
    catch (error) {
        res.status(500).json({ error: error.message || '工具执行失败' });
    }
});
/**
 * 手动触发 agent-tools-system 云端更新
 * POST /api/ai/chat/tools/update
 */
router.post('/tools/update', async (_req, res) => {
    try {
        const result = await (0, agentToolsSystemClient_1.triggerAgentToolsManualUpdate)();
        res.json({ ok: true, ...result });
    }
    catch (error) {
        res.status(500).json({ ok: false, error: error.message || '工具更新失败' });
    }
});
exports.default = router;
//# sourceMappingURL=aiChatRoutes.js.map