"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getDefaultUserRootLogicalPath = getDefaultUserRootLogicalPath;
exports.getDefaultUserRootLogicalPathSync = getDefaultUserRootLogicalPathSync;
exports.getDefaultUserDocumentLogicalPath = getDefaultUserDocumentLogicalPath;
exports.getDefaultUserDocumentLogicalPathSync = getDefaultUserDocumentLogicalPathSync;
exports.getDefaultUserAlbumLogicalPath = getDefaultUserAlbumLogicalPath;
exports.getDefaultUserAlbumLogicalPathSync = getDefaultUserAlbumLogicalPathSync;
exports.getDefaultUserVideoLogicalPath = getDefaultUserVideoLogicalPath;
exports.getDefaultUserVideoLogicalPathSync = getDefaultUserVideoLogicalPathSync;
function normalizeLogicalPath(p) {
    return String(p || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
}
function applyUserId(basePath, userId) {
    const base = normalizeLogicalPath(basePath);
    const uid = normalizeLogicalPath(userId);
    if (!base)
        return '';
    if (!uid)
        return base;
    const parts = base.split('/').filter(Boolean);
    if (parts[0] === 'users') {
        if (parts[1] === uid)
            return base;
        if (parts.length >= 2) {
            return normalizeLogicalPath(`users/${uid}/${parts.slice(1).join('/')}`);
        }
    }
    return normalizeLogicalPath(`${base}/${uid}`);
}
/**
 * 统一用户根目录：users/<userId>
 * 与 JWT / nas-authd 中的 userId 字符串一致（不做字符替换），与 fsRoutes 默认目录一致。
 */
async function getDefaultUserRootLogicalPath(userId) {
    return applyUserId('users', userId);
}
function getDefaultUserRootLogicalPathSync(userId) {
    return applyUserId('users', userId);
}
/**
 * 统一用户文件目录：users/<userId>/documents
 * 与 JWT / nas-authd 中的 userId 字符串一致（不做字符替换），与 fsRoutes 默认目录一致。
 */
async function getDefaultUserDocumentLogicalPath(userId) {
    return applyUserId('users/documents', userId);
}
/**
 * 与 getDefaultUserDocumentLogicalPath 相同逻辑，供 agent 工具等非 async 场景使用。
 */
function getDefaultUserDocumentLogicalPathSync(userId) {
    return applyUserId('users/documents', userId);
}
async function getDefaultUserAlbumLogicalPath(userId) {
    return applyUserId('users/photos', userId);
}
function getDefaultUserAlbumLogicalPathSync(userId) {
    return applyUserId('users/photos', userId);
}
async function getDefaultUserVideoLogicalPath(userId) {
    return applyUserId('users/videos', userId);
}
function getDefaultUserVideoLogicalPathSync(userId) {
    return applyUserId('users/videos', userId);
}
//# sourceMappingURL=userFsDefaults.js.map