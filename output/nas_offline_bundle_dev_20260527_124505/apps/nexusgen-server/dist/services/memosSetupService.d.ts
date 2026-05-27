import { MemosApiClient } from './memosApiService';
interface MemosSetupConfig {
    baseUrl: string;
    adminUsername: string;
    adminPassword: string;
    adminNickname: string;
}
interface MemosSetupResult {
    success: boolean;
    userId?: string;
    username?: string;
    pat?: string;
    accessToken?: string;
    error?: string;
}
/**
 * Memos 自动初始化服务
 * 负责：首用户创建 → 登录 → PAT 生成 → 配置持久化
 */
export declare const memosSetupService: {
    /**
     * 执行完整的 Memos 初始化流程
     */
    setup(installId: string, baseUrl: string, nexusgenBaseUrl: string, nexusgenUsername: string): Promise<MemosSetupResult>;
    /**
     * 从已安装应用的配置中重建 Memos API 客户端
     */
    createClientFromInstall(installId: string): Promise<MemosApiClient | null>;
    /**
     * 获取 Memos 启动配置（用于前端自动登录）
     */
    getLaunchConfig(installId: string): Promise<{
        baseUrl: string;
        username: string;
        password: string;
        pat: string;
    } | null>;
    getClientByUserId(userId: string): Promise<MemosApiClient | null>;
    /**
     * 生成随机管理员账号配置
     */
    _generateConfig(nexusgenUsername: string): MemosSetupConfig;
    _generateSecurePassword(): string;
};
export {};
//# sourceMappingURL=memosSetupService.d.ts.map