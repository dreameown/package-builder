"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.AGENT_MAX_ITERATIONS = void 0;
exports.summarizeToolArgsForLog = summarizeToolArgsForLog;
exports.summarizeToolResultForLog = summarizeToolResultForLog;
exports.executeToolCall = executeToolCall;
const db_2 = require("../database/db");
const agentToolsSystemClient_1 = require("./agentToolsSystemClient");
const toolRegistry_1 = require("./toolRegistry");
/**
 * AI 聊天服务 - 工具执行
 */
// Agent Loop 配置
exports.AGENT_MAX_ITERATIONS = 5;
const AI_TOOL_LOG_MAX_STR = 160;
const AI_TOOL_LOG_MAX_MSG = 240;
function aiToolLogEnabled() {
    return process.env.AI_TOOL_LOG !== '0';
}
function truncateForToolLog(s, n) {
    const t = String(s ?? '');
    if (t.length <= n)
        return t;
    return `${t.slice(0, n)}…`;
}
/**
 * 工具入参摘要：长文本字段只记长度 + 短预览，避免刷屏与泄露全文。
 */
function summarizeToolArgsForLog(toolName, args) {
    void toolName;
    if (!args || typeof args !== 'object') {
        return {};
    }
    const heavyKeys = new Set([
        'content',
        'prompt',
        'text',
        'newText',
        'newContent',
        'targetText',
        'targetTitle',
    ]);
    const out = {};
    for (const [k, v] of Object.entries(args)) {
        if (v === undefined)
            continue;
        if (typeof v === 'string') {
            if (heavyKeys.has(k)) {
                out[k] = { len: v.length, preview: truncateForToolLog(v, AI_TOOL_LOG_MAX_STR) };
            }
            else if (v.length > AI_TOOL_LOG_MAX_STR) {
                out[k] = truncateForToolLog(v, AI_TOOL_LOG_MAX_STR);
            }
            else {
                out[k] = v;
            }
        }
        else {
            out[k] = v;
        }
    }
    return out;
}
/**
 * 工具返回摘要：条数、success、截断 message；不输出大段正文/base64。
 */
function summarizeToolResultForLog(toolName, result) {
    void toolName;
    if (result == null) {
        return { result: 'null' };
    }
    if (typeof result !== 'object' || Array.isArray(result)) {
        return { type: typeof result };
    }
    const r = result;
    const s = {};
    if ('success' in r)
        s.success = r.success;
    if (typeof r.message === 'string') {
        s.message = truncateForToolLog(r.message, AI_TOOL_LOG_MAX_MSG);
    }
    if (typeof r.total === 'number')
        s.total = r.total;
    if (Array.isArray(r.items))
        s.items = r.items.length;
    if (Array.isArray(r.files))
        s.files = r.files.length;
    if (r.todo && typeof r.todo === 'object' && r.todo.id != null)
        s.todoId = String(r.todo.id);
    if (r.entry && typeof r.entry === 'object' && r.entry.id != null)
        s.entryId = String(r.entry.id);
    if (typeof r.id === 'string')
        s.id = r.id;
    if (typeof r.imageUrl === 'string') {
        const u = r.imageUrl;
        s.hasImageUrl = true;
        s.imageUrlPreview = u.startsWith('data:') ? `data:…(${u.length} chars)` : truncateForToolLog(u, 120);
    }
    if (typeof r.imageData === 'string') {
        s.imageDataChars = r.imageData.length;
    }
    if (typeof r.content === 'string') {
        s.contentChars = r.content.length;
    }
    return s;
}
function logAiToolLine(payload) {
    if (!aiToolLogEnabled())
        return;
    try {
        console.log('[ai-tool]', JSON.stringify(payload));
    }
    catch {
        console.log('[ai-tool]', payload);
    }
}
/**
 * 执行工具调用（含核心数据日志：入参摘要、结果摘要、耗时 ms）
 */
async function executeToolCall(toolName, args, userId) {
    const t0 = Date.now();
    logAiToolLine({
        event: 'invoke',
        toolName,
        userId,
        args: summarizeToolArgsForLog(toolName, args),
    });
    const result = await executeToolCallDispatch(toolName, args, userId);
    logAiToolLine({
        event: 'done',
        toolName,
        userId,
        ms: Date.now() - t0,
        result: summarizeToolResultForLog(toolName, result),
    });
    return result;
}
async function executeToolCallDispatch(toolName, args, userId) {
    try {
        switch (toolName) {
            // 待办事项工具
            case 'createTodo': {
                const { text, priority = 'normal', dueDate } = args;
                const id = Date.now().toString();
                await db_2.todoQueries.insert(id, text, 0, priority, dueDate || null, userId);
                const todo = await db_2.todoQueries.findById(id, userId);
                return {
                    success: true,
                    todo: {
                        id: todo.id,
                        text: todo.text,
                        completed: Boolean(todo.completed),
                        priority: todo.priority,
                        dueDate: todo.due_date,
                    },
                    message: `已创建待办事项: ${text}`,
                };
            }
            case 'searchTodos': {
                const { keyword, status = 'all' } = args;
                let todos;
                if (keyword) {
                    todos = await db_2.todoQueries.search(keyword, 50, 0, userId);
                }
                else {
                    todos = await db_2.todoQueries.findAll(50, 0, userId);
                }
                // 按状态筛选
                const filteredTodos = status === 'all'
                    ? todos
                    : todos.filter((t) => status === 'completed' ? t.completed : !t.completed);
                return {
                    success: true,
                    items: filteredTodos.map((t) => ({
                        id: t.id,
                        text: t.text,
                        completed: Boolean(t.completed),
                        priority: t.priority,
                        dueDate: t.due_date,
                    })),
                    total: filteredTodos.length,
                    message: `找到 ${filteredTodos.length} 个任务`,
                };
            }
            case 'updateTodo': {
                const { targetText, newText, priority, completed, dueDate } = args;
                // 搜索目标任务
                const todos = await db_2.todoQueries.search(targetText, 10, 0, userId);
                if (todos.length === 0) {
                    return { success: false, message: `未找到任务: ${targetText}` };
                }
                const todo = todos[0];
                const updatedText = newText ?? todo.text;
                const updatedCompleted = completed !== undefined ? (completed ? 1 : 0) : todo.completed;
                const updatedPriority = priority ?? todo.priority;
                const updatedDueDate = dueDate !== undefined ? dueDate : todo.due_date;
                await db_2.todoQueries.update(todo.id, updatedText, updatedCompleted, updatedPriority, updatedDueDate, userId);
                // 获取更新后的待办
                const updatedTodo = await db_2.todoQueries.findById(todo.id, userId);
                return {
                    success: true,
                    message: `已更新任务: ${todo.text}`,
                    todo: updatedTodo ? {
                        id: updatedTodo.id,
                        text: updatedTodo.text,
                        completed: updatedTodo.completed === 1,
                        priority: updatedTodo.priority,
                        dueDate: updatedTodo.due_date,
                    } : null,
                };
            }
            case 'deleteTodo': {
                const { targetText } = args;
                // 搜索目标任务
                const todos = await db_2.todoQueries.search(targetText, 10, 0, userId);
                if (todos.length === 0) {
                    return { success: false, message: `未找到任务: ${targetText}` };
                }
                const todo = todos[0];
                const deletedId = todo.id;
                await db_2.todoQueries.delete(todo.id, userId);
                return {
                    success: true,
                    message: `已删除任务: ${todo.text}`,
                    id: deletedId,
                };
            }
            // 日记工具
            case 'createDiaryEntry': {
                const { title = '未命名灵感', content, tags } = args;
                const id = Date.now().toString();
                const tagsJson = tags ? JSON.stringify(tags) : null;
                await db_2.diaryQueries.insert(id, title, content, tagsJson, userId);
                const entry = await db_2.diaryQueries.findById(id, userId);
                return {
                    success: true,
                    message: `已创建日记: ${title}`,
                    entry: {
                        id: entry.id,
                        title: entry.title,
                        content: entry.content,
                        tags: entry.tags ? JSON.parse(entry.tags) : [],
                        createdAt: entry.created_at,
                    },
                };
            }
            case 'searchDiaryEntries': {
                const { keyword } = args;
                let entries;
                if (keyword) {
                    entries = await db_2.diaryQueries.search(keyword, 50, 0, userId);
                }
                else {
                    entries = await db_2.diaryQueries.findAll(50, 0, userId);
                }
                return {
                    success: true,
                    items: entries.map((e) => ({
                        id: e.id,
                        title: e.title,
                        content: e.content,
                        tags: e.tags ? JSON.parse(e.tags) : [],
                        createdAt: e.created_at,
                    })),
                    total: entries.length,
                    message: `找到 ${entries.length} 条日记`,
                };
            }
            case 'updateDiaryEntry': {
                const { targetTitle, newTitle, newContent, newTags } = args;
                // 搜索目标日记
                const entries = await db_2.diaryQueries.search(targetTitle, 10, 0, userId);
                if (entries.length === 0) {
                    return { success: false, message: `未找到日记: ${targetTitle}` };
                }
                const entry = entries[0];
                const tagsJson = newTags ? JSON.stringify(newTags) : entry.tags;
                const finalTitle = newTitle ?? entry.title;
                const finalContent = newContent ?? entry.content;
                await db_2.diaryQueries.update(entry.id, finalTitle, finalContent, tagsJson, userId);
                // 获取更新后的日记
                const updatedEntry = await db_2.diaryQueries.findById(entry.id, userId);
                return {
                    success: true,
                    message: `已更新日记: ${entry.title}`,
                    entry: updatedEntry ? {
                        id: updatedEntry.id,
                        title: updatedEntry.title,
                        content: updatedEntry.content,
                        tags: updatedEntry.tags ? JSON.parse(updatedEntry.tags) : [],
                        createdAt: updatedEntry.created_at,
                    } : null,
                };
            }
            case 'deleteDiaryEntry': {
                const { targetTitle } = args;
                // 搜索目标日记
                const entries = await db_2.diaryQueries.search(targetTitle, 10, 0, userId);
                if (entries.length === 0) {
                    return { success: false, message: `未找到日记: ${targetTitle}` };
                }
                const entry = entries[0];
                const deletedId = entry.id;
                await db_2.diaryQueries.delete(entry.id, userId);
                return {
                    success: true,
                    message: `已删除日记: ${entry.title}`,
                    id: deletedId,
                };
            }
            // 文件工具 - 委托给 agent-tools-system（独立项目）
            case 'searchLocalFolders':
                return await (0, toolRegistry_1.executeRegisteredToolCall)(toolName, args, { userId });
            case 'searchLocalFiles':
            case 'searchLocalImages':
            case 'readLocalImage':
            case 'readLocalFile':
            case 'deleteLocalFile':
            case 'writeLocalFile':
                return await (0, agentToolsSystemClient_1.executeAgentToolViaSystem)(toolName, args, userId);
            // 图像生成工具 - 当前本地部署尚未接入本地生图服务。
            case 'generateImage': {
                void args;
                return {
                    success: false,
                    message: '本地生图服务未配置',
                };
            }
            default:
                return {
                    success: false,
                    message: `未知工具: ${toolName}`,
                };
        }
    }
    catch (error) {
        return {
            success: false,
            message: `工具执行失败: ${error.message}`,
        };
    }
}
//# sourceMappingURL=chatService.js.map