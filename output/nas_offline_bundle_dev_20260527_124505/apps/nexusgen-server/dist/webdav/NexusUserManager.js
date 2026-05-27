// @ts-nocheck
"use strict";
/**
 * NexusGen WebDAV 用户管理器
 * 集成数据库用户系统进行认证
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.NexusHTTPAuthentication = exports.NexusUserManager = exports.NexusUser = void 0;
const nasAuthdClient_1 = require("../services/nasAuthdClient");
/**
 * 自定义用户类，包含用户ID用于文件隔离
 */
class NexusUser {
    constructor(userId, username, isAdmin) {
        this.uid = userId;
        this.username = username;
        this.password = ''; // 不存储密码
        this.isAdministrator = isAdmin;
        this.isDefaultUser = false;
        this.userId = userId;
    }
}
exports.NexusUser = NexusUser;
/**
 * 自定义用户管理器，使用数据库验证用户
 */
class NexusUserManager {
    constructor() {
        // 缓存已验证的用户（避免每次请求都查数据库）
        this.userCache = new Map();
        this.CACHE_TTL = 5 * 60 * 1000; // 5分钟缓存
    }
    /**
     * 获取默认用户（WebDAV 要求）
     */
    getDefaultUser(callback) {
        // 返回一个无权限的默认用户
        const defaultUser = new NexusUser('', 'anonymous', false);
        defaultUser.isDefaultUser = true;
        callback(defaultUser);
    }
    /**
     * 根据用户名和密码获取用户
     */
    getUserByNamePassword(username, password, callback) {
        // 检查缓存
        const cacheKey = `${username}:${password}`;
        const cached = this.userCache.get(cacheKey);
        if (cached && cached.expiry > Date.now()) {
            callback(null, cached.user);
            return;
        }
        // 从数据库验证
        this.validateUser(username, password)
            .then((user) => {
            if (user) {
                // 缓存用户
                this.userCache.set(cacheKey, {
                    user,
                    expiry: Date.now() + this.CACHE_TTL,
                });
                callback(null, user);
            }
            else {
                callback(new Error('认证失败'));
            }
        })
            .catch((err) => {
            console.error('[WebDAV] 用户验证错误:', err);
            callback(err);
        });
    }
    /**
     * 验证用户凭据
     */
    async validateUser(username, password) {
        try {
            if (!(await (0, nasAuthdClient_1.isNasAuthdEnabled)())) {
                console.warn('[WebDAV] nas-authd socket 未通过 service discovery 解析：WebDAV 认证已切换为 nas-authd 模式，拒绝本地 SQL 认证');
                return null;
            }
            const v = await (0, nasAuthdClient_1.nasAuthdVerifyByEmail)(username, password);
            if (!v.ok || !v.user_id)
                return null;
            const isAdmin = v.role === 'admin';
            return new NexusUser(v.user_id, username, isAdmin);
        }
        catch (err) {
            console.error('[WebDAV] 验证用户时出错:', err);
            return null;
        }
    }
    /**
     * 清理过期缓存
     */
    cleanupCache() {
        const now = Date.now();
        for (const [key, value] of this.userCache.entries()) {
            if (value.expiry < now) {
                this.userCache.delete(key);
            }
        }
    }
}
exports.NexusUserManager = NexusUserManager;
/**
 * 自定义 HTTP Basic 认证
 */
class NexusHTTPAuthentication {
    constructor(userManager) {
        this.userManager = userManager;
    }
    askForAuthentication(_ctx) {
        return {
            'WWW-Authenticate': 'Basic realm="NexusGen NAS"',
        };
    }
    getUser(ctx, callback) {
        const authHeader = ctx.headers.find('Authorization');
        if (!authHeader) {
            // 没有认证头，返回默认用户（无权限）
            this.userManager.getDefaultUser((user) => {
                callback(undefined, user);
            });
            return;
        }
        // 解析 Basic Auth
        const match = authHeader.match(/^Basic\s+(.+)$/i);
        if (!match) {
            callback(new Error('无效的认证格式'));
            return;
        }
        try {
            const decoded = Buffer.from(match[1], 'base64').toString('utf8');
            const colonIndex = decoded.indexOf(':');
            if (colonIndex === -1) {
                callback(new Error('无效的认证凭据'));
                return;
            }
            const username = decoded.substring(0, colonIndex);
            const password = decoded.substring(colonIndex + 1);
            this.userManager.getUserByNamePassword(username, password, (err, user) => {
                callback(err, user);
            });
        }
        catch (err) {
            callback(new Error('解析认证信息失败'));
        }
    }
}
exports.NexusHTTPAuthentication = NexusHTTPAuthentication;
//# sourceMappingURL=NexusUserManager.js.map