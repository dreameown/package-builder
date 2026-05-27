"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.memosSetupService = void 0;
const memosApiService_1 = require("./memosApiService");
const db_2 = require("../database/db");
const MEMOS_WEBHOOK_EVENTS = ['memo.created', 'memo.updated', 'memo.deleted'];
/**
 * 等待 Memos 服务就绪
 * 轮询 /api/v1/auth/me 或 /healthz 端点
 */
async function waitForMemosReady(baseUrl, maxRetries = 30, intervalMs = 2000) {
    for (let i = 0; i < maxRetries; i++) {
        try {
            const response = await fetch(`${baseUrl}/api/v1/auth/me`, { timeout: 5000 });
            // 任何响应都表示服务已启动（401 也表示服务在运行）
            if (response.status === 401 || response.status === 200) {
                return true;
            }
        }
        catch {
            // 服务还没启动，继续等待
        }
        await sleep(intervalMs);
    }
    return false;
}
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}
function normalizeBaseUrl(baseUrl) {
    return baseUrl.replace(/\/$/, '');
}
/**
 * Memos 自动初始化服务
 * 负责：首用户创建 → 登录 → PAT 生成 → 配置持久化
 */
exports.memosSetupService = {
    /**
     * 执行完整的 Memos 初始化流程
     */
    async setup(installId, baseUrl, nexusgenBaseUrl, nexusgenUsername) {
        const config = this._generateConfig(nexusgenUsername);
        try {
            // 1. 等待 Memos 就绪
            const ready = await waitForMemosReady(baseUrl);
            if (!ready) {
                return { success: false, error: 'Memos 服务启动超时' };
            }
            const client = (0, memosApiService_1.createMemosClient)(baseUrl);
            const user = await client.createUser({
                username: config.adminUsername,
                password: config.adminPassword,
                nickname: config.adminNickname,
                role: 'HOST',
            });
            const userId = user.name.replace('users/', '');
            // 3. 登录获取 accessToken
            const signInRes = await client.signIn(config.adminUsername, config.adminPassword);
            client.setAccessToken(signInRes.accessToken);
            // 4. 生成 PAT（Personal Access Token）
            const patRes = await client.createPAT(userId, 'NexusGen Integration', 365);
            let webhookInfo = null;
            try {
                const webhookUrl = `${normalizeBaseUrl(nexusgenBaseUrl)}/api/store/webhook/memos`;
                const webhook = await client.createWebhook(userId, {
                    url: webhookUrl,
                    events: MEMOS_WEBHOOK_EVENTS,
                });
                webhookInfo = {
                    memosWebhookUrl: webhookUrl,
                    memosWebhookEvents: MEMOS_WEBHOOK_EVENTS,
                    memosWebhookName: webhook?.name,
                };
                console.log(`[MemosSetup] Webhook 已创建 [${installId}]: ${webhookUrl}`);
            }
            catch (webhookErr) {
                console.warn(`[MemosSetup] Webhook 创建跳过 [${installId}]:`, webhookErr.message);
            }
            // 6. 持久化配置到数据库
            const setupConfig = {
                memosAdminUser: config.adminUsername,
                memosAdminPassword: config.adminPassword,
                memosPAT: patRes.token,
                memosUserId: userId,
                memosSetupState: 'completed',
                memosBaseUrl: baseUrl,
            };
            if (webhookInfo) {
                Object.assign(setupConfig, webhookInfo);
            }
            await db_2.storeQueries.updateConfig(installId, JSON.stringify(setupConfig));
            return {
                success: true,
                userId,
                username: config.adminUsername,
                pat: patRes.token,
                accessToken: signInRes.accessToken,
            };
        }
        catch (error) {
            console.error(`[MemosSetup] 初始化失败 [${installId}]:`, error);
            // 记录失败状态
            try {
                await db_2.storeQueries.updateConfig(installId, JSON.stringify({
                    memosSetupState: 'error',
                    memosSetupError: error.message,
                }));
            }
            catch { }
            return { success: false, error: error.message };
        }
    },
    /**
     * 从已安装应用的配置中重建 Memos API 客户端
     */
    async createClientFromInstall(installId) {
        const inst = await db_2.storeQueries.getById(installId);
        if (!inst || !inst.config)
            return null;
        try {
            const config = JSON.parse(inst.config);
            if (!config.memosPAT || !config.memosBaseUrl)
                return null;
            const client = (0, memosApiService_1.createMemosClient)(config.memosBaseUrl, config.memosPAT);
            return client;
        }
        catch {
            return null;
        }
    },
    /**
     * 获取 Memos 启动配置（用于前端自动登录）
     */
    async getLaunchConfig(installId) {
        const inst = await db_2.storeQueries.getById(installId);
        if (!inst || !inst.config)
            return null;
        try {
            const config = JSON.parse(inst.config);
            if (config.memosSetupState !== 'completed')
                return null;
            return {
                baseUrl: config.memosBaseUrl,
                username: config.memosAdminUser,
                password: config.memosAdminPassword,
                pat: config.memosPAT,
            };
        }
        catch {
            return null;
        }
    },
    async getClientByUserId(userId) {
        const installed = await db_2.storeQueries.getByUser(userId);
        const memosInst = installed.find((i) => i.app_id === 'memos');
        if (!memosInst)
            return null;
        return this.createClientFromInstall(memosInst.id);
    },
    /**
     * 生成随机管理员账号配置
     */
    _generateConfig(nexusgenUsername) {
        return {
            baseUrl: '',
            adminUsername: nexusgenUsername,
            adminPassword: this._generateSecurePassword(),
            adminNickname: 'NexusGen Admin',
        };
    },
    _generateSecurePassword() {
        const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%^&*';
        let password = '';
        for (let i = 0; i < 20; i++) {
            password += chars.charAt(Math.floor(Math.random() * chars.length));
        }
        return password;
    },
};
//# sourceMappingURL=memosSetupService.js.map