import { FileMetadata } from '../types';
/**
 * 搜索本地文件 Agent（非图片文件）
 * 使用 find 命令直接搜索存储池目录，不依赖 SQLite 索引
 * @param query 搜索关键词
 * @param parentId 可选：相对子目录（如 notes）或 users/... 逻辑路径，限定在当前用户文档树下
 * @param limit 返回结果数量限制
 * @param userId 用户ID（可选，用于确定用户专属目录）
 * @returns 匹配的文件列表
 */
export declare function searchLocalFilesAgent(query: string, _parentId?: string, limit?: number, userId?: string): Promise<{
    success: boolean;
    files: FileMetadata[];
    total: number;
    message?: string;
}>;
/**
 * 搜索本地图片 Agent
 * 使用 find 命令直接搜索存储池目录，不依赖 SQLite 索引
 * @param query 搜索关键词（使用 * 或空字符串返回所有图片）
 * @param minAestheticScore 最低美学评分（可选，find 无法过滤，仅记录）
 * @param limit 返回结果数量限制
 * @param userId 用户ID（可选，用于确定用户专属目录）
 * @returns 匹配的图片列表
 */
export declare function searchLocalImagesAgent(query: string, minAestheticScore?: number, limit?: number, userId?: string): Promise<{
    success: boolean;
    files: FileMetadata[];
    total: number;
    message?: string;
}>;
/**
 * 读取本地图片 Agent
 * @param fileId 文件ID
 * @param userId 用户ID（可选，用于用户隔离）
 * @returns 图片信息和 base64 数据
 */
export declare function readLocalImageAgent(fileId: string, userId?: string): Promise<{
    success: boolean;
    message?: string;
    file?: FileMetadata;
    imageData?: string;
}>;
/**
 * 读取本地文件 Agent
 * @param fileId 文件ID
 * @param userId 用户ID（可选，用于用户隔离）
 * @returns 文件信息和内容
 */
export declare function readLocalFileAgent(fileId: string, userId?: string): Promise<{
    success: boolean;
    message?: string;
    file?: FileMetadata;
    content?: string;
}>;
/**
 * 删除本地文件 Agent
 * @param fileId 文件ID
 * @param confirm 确认删除（可选，用于安全确认）
 * @returns 删除结果
 */
export declare function deleteLocalFileAgent(fileId: string, confirm?: boolean): Promise<{
    success: boolean;
    message: string;
    deletedFile?: {
        id: string;
        filename: string;
        originalName: string;
    };
}>;
/**
 * 写入本地文件 Agent
 * @param filename 文件名（支持 .txt 和 .md）
 * @param content 文件内容
 * @param parentId 父目录逻辑路径（可选，如 'notes'，会自动拼接到用户文档目录下）
 * @param userId 用户ID（可选，用于确定用户专属目录）
 * @returns 写入结果
 */
export declare function writeLocalFileAgent(filename: string, content: string, parentId?: string, userId?: string): Promise<{
    success: boolean;
    message: string;
    file?: FileMetadata;
}>;
/**
 * 获取可用的 Agent 工具定义
 * 用于本地 OpenAI-compatible Function Calling
 */
export declare function getAgentTools(): ({
    name: string;
    description: string;
    enabled: boolean;
    promptHint: string;
    parameters: {
        type: string;
        properties: {
            query: {
                type: string;
                description: string;
            };
            parentId: {
                type: string;
                description: string;
            };
            limit: {
                type: string;
                description: string;
                default: number;
            };
            recursive?: undefined;
            minAestheticScore?: undefined;
            filename?: undefined;
            content?: undefined;
        };
        required: string[];
    };
} | {
    name: string;
    description: string;
    enabled: boolean;
    promptHint: string;
    parameters: {
        type: string;
        properties: {
            query: {
                type: string;
                description: string;
            };
            parentId: {
                type: string;
                description: string;
            };
            limit: {
                type: string;
                description: string;
                default: number;
            };
            recursive: {
                type: string;
                description: string;
            };
            minAestheticScore?: undefined;
            filename?: undefined;
            content?: undefined;
        };
        required?: undefined;
    };
} | {
    name: string;
    description: string;
    enabled: boolean;
    promptHint: string;
    parameters: {
        type: string;
        properties: {
            query: {
                type: string;
                description: string;
            };
            minAestheticScore: {
                type: string;
                description: string;
            };
            limit: {
                type: string;
                description: string;
                default: number;
            };
            parentId?: undefined;
            recursive?: undefined;
            filename?: undefined;
            content?: undefined;
        };
        required: string[];
    };
} | {
    name: string;
    description: string;
    enabled: boolean;
    promptHint: string;
    parameters: {
        type: string;
        properties: {
            query?: undefined;
            parentId?: undefined;
            limit?: undefined;
            recursive?: undefined;
            minAestheticScore?: undefined;
            filename?: undefined;
            content?: undefined;
        };
        required: never[];
    };
} | {
    name: string;
    description: string;
    enabled: boolean;
    promptHint: string;
    parameters: {
        type: string;
        properties: {
            filename: {
                type: string;
                description: string;
            };
            content: {
                type: string;
                description: string;
            };
            parentId: {
                type: string;
                description: string;
            };
            query?: undefined;
            limit?: undefined;
            recursive?: undefined;
            minAestheticScore?: undefined;
        };
        required: string[];
    };
})[];
/**
 * 执行 Agent 工具调用
 * @param toolName 工具名称
 * @param parameters 工具参数
 * @param userId 用户ID（可选，用于用户隔离）
 * @returns 工具执行结果
 */
export declare function executeAgentTool(toolName: string, parameters: any, userId?: string): Promise<any>;
//# sourceMappingURL=agentService.d.ts.map