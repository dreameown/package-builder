import { FileMetadata, FileListQuery } from '../types';
export declare class FileService {
    /**
     * 上传文件
     */
    uploadFile(file: Express.Multer.File, parentId?: string, tags?: string[], userId?: string): Promise<FileMetadata>;
    private processAIAnalysisAsync;
    /**
     * 创建目录
     */
    createDirectory(name: string, parentId?: string, userId?: string): Promise<FileMetadata>;
    /**
     * 获取文件列表
     */
    listFiles(query: FileListQuery): Promise<{
        files: FileMetadata[];
        total: number;
        page: number;
        limit: number;
    }>;
    /**
     * 获取文件详情
     */
    getFileById(id: string): Promise<FileMetadata | null>;
    /**
     * 下载文件
     */
    downloadFile(id: string): Promise<{
        filePath: string;
        metadata: FileMetadata;
    }>;
    /**
     * 删除文件
     */
    deleteFile(id: string): Promise<void>;
    /**
     * 重命名文件
     */
    renameFile(id: string, newName: string): Promise<FileMetadata>;
    /**
     * 生成同级下不重复的新文件名
     */
    private generateUniqueName;
    /**
     * 复制文件（仅文件，不含文件夹）
     */
    copyFile(id: string, targetParentId?: string): Promise<FileMetadata>;
    /**
     * 移动文件
     */
    moveFile(id: string, targetParentId: string): Promise<FileMetadata>;
}
export declare const fileService: FileService;
//# sourceMappingURL=fileService.d.ts.map