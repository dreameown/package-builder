"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = __importDefault(require("express"));
const authMiddleware_1 = require("../middleware/authMiddleware");
const db_2 = require("../database/db");
const nasLocalAclClient_1 = require("../services/nasLocalAclClient");
const permissionsService_1 = require("../services/permissionsService");
const visibilityResolver_1 = require("../services/visibilityResolver");
const router = express_1.default.Router();
router.use(authMiddleware_1.authMiddleware);
router.use((0, authMiddleware_1.requireCapabilityByMethod)({
    GET: ['file_read', 'media_read'],
    HEAD: ['file_read', 'media_read'],
    POST: ['file_write'],
    DELETE: ['file_write', 'file_delete'],
}));
function normalizePathPrefix(p) {
    return String(p || '').trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
}
function normalizePrincipalType(v) {
    const s = String(v || '').trim();
    if (s === 'user' || s === 'group')
        return s;
    return null;
}
function ownerUserIdFromLogicalPath(pathPrefix) {
    const parts = normalizePathPrefix(pathPrefix).split('/').filter(Boolean);
    const idx = parts.indexOf('users');
    if (idx >= 0 && parts[idx + 1])
        return parts[idx + 1];
    return '';
}
function shareRuleId(principalType, principalId, pathPrefix) {
    return `share:${principalType}:${principalId}:${pathPrefix}`;
}
function maskToPermissions(mask) {
    const out = [];
    if (mask & permissionsService_1.Perm.Read)
        out.push('read');
    if (mask & permissionsService_1.Perm.Write)
        out.push('write');
    if (mask & permissionsService_1.Perm.Delete)
        out.push('delete');
    if (mask & permissionsService_1.Perm.Admin)
        out.push('admin');
    return out;
}
function parseMask(input, isAdmin) {
    if (input?.mask !== undefined) {
        const mask = Number(input.mask);
        if (!Number.isFinite(mask) || mask < 0)
            return NaN;
        if (!isAdmin && (mask & (permissionsService_1.Perm.Delete | permissionsService_1.Perm.Admin)) !== 0)
            return NaN;
        return mask;
    }
    const permissions = Array.isArray(input?.permissions) ? input.permissions.map((p) => String(p).trim()) : ['read'];
    let mask = 0;
    for (const p of permissions) {
        if (p === 'read')
            mask |= permissionsService_1.Perm.Read;
        else if (p === 'write')
            mask |= permissionsService_1.Perm.Write;
        else if (p === 'delete' && isAdmin)
            mask |= permissionsService_1.Perm.Delete;
        else if (p === 'admin' && isAdmin)
            mask |= permissionsService_1.Perm.Admin;
        else
            return NaN;
    }
    return mask;
}
function requireManageShare(req, pathPrefix) {
    const userId = String(req.user?.userId || '').trim();
    const ownerUserId = ownerUserIdFromLogicalPath(pathPrefix);
    const isAdmin = req.user?.role === 'admin';
    if (!pathPrefix) {
        const err = new Error('path is required');
        err.status = 400;
        throw err;
    }
    if (!isAdmin && (!ownerUserId || ownerUserId !== userId)) {
        const err = new Error('only owner or admin can manage sharing for this path');
        err.status = 403;
        throw err;
    }
}
function serializeRule(row) {
    const mask = Number(row?.mask || 0);
    return {
        id: String(row?.id || ''),
        principalType: String(row?.principal_type || ''),
        principalId: String(row?.principal_id || ''),
        pathPrefix: String(row?.path_prefix || ''),
        mask,
        permissions: maskToPermissions(mask),
        updatedAt: row?.updated_at || null,
    };
}
function parseGrantTarget(req) {
    const pathPrefix = normalizePathPrefix(String(req.body?.pathPrefix || req.body?.path || req.query.path || ''));
    const principalType = normalizePrincipalType(req.body?.principalType || req.query.principalType);
    const principalName = String(req.body?.principalName || req.query.principalName || '').trim();
    const principalId = String(req.body?.principalId || req.query.principalId || principalName || '').trim();
    return { pathPrefix, principalType, principalId, principalName };
}
async function resolveAclPrincipalName(principalType, principalId, explicitName) {
    const name = String(explicitName || '').trim();
    if (name)
        return name;
    if (principalType === 'user')
        return principalId;
    const group = await db_2.groupQueries.get(principalId).catch(() => null);
    return String(group?.name || principalId).trim();
}
router.get('/capabilities', async (_req, res) => {
    const nasLocalAclEnabled = await (0, nasLocalAclClient_1.isNasLocalAclEnabled)().catch(() => false);
    res.json({
        ok: true,
        principalTypes: ['user', 'group'],
        permissions: ['read', 'write'],
        adminPermissions: ['delete', 'admin'],
        defaultPermission: 'read',
        nasLocalAclEnabled,
        visibility: (0, visibilityResolver_1.visibilityTokenResolverStats)(),
    });
});
router.get('/tokens', async (req, res) => {
    try {
        const userId = String(req.user?.userId || '').trim();
        const tokens = await (0, visibilityResolver_1.resolveRequesterVisibilityTokens)(userId);
        const includeValues = String(req.query.includeValues || '') === '1' || String(req.query.debug || '') === '1';
        res.json({
            ok: true,
            tokenCount: tokens.length,
            tokens: includeValues ? tokens : undefined,
            stats: (0, visibilityResolver_1.visibilityTokenResolverStats)(),
        });
    }
    catch (e) {
        res.status(500).json({ error: e?.message || 'resolve visibility tokens failed' });
    }
});
router.get('/with-me', async (req, res) => {
    try {
        const userId = String(req.user?.userId || '').trim();
        const prefixes = await (0, visibilityResolver_1.resolveRequesterReadablePrefixes)(userId);
        const ownPrefix = `users/${userId}`;
        const sharedPrefixes = prefixes.filter(p => p && p !== ownPrefix && !p.startsWith(`${ownPrefix}/`));
        res.json({
            ok: true,
            prefixes: sharedPrefixes,
            count: sharedPrefixes.length,
        });
    }
    catch (e) {
        res.status(500).json({ error: e?.message || 'list shared prefixes failed' });
    }
});
router.get('/grants', async (req, res) => {
    try {
        const pathPrefix = normalizePathPrefix(String(req.query.pathPrefix || req.query.path || ''));
        requireManageShare(req, pathPrefix);
        const rows = await db_2.pathAclQueries.listByPathPrefix(pathPrefix);
        res.json({
            ok: true,
            pathPrefix,
            grants: rows.map(serializeRule),
        });
    }
    catch (e) {
        res.status(Number(e?.status || 500)).json({ error: e?.message || 'list share grants failed' });
    }
});
router.post('/grants', async (req, res) => {
    try {
        const { pathPrefix, principalType, principalId, principalName } = parseGrantTarget(req);
        requireManageShare(req, pathPrefix);
        if (!principalType) {
            res.status(400).json({ error: 'principalType must be user|group' });
            return;
        }
        if (!principalId) {
            res.status(400).json({ error: 'principalId is required' });
            return;
        }
        const mask = parseMask(req.body, req.user?.role === 'admin');
        if (!Number.isFinite(mask) || mask <= 0) {
            res.status(400).json({ error: 'permissions or mask is invalid' });
            return;
        }
        const id = shareRuleId(principalType, principalId, pathPrefix);
        const aclPrincipalName = await resolveAclPrincipalName(principalType, principalId, principalName);
        if (await (0, nasLocalAclClient_1.isNasLocalAclEnabled)().catch(() => false)) {
            await (0, nasLocalAclClient_1.nasLocalAclUpsertRule)({
                principal_type: principalType,
                principal_name: aclPrincipalName,
                path_prefix: pathPrefix,
                mask,
            });
        }
        await db_2.pathAclQueries.upsert(id, principalType, principalId, pathPrefix, mask);
        (0, visibilityResolver_1.invalidateVisibilityTokenCache)();
        res.status(201).json({
            ok: true,
            grant: serializeRule({ id, principal_type: principalType, principal_id: principalId, path_prefix: pathPrefix, mask }),
        });
    }
    catch (e) {
        res.status(Number(e?.status || 500)).json({ error: e?.message || 'create share grant failed' });
    }
});
router.delete('/grants', async (req, res) => {
    try {
        const { pathPrefix, principalType, principalId, principalName } = parseGrantTarget(req);
        requireManageShare(req, pathPrefix);
        if (!principalType) {
            res.status(400).json({ error: 'principalType must be user|group' });
            return;
        }
        if (!principalId) {
            res.status(400).json({ error: 'principalId is required' });
            return;
        }
        const aclPrincipalName = await resolveAclPrincipalName(principalType, principalId, principalName);
        if (await (0, nasLocalAclClient_1.isNasLocalAclEnabled)().catch(() => false)) {
            await (0, nasLocalAclClient_1.nasLocalAclUpsertRule)({
                principal_type: principalType,
                principal_name: aclPrincipalName,
                path_prefix: pathPrefix,
                mask: 0,
            });
        }
        await db_2.pathAclQueries.deleteForPrincipalPath(principalType, principalId, pathPrefix);
        (0, visibilityResolver_1.invalidateVisibilityTokenCache)();
        res.json({ ok: true, pathPrefix, principalType, principalId });
    }
    catch (e) {
        res.status(Number(e?.status || 500)).json({ error: e?.message || 'delete share grant failed' });
    }
});
exports.default = router;
//# sourceMappingURL=shareRoutes.js.map