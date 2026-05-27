"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.login = login;
exports.createUser = createUser;
exports.changePassword = changePassword;
exports.resetPassword = resetPassword;
exports.initAdminUser = initAdminUser;
const uuid_2 = require("uuid");
const db_2 = require("../database/db");
const nasAuthdClient_2 = require("./nasAuthdClient");
/**
 * 用户登录：口令校验与 JWT 签发均在 nas-authd（POST /v1/sessions）。
 */
async function login(username, password) {
    if (!(await (0, nasAuthdClient_2.isNasAuthdEnabled)())) {
        throw new Error('nas-authd socket 未通过 service discovery 解析：当前服务已切换为 nas-authd 鉴权模式');
    }
    const email = username;
    const s = await (0, nasAuthdClient_2.nasAuthdCreateSession)(email, password);
    const u = s.user;
    if (!u) {
        throw new Error('nas-authd 会话响应缺少 user 字段');
    }
    return {
        token: s.access_token,
        user: {
            id: u.id,
            username: u.username,
            role: u.role === 'admin' ? 'admin' : 'user',
            capabilities: Array.isArray(u.capabilities) ? u.capabilities : [],
            createdAt: new Date(u.createdAt),
            updatedAt: new Date(u.updatedAt),
            isActive: u.isActive,
        },
        expiresIn: s.expires_in,
    };
}
/**
 * 创建用户
 */
async function createUser(username, password, role = 'user') {
    // 本服务不再负责创建本地用户；用户创建由 nas-authd/portal 负责（管理员 API 走 nas-authd upsert）
    if (!(await (0, nasAuthdClient_2.isNasAuthdEnabled)())) {
        throw new Error('nas-authd socket 未通过 service discovery 解析：无法创建用户（已切换为 nas-authd 模式）');
    }
    void password; // 保持签名兼容（实际创建走 userRoutes -> nasAuthdUpsertUser）
    const id = (0, uuid_2.v4)();
    return {
        id,
        username,
        role,
        createdAt: new Date(),
        updatedAt: new Date(),
        isActive: true,
    };
}
/**
 * 修改密码
 */
async function changePassword(userId, oldPassword, newPassword) {
    void userId;
    void oldPassword;
    void newPassword;
    throw new Error('已切换为 nas-authd 鉴权：请通过 portal/nas-authd 管理密码');
}
/**
 * 重置密码（管理员）
 */
async function resetPassword(userId, newPassword) {
    void userId;
    void newPassword;
    throw new Error('已切换为 nas-authd 鉴权：请通过 portal/nas-authd 重置密码');
}
/**
 * 初始化管理员账户
 */
async function initAdminUser() {
    // 统一使用 nas-authd 后，本服务不再创建本地管理员。
    // 仍保留“孤立文件迁移”能力：如果存在管理员（由外部系统保证），可通过脚本/接口触发迁移。
    // 这里不做自动迁移，避免误绑定到错误用户。
    void db_2.fileQueries;
    return;
}
//# sourceMappingURL=authService.js.map