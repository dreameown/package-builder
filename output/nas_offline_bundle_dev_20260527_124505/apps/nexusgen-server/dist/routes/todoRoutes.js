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
// 获取所有待办事项
router.get('/', async (req, res) => {
    try {
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 100;
        const offset = (page - 1) * limit;
        const userId = req.user.userId;
        console.log('[TODO GET] 获取待办事项列表, page:', page, 'limit:', limit, 'userId:', userId);
        const todos = await db_2.todoQueries.findAll(limit, offset, userId);
        const total = await db_2.todoQueries.count(userId);
        console.log('[TODO GET] 从数据库获取到', todos.length, '条记录, 总数:', total);
        res.json({
            items: todos.map(t => ({
                id: t.id,
                text: t.text,
                completed: Boolean(t.completed),
                priority: t.priority,
                dueDate: t.due_date,
                createdAt: t.created_at,
                updatedAt: t.updated_at,
            })),
            total,
            page,
            limit,
        });
    }
    catch (error) {
        console.error('获取待办事项错误:', error);
        res.status(500).json({ error: error.message || '获取待办事项失败' });
    }
});
// 搜索待办事项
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
        const todos = await db_2.todoQueries.search(q, limit, offset, userId);
        res.json({
            items: todos.map(t => ({
                id: t.id,
                text: t.text,
                completed: Boolean(t.completed),
                priority: t.priority,
                dueDate: t.due_date,
                similarity: t.similarity,
                createdAt: t.created_at,
                updatedAt: t.updated_at,
            })),
            total: todos.length,
        });
    }
    catch (error) {
        console.error('搜索待办事项错误:', error);
        res.status(500).json({ error: error.message || '搜索失败' });
    }
});
// 创建待办事项
router.post('/', async (req, res) => {
    try {
        const { text, priority = 'normal', dueDate } = req.body;
        const userId = req.user.userId;
        console.log('[TODO CREATE] 收到创建请求:', { text, priority, dueDate, userId });
        if (!text) {
            res.status(400).json({ error: '待办事项内容不能为空' });
            return;
        }
        const id = Date.now().toString();
        console.log('[TODO CREATE] 生成ID:', id);
        await db_2.todoQueries.insert(id, text, 0, priority, dueDate || null, userId);
        console.log('[TODO CREATE] 插入数据库完成');
        const todo = await db_2.todoQueries.findById(id, userId);
        console.log('[TODO CREATE] 从数据库读取验证:', todo);
        res.status(201).json({
            id: todo.id,
            text: todo.text,
            completed: Boolean(todo.completed),
            priority: todo.priority,
            dueDate: todo.due_date,
            createdAt: todo.created_at,
            updatedAt: todo.updated_at,
        });
    }
    catch (error) {
        console.error('创建待办事项错误:', error);
        res.status(500).json({ error: error.message || '创建待办事项失败' });
    }
});
// 更新待办事项
router.patch('/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const userId = req.user.userId;
        const existing = await db_2.todoQueries.findById(id, userId);
        if (!existing) {
            res.status(404).json({ error: '待办事项不存在' });
            return;
        }
        const { text, completed, priority, dueDate } = req.body;
        await db_2.todoQueries.update(id, text ?? existing.text, completed !== undefined ? (completed ? 1 : 0) : existing.completed, priority ?? existing.priority, dueDate !== undefined ? dueDate : existing.due_date, userId);
        const todo = await db_2.todoQueries.findById(id, userId);
        res.json({
            id: todo.id,
            text: todo.text,
            completed: Boolean(todo.completed),
            priority: todo.priority,
            dueDate: todo.due_date,
            createdAt: todo.created_at,
            updatedAt: todo.updated_at,
        });
    }
    catch (error) {
        console.error('更新待办事项错误:', error);
        res.status(500).json({ error: error.message || '更新待办事项失败' });
    }
});
// 删除待办事项
router.delete('/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const userId = req.user.userId;
        const existing = await db_2.todoQueries.findById(id, userId);
        if (!existing) {
            res.status(404).json({ error: '待办事项不存在' });
            return;
        }
        await db_2.todoQueries.delete(id, userId);
        res.json({ message: '删除成功' });
    }
    catch (error) {
        console.error('删除待办事项错误:', error);
        res.status(500).json({ error: error.message || '删除待办事项失败' });
    }
});
exports.default = router;
//# sourceMappingURL=todoRoutes.js.map