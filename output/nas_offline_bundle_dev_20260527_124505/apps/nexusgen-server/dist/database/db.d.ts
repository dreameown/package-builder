import Database from 'better-sqlite3';
import { AgentRunCompleteInput, AgentRunConfirmationStateUpdateInput, AgentRunEventInsertInput, AgentRunInsertInput, AgentRunStatus, AgentStepCompleteInput, AgentStepInsertInput, AgentToolCallCompleteInput, AgentToolCallInsertInput, FileMetadata, User } from '../types';
type BetterSqlite3Db = ReturnType<typeof Database>;
type DbParams = readonly any[] | undefined;
export declare const dbRun: (sql: string, params?: DbParams) => Promise<void>;
export declare const dbGet: (sql: string, params?: DbParams) => Promise<any>;
export declare const dbAll: (sql: string, params?: DbParams) => Promise<any[]>;
export declare const dbExec: (sql: string) => Promise<void>;
export declare function initDatabase(): Promise<void>;
export declare const dirAclQueries: {
    upsert: (id: string, userId: string, pathPrefix: string, mask: number) => Promise<void>;
    delete: (id: string) => Promise<void>;
    listByUser: (userId: string) => Promise<any[]>;
    listAll: () => Promise<any[]>;
};
export declare const groupQueries: {
    create: (id: string, name: string) => Promise<void>;
    rename: (id: string, name: string) => Promise<void>;
    delete: (id: string) => Promise<void>;
    list: () => Promise<any[]>;
    get: (id: string) => Promise<any>;
    addUser: (userId: string, groupId: string) => Promise<void>;
    removeUser: (userId: string, groupId: string) => Promise<void>;
    listMembers: (groupId: string) => Promise<{
        user_id: string;
    }[]>;
    listUserGroups: (userId: string) => Promise<{
        group_id: string;
    }[]>;
};
export declare const pathAclQueries: {
    upsert: (id: string, principalType: "user" | "group", principalId: string, pathPrefix: string, mask: number) => Promise<void>;
    delete: (id: string) => Promise<void>;
    deleteAllForPrincipal: (principalType: "user" | "group", principalId: string) => Promise<void>;
    deleteForPrincipalPath: (principalType: "user" | "group", principalId: string, pathPrefix: string) => Promise<void>;
    listByPathPrefix: (pathPrefix: string) => Promise<any[]>;
    listByPrincipal: (principalType: "user" | "group", principalId: string) => Promise<any[]>;
    listForPrincipals: (principalType: "user" | "group", principalIds: string[]) => Promise<any[]>;
};
export declare const fileQueries: {
    insert: (id: string, filename: string, originalName: string, path: string, size: number, mimeType: string, extension: string, parentId: string | null, isDirectory: number, thumbnailPath: string | null, aiSummary: string | null, extractedText: string | null, aiEmbedding: string | null, tags: string | null, userId?: string | null, previewPath?: string | null) => Promise<void>;
    findById: (id: string) => Promise<any>;
    findByPath: (filePath: string) => Promise<any>;
    /** 按路径列表批量查询，并保持与 paths 相同的顺序（去重路径）；用于 nas-index-system 搜索结果回填 */
    findByPathsOrdered: (paths: string[], userId?: string) => Promise<any[]>;
    /** 按文件 ID 列表批量查询，并保持与 ids 相同的顺序；用于向量网关 file_id/asset_id 回填 */
    findByIdsOrdered: (ids: string[], userId?: string) => Promise<any[]>;
    findByPathOrName: (pathOrName: string, parentId: string | null, userId?: string) => Promise<any>;
    findByParentId: (parentId: string | null, limit: number, offset: number, minAestheticScore?: number, userId?: string) => Promise<any[]>;
    updateAestheticScore: (id: string, score: number) => Promise<void>;
    updatePreviewPath: (id: string, previewPath: string | null) => Promise<void>;
    updateSize: (id: string, size: number) => Promise<void>;
    update: (filename: string, filePath: string, parentId: string | null, thumbnailPath: string | null, aiSummary: string | null, extractedText: string | null, aiEmbedding: string | null, tags: string | null, id: string) => Promise<void>;
    delete: (id: string) => Promise<void>;
    rename: (id: string, newFilename: string, newPath: string) => Promise<void>;
    search: (searchTerm: string, limit: number, offset: number, fileType?: string, minAestheticScore?: number, userId?: string, useSynonyms?: boolean) => Promise<{
        files: any[];
        total: number;
    }>;
    searchCount: (searchTerm: string, fileType?: string, minAestheticScore?: number) => Promise<number>;
    countByParentId: (parentId: string | null, minAestheticScore?: number, userId?: string) => Promise<number>;
    findImagesByAestheticScore: (minScore: number, limit: number, offset: number, userId?: string) => Promise<any[]>;
    countImagesByAestheticScore: (minScore: number, userId?: string) => Promise<number>;
    migrateOrphanFilesToUser: (userId: string) => Promise<number>;
    findByExtensions: (extensions: string[], limit: number, offset: number, minAestheticScore?: number, userId?: string, tag?: string) => Promise<any[]>;
};
export declare function rowToFileMetadata(row: any): FileMetadata & {
    similarity?: number;
};
export declare const todoQueries: {
    insert: (id: string, text: string, completed: number, priority: string, dueDate: string | null, userId?: string) => Promise<void>;
    findAll: (limit: number, offset: number, userId?: string) => Promise<any[]>;
    findById: (id: string, userId?: string) => Promise<any>;
    update: (id: string, text: string, completed: number, priority: string, dueDate: string | null, userId?: string) => Promise<void>;
    delete: (id: string, userId?: string) => Promise<void>;
    search: (searchTerm: string, limit: number, offset: number, userId?: string) => Promise<any[]>;
    count: (userId?: string) => Promise<number>;
};
export declare const diaryQueries: {
    insert: (id: string, title: string, content: string, tags: string | null, userId?: string) => Promise<void>;
    findAll: (limit: number, offset: number, userId?: string) => Promise<any[]>;
    findById: (id: string, userId?: string) => Promise<any>;
    update: (id: string, title: string, content: string, tags: string | null, userId?: string) => Promise<void>;
    delete: (id: string, userId?: string) => Promise<void>;
    search: (searchTerm: string, limit: number, offset: number, userId?: string) => Promise<any[]>;
    count: (userId?: string) => Promise<number>;
};
export declare const storeQueries: {
    initTable: () => Promise<void>;
    getAll: () => Promise<any[]>;
    getByApp: (appId: string) => Promise<any>;
    getByUser: (userId: string) => Promise<any[]>;
    getByAppAndUser: (appId: string, userId: string) => Promise<any>;
    getById: (id: string) => Promise<any>;
    insert: (id: string, appId: string, type: string, status: string, config: string, userId: string) => Promise<void>;
    updateStatus: (id: string, status: string, containerId?: string) => Promise<void>;
    updateConfig: (id: string, config: string) => Promise<void>;
    delete: (id: string) => Promise<void>;
    updateAccessStatus: (id: string, accessStatus: string, accessError?: string | null) => Promise<void>;
};
export declare const storeSizeQueries: {
    initTable: () => Promise<void>;
    getAll: () => Promise<{
        app_id: string;
        size: string;
    }[]>;
    upsert: (appId: string, size: string) => Promise<void>;
};
export declare const agentRunQueries: {
    insert: (input: AgentRunInsertInput) => Promise<void>;
    findById: (id: string) => Promise<any>;
    findByParentRunId: (parentRunId: string) => Promise<any[]>;
    updateStatus: (id: string, status: AgentRunStatus, currentStepIndex?: number) => Promise<void>;
    updateConfirmationState: (id: string, input: AgentRunConfirmationStateUpdateInput) => Promise<void>;
    complete: (id: string, input: AgentRunCompleteInput) => Promise<void>;
};
export declare const agentStepQueries: {
    insert: (input: AgentStepInsertInput) => Promise<void>;
    complete: (id: string, input: AgentStepCompleteInput) => Promise<void>;
};
export declare const agentToolCallQueries: {
    insert: (input: AgentToolCallInsertInput) => Promise<void>;
    complete: (id: string, input: AgentToolCallCompleteInput) => Promise<void>;
};
export declare const agentRunEventQueries: {
    insert: (input: AgentRunEventInsertInput) => Promise<void>;
    findByRunId: (runId: string) => Promise<any[]>;
};
export declare function closeDatabase(): Promise<void>;
export declare const userQueries: {
    insert: (id: string, username: string, passwordHash: string, role: string) => Promise<void>;
    findById: (id: string) => Promise<any>;
    findByUsername: (username: string) => Promise<any>;
    findAll: () => Promise<any[]>;
    update: (id: string, username: string, role: string, isActive: number) => Promise<void>;
    updatePassword: (id: string, passwordHash: string) => Promise<void>;
    delete: (id: string) => Promise<void>;
    count: () => Promise<number>;
};
export declare function rowToUser(row: any): Omit<User, 'passwordHash'> & {
    passwordHash?: string;
};
export declare const chatSessionQueries: {
    insert: (id: string, userId: string, title: string, messages: string) => Promise<void>;
    findByUserId: (userId: string, limit: number, offset: number) => Promise<any[]>;
    findSummariesByUserId: (userId: string, limit: number, offset: number) => Promise<any[]>;
    findById: (id: string) => Promise<any>;
    findByIdAndUserId: (id: string, userId: string) => Promise<any>;
    getCanonicalStateRaw: (id: string, userId: string) => Promise<any>;
    update: (id: string, title: string, messages: string) => Promise<void>;
    updateCanonicalStateRaw: (id: string, userId: string, canonicalMessagesJson: string, recentEntityRefsJson: string, canonicalSummaryJson: string | null, canonicalSummaryUpdatedAt: string | null, pendingActionJson: string | null) => Promise<void>;
    delete: (id: string) => Promise<void>;
    countByUserId: (userId: string) => Promise<number>;
};
declare const _default: BetterSqlite3Db;
export default _default;
//# sourceMappingURL=db.d.ts.map