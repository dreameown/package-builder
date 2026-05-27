"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = __importDefault(require("express"));
const uuid_2 = require("uuid");
const authMiddleware_1 = require("../middleware/authMiddleware");
const db_2 = require("../database/db");
const visibilityResolver_1 = require("../services/visibilityResolver");
const router = express_1.default.Router();
// 管理接口：仅管理员可用
router.use(authMiddleware_1.authMiddleware, (0, authMiddleware_1.requireAnyCapability)(['user_manage']));
/**
 * 列出用户组
 * GET /api/groups
 */
router.get('/', async (_req, res) => {
    try {
        const groups = await db_2.groupQueries.list();
        res.json({ groups });
    }
    catch (e) {
        res.status(500).json({ error: e?.message || 'list groups failed' });
    }
});
/**
 * 创建用户组
 * POST /api/groups
 * body: { name }
 */
router.post('/', async (req, res) => {
    try {
        const name = String(req.body?.name || '').trim();
        if (!name) {
            res.status(400).json({ error: 'name is required' });
            return;
        }
        const id = (0, uuid_2.v4)();
        await db_2.groupQueries.create(id, name);
        (0, visibilityResolver_1.invalidateVisibilityTokenCache)();
        res.status(201).json({ id, name });
    }
    catch (e) {
        const msg = e?.message || 'create group failed';
        // better-sqlite3 unique constraint
        if (String(msg).toLowerCase().includes('unique')) {
            res.status(409).json({ error: 'GROUP_NAME_EXISTS' });
            return;
        }
        res.status(500).json({ error: msg });
    }
});
/**
 * 重命名用户组
 * PATCH /api/groups/:id
 * body: { name }
 */
router.patch('/:id', async (req, res) => {
    try {
        const id = String(req.params.id || '').trim();
        const name = String(req.body?.name || '').trim();
        if (!id) {
            res.status(400).json({ error: 'id is required' });
            return;
        }
        if (!name) {
            res.status(400).json({ error: 'name is required' });
            return;
        }
        await db_2.groupQueries.rename(id, name);
        (0, visibilityResolver_1.invalidateVisibilityTokenCache)();
        res.json({ id, name });
    }
    catch (e) {
        const msg = e?.message || 'rename group failed';
        if (String(msg).toLowerCase().includes('unique')) {
            res.status(409).json({ error: 'GROUP_NAME_EXISTS' });
            return;
        }
        res.status(500).json({ error: msg });
    }
});
/**
 * 删除用户组（会级联删除成员关系）
 * DELETE /api/groups/:id
 */
router.delete('/:id', async (req, res) => {
    try {
        const id = String(req.params.id || '').trim();
        if (!id) {
            res.status(400).json({ error: 'id is required' });
            return;
        }
        await db_2.groupQueries.delete(id);
        (0, visibilityResolver_1.invalidateVisibilityTokenCache)();
        res.json({ status: 'ok' });
    }
    catch (e) {
        res.status(500).json({ error: e?.message || 'delete group failed' });
    }
});
/**
 * 获取组成员
 * GET /api/groups/:id/members
 */
router.get('/:id/members', async (req, res) => {
    try {
        const id = String(req.params.id || '').trim();
        if (!id) {
            res.status(400).json({ error: 'id is required' });
            return;
        }
        const members = await db_2.groupQueries.listMembers(id);
        res.json({ members: members.map(m => String(m.user_id)) });
    }
    catch (e) {
        res.status(500).json({ error: e?.message || 'list members failed' });
    }
});
/**
 * 批量设置组成员（覆盖）
 * PUT /api/groups/:id/members
 * body: { userIds: string[] }
 */
router.put('/:id/members', async (req, res) => {
    try {
        const id = String(req.params.id || '').trim();
        const userIds = Array.isArray(req.body?.userIds) ? req.body.userIds.map(String) : [];
        if (!id) {
            res.status(400).json({ error: 'id is required' });
            return;
        }
        const before = new Set((await db_2.groupQueries.listMembers(id)).map(r => String(r.user_id)));
        const after = new Set(userIds.filter(Boolean));
        for (const u of before) {
            if (!after.has(u))
                await db_2.groupQueries.removeUser(u, id);
        }
        for (const u of after) {
            if (!before.has(u))
                await db_2.groupQueries.addUser(u, id);
        }
        (0, visibilityResolver_1.invalidateVisibilityTokenCache)();
        res.json({ status: 'ok' });
    }
    catch (e) {
        res.status(500).json({ error: e?.message || 'set members failed' });
    }
});
/**
 * 列出某用户所属组
 * GET /api/groups/user/:userId
 */
router.get('/user/:userId', async (req, res) => {
    try {
        const userId = String(req.params.userId || '').trim();
        if (!userId) {
            res.status(400).json({ error: 'userId is required' });
            return;
        }
        const rows = await db_2.groupQueries.listUserGroups(userId);
        res.json({ groupIds: rows.map(r => String(r.group_id)) });
    }
    catch (e) {
        res.status(500).json({ error: e?.message || 'list user groups failed' });
    }
});
exports.default = router;
//# sourceMappingURL=groupRoutes.js.map