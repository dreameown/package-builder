// @ts-nocheck
"use strict";
/**
 * WebDAV 服务配置和启动
 * 集成数据库用户系统进行认证和文件隔离
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.createWebDAVServer = createWebDAVServer;
exports.getWebDAVMiddleware = getWebDAVMiddleware;
const webdav_server_1 = require("webdav-server");
const NexusFileSystem_1 = require("../webdav/NexusFileSystem");
const NexusUserManager_1 = require("../webdav/NexusUserManager");
/**
 * 创建 WebDAV 服务器实例
 */
function createWebDAVServer() {
    // 创建自定义用户管理器（使用数据库认证）
    const userManager = new NexusUserManager_1.NexusUserManager();
    // 创建自定义 HTTP 认证
    const httpAuthentication = new NexusUserManager_1.NexusHTTPAuthentication(userManager);
    const server = new webdav_server_1.v2.WebDAVServer({
        // 使用自定义文件系统
        rootFileSystem: new NexusFileSystem_1.NexusFileSystem(),
        // 使用自定义认证（集成数据库用户）
        httpAuthentication,
        // 需要认证才能访问
        requireAuthentification: true,
    });
    console.log('📂 WebDAV 服务已创建');
    console.log('🔐 WebDAV 认证: 使用数据库用户系统');
    // 定期清理用户缓存
    setInterval(() => {
        userManager.cleanupCache();
    }, 5 * 60 * 1000); // 每5分钟清理一次
    return server;
}
/**
 * 获取 WebDAV Express 中间件
 */
function getWebDAVMiddleware(server) {
    return webdav_server_1.v2.extensions.express('/webdav', server);
}
//# sourceMappingURL=webdavService.js.map