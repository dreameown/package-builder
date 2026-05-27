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
router.use(authMiddleware_1.authMiddleware, (0, authMiddleware_1.requireAnyCapability)(['user_manage']));
function normalizePrefix(p) {
    const s = String(p || '').trim().replace(/\\/g, '/');
    if (!s)
        return '';
    return s.startsWith('/') ? s.slice(1) : s;
}
router.get('/visibility-token-stats', (_req, res) => {
    res.json({ ok: true, stats: (0, visibilityResolver_1.visibilityTokenResolverStats)() });
});
/**
 * 列出某主体的路径 ACL（按前缀长度倒序）
 * GET /api/admin/path-acls?principalType=user|group&principalId=<id>
 */
router.get('/', async (req, res) => {
    try {
        const principalTypeRaw = String(req.query.principalType || '').trim();
        const principalId = String(req.query.principalId || '').trim();
        const principalType = principalTypeRaw === 'group' ? 'group' : principalTypeRaw === 'user' ? 'user' : null;
        if (!principalType) {
            res.status(400).json({ error: 'principalType must be user|group' });
            return;
        }
        if (!principalId) {
            res.status(400).json({ error: 'principalId is required' });
            return;
        }
        const rows = await db_2.pathAclQueries.listByPrincipal(principalType, principalId);
        res.json({ rules: rows });
    }
    catch (e) {
        res.status(500).json({ error: e?.message || 'list path acls failed' });
    }
});
/**
 * 创建/更新一条路径 ACL
 * POST /api/admin/path-acls
 * body: { id?, principalType, principalId, pathPrefix, mask }
 */
router.post('/', async (req, res) => {
    try {
        const id = String(req.body?.id || '').trim() || (0, uuid_2.v4)();
        const principalTypeRaw = String(req.body?.principalType || '').trim();
        const principalId = String(req.body?.principalId || '').trim();
        const principalType = principalTypeRaw === 'group' ? 'group' : principalTypeRaw === 'user' ? 'user' : null;
        const pathPrefix = normalizePrefix(String(req.body?.pathPrefix || ''));
        const mask = Number(req.body?.mask ?? 0);
        if (!principalType) {
            res.status(400).json({ error: 'principalType must be user|group' });
            return;
        }
        if (!principalId) {
            res.status(400).json({ error: 'principalId is required' });
            return;
        }
        if (mask < 0 || !Number.isFinite(mask)) {
            res.status(400).json({ error: 'mask is invalid' });
            return;
        }
        await db_2.pathAclQueries.upsert(id, principalType, principalId, pathPrefix, mask);
        (0, visibilityResolver_1.invalidateVisibilityTokenCache)();
        res.json({ status: 'ok', id, principalType, principalId, pathPrefix, mask });
    }
    catch (e) {
        res.status(500).json({ error: e?.message || 'upsert path acl failed' });
    }
});
/**
 * 删除一条路径 ACL
 * DELETE /api/admin/path-acls/:id
 */
router.delete('/:id', async (req, res) => {
    try {
        const id = String(req.params.id || '').trim();
        if (!id) {
            res.status(400).json({ error: 'id is required' });
            return;
        }
        await db_2.pathAclQueries.delete(id);
        (0, visibilityResolver_1.invalidateVisibilityTokenCache)();
        res.json({ status: 'ok' });
    }
    catch (e) {
        res.status(500).json({ error: e?.message || 'delete path acl failed' });
    }
});
exports.default = router;
//# sourceMappingURL=pathAclRoutes.js.map