"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = __importDefault(require("express"));
const uuid_2 = require("uuid");
const authMiddleware_1 = require("../middleware/authMiddleware");
const db_2 = require("../database/db");
const router = express_1.default.Router();
// 管理接口：仅管理员可用
router.use(authMiddleware_1.authMiddleware, (0, authMiddleware_1.requireAnyCapability)(['user_manage']));
// mask: 1=read, 2=write, 4=delete, 8=admin
function normalizePrefix(p) {
    const s = String(p || '').trim().replace(/\\/g, '/');
    if (!s)
        return '';
    return s.startsWith('/') ? s.slice(1) : s;
}
/**
 * 列出某用户的目录 ACL（按前缀长度倒序）
 * GET /api/admin/dir-acls?userId=<id>
 */
router.get('/', async (req, res) => {
    try {
        const userId = String(req.query.userId || '').trim();
        if (!userId) {
            res.status(400).json({ error: 'userId is required' });
            return;
        }
        const rows = await db_2.dirAclQueries.listByUser(userId);
        res.json({ rules: rows });
    }
    catch (err) {
        res.status(500).json({ error: err?.message || 'list dir acls failed' });
    }
});
/**
 * 创建/更新一条目录 ACL
 * POST /api/admin/dir-acls
 * body: { id?, userId, pathPrefix, mask }
 */
router.post('/', async (req, res) => {
    try {
        const id = String(req.body?.id || '').trim() || (0, uuid_2.v4)();
        const userId = String(req.body?.userId || '').trim();
        const pathPrefixRaw = String(req.body?.pathPrefix || '');
        const mask = Number(req.body?.mask ?? 0);
        const pathPrefix = normalizePrefix(pathPrefixRaw);
        if (!userId) {
            res.status(400).json({ error: 'userId is required' });
            return;
        }
        if (mask < 0 || !Number.isFinite(mask)) {
            res.status(400).json({ error: 'mask is invalid' });
            return;
        }
        await db_2.dirAclQueries.upsert(id, userId, pathPrefix, mask);
        res.json({ status: 'ok', id, userId, pathPrefix, mask });
    }
    catch (err) {
        res.status(500).json({ error: err?.message || 'upsert dir acl failed' });
    }
});
/**
 * 删除一条目录 ACL
 * DELETE /api/admin/dir-acls/:id
 */
router.delete('/:id', async (req, res) => {
    try {
        const id = String(req.params.id || '').trim();
        if (!id) {
            res.status(400).json({ error: 'id is required' });
            return;
        }
        await db_2.dirAclQueries.delete(id);
        res.json({ status: 'ok' });
    }
    catch (err) {
        res.status(500).json({ error: err?.message || 'delete dir acl failed' });
    }
});
exports.default = router;
//# sourceMappingURL=dirAclRoutes.js.map