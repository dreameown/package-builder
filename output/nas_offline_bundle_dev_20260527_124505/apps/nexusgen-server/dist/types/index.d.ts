export interface FileMetadata {
    id: string;
    filename: string;
    originalName: string;
    path: string;
    size: number;
    mimeType: string;
    extension: string;
    createdAt: Date;
    updatedAt: Date;
    parentId?: string;
    isDirectory: boolean;
    thumbnailPath?: string;
    previewPath?: string;
    downloadPath?: string;
    aiEmbedding?: number[];
    aiSummary?: string;
    extractedText?: string;
    tags?: string[];
    aestheticScore?: number;
    userId?: string;
}
export interface FileUploadRequest {
    file: Express.Multer.File;
    parentId?: string;
    tags?: string[];
}
export interface FileListQuery {
    parentId?: string;
    page?: number;
    limit?: number;
    sortBy?: 'name' | 'size' | 'createdAt' | 'updatedAt';
    order?: 'asc' | 'desc';
    search?: string;
    fileType?: string;
    minAestheticScore?: number;
    userId?: string;
    /** 旧 SQLite 文件索引搜索（nasIndexSearchClient，现走 NAS_MM_GATEWAY_HTTP_BASE 聚合检索）；与 /api/fs 聚合搜索无关 */
    indexSearchMode?: 'auto' | 'vector' | 'text' | 'fast';
    indexSearchIntent?: 'semantic' | 'identity' | 'hybrid';
    includeExplanation?: boolean;
}
export interface FileMoveRequest {
    targetParentId: string;
}
export interface FileRenameRequest {
    newName: string;
}
export interface AISearchRequest {
    query: string;
    limit?: number;
    threshold?: number;
}
export interface AISearchResult {
    file: FileMetadata;
    similarity: number;
    matchedContent?: string;
}
export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';
export interface ChatTurn {
    role: ChatRole;
    content: string;
    timestamp?: string;
}
export interface ContextPolicy {
    recentTurns?: number;
    tokenBudget?: number;
}
export interface MemoryPolicy {
    maxFacts?: number;
    maxSummaries?: number;
}
export interface OrchestratedChatRequest {
    sessionId?: string;
    userInput: string;
    history?: ChatTurn[];
    contextPolicy?: ContextPolicy;
    memoryPolicy?: MemoryPolicy;
}
export interface OrchestratedPrompt {
    sessionId: string;
    memoryContext: string[];
    recentContext: ChatTurn[];
    messages: ChatTurn[];
    tokenEstimate: number;
}
export interface User {
    id: string;
    username: string;
    passwordHash: string;
    role: 'admin' | 'user';
    /** nas-authd 能力标签（可选，JSON 响应中为 string[]） */
    capabilities?: string[];
    createdAt: Date;
    updatedAt: Date;
    isActive: boolean;
}
export interface JWTPayload {
    userId: string;
    username: string;
    role: 'admin' | 'user';
    /** LocalNASJWT capabilities/scopes issued by nas-authd. */
    capabilities?: string[];
    scopes?: string[];
}
export interface LoginRequest {
    username: string;
    password: string;
}
export interface LoginResponse {
    token: string;
    user: Omit<User, 'passwordHash'>;
    expiresIn: number;
}
export interface CreateUserRequest {
    username: string;
    password: string;
    role?: 'admin' | 'user';
}
export * from './agentRun';
export * from './sessionCanonicalState';
//# sourceMappingURL=index.d.ts.map