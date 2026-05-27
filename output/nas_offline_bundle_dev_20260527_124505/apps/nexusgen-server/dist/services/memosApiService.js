"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.MemosApiClient = void 0;
exports.createMemosClient = createMemosClient;
/**
 * Memos API 客户端
 * 封装 Memos REST API 的认证和核心操作
 */
class MemosApiClient {
    constructor(baseUrl) {
        this.accessToken = null;
        this.baseUrl = baseUrl.replace(/\/$/, '');
    }
    setAccessToken(token) {
        this.accessToken = token;
    }
    async request(method, path, body, options = {}) {
        const headers = {
            'Content-Type': 'application/json',
        };
        if (!options.skipAuth && this.accessToken) {
            headers['Authorization'] = `Bearer ${this.accessToken}`;
        }
        const url = `${this.baseUrl}${path}`;
        const response = await fetch(url, {
            method,
            headers,
            body: body ? JSON.stringify(body) : undefined,
        });
        if (!response.ok) {
            const errorText = await response.text();
            throw new Error(`Memos API error (${response.status}): ${errorText}`);
        }
        return (await response.json());
    }
    // ========== 认证 ==========
    /**
     * 用户登录，获取 accessToken
     */
    async signIn(username, password) {
        return this.request('POST', '/api/v1/auth/signin', {
            passwordCredentials: { username, password },
        }, { skipAuth: true });
    }
    /**
     * 获取当前登录用户信息
     */
    async getMe() {
        return this.request('GET', '/api/v1/auth/me');
    }
    // ========== 用户管理 ==========
    /**
     * 创建用户（首个用户自动成为 ADMIN）
     */
    async createUser(user) {
        return this.request('POST', '/api/v1/users', user, { skipAuth: true });
    }
    /**
     * 创建 Personal Access Token
     */
    async createPAT(userId, description, expiresInDays = 365) {
        return this.request('POST', `/api/v1/users/${userId}/personalAccessTokens`, { description, expiresInDays });
    }
    // ========== Memo 操作 ==========
    /**
     * 列出 memos
     * @param options.pageSize 每页数量
     * @param options.pageToken 分页令牌
     * @param options.filter CEL 过滤表达式，如: creator_id=="1" AND visibility=="PRIVATE"
     */
    async listMemos(options = {}) {
        const params = new URLSearchParams();
        if (options.pageSize)
            params.set('pageSize', String(options.pageSize));
        if (options.pageToken)
            params.set('pageToken', options.pageToken);
        if (options.filter)
            params.set('filter', options.filter);
        const query = params.toString() ? `?${params.toString()}` : '';
        return this.request('GET', `/api/v1/memos${query}`);
    }
    /**
     * 搜索 memos（按关键词）
     * Memos 的搜索通过 filter 参数实现
     */
    async searchMemos(keyword, pageSize = 20) {
        // Memos v0.28 支持内容搜索通过 filter
        // 注意：实际搜索能力取决于 Memos 版本和配置
        return this.listMemos({
            pageSize,
            filter: `content.contains("${keyword}")`,
        });
    }
    /**
     * 创建 memo
     */
    async createMemo(content, visibility = 'PRIVATE') {
        return this.request('POST', '/api/v1/memos', {
            content,
            visibility,
        });
    }
    /**
     * 获取单个 memo
     * @param memoName 格式: memos/{id}
     */
    async getMemo(memoName) {
        return this.request('GET', `/api/v1/${memoName}`);
    }
    /**
     * 更新 memo
     * @param memoName 格式: memos/{id}
     * @param updateMask 指定要更新的字段，如 "content,visibility"
     */
    async updateMemo(memoName, updates, updateMask) {
        return this.request('PATCH', `/api/v1/${memoName}`, {
            ...updates,
            updateMask,
        });
    }
    /**
     * 删除 memo
     * @param memoName 格式: memos/{id}
     */
    async deleteMemo(memoName) {
        await this.request('DELETE', `/api/v1/${memoName}`);
    }
    // ========== 标签 ==========
    /**
     * 获取所有标签
     * Memos 标签通过 memos 列表中的 tags 字段聚合获取
     */
    async listTags() {
        const response = await this.listMemos({ pageSize: 1000 });
        const tagSet = new Set();
        for (const memo of response.memos) {
            for (const tag of memo.tags) {
                tagSet.add(tag);
            }
        }
        return Array.from(tagSet);
    }
    // ========== Webhook ==========
    /**
     * 创建 webhook
     */
    async createWebhook(userId, config) {
        return this.request('POST', `/api/v1/users/${userId}/webhooks`, config);
    }
}
exports.MemosApiClient = MemosApiClient;
/**
 * 创建 Memos API 客户端实例
 */
function createMemosClient(baseUrl, accessToken) {
    const client = new MemosApiClient(baseUrl);
    if (accessToken) {
        client.setAccessToken(accessToken);
    }
    return client;
}
//# sourceMappingURL=memosApiService.js.map