"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.Perm = void 0;
exports.getEffectiveDirMask = getEffectiveDirMask;
exports.userHasAnyDirAcl = userHasAnyDirAcl;
exports.requireDirPermissionOrThrow = requireDirPermissionOrThrow;
exports.logicalPathForParentId = logicalPathForParentId;
exports.joinLogicalPath = joinLogicalPath;
const path_2 = __importDefault(require("path"));
const db_2 = require("../database/db");
const nasLocalAclClient_1 = require("./nasLocalAclClient");
exports.Perm = {
    Read: 1 << 0,
    Write: 1 << 1,
    Delete: 1 << 2,
    Admin: 1 << 3,
};
function isRootUser(userId) {
    return String(userId || '').trim().toLowerCase() === 'root';
}
function normalizeLogicalPath(p) {
    if (!p)
        return '';
    const s = String(p).replace(/\\/g, '/').trim();
    return s.startsWith('/') ? s.slice(1) : s;
}
function isPathUnderPrefix(target, prefix) {
    const t = normalizeLogicalPath(target);
    const pr = normalizeLogicalPath(prefix);
    if (!pr)
        return true;
    if (t === pr)
        return true;
    return t.startsWith(pr.endsWith('/') ? pr : pr + '/');
}
async function getEffectiveDirMask(userId, logicalPath) {
    const target = normalizeLogicalPath(logicalPath);
    // Prefer nas_all_in_one (Go) as the source of truth for multi-user/multi-group ACL,
    // accessed via service discovery + unix socket (no TCP dependency).
    try {
        if (await (0, nasLocalAclClient_1.isNasLocalAclEnabled)()) {
            const out = await (0, nasLocalAclClient_1.nasLocalAclCheck)({ user_name: userId, path: target });
            const mask = Number(out.mask ?? 0);
            const matchedPrefix = out.matched_prefix || undefined;
            return {
                path: target,
                mask,
                canRead: (mask & exports.Perm.Read) !== 0,
                canWrite: (mask & exports.Perm.Write) !== 0,
                canDelete: (mask & exports.Perm.Delete) !== 0,
                canAdmin: (mask & exports.Perm.Admin) !== 0,
                matchedPrefix,
            };
        }
    }
    catch {
        // ignore and fallback
    }
    // Fallback: 本地 SQLite 规则（支持 user/group 两类主体）
    // 规则优先级：最长前缀匹配；长度相同 user 胜过 group
    const userRules = await db_2.pathAclQueries.listByPrincipal('user', userId);
    const memberGroupIds = (await db_2.groupQueries.listUserGroups(userId)).map(r => String(r.group_id));
    const groupRules = memberGroupIds.length
        ? await db_2.pathAclQueries.listForPrincipals('group', memberGroupIds)
        : [];
    // 兼容旧表：如果新表无任何 user 规则，则回退到 dir_acls（仅 user）
    const legacyUserRules = userRules.length === 0 ? await db_2.dirAclQueries.listByUser(userId) : [];
    let matchedPrefix = undefined;
    let mask = 0;
    let matchedLen = -1;
    let matchedType = null;
    function considerRow(row, type) {
        const prefix = String(row.path_prefix || '');
        if (!isPathUnderPrefix(target, prefix))
            return;
        const len = normalizeLogicalPath(prefix).length;
        if (len > matchedLen) {
            matchedLen = len;
            matchedPrefix = prefix;
            mask = Number(row.mask || 0);
            matchedType = type;
            return;
        }
        if (len === matchedLen) {
            // Tie-break: user > group > legacy
            const rank = (t) => (t === 'user' ? 3 : t === 'group' ? 2 : t === 'legacy' ? 1 : 0);
            if (rank(type) > rank(matchedType)) {
                matchedPrefix = prefix;
                mask = Number(row.mask || 0);
                matchedType = type;
            }
        }
    }
    for (const row of userRules)
        considerRow(row, 'user');
    for (const row of groupRules)
        considerRow(row, 'group');
    for (const row of legacyUserRules)
        considerRow(row, 'legacy');
    return {
        path: target,
        mask,
        canRead: (mask & exports.Perm.Read) !== 0,
        canWrite: (mask & exports.Perm.Write) !== 0,
        canDelete: (mask & exports.Perm.Delete) !== 0,
        canAdmin: (mask & exports.Perm.Admin) !== 0,
        matchedPrefix,
    };
}
async function userHasAnyDirAcl(userId) {
    const acls = await db_2.dirAclQueries.listByUser(userId);
    return acls.length > 0;
}
async function requireDirPermissionOrThrow(user, logicalPath, required) {
    // 管理员/root 放行
    if (user.role === 'admin' || isRootUser(user.userId)) {
        const mask = exports.Perm.Read | exports.Perm.Write | exports.Perm.Delete | exports.Perm.Admin;
        return {
            path: normalizeLogicalPath(logicalPath),
            mask,
            canRead: true,
            canWrite: true,
            canDelete: true,
            canAdmin: true,
            matchedPrefix: '*admin*',
        };
    }
    const eff = await getEffectiveDirMask(user.userId, logicalPath);
    if ((eff.mask & required) !== required) {
        const need = [];
        if (required & exports.Perm.Read)
            need.push('read');
        if (required & exports.Perm.Write)
            need.push('write');
        if (required & exports.Perm.Delete)
            need.push('delete');
        if (required & exports.Perm.Admin)
            need.push('admin');
        const err = new Error(`PERMISSION_DENIED:${need.join('+')}:${eff.path}`);
        err.statusCode = 403;
        throw err;
    }
    return eff;
}
async function logicalPathForParentId(parentId) {
    if (!parentId)
        return '';
    const row = await db_2.fileQueries.findById(parentId);
    if (!row || !row.is_directory)
        throw new Error('父目录不存在或不是目录');
    return String(row.path || '');
}
function joinLogicalPath(parentPath, name) {
    if (!parentPath)
        return normalizeLogicalPath(name);
    return normalizeLogicalPath(path_2.default.join(parentPath, name));
}
//# sourceMappingURL=permissionsService.js.map