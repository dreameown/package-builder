declare const nasAuthdClient_1: any;
/**
 * 自定义用户类，包含用户ID用于文件隔离
 */
declare class NexusUser {
    constructor(userId: any, username: any, isAdmin: any);
}
/**
 * 自定义用户管理器，使用数据库验证用户
 */
declare class NexusUserManager {
    constructor();
    /**
     * 获取默认用户（WebDAV 要求）
     */
    getDefaultUser(callback: any): void;
    /**
     * 根据用户名和密码获取用户
     */
    getUserByNamePassword(username: any, password: any, callback: any): void;
    /**
     * 验证用户凭据
     */
    validateUser(username: any, password: any): Promise<NexusUser | null>;
    /**
     * 清理过期缓存
     */
    cleanupCache(): void;
}
/**
 * 自定义 HTTP Basic 认证
 */
declare class NexusHTTPAuthentication {
    constructor(userManager: any);
    askForAuthentication(_ctx: any): {
        'WWW-Authenticate': string;
    };
    getUser(ctx: any, callback: any): void;
}
//# sourceMappingURL=NexusUserManager.d.ts.map