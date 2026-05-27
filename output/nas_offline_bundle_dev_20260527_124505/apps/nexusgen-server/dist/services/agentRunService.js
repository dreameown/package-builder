"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.agentRunService = void 0;
const uuid_2 = require("uuid");
const db_2 = require("../database/db");
const chatProviderService_1 = require("./chatProviderService");
const toolRegistry_1 = require("./toolRegistry");
const toolPlannerService_1 = require("./toolPlannerService");
const runEventStream_1 = require("./runEventStream");
const sessionStateStore_1 = require("./sessionStateStore");
const aiProviderConfig_1 = require("./aiProviderConfig");
const userMemoryPersonalizationService_1 = require("./userMemoryPersonalizationService");
const pendingRunImages = new Map();
const pendingRunHistory = new Map();
const pendingRunAgentMessages = new Map();
const pendingRunFileReferences = new Map();
const activeRunAbortControllers = new Map();
const RUN_CANCELLED_ERROR_NAME = 'AgentRunCancelledError';
const DEFAULT_RUN_CANCEL_REASON = '用户停止思考';
const MAX_MODEL_CONTEXT_CHARS = 48000;
const MAX_MODEL_CONTEXT_MESSAGE_CHARS = 8000;
const MAX_SANITIZED_JSON_STRING_CHARS = 800;
const OMITTED_BINARY_PLACEHOLDER = '[已省略历史图片二进制数据]';
const DEFAULT_MAX_MODEL_CONTEXT_TOKENS = 20000;
const CHARS_PER_TOKEN_ESTIMATE = 4;
function getMaxModelContextTokens() {
    const configured = Number(process.env.AI_AGENT_RUN_CONTEXT_TOKEN_BUDGET
        || process.env.AI_CHAT_CONTEXT_TOKEN_BUDGET
        || '');
    if (Number.isFinite(configured) && configured > 0) {
        return Math.floor(configured);
    }
    return DEFAULT_MAX_MODEL_CONTEXT_TOKENS;
}
function estimateContextTokens(messages, systemPrompt, tools) {
    const hasSystemMessage = messages.some((message) => message?.role === 'system');
    let totalChars = hasSystemMessage ? 0 : systemPrompt.length;
    for (const message of messages) {
        totalChars += typeof message?.content === 'string'
            ? message.content.length
            : JSON.stringify(message?.content ?? '').length;
    }
    totalChars += JSON.stringify(tools).length;
    return Math.ceil(totalChars / CHARS_PER_TOKEN_ESTIMATE);
}
function createRunCancelledError(reason = DEFAULT_RUN_CANCEL_REASON) {
    const error = new Error(reason);
    error.name = RUN_CANCELLED_ERROR_NAME;
    return error;
}
function isRunCancelledError(error) {
    return error instanceof Error && error.name === RUN_CANCELLED_ERROR_NAME;
}
async function ensureRunNotCancelled(runId) {
    const latestRun = await db_2.agentRunQueries.findById(runId);
    if (latestRun?.status === 'cancelled') {
        throw createRunCancelledError(latestRun.error_message || DEFAULT_RUN_CANCEL_REASON);
    }
}
function compactThinkingParts(parts) {
    return parts
        .map((part) => String(part || '').trim())
        .filter(Boolean)
        .join('\n\n')
        .trim();
}
function qwenThinkingRequestOptions() {
    return {
        enable_thinking: true,
        chat_template_kwargs: {
            enable_thinking: true,
        },
    };
}
function looksLikeLeakedReasoning(text) {
    const normalized = String(text || '').trim();
    if (normalized.length < 80) {
        return false;
    }
    const hasReasoningMarker = /(等等|我应该|我需要|我可能|我可以|让我(?:再)?(?:看|审视|检查|想)|再行细看|现在用户|用户之前|用户再次|是否可以|如果无法|也许|通常|这取决于)/.test(normalized);
    const hasToolOrPlanMarker = /(工具|参数|parentId|filename|searchLocalFiles|searchLocalFolders|readLocalFile|readLocalFileChunk|summarizeLocalFileChunk|reduceLocalFileSummaries|writeLocalFile|renameLocalFile|deleteLocalFile|createLocalFolder|createDirectory|mkdir)/.test(normalized);
    const hasFirstPersonPlanning = /(我(?:应该|需要|可能|可以|无法|只能)|先尝试|再确认|检查一下|审视一下)/.test(normalized);
    return hasReasoningMarker && hasToolOrPlanMarker && hasFirstPersonPlanning;
}
function findLastThinkingCloseTag(text) {
    const closeTagPattern = /<\s*\/\s*(?:thinking|think)\s*>/gi;
    let match;
    let lastMatch = null;
    while ((match = closeTagPattern.exec(text)) !== null) {
        lastMatch = { index: match.index, length: match[0].length };
    }
    return lastMatch;
}
function splitAssistantText(text) {
    let cleaned = String(text || '');
    if (!cleaned) {
        return { visibleText: '', thinkingText: '' };
    }
    const thinkingParts = [];
    cleaned = cleaned.replace(/<\s*(?:thinking|think)\b[^>]*>([\s\S]*?)<\s*\/\s*(?:thinking|think)\s*>/gi, (_match, thinking) => {
        thinkingParts.push(String(thinking || ''));
        return '';
    });
    const lastThinkingCloseTag = findLastThinkingCloseTag(cleaned);
    if (lastThinkingCloseTag) {
        thinkingParts.push(cleaned.slice(0, lastThinkingCloseTag.index));
        cleaned = cleaned.slice(lastThinkingCloseTag.index + lastThinkingCloseTag.length);
    }
    const openThinkMatch = cleaned.match(/^\s*<\s*(?:thinking|think)\b[^>]*>/i);
    if (openThinkMatch) {
        thinkingParts.push(cleaned.slice(openThinkMatch[0].length));
        cleaned = '';
    }
    cleaned = cleaned.replace(/^\s*(?:[-*•·]\s*)?(?:工具|tool)\s*[：:].*?(?:最终回复生成|final response generated)[。.\s:：-]*/i, (match) => {
        thinkingParts.push(match);
        return '';
    });
    const visibleLines = [];
    for (const line of cleaned.split('\n')) {
        const normalized = line.trim();
        if (/^(?:[-*•·]\s*)?(?:工具|tool)\s*[：:].*(?:不需要调用工具|无需调用工具|最终回复生成|final response)/i.test(normalized)) {
            thinkingParts.push(line);
            continue;
        }
        visibleLines.push(line);
    }
    cleaned = visibleLines.join('\n').trim();
    if (looksLikeLeakedReasoning(cleaned)) {
        thinkingParts.push(cleaned);
        cleaned = '';
    }
    return {
        visibleText: cleaned.trim(),
        thinkingText: compactThinkingParts(thinkingParts),
    };
}
function escapeBareControlCharsInJsonStrings(raw) {
    let result = '';
    let inString = false;
    let escaped = false;
    for (const ch of raw) {
        if (inString) {
            if (escaped) {
                result += ch;
                escaped = false;
                continue;
            }
            if (ch === '\\') {
                result += ch;
                escaped = true;
                continue;
            }
            if (ch === '"') {
                result += ch;
                inString = false;
                continue;
            }
            if (ch === '\n') {
                result += '\\n';
                continue;
            }
            if (ch === '\r') {
                result += '\\r';
                continue;
            }
            if (ch === '\t') {
                result += '\\t';
                continue;
            }
            result += ch;
            continue;
        }
        if (ch === '"') {
            inString = true;
        }
        result += ch;
    }
    return result;
}
function parseJsonObjectSafely(raw) {
    const source = String(raw || '').trim();
    if (!source) {
        return {};
    }
    const parseObject = (candidate) => {
        const parsed = JSON.parse(candidate);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? parsed
            : null;
    };
    try {
        return parseObject(source);
    }
    catch {
        try {
            return parseObject(escapeBareControlCharsInJsonStrings(source));
        }
        catch {
            return null;
        }
    }
}
function parseToolArgsValue(value) {
    if (!value) {
        return {};
    }
    if (typeof value === 'string') {
        return parseJsonObjectSafely(value);
    }
    return typeof value === 'object' && !Array.isArray(value)
        ? value
        : null;
}
function parseTextualToolCallObject(value, index) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return null;
    }
    const functionValue = value.function && typeof value.function === 'object'
        ? value.function
        : null;
    const name = String(functionValue?.name
        || value.name
        || value.toolName
        || value.tool_name
        || value.tool
        || '').trim();
    if (!name || !(0, toolRegistry_1.getToolDefinition)(name)) {
        return null;
    }
    const args = parseToolArgsValue(functionValue?.arguments
        ?? value.arguments
        ?? value.args
        ?? value.input
        ?? value.parameters
        ?? value.params);
    if (!args) {
        return null;
    }
    return {
        id: String(value.id || `textual_tool_${index}`),
        name,
        args,
    };
}
function readBalancedJsonObjectAt(text, start) {
    if (text[start] !== '{') {
        return null;
    }
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
        const ch = text[i];
        if (inString) {
            if (escaped) {
                escaped = false;
            }
            else if (ch === '\\') {
                escaped = true;
            }
            else if (ch === '"') {
                inString = false;
            }
            continue;
        }
        if (ch === '"') {
            inString = true;
            continue;
        }
        if (ch === '{') {
            depth += 1;
            continue;
        }
        if (ch === '}') {
            depth -= 1;
            if (depth === 0) {
                return {
                    raw: text.slice(start, i + 1),
                    end: i + 1,
                };
            }
        }
    }
    return null;
}
function stripTextualToolCallRanges(text, ranges) {
    if (ranges.length === 0) {
        return text;
    }
    let cleaned = text;
    for (const range of [...ranges].sort((a, b) => b.start - a.start)) {
        cleaned = `${cleaned.slice(0, range.start)}${cleaned.slice(range.end)}`;
    }
    return cleaned
        .replace(/(?:^|\n)\s*```(?:json)?\s*$/gim, '')
        .replace(/(?:^|\n)\s*json\s*$/gim, '')
        .replace(/[ \t]+\n/g, '\n')
        .trim();
}
function extractTextualToolCalls(text) {
    const source = String(text || '');
    const toolCalls = [];
    const ranges = [];
    let index = 0;
    for (let i = 0; i < source.length; i += 1) {
        if (source[i] !== '{') {
            continue;
        }
        const balanced = readBalancedJsonObjectAt(source, i);
        if (!balanced) {
            continue;
        }
        try {
            const parsed = JSON.parse(balanced.raw);
            const toolCall = parseTextualToolCallObject(parsed, toolCalls.length);
            if (toolCall) {
                toolCalls.push(toolCall);
                ranges.push({ start: i, end: balanced.end });
                index = balanced.end - 1;
            }
        }
        catch {
            // Not a standalone JSON object; keep scanning later braces.
        }
        if (index > i) {
            i = index;
        }
    }
    return {
        text: stripTextualToolCallRanges(source, ranges),
        toolCalls,
    };
}
function nowIso() {
    return new Date().toISOString();
}
function createRunEvent(event) {
    return {
        ...event,
        timestamp: event.timestamp ?? nowIso(),
    };
}
function buildSystemPrompt() {
    return `你是 NexusAI，NexusGen AI NAS的智能助手。当前本地时间：${nowIso()}（Asia/Shanghai, UTC+8）。

【语言要求】
所有回复必须使用中文。

【Markdown 输出格式】
如果使用 Markdown，标题、列表、引用和代码块必须各自独立成行；标题前后保留空行。
不要把 "### 标题"、"* 列表项" 或 "1. 列表项" 拼在同一个普通段落里。

【工具约束】
不要主动提及当前未注入的其他工具。
当用户明确要求查找、读取、查看或总结本地文件、文档、报告内容时，必须先用 searchLocalFiles 定位文件，再用 readLocalFile 读取匹配文件。
readLocalFile 只会返回紧凑预览、摘要和 contentHandle。用户要求总结大文档或多个文档时，不要连续读取全文分块，应优先用 reduceLocalFileSummaries 基于 contentHandle 合并分块摘要；只有用户要求查看具体原文片段、引用上下文或定位细节时，才用 readLocalFileChunk。
当用户要求搜索相册、图片和视频、最近媒体，或要求按人物/截图/风景/视频等线索归类媒体结果时，优先调用 searchLocalMedia；先把用户意图理解成 query、mediaTypes、limit、sortBy、categories，再调用工具。
只有用户明确询问文件夹/目录/资料夹列表、目录结构或文件夹本身时，才调用 searchLocalFolders；不要用 searchLocalFolders 搜索报告、文档或文件内容。
当用户明确要求创建文件夹/目录时，必须调用 createLocalFolder；要求移动、挪到、放进或归档本地文件时，必须调用 moveLocalFile。
当用户明确要求写日记、创建日记、记录日志或保存灵感时，必须调用 createDiaryEntry。
用户要求“今天的日记”“随意发挥”或未提供具体素材时，仍视为信息足够：请直接创作正文并调用 createDiaryEntry，不要追问。
如果同一轮已经调用工具，不要再要求用户确认是否调用该工具。
如果工具已经足以完成用户请求，先调用工具，不要先反问用户。
readLocalFile 调用成功后必须基于工具返回内容回答，不要再询问是否读取。
用户要求创建、写入、记录或保存时，除非缺少必填信息，否则必须调用对应工具，不要只返回草稿或建议。
如果上一轮已经围绕某个工具域追问缺失信息或确认，用户本轮补充内容、确认或用“这个/第一个/刚才”指代时，应在已注入工具内完成对应调用。
工具失败、没有结果或等待确认时，必须如实说明当前状态，不要声称已经完成。`;
}
function isToolClarificationText(text) {
    const normalized = String(text || '').trim();
    if (!normalized)
        return false;
    return /(请告诉|请提供|需要你|你想|要.*什么|具体|名称|名字|文件名|文件夹名|目录名|路径|内容|正文|哪一个|哪个|确认|是否|要不要|吗|？|\?)/i.test(normalized);
}
function looksLikeToolPlanText(text) {
    const normalized = String(text || '').trim();
    if (!normalized)
        return false;
    return /(我(?:应该|需要|会|先|再|可以)|需要先|先(?:搜索|查找|读取|调用|确认)|调用\s*(?:searchLocalFiles|searchLocalFolders|readLocalFile|readLocalFileChunk|summarizeLocalFileChunk|reduceLocalFileSummaries|writeLocalFile|renameLocalFile|deleteLocalFile|createLocalFolder|moveLocalFile)|工具(?:调用|计划)|Action\s*:|Plan\s*:)/i.test(normalized);
}
function isHardToolIntent(prompt) {
    const normalized = String(prompt || '');
    return /(搜索|查找|找一下|找一找|找到|搜一下|查看|读取|读|总结|列出|有哪些|内容|分别是什么|新建|创建|删除|修改|更新|编辑|改名|重命名|移动|移到|移至|移入|挪到|放到|放进|归档|保存|写入|记录|生成).*(文件|文档|报告|文件夹|目录|资料夹|待办|日记|备忘|memo|memos|图片|照片|PPT|Word|Excel|表格)/i.test(normalized)
        || /(文件|文档|报告|文件夹|目录|资料夹|txt|md|markdown|pdf|docx?|xlsx?|pptx?).*(内容|是什么|有哪些|提到|包含|总结|读取|查看|搜索|查找|找一下|找一找)/i.test(normalized)
        || /(新建|创建|删除|改名|重命名|移动|移到|移至|移入|挪到|放到|放进|归档).*(文件|文件夹|目录|资料夹)/i.test(normalized);
}
function allowsTextFallbackWithoutTool(prompt) {
    const normalized = String(prompt || '');
    return /(创建|新增|新建).*(待办|任务|提醒)/i.test(normalized)
        || /(写|创建|记录|保存).*(日记|日志|灵感)/i.test(normalized);
}
function shouldForceToolCallRetry(params) {
    if (params.toolNames.length === 0 || params.executedTools.length > 0) {
        return false;
    }
    const visibleText = String(params.parsedTurn.text || '').trim();
    const shouldRetryDiaryClarification = isDiaryCreationIntent(params.prompt)
        && visibleText
        && isToolClarificationText(visibleText);
    if (visibleText && isToolClarificationText(visibleText) && !shouldRetryDiaryClarification) {
        return false;
    }
    const thinkingText = String(params.parsedTurn.thinkingText || '').trim();
    const requiresTool = isHardToolIntent(params.prompt)
        || isDiaryCreationIntent(params.prompt)
        || looksLikeToolPlanText(visibleText)
        || looksLikeToolPlanText(thinkingText);
    if (!requiresTool) {
        return false;
    }
    if (!allowsTextFallbackWithoutTool(params.prompt)) {
        return true;
    }
    if (shouldRetryDiaryClarification) {
        return true;
    }
    return !visibleText || looksLikeToolPlanText(visibleText) || Boolean(thinkingText);
}
function buildToolCallRetryInstruction(toolNames) {
    return [
        '上一轮没有返回结构化工具调用，因此不能完成当前请求。',
        `本轮可用工具：${toolNames.join(', ') || '无'}`,
        '如果信息足够，请不要输出自然语言计划，必须返回 OpenAI tool_calls；如果网关不支持 tool_calls，只输出一个严格 JSON 对象：{"name":"工具名","arguments":{}}。',
        '如果确实缺少必填参数，只能用一句中文询问缺少的信息。',
    ].join('\n');
}
function isPendingTodoDraftConfirmation(prompt) {
    const normalized = String(prompt || '').trim();
    return /^(不用(了)?(?:[，,]\s*就这样)?|就这样|可以|好|好的|确认(?:创建)?|行|没问题|ok|okay)$/.test(normalized);
}
function parsePendingTodoDraft(text) {
    const normalized = String(text || '').replace(/\*\*/g, '');
    const taskMatch = normalized.match(/任务[：:]\s*([^\n]+)/);
    if (!taskMatch) {
        return null;
    }
    const priorityMatch = normalized.match(/优先级[：:]\s*([a-zA-Z]+)/);
    const explicitDateMatch = normalized.match(/(\d{4}-\d{2}-\d{2}).*?(\d{1,2}:\d{2})/);
    const dateOnlyMatch = normalized.match(/(\d{4}-\d{2}-\d{2})/);
    let dueDate = null;
    if (explicitDateMatch) {
        const [, datePart, timePart] = explicitDateMatch;
        dueDate = `${datePart}T${timePart.padStart(5, '0')}:00.000Z`;
    }
    else if (dateOnlyMatch) {
        dueDate = `${dateOnlyMatch[1]}T00:00:00.000Z`;
    }
    return {
        text: taskMatch[1].trim(),
        priority: priorityMatch?.[1]?.trim() || 'normal',
        dueDate,
    };
}
function parseCreatedTodoFromFinalText(text) {
    const normalized = String(text || '').replace(/\*\*/g, '').trim();
    if (!/已创建/.test(normalized) || !/📋/.test(normalized)) {
        return null;
    }
    const todoMatch = normalized.match(/📋\s*([^\n（(]+)/);
    if (!todoMatch) {
        return null;
    }
    const dateMatch = normalized.match(/（\s*(\d{1,2})月(\d{1,2})日(?:\s+(\d{1,2}:\d{2}))?\s*）/);
    let dueDate = null;
    if (dateMatch) {
        const year = new Date().getUTCFullYear();
        const month = dateMatch[1].padStart(2, '0');
        const day = dateMatch[2].padStart(2, '0');
        const timePart = dateMatch[3] || '00:00';
        dueDate = `${year}-${month}-${day}T${timePart}:00.000Z`;
    }
    return {
        text: todoMatch[1].trim(),
        priority: 'normal',
        dueDate,
    };
}
function isDiaryCreationIntent(prompt) {
    const normalized = String(prompt || '');
    if (!normalized.trim())
        return false;
    if (/(草稿|只(?:要)?(?:写|输出|生成|给我)|不要保存|不用保存|先看看)/.test(normalized)) {
        return false;
    }
    return /(创建|新建|新增|写|记录|保存).*(日记|日志|灵感)/.test(normalized)
        || /(日记|日志|灵感).*(创建|新建|新增|写|记录|保存)/.test(normalized)
        || /写一篇.*(日记|日志|灵感)/.test(normalized)
        || /(日记|日志|灵感).*写一篇/.test(normalized);
}
function parseDiaryDraftFromFinalText(text) {
    const raw = String(text || '').trim();
    if (!raw || raw.length < 20) {
        return null;
    }
    if (isToolClarificationText(raw) || looksLikeToolPlanText(raw)) {
        return null;
    }
    if (/^(日记)?(已经|已)(帮你)?(记录|创建|保存)(好|好了)?[。.!！]*$/.test(raw)) {
        return null;
    }
    const titleMatch = raw.match(/【\s*日记标题\s*[：:]\s*([^】\n]+)\s*】/)
        || raw.match(/^#{1,3}\s+(.+)$/m)
        || raw.match(/^日记标题\s*[：:]\s*(.+)$/m)
        || raw.match(/^标题\s*[：:]\s*(.+)$/m);
    const title = (titleMatch?.[1] || '未命名灵感')
        .replace(/^["“”']|["“”']$/g, '')
        .trim()
        .slice(0, 80) || '未命名灵感';
    const content = raw
        .replace(/【\s*日记标题\s*[：:]\s*[^】\n]+\s*】/g, '')
        .replace(/^日记标题\s*[：:].*$/m, '')
        .replace(/^标题\s*[：:].*$/m, '')
        .replace(/^标签\s*[：:].*$/m, '')
        .trim();
    if (content.length < 20) {
        return null;
    }
    const tagsMatch = raw.match(/标签\s*[：:]\s*([^\n]+)/);
    const tags = tagsMatch?.[1]
        ?.split(/[，,、\s]+/)
        .map((tag) => tag.replace(/^#/, '').trim())
        .filter(Boolean)
        .slice(0, 8) ?? [];
    return { title, content, tags };
}
function getReadLocalFileCacheKey(result) {
    return String(result?.file?.id || result?.file?.path || result?.contentHandle || '').trim();
}
function getReadLocalImageCacheKey(result) {
    const value = String(result?.image?.id || result?.image?.path || '').trim();
    return value ? `image:${value}` : '';
}
function getReadLocalFileChunkCacheKey(result) {
    const value = String(result?.contentHandle || result?.file?.id || result?.file?.path || '').trim();
    const index = result?.chunk?.index;
    return value && Number.isInteger(index) ? `chunk:${value}:${index}` : '';
}
function getReadLocalFileDisplayMeta(result) {
    return {
        cacheKey: getReadLocalFileCacheKey(result),
        filename: result?.file?.name || result?.file?.originalName || '文件',
        mimeType: result?.file?.mimeType || '未知类型',
    };
}
function buildRepeatedReadLocalFileText(result) {
    const { filename, mimeType } = getReadLocalFileDisplayMeta(result);
    return `已再次读取 ${filename}（${mimeType}）。本轮已读取过该文件，重复内容预览已省略。`;
}
function buildRepeatedReadLocalImageText(result) {
    const name = result?.image?.name || result?.image?.originalName || result?.image?.filename || '图片';
    return `已再次读取图片 ${name}。本轮已读取过该图片，重复元数据已省略。`;
}
function buildRepeatedReadLocalFileChunkText(result) {
    const filename = result?.file?.name || result?.file?.originalName || '文件';
    const index = Number(result?.chunk?.index || 0) + 1;
    return `已再次读取 ${filename} 的第 ${index} 块。本轮已读取过该分块，重复原文已省略。`;
}
function formatCompactFileReadResult(result, toolName, previewCache) {
    if (toolName === 'readLocalFile') {
        const { cacheKey, filename, mimeType } = getReadLocalFileDisplayMeta(result);
        if (cacheKey && previewCache.has(cacheKey)) {
            return previewCache.get(cacheKey);
        }
        const preview = typeof result?.preview === 'string' ? result.preview : (typeof result?.content === 'string' ? result.content : '');
        const truncated = result?.truncated === true;
        const contentStats = result?.contentStats;
        const totalChars = contentStats?.chars ?? preview.length;
        const previewChars = contentStats?.previewChars ?? preview.length;
        const displayPreview = preview || '(无文本内容)';
        const truncationNote = truncated
            ? `\n[文件共 ${totalChars.toLocaleString()} 字符，以上为前 ${previewChars.toLocaleString()} 字符预览]`
            : '';
        const compactText = `已读取 ${filename}（${mimeType}）\n${displayPreview}${truncationNote}`;
        if (cacheKey) {
            previewCache.set(cacheKey, compactText);
        }
        return compactText;
    }
    if (toolName === 'readLocalFileChunk') {
        const file = result?.file || {};
        const chunk = result?.chunk || {};
        const filename = file.name || file.originalName || '文件';
        const index = Number.isInteger(chunk.index) ? chunk.index + 1 : 1;
        const count = Number.isInteger(chunk.count) ? chunk.count : '?';
        const range = Number.isFinite(chunk.startChar) && Number.isFinite(chunk.endChar)
            ? `（字符 ${chunk.startChar}-${chunk.endChar}）`
            : '';
        const text = typeof chunk.text === 'string' && chunk.text
            ? `\n${chunk.text}`
            : '\n[该分块原文已省略]';
        return `已读取 ${filename} 第 ${index}/${count} 块${range}${text}`;
    }
    if (toolName === 'summarizeLocalFileChunk') {
        const file = result?.file || {};
        const chunk = result?.chunk || {};
        const filename = file.name || file.originalName || '文件';
        const index = Number.isInteger(chunk.index) ? chunk.index + 1 : 1;
        const count = Number.isInteger(chunk.count) ? chunk.count : '?';
        const keyPoints = Array.isArray(result?.keyPoints) && result.keyPoints.length > 0
            ? `\n要点：${result.keyPoints.join('；')}`
            : '';
        const handle = result?.chunkSummaryHandle ? `\n摘要句柄：${result.chunkSummaryHandle}` : '';
        return `已生成 ${filename} 第 ${index}/${count} 块摘要：\n${result?.summary || '(无摘要)'}${keyPoints}${handle}`;
    }
    if (toolName === 'reduceLocalFileSummaries') {
        const file = result?.file || {};
        const filename = file.name || file.originalName || '文件';
        const coverage = result?.coverage || {};
        const processed = coverage.processedChunks ?? (Array.isArray(result?.chunkSummaries) ? result.chunkSummaries.length : '?');
        const total = coverage.totalChunks ?? '?';
        return `已合并 ${filename} 的分块摘要（${processed}/${total} 块）：\n${result?.summary || '(无摘要)'}`;
    }
    if (toolName === 'readLocalImage') {
        const image = result?.image;
        if (image) {
            const name = image.name || image.originalName || image.filename || '图片';
            const caption = image.caption || result?.caption ? `\n说明：${image.caption || result.caption}` : '';
            const labels = Array.isArray(image.labels) && image.labels.length > 0
                ? `\n标签：${image.labels.join(', ')}`
                : Array.isArray(image.tags) && image.tags.length > 0
                    ? `\n标签：${image.tags.join(', ')}`
                    : Array.isArray(result?.labels) && result.labels.length > 0
                        ? `\n标签：${result.labels.join(', ')}`
                        : '';
            return `已读取图片元数据：${name}${caption}${labels}`;
        }
        return result?.message || '已读取图片';
    }
    return formatToolResultText(result);
}
function formatCompactToolResultWithReadDedupe(result, toolName, previewCache, seenReadFiles) {
    if (toolName === 'readLocalFile') {
        const cacheKey = getReadLocalFileCacheKey(result);
        if (result?._readDeduped === true) {
            return buildRepeatedReadLocalFileText(result);
        }
        if (cacheKey && seenReadFiles.has(cacheKey)) {
            return buildRepeatedReadLocalFileText(result);
        }
        if (cacheKey) {
            seenReadFiles.add(cacheKey);
        }
    }
    if (toolName === 'readLocalImage') {
        const cacheKey = getReadLocalImageCacheKey(result);
        if (result?._readDeduped === true) {
            return buildRepeatedReadLocalImageText(result);
        }
        if (cacheKey && seenReadFiles.has(cacheKey)) {
            return buildRepeatedReadLocalImageText(result);
        }
        if (cacheKey) {
            seenReadFiles.add(cacheKey);
        }
    }
    if (toolName === 'readLocalFileChunk') {
        const cacheKey = getReadLocalFileChunkCacheKey(result);
        if (result?._readDeduped === true) {
            return buildRepeatedReadLocalFileChunkText(result);
        }
        if (cacheKey && seenReadFiles.has(cacheKey)) {
            return buildRepeatedReadLocalFileChunkText(result);
        }
        if (cacheKey) {
            seenReadFiles.add(cacheKey);
        }
    }
    return formatCompactFileReadResult(result, toolName, previewCache);
}
function buildCompactReadLocalFileEventResult(result) {
    const preview = typeof result?.preview === 'string' ? result.preview : (typeof result?.content === 'string' ? result.content : '');
    const truncated = result?.truncated === true;
    const contentStats = result?.contentStats || {};
    const totalChars = contentStats.chars ?? preview.length;
    const file = result?.file && typeof result.file === 'object'
        ? {
            id: result.file.id,
            path: result.file.path,
            name: result.file.name || result.file.originalName,
            mimeType: result.file.mimeType,
        }
        : undefined;
    return {
        success: result?.success !== false,
        message: result?.message,
        file,
        preview,
        summary: result?.summary,
        contentHandle: result?.contentHandle,
        truncated,
        contentStats: {
            chars: totalChars,
            estimatedTokens: contentStats.estimatedTokens ?? 0,
            previewChars: contentStats.previewChars ?? preview.length,
        },
    };
}
function buildCompactReadLocalFileChunkEventResult(result) {
    const chunk = result?.chunk || {};
    const text = typeof chunk.text === 'string' ? chunk.text : '';
    return {
        success: result?.success !== false,
        message: result?.message,
        file: result?.file,
        contentHandle: result?.contentHandle,
        chunk: {
            index: chunk.index,
            count: chunk.count,
            startChar: chunk.startChar,
            endChar: chunk.endChar,
            chars: chunk.chars,
            estimatedTokens: chunk.estimatedTokens,
            nextChunkIndex: chunk.nextChunkIndex,
            previousChunkIndex: chunk.previousChunkIndex,
            preview: text.slice(0, 2000),
            truncated: text.length > 2000,
        },
    };
}
function formatToolResultText(result) {
    if (!result) {
        return '工具执行完成';
    }
    if (result.success === false) {
        return result.message || '工具执行失败';
    }
    if (typeof result.content === 'string') {
        return [result.message, result.content].filter(Boolean).join('\n\n');
    }
    if (result.imageData) {
        return result.message || '已读取图片';
    }
    if (Array.isArray(result.items)) {
        return result.items
            .map((item, index) => {
            if (item?.text) {
                return `${index + 1}. ${item.text}`;
            }
            if (item?.title) {
                return `${index + 1}. ${item.title}${item.content ? `：${item.content}` : ''}`;
            }
            return `${index + 1}. ${JSON.stringify(item)}`;
        })
            .join('\n');
    }
    if (Array.isArray(result.files)) {
        const summary = typeof result.message === 'string' && result.message.trim()
            ? result.message.trim()
            : `找到 ${result.files.length} 个结果`;
        const details = result.files
            .slice(0, 10)
            .map((file, index) => {
            const name = file?.originalName || file?.name || file?.filename || file?.path || '未命名';
            const id = file?.id ? ` [ID: ${file.id}]` : '';
            return `${index + 1}. ${name}${id}`;
        })
            .join('\n');
        const moreCount = result.files.length > 10 ? `\n...还有 ${result.files.length - 10} 条` : '';
        return `${summary}\n${details}${moreCount}`;
    }
    if (result.entry && (result.entry.title || result.entry.content)) {
        const entry = result.entry;
        const title = entry.title || '未命名日记';
        const tags = Array.isArray(entry.tags) && entry.tags.length > 0 ? `\n标签：${entry.tags.join(', ')}` : '';
        return `${result.message || '已读取日记'}\n标题：${title}${tags}\n内容：\n${entry.content || ''}`;
    }
    if (typeof result.message === 'string' && result.message) {
        return result.message;
    }
    return JSON.stringify(result);
}
function buildToolSucceededPayload(toolName, result) {
    if (toolName === 'searchLocalFiles' || toolName === 'searchLocalFolders') {
        return {
            toolName,
            result: {
                files: Array.isArray(result?.files) ? result.files : [],
                total: result?.total ?? 0,
                message: result?.message,
            },
        };
    }
    if (toolName === 'readLocalFile' && result?.success !== false) {
        return {
            toolName,
            result: buildCompactReadLocalFileEventResult(result),
        };
    }
    if (toolName === 'readLocalFileChunk' && result?.success !== false) {
        return {
            toolName,
            result: buildCompactReadLocalFileChunkEventResult(result),
        };
    }
    if (toolName === 'summarizeLocalFileChunk' && result?.success !== false) {
        return {
            toolName,
            result: {
                success: true,
                message: result?.message,
                file: result?.file,
                contentHandle: result?.contentHandle,
                chunk: result?.chunk,
                summary: result?.summary,
                keyPoints: result?.keyPoints,
                chunkSummaryHandle: result?.chunkSummaryHandle,
            },
        };
    }
    if (toolName === 'reduceLocalFileSummaries' && result?.success !== false) {
        return {
            toolName,
            result: {
                success: true,
                message: result?.message,
                file: result?.file,
                contentHandle: result?.contentHandle,
                summary: result?.summary,
                coverage: result?.coverage,
                chunkSummaries: Array.isArray(result?.chunkSummaries)
                    ? result.chunkSummaries.slice(0, 20)
                    : [],
                contentStats: result?.contentStats,
            },
        };
    }
    if (toolName === 'readLocalImage' && result?.success !== false) {
        return {
            toolName,
            result: {
                success: true,
                message: result?.message,
                image: result?.image,
                thumbnailUrl: result?.thumbnailUrl,
                previewUrl: result?.previewUrl,
                caption: result?.caption,
                ocrText: result?.ocrText,
                labels: result?.labels,
                takenAt: result?.takenAt,
                contentStats: result?.contentStats,
            },
        };
    }
    return {
        toolName,
        result,
    };
}
function getToolCompletionEventType(result) {
    return result?.success === false ? 'tool_failed' : 'tool_succeeded';
}
function truncateForModelContext(text, maxChars = MAX_MODEL_CONTEXT_MESSAGE_CHARS) {
    if (text.length <= maxChars) {
        return text;
    }
    return `${text.slice(0, maxChars)}\n...[上下文过长，已截断]`;
}
function sanitizeValueForModelContext(value, key) {
    if (typeof value === 'string') {
        const withoutDataUrls = value.replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g, OMITTED_BINARY_PLACEHOLDER);
        if (value.startsWith('data:image/') ||
            (key && ['imageData', 'data', 'base64', 'thumbnailData'].includes(key) && value.length > 256)) {
            return OMITTED_BINARY_PLACEHOLDER;
        }
        return truncateForModelContext(withoutDataUrls, MAX_SANITIZED_JSON_STRING_CHARS);
    }
    if (Array.isArray(value)) {
        return value.slice(0, 20).map((item) => sanitizeValueForModelContext(item));
    }
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([entryKey, entryValue]) => [
            entryKey,
            sanitizeValueForModelContext(entryValue, entryKey),
        ]));
    }
    return value;
}
function stringifyForModelContext(value) {
    if (typeof value === 'string') {
        return truncateForModelContext(sanitizeValueForModelContext(value));
    }
    return truncateForModelContext(JSON.stringify(sanitizeValueForModelContext(value) ?? ''));
}
function agentContentBlockToText(block) {
    if (!block || typeof block !== 'object') {
        return stringifyForModelContext(block);
    }
    switch (block.type) {
        case 'text':
            return typeof block.text === 'string' ? stringifyForModelContext(block.text) : null;
        case 'tool_use':
            return [
                `工具调用：${block.name || 'unknown'}`,
                `参数：${stringifyForModelContext(block.input ?? {})}`,
            ].join('\n');
        case 'tool_result':
            return [
                `工具结果：${block.tool_use_id || 'unknown'}`,
                `内容：${stringifyForModelContext(block.content ?? '')}`,
            ].join('\n');
        case 'image':
            return OMITTED_BINARY_PLACEHOLDER;
        default:
            return stringifyForModelContext(block);
    }
}
function normalizeAgentMessageContent(content) {
    if (typeof content === 'string') {
        return stringifyForModelContext(content);
    }
    if (Array.isArray(content)) {
        return truncateForModelContext(content
            .map((block) => agentContentBlockToText(block))
            .filter((text) => Boolean(text && text.trim()))
            .join('\n\n'));
    }
    return stringifyForModelContext(content);
}
function normalizeAgentMessages(agentMessages) {
    if (!Array.isArray(agentMessages)) {
        return [];
    }
    return agentMessages
        .map((message) => {
        const role = message?.role === 'assistant' ? 'assistant' : message?.role === 'user' ? 'user' : null;
        if (!role) {
            return null;
        }
        const content = normalizeAgentMessageContent(message.content);
        return { role, content };
    })
        .filter((message) => Boolean(message && message.content.trim()));
}
function normalizeRunHistory(history) {
    if (!Array.isArray(history)) {
        return [];
    }
    return history
        .map((message) => {
        const role = message?.role === 'assistant' ? 'assistant' : message?.role === 'user' ? 'user' : null;
        if (!role) {
            return null;
        }
        const content = normalizeAgentMessageContent(String(message.content || '').trim());
        if (!content) {
            return null;
        }
        return { role, content };
    })
        .filter((message) => Boolean(message))
        .slice(-12);
}
function normalizeFileReferences(fileReferences) {
    if (!Array.isArray(fileReferences)) {
        return [];
    }
    return fileReferences
        .map((file) => {
        const id = String(file?.id || file?.path || '').trim();
        const filePath = String(file?.path || file?.id || '').trim();
        const name = String(file?.name || file?.originalName || filePath.split('/').pop() || id).trim();
        const originalName = String(file?.originalName || name).trim();
        const mimeType = String(file?.mimeType || (file?.isDirectory ? 'inode/directory' : 'application/octet-stream'));
        const size = Number.isFinite(Number(file?.size)) ? Number(file.size) : 0;
        if (!id && !filePath) {
            return null;
        }
        return {
            id: id || filePath,
            path: filePath || id,
            name,
            originalName,
            mimeType,
            size,
            isDirectory: file?.isDirectory === true,
        };
    })
        .filter((file) => Boolean(file))
        .slice(0, 20);
}
function buildFileReferencesContextMessage(fileReferences) {
    if (fileReferences.length === 0) {
        return null;
    }
    const lines = ['【本轮用户选中的文件引用】'];
    fileReferences.forEach((file, index) => {
        lines.push(`${index + 1}. fileId: ${file.id}`);
        lines.push(`   path: ${file.path}`);
        lines.push(`   name: ${file.name}`);
        lines.push(`   originalName: ${file.originalName}`);
        lines.push(`   mimeType: ${file.mimeType}`);
        lines.push(`   size: ${file.size}`);
        lines.push(`   isDirectory: ${file.isDirectory}`);
    });
    return {
        role: 'user',
        content: lines.join('\n'),
    };
}
function estimateContextChars(message) {
    if (typeof message?.content === 'string') {
        return message.content.length;
    }
    return JSON.stringify(message?.content ?? '').length;
}
function compactMessagesForModel(messages) {
    let remainingBudget = MAX_MODEL_CONTEXT_CHARS;
    const kept = [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
        const message = messages[i];
        const role = message?.role === 'assistant' ? 'assistant' : 'user';
        const content = typeof message?.content === 'string'
            ? message.content
            : stringifyForModelContext(message?.content ?? '');
        const truncatedContent = truncateForModelContext(content);
        const cost = estimateContextChars({ content: truncatedContent });
        if (cost > remainingBudget && kept.length > 0) {
            continue;
        }
        kept.unshift({
            role,
            content: cost > remainingBudget
                ? truncateForModelContext(truncatedContent, Math.max(remainingBudget, 400))
                : truncatedContent,
        });
        remainingBudget -= Math.min(cost, remainingBudget);
    }
    return kept;
}
async function appendSessionMessages(sessionId, userId, messages) {
    if (!sessionId || messages.length === 0) {
        return;
    }
    try {
        await sessionStateStore_1.sessionStateStore.appendMessages(sessionId, userId, messages);
    }
    catch (error) {
        if (typeof error?.message === 'string' && error.message.includes('聊天会话不存在')) {
            return;
        }
        throw error;
    }
}
async function runChildDraft(parentRunId, userId, runKind, prompt) {
    const childRunId = (0, uuid_2.v4)();
    await db_2.agentRunQueries.insert({
        id: childRunId,
        sessionId: null,
        parentRunId,
        parentStepId: null,
        runKind,
        userId,
        status: 'running',
        goal: prompt,
        provider: 'local-openai',
        model: (0, chatProviderService_1.resolveChatProvider)(false).model,
        maxSteps: 1,
        maxToolCalls: 0,
        currentStepIndex: 0,
        confirmationPayload: null,
        errorMessage: null,
        startedAt: nowIso(),
        finishedAt: null,
    });
    const provider = (0, chatProviderService_1.resolveChatProvider)(false);
    const headers = { 'Content-Type': 'application/json' };
    if (provider.apiKey) {
        headers.Authorization = `Bearer ${provider.apiKey}`;
    }
    try {
        const response = await fetch(`${provider.apiBaseUrl}${provider.messagesPath}`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
                model: provider.model,
                stream: false,
                max_tokens: (0, aiProviderConfig_1.getLocalChatMaxTokens)(),
                ...qwenThinkingRequestOptions(),
                messages: [
                    {
                        role: 'system',
                        content: '你是 NexusAI 的本地子任务助手。只输出 JSON，不要输出解释。',
                    },
                    { role: 'user', content: prompt },
                ],
            }),
        });
        if (!response.ok) {
            throw new Error(`本地子任务模型请求失败: ${response.status}`);
        }
        const payload = await response.json();
        const content = payload?.choices?.[0]?.message?.content ?? payload?.content;
        const text = Array.isArray(content)
            ? content.map((part) => part?.text || '').join('')
            : String(content || '');
        const jsonMatch = text.match(/\{[\s\S]*\}/);
        const parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : null;
        await db_2.agentRunQueries.complete(childRunId, {
            status: 'completed',
            finishedAt: nowIso(),
            errorMessage: null,
        });
        return parsed;
    }
    catch (error) {
        await db_2.agentRunQueries.complete(childRunId, {
            status: 'failed',
            finishedAt: nowIso(),
            errorMessage: error?.message || String(error),
        });
        return null;
    }
}
function shouldHoldStreamTextDelta(text) {
    const normalized = String(text || '').trim();
    if (!normalized) {
        return false;
    }
    return /<\s*(?:thinking|think)\b|<\s*\/\s*(?:thinking|think)\s*>|(?:^|\s)(?:json|tool_code)\s*\{|["']name["']\s*:\s*["'][\w-]+["'][\s\S]*["']arguments["']|^\s*(?:[-*•·]\s*)?(?:工具|tool)\s*[：:]|请确认|我将|将要|即将|要我.*吗[？?]?|是否.*吗[？?]?|需要我.*吗[？?]?/i.test(normalized);
}
function extractSsePayloads(frame) {
    const payloadLines = frame
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.startsWith('data: '))
        .map((line) => line.slice('data: '.length));
    if (payloadLines.length === 0) {
        return [];
    }
    return [payloadLines.join('\n')];
}
function findSseFrameSeparator(buffer) {
    const lfIndex = buffer.indexOf('\n\n');
    const crlfIndex = buffer.indexOf('\r\n\r\n');
    if (lfIndex < 0 && crlfIndex < 0)
        return null;
    if (lfIndex < 0)
        return { index: crlfIndex, length: 4 };
    if (crlfIndex < 0)
        return { index: lfIndex, length: 2 };
    return crlfIndex < lfIndex
        ? { index: crlfIndex, length: 4 }
        : { index: lfIndex, length: 2 };
}
async function parseSseResponse(response, options = {}) {
    const contentType = response.headers.get('content-type') || '';
    const shouldReadAsStream = contentType.includes('text/event-stream') && response.body;
    const textParts = [];
    const thinkingParts = [];
    const toolCalls = new Map();
    let stopReason = null;
    let streamedTextPublished = false;
    let streamedThinkingPublished = false;
    let hasHeldTextDelta = false;
    const publishStreamThinking = async (thinkingText) => {
        if (!options.runId || !String(thinkingText || '').trim())
            return;
        await publishModelTurnThinking(options.runId, thinkingText);
        streamedThinkingPublished = true;
    };
    const publishStreamText = async (text) => {
        if (!options.runId || !text)
            return;
        if (shouldHoldStreamTextDelta(text)) {
            hasHeldTextDelta = true;
            return;
        }
        if (hasHeldTextDelta)
            return;
        if (looksLikeLeakedReasoning(text)) {
            await publishStreamThinking(text);
            return;
        }
        await runEventStream_1.runEventStream.publish(createRunEvent({
            type: 'text_delta',
            runId: options.runId,
            payload: { text },
        }));
        streamedTextPublished = true;
    };
    const parseEventPayload = async (payload, publishDeltas) => {
        if (!payload || payload === '[DONE]')
            return;
        const event = JSON.parse(payload);
        if (Array.isArray(event.choices)) {
            const choice = event.choices[0] || {};
            const delta = choice.delta || {};
            if (typeof delta.content === 'string') {
                textParts.push(delta.content);
                if (publishDeltas) {
                    await publishStreamText(delta.content);
                }
            }
            for (const key of ['reasoning_content', 'reasoning', 'thinking', 'thought']) {
                if (typeof delta[key] === 'string') {
                    thinkingParts.push(delta[key]);
                    if (publishDeltas) {
                        await publishStreamThinking(delta[key]);
                    }
                }
            }
            if (Array.isArray(delta.tool_calls)) {
                for (const item of delta.tool_calls) {
                    const index = Number.isInteger(item.index) ? item.index : toolCalls.size;
                    const existing = toolCalls.get(index) || {
                        id: String(item.id || `call_${index}`),
                        name: '',
                        argsJson: '',
                    };
                    if (typeof item.id === 'string' && item.id)
                        existing.id = item.id;
                    if (typeof item.function?.name === 'string' && item.function.name) {
                        existing.name = item.function.name;
                    }
                    if (typeof item.function?.arguments === 'string') {
                        existing.argsJson += item.function.arguments;
                    }
                    toolCalls.set(index, existing);
                }
            }
            if (choice.finish_reason) {
                stopReason = String(choice.finish_reason);
            }
            return;
        }
        if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
            toolCalls.set(event.index ?? 0, {
                id: event.content_block.id,
                name: event.content_block.name,
                argsJson: '',
            });
            return;
        }
        if (event.type === 'content_block_delta' && event.delta?.type === 'input_json_delta') {
            const existing = toolCalls.get(event.index ?? 0);
            if (existing) {
                existing.argsJson += event.delta.partial_json || '';
            }
            return;
        }
        if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
            const text = event.delta.text || '';
            textParts.push(text);
            if (publishDeltas) {
                await publishStreamText(text);
            }
            return;
        }
        if (event.type === 'content_block_delta' && event.delta?.type === 'thinking_delta') {
            const thinking = event.delta.thinking || '';
            thinkingParts.push(thinking);
            if (publishDeltas) {
                await publishStreamThinking(thinking);
            }
            return;
        }
        if (event.type === 'message_delta') {
            stopReason = event.delta?.stop_reason || null;
        }
    };
    const buildParsedTurn = () => {
        const textualToolCalls = extractTextualToolCalls(textParts.join(''));
        const splitText = splitAssistantText(textualToolCalls.text);
        return {
            text: splitText.visibleText,
            thinkingText: compactThinkingParts([...thinkingParts, splitText.thinkingText]),
            streamedTextPublished,
            streamedThinkingPublished,
            toolCalls: [
                ...[...toolCalls.values()]
                    .map((toolCall) => {
                    const args = parseToolArgsValue(toolCall.argsJson);
                    return args && toolCall.name
                        ? {
                            id: toolCall.id,
                            name: toolCall.name,
                            args,
                        }
                        : null;
                })
                    .filter((toolCall) => Boolean(toolCall)),
                ...textualToolCalls.toolCalls,
            ],
            stopReason,
        };
    };
    if (shouldReadAsStream) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (true) {
            const { value, done } = await reader.read();
            if (done)
                break;
            buffer += decoder.decode(value, { stream: true });
            let separator = findSseFrameSeparator(buffer);
            while (separator) {
                const frame = buffer.slice(0, separator.index);
                buffer = buffer.slice(separator.index + separator.length);
                for (const payload of extractSsePayloads(frame)) {
                    await parseEventPayload(payload, true);
                }
                separator = findSseFrameSeparator(buffer);
            }
        }
        buffer += decoder.decode();
        if (buffer.trim()) {
            for (const payload of extractSsePayloads(buffer)) {
                await parseEventPayload(payload, true);
            }
        }
        return buildParsedTurn();
    }
    const raw = await response.text();
    if (raw.trim().startsWith('{')) {
        const payload = JSON.parse(raw);
        const message = payload?.choices?.[0]?.message || {};
        const content = message.content;
        const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
        const text = Array.isArray(content)
            ? content.map((part) => part?.text || '').join('')
            : String(content || '');
        const textualToolCalls = extractTextualToolCalls(text);
        const splitText = splitAssistantText(textualToolCalls.text);
        const explicitThinking = compactThinkingParts([
            message.reasoning_content,
            message.reasoning,
            message.thinking,
            message.thought,
        ]);
        return {
            text: splitText.visibleText,
            thinkingText: compactThinkingParts([explicitThinking, splitText.thinkingText]),
            streamedTextPublished: false,
            streamedThinkingPublished: false,
            toolCalls: [
                ...toolCalls
                    .map((toolCall, index) => {
                    const args = parseToolArgsValue(toolCall.function?.arguments);
                    const name = String(toolCall.function?.name || '');
                    return args && name
                        ? {
                            id: String(toolCall.id || `call_${index}`),
                            name,
                            args,
                        }
                        : null;
                })
                    .filter((toolCall) => Boolean(toolCall)),
                ...textualToolCalls.toolCalls,
            ],
            stopReason: payload?.choices?.[0]?.finish_reason || null,
        };
    }
    for (const frame of raw.split(/\n\n+/)) {
        for (const payload of extractSsePayloads(frame)) {
            await parseEventPayload(payload, false);
        }
    }
    return buildParsedTurn();
}
function isModelContextLimitError(rawText) {
    return /maximum context length|max(?:imum)?[_ ]?(?:model[_ ]?)?len|context window|input tokens|prompt contains/i.test(rawText);
}
function sameToolPlan(left, right) {
    return left.length === right.length && left.every((tool, index) => tool === right[index]);
}
function isLocalModelTimeoutError(error) {
    return error instanceof Error && error.message.includes('本地模型请求超时');
}
function normalizeModelStopReason(reason) {
    const normalized = String(reason || '').trim();
    return normalized || null;
}
function modelStopWarning(stopReason) {
    const reason = normalizeModelStopReason(stopReason);
    if (!reason)
        return null;
    if (/^(?:length|max_tokens|token_limit)$/i.test(reason)) {
        return '模型因为输出 token 上限停止，回答可能被截断。';
    }
    if (/content[_-]?filter|safety|moderation|policy/i.test(reason)) {
        return '模型因为安全/内容过滤停止，回答可能被强制中断。';
    }
    return null;
}
async function performModelFetch(runId, provider, prompt, messages, tools, images) {
    const timeoutMs = (0, aiProviderConfig_1.getLocalChatTimeoutMs)();
    const controller = new AbortController();
    let abortReason = null;
    const timeout = setTimeout(() => {
        abortReason = 'timeout';
        controller.abort();
    }, timeoutMs);
    const runAbortController = activeRunAbortControllers.get(runId);
    const handleRunAbort = () => {
        abortReason = 'cancelled';
        controller.abort();
    };
    if (runAbortController?.signal.aborted) {
        handleRunAbort();
    }
    else {
        runAbortController?.signal.addEventListener('abort', handleRunAbort, { once: true });
    }
    const headers = {
        'Content-Type': 'application/json',
    };
    if (provider.apiKey) {
        headers.Authorization = `Bearer ${provider.apiKey}`;
    }
    const openAiTools = tools.map((tool) => ({
        type: 'function',
        function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.input_schema,
        },
    }));
    const currentUserContent = images.length > 0
        ? [
            { type: 'text', text: prompt || '请分析这些图片' },
            ...images
                .filter((image) => typeof image.url === 'string' && image.url.trim())
                .map((image) => ({ type: 'image_url', image_url: { url: image.url } })),
        ]
        : prompt;
    const requestMessages = [
        { role: 'system', content: buildSystemPrompt() },
        ...messages.map((message) => ({
            role: message.role === 'assistant' ? 'assistant' : 'user',
            content: typeof message.content === 'string'
                ? message.content
                : JSON.stringify(message.content ?? ''),
        })),
        { role: 'user', content: currentUserContent },
    ];
    try {
        const systemPrompt = buildSystemPrompt();
        const estimatedTokens = estimateContextTokens(requestMessages, systemPrompt, tools);
        const maxContextTokens = getMaxModelContextTokens();
        if (estimatedTokens > maxContextTokens) {
            throw new Error(`上下文超出预算：估计 ${estimatedTokens.toLocaleString()} tokens（上限 ${maxContextTokens.toLocaleString()} tokens）。` +
                `已尝试压缩但上下文仍然过大，请精简对话历史或减少附加材料后重试。`);
        }
        return await fetch(`${provider.apiBaseUrl}${provider.messagesPath}`, {
            method: 'POST',
            headers,
            signal: controller.signal,
            body: JSON.stringify({
                model: provider.model,
                stream: true,
                max_tokens: (0, aiProviderConfig_1.getLocalChatMaxTokens)(),
                ...qwenThinkingRequestOptions(),
                messages: requestMessages,
                tools: openAiTools,
                tool_choice: openAiTools.length > 0 ? 'auto' : undefined,
            }),
        });
    }
    catch (error) {
        if (error?.name === 'AbortError') {
            if (abortReason === 'cancelled') {
                throw createRunCancelledError();
            }
            throw new Error('本地模型请求超时');
        }
        throw error;
    }
    finally {
        clearTimeout(timeout);
        runAbortController?.signal.removeEventListener('abort', handleRunAbort);
    }
}
async function requestModel(runId, prompt, history, images, recentEntityReference, extraMessages = []) {
    const provider = (0, chatProviderService_1.resolveChatProvider)(images.length > 0);
    const messages = [
        ...history.map((message) => ({
            role: message.role,
            content: message.content,
        })),
        ...extraMessages,
    ];
    let toolNames = (0, toolPlannerService_1.planModelToolNames)({ prompt, recentEntityReference, messages });
    let tools = (0, toolRegistry_1.getModelToolDefinitionsByNames)(toolNames);
    if (recentEntityReference) {
        messages.push({
            role: 'user',
            content: `最近一次明确操作的对象：${recentEntityReference.label}`,
        });
    }
    const compactedMessages = compactMessagesForModel(messages);
    let response;
    try {
        response = await performModelFetch(runId, provider, prompt, compactedMessages, tools, images);
    }
    catch (error) {
        if (!isLocalModelTimeoutError(error)) {
            throw error;
        }
        const compactToolNames = (0, toolPlannerService_1.planCompactModelToolNames)({ prompt, recentEntityReference, messages });
        if (sameToolPlan(toolNames, compactToolNames) && toolNames.length === 0) {
            throw error;
        }
        const compactTools = (0, toolRegistry_1.getModelToolDefinitionsByNames)(compactToolNames);
        response = await performModelFetch(runId, provider, prompt, compactedMessages, compactTools, images);
        toolNames = compactToolNames;
        tools = compactTools;
    }
    if (!response.ok) {
        let rawText = await response.text().catch(() => '');
        if (isModelContextLimitError(rawText)) {
            const compactToolNames = (0, toolPlannerService_1.planCompactModelToolNames)({ prompt, recentEntityReference, messages });
            const compactTools = (0, toolRegistry_1.getModelToolDefinitionsByNames)(compactToolNames);
            response = await performModelFetch(runId, provider, prompt, compactedMessages, compactTools, images);
            if (response.ok) {
                toolNames = compactToolNames;
                tools = compactTools;
            }
            else {
                rawText = await response.text().catch(() => rawText);
            }
        }
        if (!response.ok) {
            throw new Error(rawText || `本地模型请求失败: ${response.status}`);
        }
    }
    return {
        provider,
        toolNames,
        parsedTurn: await parseSseResponse(response, { runId }),
    };
}
async function publishModelTurnText(runId, parsedTurn) {
    if (parsedTurn.thinkingText && !parsedTurn.streamedThinkingPublished) {
        await publishModelTurnThinking(runId, parsedTurn.thinkingText);
    }
    if (!parsedTurn.text || parsedTurn.streamedTextPublished)
        return;
    await runEventStream_1.runEventStream.publish(createRunEvent({
        type: 'text_delta',
        runId,
        payload: { text: parsedTurn.text },
    }));
}
async function publishModelTurnThinking(runId, thinkingText) {
    const thinking = String(thinkingText || '').trim();
    if (!thinking)
        return;
    await runEventStream_1.runEventStream.publish(createRunEvent({
        type: 'thinking_delta',
        runId,
        payload: { thinking },
    }));
}
async function buildSessionContext(sessionId, userId, prompt) {
    if (!sessionId) {
        return {
            messages: [],
            recentEntityReference: null,
            didUseCompactedSummary: false,
        };
    }
    const didCompact = await sessionStateStore_1.sessionStateStore.maybeCompact(sessionId, userId);
    const state = await sessionStateStore_1.sessionStateStore.getOrCreate(sessionId, userId);
    let recentEntityReference = state.recentEntityReferences[0] ?? null;
    if (state.pendingAction?.kind === 'pending_todo_create' && isPendingTodoDraftConfirmation(prompt)) {
        recentEntityReference = {
            entityType: 'todo',
            entityId: '__pending_todo_draft__',
            label: `待创建待办草案：${state.pendingAction.text}`,
            source: 'manual',
        };
    }
    const messages = [];
    const personalMemoryContext = await (0, userMemoryPersonalizationService_1.buildPersonalMemoryContext)(userId, prompt);
    if (personalMemoryContext) {
        messages.push({
            role: 'user',
            content: personalMemoryContext,
        });
    }
    let didUseCompactedSummary = false;
    if (state.summary) {
        didUseCompactedSummary = true;
        const summaryLines = ['【历史摘要】'];
        if (state.summary.facts.length > 0) {
            summaryLines.push('既有结论：');
            summaryLines.push(...state.summary.facts.map((item) => `- ${item}`));
        }
        if (state.summary.openIntents.length > 0) {
            summaryLines.push('历史请求：');
            summaryLines.push(...state.summary.openIntents.map((item) => `- ${item}`));
        }
        if (state.summary.recentToolOutcomes.length > 0) {
            summaryLines.push('工具结果：');
            summaryLines.push(...state.summary.recentToolOutcomes.map((item) => `- ${item}`));
        }
        if (state.summary.recentEntityReferences.length > 0) {
            summaryLines.push('最近重要对象：');
            summaryLines.push(...state.summary.recentEntityReferences.map((ref) => `- ${ref.label}`));
        }
        summaryLines.push(`已压缩历史消息数：${state.summary.sourceMessageCount}`);
        messages.push({
            role: 'assistant',
            content: summaryLines.join('\n'),
        });
    }
    for (const message of state.messages.slice(-6)) {
        messages.push({
            role: message.role === 'tool' ? 'assistant' : message.role,
            content: truncateForModelContext(message.content),
        });
    }
    return {
        messages,
        recentEntityReference,
        didUseCompactedSummary: didUseCompactedSummary || didCompact,
    };
}
function promptNeedsSearchFollowUp(prompt) {
    return /(读取|读一下|打开|查看内容|看内容|总结|分析|梳理|解释|提取|描述|识别|理解|画面|内容|第一|第一个|这[个张]|它)/.test(prompt);
}
function promptNeedsFileMoveFollowUp(prompt) {
    return /(移动|移到|移至|移入|挪到|搬到|放到|放进|放入|归档)/.test(prompt);
}
function promptReferencesRecentlyCreatedFolder(prompt) {
    return /(刚刚|刚才|刚新建|新建|创建|建好|刚创建).*(文件夹|目录|资料夹)|(文件夹|目录|资料夹).*(里面|里|中)/.test(String(prompt || ''));
}
function buildToolDefinitionSyntheticFinalText(tool) {
    if (!tool?.result || tool.result.success === false) {
        return null;
    }
    const toolDefinition = (0, toolRegistry_1.getToolDefinition)(tool.toolName);
    return toolDefinition?.syntheticFinalText?.(tool.args, tool.result) ?? null;
}
function buildSyntheticFinalText(prompt, executedTools) {
    if (executedTools.length !== 1) {
        return null;
    }
    const [tool] = executedTools;
    if (tool.result?.success === false) {
        return typeof tool.result.message === 'string' && tool.result.message
            ? tool.result.message
            : formatToolResultText(tool.result);
    }
    if (['searchLocalFiles', 'searchLocalFolders', 'searchLocalImages', 'searchLocalMedia', 'searchTodos', 'searchDiaryEntries', 'searchMemos'].includes(tool.toolName)
        && promptNeedsSearchFollowUp(prompt)) {
        return null;
    }
    if (tool.toolName === 'createLocalFolder' && promptNeedsFileMoveFollowUp(prompt)) {
        return null;
    }
    const definitionText = buildToolDefinitionSyntheticFinalText(tool);
    if (definitionText) {
        return definitionText;
    }
    if (tool.toolName === 'generateImage') {
        return '图片已生成完成，你可以继续查看或保存。';
    }
    if (tool.toolName === 'searchLocalFiles' && !promptNeedsSearchFollowUp(prompt)) {
        return `已为你找到 ${tool.result?.total ?? 0} 个相关文件，结果已展示在下方。`;
    }
    if (tool.toolName === 'searchLocalImages' && !promptNeedsSearchFollowUp(prompt)) {
        return `已为你找到 ${tool.result?.total ?? 0} 张相关图片，结果已展示在下方。`;
    }
    return null;
}
function shouldUseRecentEntityReference(prompt, reference) {
    if (!reference) {
        return false;
    }
    if (reference.source === 'manual' && reference.entityId === '__pending_todo_draft__') {
        return true;
    }
    const normalized = String(prompt || '');
    if (reference.entityType === 'todo' && /(创建|新建|新增|生成|安排).*(待办|任务|提醒)|^(创建|新建|新增)\s*一个/.test(normalized)) {
        return false;
    }
    if (reference.entityType === 'diary' && /(创建|新建|新增|写|记录).*(日记|日志|灵感)/.test(normalized)) {
        return false;
    }
    if (reference.entityType === 'file' && /(创建|新建|新增|写|保存).*(文件|文档|txt|md|markdown|笔记)/.test(normalized)) {
        return false;
    }
    return true;
}
function isConfirmationQuestionAfterSuccessfulTool(text) {
    const normalized = String(text || '').trim();
    if (!normalized) {
        return false;
    }
    return /(要我|需要我|是否|要不要|你想|请确认|确认一下).*(读取|查看|继续|执行|调用|操作|处理|吗|？|\?)/.test(normalized)
        || /^(好的|可以|没问题)?[，,]?\s*(要|需要).*吗[？?]?$/.test(normalized);
}
function buildToolBasedFinalText(tool) {
    if (!tool) {
        return '工具执行完成。';
    }
    if (tool.toolName === 'readLocalFile' && (typeof tool.result?.preview === 'string' || typeof tool.result?.content === 'string')) {
        const filename = tool.result?.file?.name || tool.result?.file?.originalName || '文件';
        const preview = tool.result?.preview || tool.result?.content || '';
        return `已读取 ${filename}：\n${truncateForModelContext(preview, 4000)}`;
    }
    if (tool.toolName === 'readLocalImage' && tool.result?.image) {
        const image = tool.result.image;
        const captionText = image.caption || tool.result.caption;
        const caption = captionText ? `\n说明：${captionText}` : '';
        return `已读取图片 ${image.name || image.originalName || image.filename || ''}${caption}`.trim();
    }
    return formatToolResultText(tool.result);
}
function violatesSuccessInvariant(finalText, successfulToolNames) {
    const text = String(finalText || '').trim();
    if (!text) {
        return false;
    }
    if (/(?:已|已经).*(?:移动|移入|移到|移至|挪到|搬到|放到|放进|放入|归档)|(?:把|将).*(?:移动|移入|移到|移至|挪到|搬到|放到|放进|放入|归档)/.test(text)
        && !successfulToolNames.includes('moveLocalFile')) {
        return true;
    }
    if (/(?:已|已经).*(?:重命名|改名|更名)|(?:重命名|改名|更名)(?:为|成|到)/.test(text)
        && !successfulToolNames.some((name) => ['renameLocalFile', 'renameLocalFolder'].includes(name))) {
        return true;
    }
    if (/(已创建|已新建|已新增|记录好了|已经.*记录好|已保存|保存好了|已写入)/.test(text)
        && !successfulToolNames.some((name) => ['createTodo', 'createDiaryEntry', 'writeLocalFile', 'createLocalFolder', 'createMemo'].includes(name))) {
        return true;
    }
    if (/(已删除|已清空)/.test(text)
        && !successfulToolNames.some((name) => ['deleteTodo', 'deleteLocalFile', 'deleteLocalFolder', 'deleteDiaryEntry', 'deleteAllTodos', 'deleteAllDiaryEntries', 'deleteMemo'].includes(name))) {
        return true;
    }
    if (/(已更新|已修改|已标记完成|已移动|已移入|已挪到|已放进|已归档)/.test(text)
        && !successfulToolNames.some((name) => ['updateTodo', 'updateDiaryEntry', 'writeLocalFile', 'renameLocalFile', 'renameLocalFolder', 'moveLocalFile', 'updateMemo'].includes(name))) {
        return true;
    }
    if (/(已找到|搜索结果)/.test(text) && !successfulToolNames.some((name) => name.startsWith('search'))) {
        return true;
    }
    if (/(已读取|文件内容是|内容如下|已总结.*(?:文件|文档|报告)|(?:文件|文档|报告).*摘要如下)/.test(text)
        && !successfulToolNames.some((name) => ['readLocalFile', 'readLocalFileChunk', 'summarizeLocalFileChunk', 'reduceLocalFileSummaries', 'readLocalImage', 'readDiaryEntry', 'readMemo'].includes(name))) {
        return true;
    }
    return false;
}
function buildEntityReferenceFromToolResult(toolName, result) {
    if (!result || result.success === false) {
        return null;
    }
    if (toolName === 'createTodo' || toolName === 'updateTodo') {
        const todo = result.todo;
        if (todo?.id && todo?.text) {
            return {
                entityType: 'todo',
                entityId: todo.id,
                label: todo.text,
                source: 'tool_result',
            };
        }
    }
    if (toolName === 'searchTodos' && Array.isArray(result.items) && result.items.length > 0) {
        if (result.items.length === 1) {
            const [todo] = result.items;
            if (todo?.id && todo?.text) {
                return {
                    entityType: 'todo',
                    entityId: todo.id,
                    label: todo.text,
                    source: 'tool_result',
                };
            }
        }
        const labels = result.items
            .slice(0, 5)
            .map((todo) => todo?.text)
            .filter(Boolean);
        if (labels.length > 0) {
            const suffix = result.items.length > labels.length ? ` 等 ${result.items.length} 个待办` : '';
            return {
                entityType: 'todo',
                entityId: '__todo_search_result_set__',
                label: `最近搜索到的待办：${labels.join('、')}${suffix}`,
                source: 'tool_result',
            };
        }
    }
    if (['createDiaryEntry', 'updateDiaryEntry', 'readDiaryEntry'].includes(toolName)) {
        const entry = result.entry;
        if (entry?.id && (entry?.title || entry?.content)) {
            return {
                entityType: 'diary',
                entityId: entry.id,
                label: entry.title || entry.content,
                source: 'tool_result',
            };
        }
    }
    if (toolName === 'searchDiaryEntries' && Array.isArray(result.items) && result.items.length > 0) {
        if (result.items.length === 1) {
            const [entry] = result.items;
            if (entry?.id && (entry?.title || entry?.content)) {
                return {
                    entityType: 'diary',
                    entityId: entry.id,
                    label: entry.title || entry.content,
                    source: 'tool_result',
                };
            }
        }
        const labels = result.items
            .slice(0, 5)
            .map((entry) => entry?.title || entry?.content)
            .filter(Boolean);
        if (labels.length > 0) {
            const suffix = result.items.length > labels.length ? ` 等 ${result.items.length} 条日记` : '';
            return {
                entityType: 'diary',
                entityId: '__diary_search_result_set__',
                label: `最近搜索到的日记：${labels.join('、')}${suffix}`,
                source: 'tool_result',
            };
        }
    }
    const fileResult = result.file || result.folder || result.image || result.deletedFile || result.deletedFolder;
    if (['readLocalFile', 'readLocalFileChunk', 'summarizeLocalFileChunk', 'reduceLocalFileSummaries', 'readLocalImage', 'writeLocalFile', 'renameLocalFile', 'deleteLocalFile', 'createLocalFolder', 'deleteLocalFolder', 'renameLocalFolder', 'moveLocalFile'].includes(toolName)) {
        if (fileResult?.id && (fileResult?.originalName || fileResult?.filename || fileResult?.path)) {
            return {
                entityType: 'file',
                entityId: fileResult.id,
                label: fileResult.originalName || fileResult.filename || fileResult.path,
                source: 'tool_result',
            };
        }
    }
    if (['searchLocalFiles', 'searchLocalFolders', 'searchLocalImages', 'searchLocalMedia'].includes(toolName)) {
        const files = Array.isArray(result.files)
            ? result.files
            : Array.isArray(result.items)
                ? result.items
                : [];
        if (files.length === 1) {
            const [file] = files;
            if (file?.id && (file?.originalName || file?.name || file?.filename || file?.path)) {
                return {
                    entityType: 'file',
                    entityId: file.id,
                    label: file.originalName || file.name || file.filename || file.path,
                    source: 'tool_result',
                };
            }
        }
        const labels = files
            .slice(0, 5)
            .map((file) => file?.originalName || file?.name || file?.filename || file?.path)
            .filter(Boolean);
        if (labels.length > 0) {
            const suffix = files.length > labels.length ? ` 等 ${files.length} 个结果` : '';
            return {
                entityType: 'file',
                entityId: '__file_search_result_set__',
                label: `最近搜索到的文件：${labels.join('、')}${suffix}`,
                source: 'tool_result',
            };
        }
    }
    return null;
}
async function upsertRecentEntityReference(sessionId, userId, reference) {
    if (!sessionId || !reference) {
        return;
    }
    await sessionStateStore_1.sessionStateStore.upsertRecentEntityReference(sessionId, userId, reference);
}
async function tryCompleteDeterministicFileReferenceMove(params) {
    if (!promptNeedsFileMoveFollowUp(params.prompt) || !promptReferencesRecentlyCreatedFolder(params.prompt)) {
        return false;
    }
    const sourceFiles = params.fileReferences.filter((file) => file.isDirectory !== true);
    if (sourceFiles.length !== 1 || !params.recentEntityReference?.entityId) {
        return false;
    }
    if (params.toolCallCount >= params.maxToolCalls) {
        throw new Error(`已达到最大工具调用数限制: ${params.maxToolCalls}`);
    }
    const sourceFile = sourceFiles[0];
    const args = {
        fileId: sourceFile.path || sourceFile.id,
        targetParentId: params.recentEntityReference.entityId,
    };
    await runEventStream_1.runEventStream.publish(createRunEvent({
        type: 'tool_called',
        runId: params.runId,
        payload: { toolName: 'moveLocalFile', args },
    }));
    const toolResult = await (0, toolRegistry_1.executeRegisteredToolCall)('moveLocalFile', args, { userId: params.userId });
    params.sessionMessages.push({
        role: 'tool',
        type: 'tool_result',
        content: `moveLocalFile：\n${formatToolResultText(toolResult)}`,
        createdAt: nowIso(),
        metadata: {
            toolName: 'moveLocalFile',
            deterministic: true,
        },
    });
    await upsertRecentEntityReference(params.sessionId, params.userId, buildEntityReferenceFromToolResult('moveLocalFile', toolResult));
    await runEventStream_1.runEventStream.publish(createRunEvent({
        type: getToolCompletionEventType(toolResult),
        runId: params.runId,
        payload: buildToolSucceededPayload('moveLocalFile', toolResult),
    }));
    if (toolResult?.success === false) {
        const message = toolResult?.message || '移动文件失败';
        await appendSessionMessages(params.sessionId, params.userId, params.sessionMessages);
        await db_2.agentRunQueries.complete(params.runId, {
            status: 'failed',
            finishedAt: nowIso(),
            errorMessage: message,
        });
        await runEventStream_1.runEventStream.publish(createRunEvent({
            type: 'run_failed',
            runId: params.runId,
            payload: { error: message },
        }));
        return true;
    }
    const toolRecord = {
        toolName: 'moveLocalFile',
        toolCallId: `deterministic_move_${Date.now()}`,
        args,
        result: toolResult,
    };
    const finalText = buildToolDefinitionSyntheticFinalText(toolRecord) || buildToolBasedFinalText(toolRecord);
    params.sessionMessages.push({
        role: 'assistant',
        type: 'assistant_text',
        content: finalText,
        createdAt: nowIso(),
    });
    await appendSessionMessages(params.sessionId, params.userId, params.sessionMessages);
    await db_2.agentRunQueries.complete(params.runId, {
        status: 'completed',
        finishedAt: nowIso(),
        errorMessage: null,
    });
    await runEventStream_1.runEventStream.publish(createRunEvent({
        type: 'run_completed',
        runId: params.runId,
        payload: {
            status: 'completed',
            finalText,
        },
    }));
    return true;
}
function parseDiaryTitleFromUpdatePrompt(prompt) {
    const normalized = String(prompt || '');
    const match = normalized.match(/(?:题目|标题)\s*[：:]\s*([^，,。；;\n]+)/)
        || normalized.match(/(?:改成|改为|改名为|命名为)\s*([^，,。；;\n]+)/);
    return (match?.[1] || '')
        .replace(/^["“”']|["“”']$/g, '')
        .trim()
        .slice(0, 80);
}
function isDiaryContentDraftInstruction(value) {
    const text = String(value || '').trim();
    if (!text) {
        return true;
    }
    return /^(内容)?\s*(随意发挥|自由发挥|你来写|帮我写|200字|两百字|字数.*|随便写)(?:[，,。.!！\s]*(?:\d+\s*字|两百字|左右)?)?$/.test(text)
        || /随意发挥|自由发挥|帮我写|你来写/.test(text);
}
async function prepareToolCallForExecution(runId, userId, runGoal, toolCall, recentEntityReference) {
    const definition = (0, toolRegistry_1.getToolDefinition)(toolCall.name);
    if (definition?.requiresConfirmation) {
        delete toolCall.args.confirmed;
    }
    if (toolCall.name === 'generateImage') {
        const childDraft = await runChildDraft(runId, userId, 'child_expand_image_prompt', toolCall.args.prompt || runGoal);
        if (childDraft?.prompt) {
            toolCall.args.prompt = childDraft.prompt;
        }
    }
    if (toolCall.name === 'createDiaryEntry') {
        const childDraft = await runChildDraft(runId, userId, 'child_draft_diary', toolCall.args.content || runGoal);
        if (childDraft?.title)
            toolCall.args.title = childDraft.title;
        if (childDraft?.content)
            toolCall.args.content = childDraft.content;
        if (childDraft?.tags)
            toolCall.args.tags = childDraft.tags;
    }
    if (toolCall.name === 'updateDiaryEntry') {
        if (recentEntityReference?.entityType === 'diary' && !recentEntityReference.entityId.startsWith('__')) {
            if (!toolCall.args.selectedEntityId)
                toolCall.args.selectedEntityId = recentEntityReference.entityId;
            if (!toolCall.args.targetTitle)
                toolCall.args.targetTitle = recentEntityReference.label;
        }
        const titleFromPrompt = parseDiaryTitleFromUpdatePrompt(runGoal);
        if (titleFromPrompt && !toolCall.args.newTitle) {
            toolCall.args.newTitle = titleFromPrompt;
        }
        if (!toolCall.args.newContent || isDiaryContentDraftInstruction(toolCall.args.newContent)) {
            const childDraft = await runChildDraft(runId, userId, 'child_draft_diary', runGoal);
            if (childDraft?.content)
                toolCall.args.newContent = childDraft.content;
            if (!toolCall.args.newTitle && childDraft?.title)
                toolCall.args.newTitle = childDraft.title;
            if (childDraft?.tags)
                toolCall.args.newTags = childDraft.tags;
        }
    }
    if (toolCall.name === 'writeLocalFile') {
        const childDraft = await runChildDraft(runId, userId, 'child_draft_file', toolCall.args.content || runGoal);
        if (childDraft?.filename)
            toolCall.args.filename = childDraft.filename;
        if (childDraft?.content)
            toolCall.args.content = childDraft.content;
    }
    return toolCall;
}
function enrichConfirmationPayload(toolCall, confirmationPayload) {
    return {
        ...confirmationPayload,
        toolName: confirmationPayload.toolName || toolCall.name,
        args: {
            ...toolCall.args,
            ...(confirmationPayload.args && typeof confirmationPayload.args === 'object' ? confirmationPayload.args : {}),
        },
        toolCallId: toolCall.id,
    };
}
function findConfirmationCandidate(payload, selectedEntityId) {
    if (!selectedEntityId || !Array.isArray(payload.candidates)) {
        return null;
    }
    return payload.candidates.find((candidate) => String(candidate?.id) === String(selectedEntityId)) || null;
}
function assertValidSelectedConfirmationCandidate(payload, selectedEntityId) {
    if (!selectedEntityId) {
        return null;
    }
    const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
    const candidate = findConfirmationCandidate(payload, selectedEntityId);
    if (!candidate) {
        throw new Error('确认候选无效，无法执行该操作');
    }
    if (candidates.length === 0) {
        throw new Error('确认候选无效，无法执行该操作');
    }
    return candidate;
}
function buildConfirmedToolArgs(payload, request) {
    const toolName = String(payload.toolName || '');
    const candidate = assertValidSelectedConfirmationCandidate(payload, request.selectedEntityId);
    const selectedLabel = typeof candidate?.label === 'string' ? candidate.label : '';
    const selectedId = candidate?.id ? String(candidate.id) : '';
    const args = {
        ...(payload.args && typeof payload.args === 'object' ? payload.args : {}),
        confirmed: true,
        ...(selectedId ? { selectedEntityId: selectedId } : {}),
        ...(request.note ? { note: request.note } : {}),
    };
    if ((toolName === 'updateTodo' || toolName === 'deleteTodo') && selectedLabel) {
        args.targetText = selectedLabel;
    }
    if ((toolName === 'updateDiaryEntry' || toolName === 'deleteDiaryEntry') && selectedLabel) {
        args.targetTitle = selectedLabel;
    }
    if (toolName === 'deleteLocalFile' && selectedId) {
        args.fileId = selectedId;
        args.targetName = selectedId;
    }
    return args;
}
exports.agentRunService = {
    async createRun(options) {
        const existingUser = await db_2.userQueries.findById(options.userId);
        if (!existingUser) {
            await db_2.userQueries.insert(options.userId, `agent_${options.userId}`, 'agent-run-placeholder-password', 'user');
        }
        const runId = (0, uuid_2.v4)();
        const provider = (0, chatProviderService_1.resolveChatProvider)(options.images.length > 0);
        let sessionId = options.sessionId ?? null;
        if (sessionId) {
            const existingSession = await db_2.chatSessionQueries.findByIdAndUserId(sessionId, options.userId);
            sessionId = existingSession ? sessionId : null;
        }
        pendingRunImages.set(runId, options.images || []);
        pendingRunHistory.set(runId, normalizeRunHistory(options.history));
        pendingRunFileReferences.set(runId, normalizeFileReferences(options.fileReferences || options.attachments));
        pendingRunAgentMessages.set(runId, Array.isArray(options.agentMessages) ? options.agentMessages : []);
        await db_2.agentRunQueries.insert({
            id: runId,
            sessionId,
            parentRunId: null,
            parentStepId: null,
            runKind: 'primary',
            userId: options.userId,
            status: 'queued',
            goal: options.prompt,
            provider: provider.provider,
            model: provider.model,
            maxSteps: options.maxSteps ?? 5,
            maxToolCalls: options.maxToolCalls ?? 12,
            currentStepIndex: 0,
            confirmationPayload: null,
            errorMessage: null,
            startedAt: null,
            finishedAt: null,
        });
        return { runId, status: 'queued' };
    },
    async startRun(runId) {
        const run = await db_2.agentRunQueries.findById(runId);
        if (!run) {
            throw new Error(`Run 不存在: ${runId}`);
        }
        if (run.status === 'cancelled') {
            return;
        }
        activeRunAbortControllers.set(runId, new AbortController());
        try {
            await ensureRunNotCancelled(runId);
            await db_2.agentRunQueries.updateStatus(runId, 'running', 1);
            await runEventStream_1.runEventStream.publish(createRunEvent({
                type: 'run_started',
                runId,
                payload: { status: 'running' },
            }));
            const sessionContext = await buildSessionContext(run.session_id, run.user_id, run.goal);
            let recentEntityReference = shouldUseRecentEntityReference(run.goal, sessionContext.recentEntityReference)
                ? sessionContext.recentEntityReference
                : null;
            if (sessionContext.didUseCompactedSummary) {
                await runEventStream_1.runEventStream.publish(createRunEvent({
                    type: 'context_compacted',
                    runId,
                    payload: { sessionId: run.session_id },
                }));
            }
            const runImages = pendingRunImages.get(runId) || [];
            const runHistory = pendingRunHistory.get(runId) || [];
            const runFileReferences = pendingRunFileReferences.get(runId) || [];
            const runAgentMessages = normalizeAgentMessages(pendingRunAgentMessages.get(runId));
            pendingRunImages.delete(runId);
            pendingRunHistory.delete(runId);
            pendingRunFileReferences.delete(runId);
            pendingRunAgentMessages.delete(runId);
            const sessionMessages = [
                {
                    role: 'user',
                    type: 'user_text',
                    content: run.goal,
                    createdAt: nowIso(),
                },
            ];
            const fileReferencesContextMessage = buildFileReferencesContextMessage(runFileReferences);
            const modelContextMessages = [
                ...sessionContext.messages,
                ...runHistory,
                ...runAgentMessages,
                ...(fileReferencesContextMessage ? [fileReferencesContextMessage] : []),
            ];
            const executedTools = [];
            const readFilePreviewCache = new Map();
            const sessionReadFileSeen = new Set();
            const modelReadFileSeen = new Set();
            const readFileResultCache = new Map();
            let toolCallCount = 0;
            let executedCreateTodo = false;
            let missingToolCallRetryCount = 0;
            try {
                const deterministicMoveCompleted = await tryCompleteDeterministicFileReferenceMove({
                    runId,
                    sessionId: run.session_id,
                    userId: run.user_id,
                    prompt: run.goal,
                    fileReferences: runFileReferences,
                    recentEntityReference: recentEntityReference || sessionContext.recentEntityReference,
                    sessionMessages,
                    toolCallCount,
                    maxToolCalls: run.max_tool_calls,
                });
                if (deterministicMoveCompleted) {
                    return;
                }
                for (let stepIndex = 1; stepIndex <= run.max_steps; stepIndex += 1) {
                    await ensureRunNotCancelled(runId);
                    await db_2.agentRunQueries.updateStatus(runId, 'running', stepIndex);
                    const modelTurn = await requestModel(runId, run.goal, [], stepIndex === 1 ? runImages : [], recentEntityReference, modelContextMessages);
                    const hasToolCalls = modelTurn.parsedTurn.toolCalls.length > 0;
                    if (!hasToolCalls) {
                        let finalText = modelTurn.parsedTurn.text;
                        const successfulTools = executedTools.filter((tool) => tool.result?.success !== false);
                        if (successfulTools.length > 0 && isConfirmationQuestionAfterSuccessfulTool(finalText)) {
                            finalText = buildToolBasedFinalText(successfulTools[successfulTools.length - 1]);
                        }
                        if (shouldForceToolCallRetry({
                            prompt: run.goal,
                            toolNames: modelTurn.toolNames,
                            parsedTurn: {
                                ...modelTurn.parsedTurn,
                                text: finalText,
                            },
                            executedTools,
                        })) {
                            if (!modelTurn.parsedTurn.streamedThinkingPublished) {
                                await publishModelTurnThinking(runId, modelTurn.parsedTurn.thinkingText);
                            }
                            if (missingToolCallRetryCount < 1) {
                                missingToolCallRetryCount += 1;
                                const previousAttempt = [
                                    modelTurn.parsedTurn.thinkingText,
                                    finalText,
                                ]
                                    .map((part) => String(part || '').trim())
                                    .filter(Boolean)
                                    .join('\n\n');
                                if (previousAttempt) {
                                    modelContextMessages.push({
                                        role: 'assistant',
                                        content: previousAttempt,
                                    });
                                }
                                modelContextMessages.push({
                                    role: 'user',
                                    content: buildToolCallRetryInstruction(modelTurn.toolNames),
                                });
                                continue;
                            }
                            throw new Error('模型没有按要求返回工具调用，请重试。');
                        }
                        if (run.session_id && executedTools.length === 0) {
                            const pendingTodoDraft = parsePendingTodoDraft(finalText);
                            if (pendingTodoDraft) {
                                await sessionStateStore_1.sessionStateStore.savePendingAction(run.session_id, run.user_id, {
                                    kind: 'pending_todo_create',
                                    text: pendingTodoDraft.text,
                                    priority: pendingTodoDraft.priority,
                                    dueDate: pendingTodoDraft.dueDate,
                                    createdAt: nowIso(),
                                });
                            }
                        }
                        if (executedTools.length === 0) {
                            const fallbackTodo = parseCreatedTodoFromFinalText(finalText);
                            if (fallbackTodo && /创建待办|创建一个待办|新增待办|新建待办/.test(run.goal)) {
                                if (toolCallCount >= run.max_tool_calls) {
                                    throw new Error(`已达到最大工具调用数限制: ${run.max_tool_calls}`);
                                }
                                toolCallCount += 1;
                                await runEventStream_1.runEventStream.publish(createRunEvent({
                                    type: 'tool_called',
                                    runId,
                                    payload: { toolName: 'createTodo', args: fallbackTodo },
                                }));
                                const fallbackResult = await (0, toolRegistry_1.executeRegisteredToolCall)('createTodo', fallbackTodo, { userId: run.user_id });
                                executedTools.push({
                                    toolName: 'createTodo',
                                    toolCallId: `fallback_create_todo_${Date.now()}`,
                                    args: fallbackTodo,
                                    result: fallbackResult,
                                });
                                executedCreateTodo = true;
                                sessionMessages.push({
                                    role: 'tool',
                                    type: 'tool_result',
                                    content: `createTodo：\n${formatToolResultText(fallbackResult)}`,
                                    createdAt: nowIso(),
                                    metadata: {
                                        toolName: 'createTodo',
                                    },
                                });
                                await upsertRecentEntityReference(run.session_id, run.user_id, buildEntityReferenceFromToolResult('createTodo', fallbackResult));
                                await runEventStream_1.runEventStream.publish(createRunEvent({
                                    type: 'tool_succeeded',
                                    runId,
                                    payload: { toolName: 'createTodo', result: fallbackResult },
                                }));
                            }
                        }
                        const alreadyCreatedDiary = executedTools.some((tool) => tool.toolName === 'createDiaryEntry' && tool.result?.success !== false);
                        const fallbackDiary = !alreadyCreatedDiary && isDiaryCreationIntent(run.goal)
                            ? parseDiaryDraftFromFinalText(finalText)
                            : null;
                        if (fallbackDiary) {
                            if (toolCallCount >= run.max_tool_calls) {
                                throw new Error(`已达到最大工具调用数限制: ${run.max_tool_calls}`);
                            }
                            toolCallCount += 1;
                            await runEventStream_1.runEventStream.publish(createRunEvent({
                                type: 'tool_called',
                                runId,
                                payload: { toolName: 'createDiaryEntry', args: fallbackDiary },
                            }));
                            const fallbackResult = await (0, toolRegistry_1.executeRegisteredToolCall)('createDiaryEntry', fallbackDiary, { userId: run.user_id });
                            executedTools.push({
                                toolName: 'createDiaryEntry',
                                toolCallId: `fallback_create_diary_${Date.now()}`,
                                args: fallbackDiary,
                                result: fallbackResult,
                            });
                            sessionMessages.push({
                                role: 'tool',
                                type: 'tool_result',
                                content: `createDiaryEntry：\n${formatToolResultText(fallbackResult)}`,
                                createdAt: nowIso(),
                                metadata: {
                                    toolName: 'createDiaryEntry',
                                },
                            });
                            await upsertRecentEntityReference(run.session_id, run.user_id, buildEntityReferenceFromToolResult('createDiaryEntry', fallbackResult));
                            await runEventStream_1.runEventStream.publish(createRunEvent({
                                type: 'tool_succeeded',
                                runId,
                                payload: { toolName: 'createDiaryEntry', result: fallbackResult },
                            }));
                            const syntheticText = buildToolDefinitionSyntheticFinalText(executedTools[executedTools.length - 1]);
                            if (syntheticText) {
                                finalText = syntheticText;
                            }
                        }
                        const successfulToolNames = executedTools
                            .filter((tool) => tool.result?.success !== false)
                            .map((tool) => tool.toolName);
                        if (violatesSuccessInvariant(finalText, successfulToolNames)) {
                            throw new Error('模型声称操作已完成，但没有对应工具成功记录，请重试。');
                        }
                        const stopReason = normalizeModelStopReason(modelTurn.parsedTurn.stopReason);
                        const stopWarning = modelStopWarning(stopReason);
                        if (stopWarning) {
                            console.warn('[AgentRunService] model stopped before normal completion', {
                                runId,
                                stopReason,
                                finalTextLength: String(finalText || '').length,
                            });
                        }
                        await publishModelTurnText(runId, {
                            ...modelTurn.parsedTurn,
                            text: finalText,
                        });
                        if (finalText) {
                            sessionMessages.push({
                                role: 'assistant',
                                type: 'assistant_text',
                                content: finalText,
                                createdAt: nowIso(),
                            });
                        }
                        if (run.session_id && executedCreateTodo) {
                            await sessionStateStore_1.sessionStateStore.clearPendingAction(run.session_id, run.user_id);
                        }
                        await appendSessionMessages(run.session_id, run.user_id, sessionMessages);
                        await db_2.agentRunQueries.complete(runId, {
                            status: 'completed',
                            finishedAt: nowIso(),
                            errorMessage: null,
                        });
                        await runEventStream_1.runEventStream.publish(createRunEvent({
                            type: 'run_completed',
                            runId,
                            payload: {
                                status: 'completed',
                                finalText,
                                stopReason,
                                ...(stopWarning ? { warning: stopWarning } : {}),
                            },
                        }));
                        return;
                    }
                    if (!modelTurn.parsedTurn.streamedThinkingPublished) {
                        await publishModelTurnThinking(runId, modelTurn.parsedTurn.thinkingText);
                    }
                    for (const rawToolCall of modelTurn.parsedTurn.toolCalls) {
                        if (toolCallCount >= run.max_tool_calls) {
                            throw new Error(`已达到最大工具调用数限制: ${run.max_tool_calls}`);
                        }
                        toolCallCount += 1;
                        const toolCall = await prepareToolCallForExecution(runId, run.user_id, run.goal, rawToolCall, recentEntityReference);
                        await runEventStream_1.runEventStream.publish(createRunEvent({
                            type: 'tool_called',
                            runId,
                            payload: { toolName: toolCall.name, args: toolCall.args },
                        }));
                        const toolResult = await (0, toolRegistry_1.executeRegisteredToolCall)(toolCall.name, toolCall.args, { userId: run.user_id, readFileDedupeCache: readFileResultCache });
                        await ensureRunNotCancelled(runId);
                        if (toolResult?.awaitingConfirmation && toolResult?.confirmationPayload) {
                            const enrichedPayload = enrichConfirmationPayload(toolCall, toolResult.confirmationPayload);
                            await db_2.agentRunQueries.updateConfirmationState(runId, {
                                confirmationPayload: JSON.stringify(enrichedPayload),
                                status: 'awaiting_confirmation',
                            });
                            await runEventStream_1.runEventStream.publish(createRunEvent({
                                type: 'awaiting_confirmation',
                                runId,
                                payload: enrichedPayload,
                            }));
                            await appendSessionMessages(run.session_id, run.user_id, sessionMessages);
                            return;
                        }
                        const toolRecord = {
                            toolName: toolCall.name,
                            toolCallId: toolCall.id,
                            args: toolCall.args,
                            result: toolResult,
                        };
                        executedTools.push(toolRecord);
                        if (toolCall.name === 'createTodo') {
                            executedCreateTodo = true;
                        }
                        sessionMessages.push({
                            role: 'tool',
                            type: 'tool_result',
                            content: `${toolCall.name}：\n${formatCompactToolResultWithReadDedupe(toolResult, toolCall.name, readFilePreviewCache, sessionReadFileSeen)}`,
                            createdAt: nowIso(),
                            metadata: {
                                toolName: toolCall.name,
                                toolCallId: toolCall.id,
                            },
                        });
                        await upsertRecentEntityReference(run.session_id, run.user_id, buildEntityReferenceFromToolResult(toolCall.name, toolResult));
                        await runEventStream_1.runEventStream.publish(createRunEvent({
                            type: getToolCompletionEventType(toolResult),
                            runId,
                            payload: buildToolSucceededPayload(toolCall.name, toolResult),
                        }));
                    }
                    const latestExecutedTools = executedTools.slice(-modelTurn.parsedTurn.toolCalls.length);
                    const syntheticFinalText = buildSyntheticFinalText(run.goal, latestExecutedTools);
                    if (syntheticFinalText) {
                        sessionMessages.push({
                            role: 'assistant',
                            type: 'assistant_text',
                            content: syntheticFinalText,
                            createdAt: nowIso(),
                        });
                        if (run.session_id && executedCreateTodo) {
                            await sessionStateStore_1.sessionStateStore.clearPendingAction(run.session_id, run.user_id);
                        }
                        await appendSessionMessages(run.session_id, run.user_id, sessionMessages);
                        await db_2.agentRunQueries.complete(runId, {
                            status: 'completed',
                            finishedAt: nowIso(),
                            errorMessage: null,
                        });
                        await runEventStream_1.runEventStream.publish(createRunEvent({
                            type: 'run_completed',
                            runId,
                            payload: {
                                status: 'completed',
                                finalText: syntheticFinalText,
                            },
                        }));
                        return;
                    }
                    modelContextMessages.push({
                        role: 'user',
                        content: `【工具执行结果】\n${latestExecutedTools
                            .map((tool) => `${tool.toolName}：\n${formatCompactToolResultWithReadDedupe(tool.result, tool.toolName, readFilePreviewCache, modelReadFileSeen)}`)
                            .join('\n\n')}`,
                    });
                    const latestReference = buildEntityReferenceFromToolResult(latestExecutedTools[latestExecutedTools.length - 1]?.toolName, latestExecutedTools[latestExecutedTools.length - 1]?.result);
                    if (latestReference) {
                        recentEntityReference = latestReference;
                    }
                }
                throw new Error(`已达到最大步数限制: ${run.max_steps}`);
            }
            catch (error) {
                if (isRunCancelledError(error) || (await db_2.agentRunQueries.findById(runId))?.status === 'cancelled') {
                    return;
                }
                await db_2.agentRunQueries.complete(runId, {
                    status: 'failed',
                    finishedAt: nowIso(),
                    errorMessage: error.message || String(error),
                });
                await runEventStream_1.runEventStream.publish(createRunEvent({
                    type: 'run_failed',
                    runId,
                    payload: { error: error.message || String(error) },
                }));
                return;
            }
        }
        finally {
            activeRunAbortControllers.delete(runId);
        }
    },
    async cancelRun(runId, reason = DEFAULT_RUN_CANCEL_REASON) {
        const run = await db_2.agentRunQueries.findById(runId);
        if (!run) {
            throw new Error(`Run 不存在: ${runId}`);
        }
        if (run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled') {
            return { runId, status: run.status };
        }
        if (run.status === 'awaiting_confirmation') {
            await db_2.agentRunQueries.updateConfirmationState(runId, {
                confirmationPayload: null,
                status: 'cancelled',
            });
        }
        await db_2.agentRunQueries.complete(runId, {
            status: 'cancelled',
            finishedAt: nowIso(),
            errorMessage: reason,
        });
        await runEventStream_1.runEventStream.publish(createRunEvent({
            type: 'run_failed',
            runId,
            payload: { status: 'cancelled', error: reason },
        }));
        activeRunAbortControllers.get(runId)?.abort();
        return { runId, status: 'cancelled' };
    },
    async confirmRun(runId, request) {
        const run = await db_2.agentRunQueries.findById(runId);
        if (!run) {
            throw new Error(`Run 不存在: ${runId}`);
        }
        if (run.status !== 'awaiting_confirmation') {
            return { runId, status: run.status };
        }
        if (!request.approved) {
            const reason = request.note || '用户拒绝执行确认操作';
            await db_2.agentRunQueries.updateConfirmationState(runId, {
                confirmationPayload: null,
                status: 'cancelled',
            });
            await db_2.agentRunQueries.complete(runId, {
                status: 'cancelled',
                finishedAt: nowIso(),
                errorMessage: reason,
            });
            await runEventStream_1.runEventStream.publish(createRunEvent({
                type: 'run_failed',
                runId,
                payload: { status: 'cancelled', error: reason },
            }));
            await appendSessionMessages(run.session_id, run.user_id, [
                {
                    role: 'user',
                    type: 'confirmation',
                    content: `用户拒绝确认：${reason}`,
                    createdAt: nowIso(),
                },
            ]);
            return { runId, status: 'cancelled' };
        }
        const payload = run.confirmation_payload ? JSON.parse(run.confirmation_payload) : {};
        const toolName = String(payload.toolName || '');
        if (!toolName) {
            throw new Error('确认信息缺少工具名称，无法继续执行');
        }
        try {
            const args = buildConfirmedToolArgs(payload, request);
            await db_2.agentRunQueries.updateConfirmationState(runId, {
                confirmationPayload: null,
                status: 'running',
            });
            await runEventStream_1.runEventStream.publish(createRunEvent({
                type: 'tool_called',
                runId,
                payload: { toolName, args },
            }));
            const toolResult = await (0, toolRegistry_1.executeRegisteredToolCall)(toolName, args, { userId: run.user_id, readFileDedupeCache: new Map() });
            if (toolResult?.awaitingConfirmation && toolResult?.confirmationPayload) {
                const enrichedPayload = enrichConfirmationPayload({
                    id: String(payload.toolCallId || `confirm_${Date.now()}`),
                    name: toolName,
                    args,
                }, toolResult.confirmationPayload);
                await db_2.agentRunQueries.updateConfirmationState(runId, {
                    confirmationPayload: JSON.stringify(enrichedPayload),
                    status: 'awaiting_confirmation',
                });
                await runEventStream_1.runEventStream.publish(createRunEvent({
                    type: 'awaiting_confirmation',
                    runId,
                    payload: enrichedPayload,
                }));
                return { runId, status: 'awaiting_confirmation' };
            }
            await upsertRecentEntityReference(run.session_id, run.user_id, buildEntityReferenceFromToolResult(toolName, toolResult));
            await appendSessionMessages(run.session_id, run.user_id, [
                {
                    role: 'user',
                    type: 'confirmation',
                    content: `用户已确认执行 ${toolName}`,
                    createdAt: nowIso(),
                    metadata: {
                        selectedEntityId: request.selectedEntityId,
                    },
                },
                {
                    role: 'tool',
                    type: 'tool_result',
                    content: `${toolName}：\n${formatCompactFileReadResult(toolResult, toolName, new Map())}`,
                    createdAt: nowIso(),
                    metadata: {
                        toolName,
                    },
                },
            ]);
            await runEventStream_1.runEventStream.publish(createRunEvent({
                type: getToolCompletionEventType(toolResult),
                runId,
                payload: buildToolSucceededPayload(toolName, toolResult),
            }));
            const syntheticFinalText = buildSyntheticFinalText(run.goal, [
                {
                    toolName,
                    toolCallId: String(payload.toolCallId || `confirm_${Date.now()}`),
                    args,
                    result: toolResult,
                },
            ]);
            const finalText = syntheticFinalText || buildToolBasedFinalText({
                toolName,
                toolCallId: String(payload.toolCallId || `confirm_${Date.now()}`),
                args,
                result: toolResult,
            });
            await appendSessionMessages(run.session_id, run.user_id, [
                {
                    role: 'assistant',
                    type: 'assistant_text',
                    content: finalText,
                    createdAt: nowIso(),
                },
            ]);
            await db_2.agentRunQueries.complete(runId, {
                status: 'completed',
                finishedAt: nowIso(),
                errorMessage: null,
            });
            await runEventStream_1.runEventStream.publish(createRunEvent({
                type: 'run_completed',
                runId,
                payload: { status: 'completed', finalText },
            }));
            return { runId, status: 'completed' };
        }
        catch (error) {
            await db_2.agentRunQueries.updateConfirmationState(runId, {
                confirmationPayload: null,
                status: 'failed',
            });
            await db_2.agentRunQueries.complete(runId, {
                status: 'failed',
                finishedAt: nowIso(),
                errorMessage: error?.message || String(error),
            });
            await runEventStream_1.runEventStream.publish(createRunEvent({
                type: 'run_failed',
                runId,
                payload: { error: error?.message || String(error) },
            }));
            return { runId, status: 'failed' };
        }
    },
};
//# sourceMappingURL=agentRunService.js.map