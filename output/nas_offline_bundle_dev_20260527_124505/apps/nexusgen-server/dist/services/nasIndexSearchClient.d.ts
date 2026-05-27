import type { FileListQuery } from '../types';
export declare function isNasIndexSearchEnabled(): boolean;
export declare function normalizeIndexPathForDb(indexPath: string): string;
export type NasIndexKeywordMode = 'auto' | 'vector' | 'text' | 'fast';
/**
 * 通过聚合索引服务解析搜索：返回 null 表示索引链路未产出可用结果，由调用方决定后续策略。
 */
export declare function searchFilesViaNasIndex(query: FileListQuery): Promise<{
    files: any[];
    total: number;
    indexMode?: string;
} | null>;
//# sourceMappingURL=nasIndexSearchClient.d.ts.map