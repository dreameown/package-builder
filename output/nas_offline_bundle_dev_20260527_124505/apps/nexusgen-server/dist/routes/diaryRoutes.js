"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = __importDefault(require("express"));
const db_2 = require("../database/db");
const authMiddleware_1 = require("../middleware/authMiddleware");
const router = express_1.default.Router();
// 确保数据库初始化
(0, db_2.initDatabase)().catch(console.error);
// 应用认证中间件
router.use(authMiddleware_1.authMiddleware);
// 获取所有日记
router.get('/', async (req, res) => {
    try {
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 100;
        const offset = (page - 1) * limit;
        const userId = req.user.userId;
        const entries = await db_2.diaryQueries.findAll(limit, offset, userId);
        const total = await db_2.diaryQueries.count(userId);
        res.json({
            items: entries.map(e => ({
                id: e.id,
                title: e.title,
                content: e.content,
                tags: e.tags ? JSON.parse(e.tags) : undefined,
                createdAt: e.created_at,
                updatedAt: e.updated_at,
            })),
            total,
            page,
            limit,
        });
    }
    catch (error) {
        console.error('获取日记错误:', error);
        res.status(500).json({ error: error.message || '获取日记失败' });
    }
});
// 搜索日记
router.get('/search', async (req, res) => {
    try {
        const q = req.query.q;
        if (!q) {
            res.status(400).json({ error: '搜索关键词不能为空' });
            return;
        }
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 50;
        const offset = (page - 1) * limit;
        const userId = req.user.userId;
        const entries = await db_2.diaryQueries.search(q, limit, offset, userId);
        res.json({
            items: entries.map(e => ({
                id: e.id,
                title: e.title,
                content: e.content,
                tags: e.tags ? JSON.parse(e.tags) : undefined,
                similarity: e.similarity,
                createdAt: e.created_at,
                updatedAt: e.updated_at,
            })),
            total: entries.length,
        });
    }
    catch (error) {
        console.error('搜索日记错误:', error);
        res.status(500).json({ error: error.message || '搜索失败' });
    }
});
// 创建日记
router.post('/', async (req, res) => {
    try {
        const { title, content, tags } = req.body;
        const userId = req.user.userId;
        if (!content) {
            res.status(400).json({ error: '日记内容不能为空' });
            return;
        }
        const id = Date.now().toString();
        const tagsJson = tags ? JSON.stringify(tags) : null;
        await db_2.diaryQueries.insert(id, title || '未命名灵感', content, tagsJson, userId);
        const entry = await db_2.diaryQueries.findById(id, userId);
        res.status(201).json({
            id: entry.id,
            title: entry.title,
            content: entry.content,
            tags: entry.tags ? JSON.parse(entry.tags) : undefined,
            createdAt: entry.created_at,
            updatedAt: entry.updated_at,
        });
    }
    catch (error) {
        console.error('创建日记错误:', error);
        res.status(500).json({ error: error.message || '创建日记失败' });
    }
});
// 更新日记
router.patch('/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const userId = req.user.userId;
        const existing = await db_2.diaryQueries.findById(id, userId);
        if (!existing) {
            res.status(404).json({ error: '日记不存在' });
            return;
        }
        const { title, content, tags } = req.body;
        const tagsJson = tags !== undefined ? (tags ? JSON.stringify(tags) : null) : existing.tags;
        await db_2.diaryQueries.update(id, title ?? existing.title, content ?? existing.content, tagsJson, userId);
        const entry = await db_2.diaryQueries.findById(id, userId);
        res.json({
            id: entry.id,
            title: entry.title,
            content: entry.content,
            tags: entry.tags ? JSON.parse(entry.tags) : undefined,
            createdAt: entry.created_at,
            updatedAt: entry.updated_at,
        });
    }
    catch (error) {
        console.error('更新日记错误:', error);
        res.status(500).json({ error: error.message || '更新日记失败' });
    }
});
// 删除日记
router.delete('/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const userId = req.user.userId;
        const existing = await db_2.diaryQueries.findById(id, userId);
        if (!existing) {
            res.status(404).json({ error: '日记不存在' });
            return;
        }
        await db_2.diaryQueries.delete(id, userId);
        res.json({ message: '删除成功' });
    }
    catch (error) {
        console.error('删除日记错误:', error);
        res.status(500).json({ error: error.message || '删除日记失败' });
    }
});
exports.default = router;
//# sourceMappingURL=diaryRoutes.js.map