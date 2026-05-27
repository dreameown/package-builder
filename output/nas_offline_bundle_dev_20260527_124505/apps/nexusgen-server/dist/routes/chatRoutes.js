"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = __importDefault(require("express"));
const db_2 = require("../database/db");
const authMiddleware_1 = require("../middleware/authMiddleware");
const graphMemoryClient_1 = require("../services/graphMemoryClient");
const router = express_1.default.Router();
// 确保数据库初始化
(0, db_2.initDatabase)().catch(console.error);
// 所有聊天路由都需要认证
router.use(authMiddleware_1.authMiddleware);
function parseMessages(raw) {
    if (!raw)
        return [];
    try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    }
    catch {
        return [];
    }
}
function wantsFullMessages(value) {
    if (Array.isArray(value))
        return wantsFullMessages(value[0]);
    return String(value ?? '').toLowerCase() === 'true';
}
function maybeSummarizeChatMemory(userId, sessionId, messages) {
    const normalized = (0, graphMemoryClient_1.normalizeMessagesForGraphMemory)(messages);
    const userTurnCount = normalized.filter((m) => m.role === 'user').length;
    if (!(0, graphMemoryClient_1.shouldSummarizeByConfiguredUserTurns)(userId, sessionId, userTurnCount))
        return;
    const recentMessages = normalized.slice(-30);
    void (0, graphMemoryClient_1.summarizeChatToGraphMemory)({
        userId,
        sessionId,
        messages: recentMessages,
        maxMessages: 30,
        visibility: 'private',
    }).catch((err) => {
        console.warn('[chat.memory] summarize failed:', err?.message || err);
    });
}
// 获取当前用户的所有聊天会话
router.get('/', async (req, res) => {
    try {
        const userId = req.user?.userId;
        if (!userId) {
            res.status(401).json({ error: '未授权' });
            return;
        }
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 50;
        const offset = (page - 1) * limit;
        const includeMessages = wantsFullMessages(req.query.includeMessages);
        const sessions = includeMessages
            ? await db_2.chatSessionQueries.findByUserId(userId, limit, offset)
            : await db_2.chatSessionQueries.findSummariesByUserId(userId, limit, offset);
        const total = await db_2.chatSessionQueries.countByUserId(userId);
        res.json({
            items: sessions.map(s => {
                const messages = includeMessages ? parseMessages(s.messages) : [];
                return {
                    id: s.id,
                    title: s.title,
                    ...(includeMessages ? { messages } : {}),
                    messageCount: includeMessages ? messages.length : Number(s.message_count || 0),
                    createdAt: s.created_at,
                    updatedAt: s.updated_at,
                };
            }),
            total,
            page,
            limit,
        });
    }
    catch (error) {
        console.error('获取聊天会话错误:', error);
        res.status(500).json({ error: error.message || '获取聊天会话失败' });
    }
});
// 获取单个聊天会话
router.get('/:id', async (req, res) => {
    try {
        const userId = req.user?.userId;
        if (!userId) {
            res.status(401).json({ error: '未授权' });
            return;
        }
        const { id } = req.params;
        const session = await db_2.chatSessionQueries.findByIdAndUserId(id, userId);
        if (!session) {
            res.status(404).json({ error: '会话不存在' });
            return;
        }
        res.json({
            id: session.id,
            title: session.title,
            messages: JSON.parse(session.messages),
            createdAt: session.created_at,
            updatedAt: session.updated_at,
        });
    }
    catch (error) {
        console.error('获取聊天会话错误:', error);
        res.status(500).json({ error: error.message || '获取聊天会话失败' });
    }
});
// 创建或更新聊天会话
router.post('/', async (req, res) => {
    try {
        const userId = req.user?.userId;
        if (!userId) {
            res.status(401).json({ error: '未授权' });
            return;
        }
        const { id, title, messages } = req.body;
        if (!messages || !Array.isArray(messages)) {
            res.status(400).json({ error: '消息列表不能为空' });
            return;
        }
        // 自动生成标题：取第一条用户消息的前 20 个字符
        const autoTitle = title || (() => {
            const userMsg = messages.find((m) => m.role === 'user');
            if (!userMsg || !userMsg.text)
                return '新对话';
            const content = userMsg.text.replace(/\n/g, ' ').trim();
            return content.length > 20 ? `${content.substring(0, 20)}...` : content;
        })();
        const messagesJson = JSON.stringify(messages);
        // chat_sessions.user_id 有外键约束：必须先确保 users(id) 存在。
        // cloud/gateway 模式下，userId 可能来自中心鉴权并未写入本地 users 表；这里按需补齐最小记录。
        try {
            const existingUser = await db_2.userQueries.findById(userId);
            if (!existingUser) {
                const username = String(req.user?.username || userId);
                const role = String(req.user?.role || 'user');
                // password_hash 仅用于本地账号体系；网关透传用户无需密码，留空即可。
                await db_2.userQueries.insert(userId, username, '', role);
            }
        }
        catch (e) {
            // 如果并发导致重复插入，继续执行保存会话（后续 insert/update 仍可能失败并返回错误）
        }
        if (id) {
            // 检查会话是否存在且属于当前用户
            const existing = await db_2.chatSessionQueries.findByIdAndUserId(id, userId);
            if (existing) {
                // 更新现有会话
                await db_2.chatSessionQueries.update(id, autoTitle, messagesJson);
                maybeSummarizeChatMemory(userId, id, messages);
                const updated = await db_2.chatSessionQueries.findById(id);
                res.json({
                    id: updated.id,
                    title: updated.title,
                    messages: JSON.parse(updated.messages),
                    createdAt: updated.created_at,
                    updatedAt: updated.updated_at,
                });
                return;
            }
        }
        // 创建新会话
        const newId = id || Date.now().toString();
        await db_2.chatSessionQueries.insert(newId, userId, autoTitle, messagesJson);
        maybeSummarizeChatMemory(userId, newId, messages);
        const session = await db_2.chatSessionQueries.findById(newId);
        res.status(201).json({
            id: session.id,
            title: session.title,
            messages: JSON.parse(session.messages),
            createdAt: session.created_at,
            updatedAt: session.updated_at,
        });
    }
    catch (error) {
        console.error('保存聊天会话错误:', error);
        res.status(500).json({ error: error.message || '保存聊天会话失败' });
    }
});
// 更新聊天会话标题
router.patch('/:id', async (req, res) => {
    try {
        const userId = req.user?.userId;
        if (!userId) {
            res.status(401).json({ error: '未授权' });
            return;
        }
        const { id } = req.params;
        const { title } = req.body;
        const existing = await db_2.chatSessionQueries.findByIdAndUserId(id, userId);
        if (!existing) {
            res.status(404).json({ error: '会话不存在' });
            return;
        }
        await db_2.chatSessionQueries.update(id, title || existing.title, existing.messages);
        const session = await db_2.chatSessionQueries.findById(id);
        res.json({
            id: session.id,
            title: session.title,
            messages: JSON.parse(session.messages),
            createdAt: session.created_at,
            updatedAt: session.updated_at,
        });
    }
    catch (error) {
        console.error('更新聊天会话错误:', error);
        res.status(500).json({ error: error.message || '更新聊天会话失败' });
    }
});
// 删除聊天会话
router.delete('/:id', async (req, res) => {
    try {
        const userId = req.user?.userId;
        if (!userId) {
            res.status(401).json({ error: '未授权' });
            return;
        }
        const { id } = req.params;
        const existing = await db_2.chatSessionQueries.findByIdAndUserId(id, userId);
        if (!existing) {
            res.status(404).json({ error: '会话不存在' });
            return;
        }
        await db_2.chatSessionQueries.delete(id);
        res.json({ message: '删除成功' });
    }
    catch (error) {
        console.error('删除聊天会话错误:', error);
        res.status(500).json({ error: error.message || '删除聊天会话失败' });
    }
});
exports.default = router;
//# sourceMappingURL=chatRoutes.js.map