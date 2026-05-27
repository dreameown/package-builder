export interface MemosUser {
    name: string;
    role: string;
    username: string;
    email: string;
    displayName: string;
    avatarUrl: string;
    description: string;
    state: string;
    createTime: string;
    updateTime: string;
}
export interface MemosMemo {
    name: string;
    state: string;
    creator: string;
    createTime: string;
    updateTime: string;
    content: string;
    visibility: 'PUBLIC' | 'PRIVATE' | 'PROTECTED';
    tags: string[];
    pinned: boolean;
    attachments: any[];
    relations: any[];
    reactions: any[];
    property: {
        hasLink: boolean;
        hasTaskList: boolean;
        hasCode: boolean;
        hasIncompleteTasks: boolean;
        title: string;
    };
    snippet: string;
}
export interface MemosPAT {
    personalAccessToken: {
        name: string;
        description: string;
        expiresAt: string;
    };
    token: string;
}
export interface MemosSignInResponse {
    user: MemosUser;
    accessToken: string;
    accessTokenExpiresAt: string;
}
export interface MemosListResponse {
    memos: MemosMemo[];
    nextPageToken: string;
}
export interface MemosWebhook {
    name: string;
    url: string;
    events: string[];
}
/**
 * Memos API 客户端
 * 封装 Memos REST API 的认证和核心操作
 */
export declare class MemosApiClient {
    private baseUrl;
    private accessToken;
    constructor(baseUrl: string);
    setAccessToken(token: string): void;
    private request;
    /**
     * 用户登录，获取 accessToken
     */
    signIn(username: string, password: string): Promise<MemosSignInResponse>;
    /**
     * 获取当前登录用户信息
     */
    getMe(): Promise<{
        user: MemosUser;
    }>;
    /**
     * 创建用户（首个用户自动成为 ADMIN）
     */
    createUser(user: {
        username: string;
        password: string;
        nickname?: string;
        role?: string;
    }): Promise<MemosUser>;
    /**
     * 创建 Personal Access Token
     */
    createPAT(userId: string, description: string, expiresInDays?: number): Promise<MemosPAT>;
    /**
     * 列出 memos
     * @param options.pageSize 每页数量
     * @param options.pageToken 分页令牌
     * @param options.filter CEL 过滤表达式，如: creator_id=="1" AND visibility=="PRIVATE"
     */
    listMemos(options?: {
        pageSize?: number;
        pageToken?: string;
        filter?: string;
    }): Promise<MemosListResponse>;
    /**
     * 搜索 memos（按关键词）
     * Memos 的搜索通过 filter 参数实现
     */
    searchMemos(keyword: string, pageSize?: number): Promise<MemosListResponse>;
    /**
     * 创建 memo
     */
    createMemo(content: string, visibility?: string): Promise<MemosMemo>;
    /**
     * 获取单个 memo
     * @param memoName 格式: memos/{id}
     */
    getMemo(memoName: string): Promise<MemosMemo>;
    /**
     * 更新 memo
     * @param memoName 格式: memos/{id}
     * @param updateMask 指定要更新的字段，如 "content,visibility"
     */
    updateMemo(memoName: string, updates: {
        content?: string;
        visibility?: string;
    }, updateMask: string): Promise<MemosMemo>;
    /**
     * 删除 memo
     * @param memoName 格式: memos/{id}
     */
    deleteMemo(memoName: string): Promise<void>;
    /**
     * 获取所有标签
     * Memos 标签通过 memos 列表中的 tags 字段聚合获取
     */
    listTags(): Promise<string[]>;
    /**
     * 创建 webhook
     */
    createWebhook(userId: string, config: {
        url: string;
        events: string[];
    }): Promise<MemosWebhook>;
}
/**
 * 创建 Memos API 客户端实例
 */
export declare function createMemosClient(baseUrl: string, accessToken?: string): MemosApiClient;
//# sourceMappingURL=memosApiService.d.ts.map