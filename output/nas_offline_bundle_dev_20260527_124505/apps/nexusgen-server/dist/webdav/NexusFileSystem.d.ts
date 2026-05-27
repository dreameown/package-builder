/**
 * NexusGen 自定义 WebDAV 文件系统适配器
 * 将 WebDAV 操作映射到现有的 fileService 和 fileQueries
 * 支持用户文件隔离
 */
declare var __importDefault: any;
declare const webdav_server_1: any;
declare const fs_1: any;
declare const path_1: any;
declare const uuid_1: any;
declare const mime_types_1: any;
declare const db_1: any;
declare const UPLOAD_DIR: string;
/**
 * 将 WebDAV 路径转换为数据库中的逻辑路径
 */
declare function webdavPathToDbPath(webdavPath: any): any;
/**
 * 从 WebDAV 上下文中获取用户信息
 */
declare function getUserFromContext(ctx: any): {
    userId: any;
    isAdmin: any;
};
/**
 * 从 WebDAV 上下文中获取用户ID（用于创建文件时关联）
 */
declare function getCreatorUserId(ctx: any): any;
/**
 * 根据逻辑路径查找文件记录（带用户过滤）
 * 支持多级路径，如 "folder1/folder2/file.txt"
 */
declare function findByLogicalPath(logicalPath: any, userId: any): Promise<any>;
/**
 * 自定义文件系统序列化器
 */
declare class NexusFileSystemSerializer {
    uid(): string;
    serialize(_fs: any, callback: any): void;
    unserialize(_serializedData: any, callback: any): void;
}
/**
 * NexusGen 自定义文件系统
 */
declare class NexusFileSystem extends webdav_server_1.v2.FileSystem {
    constructor();
    /**
     * 获取资源类型（文件/目录）
     */
    _type(path: any, ctx: any, callback: any): void;
    /**
     * 获取文件大小
     */
    _size(path: any, ctx: any, callback: any): void;
    /**
     * 获取 MIME 类型
     */
    _mimeType(path: any, ctx: any, callback: any): void;
    /**
     * 获取最后修改时间
     */
    _lastModifiedDate(path: any, ctx: any, callback: any): void;
    /**
     * 获取创建时间
     */
    _creationDate(path: any, ctx: any, callback: any): void;
    /**
     * 读取目录内容
     */
    _readDir(path: any, ctx: any, callback: any): void;
    /**
     * 创建文件或目录
     */
    _create(path: any, ctx: any, callback: any): void;
    /**
     * 删除文件或目录
     */
    _delete(path: any, ctx: any, callback: any): void;
    /**
     * 打开读取流（下载文件）
     */
    _openReadStream(path: any, ctx: any, callback: any): void;
    /**
     * 打开写入流（上传文件）
     */
    _openWriteStream(path: any, ctx: any, callback: any): void;
    /**
     * 复制文件或目录
     */
    _copy(pathFrom: any, pathTo: any, ctx: any, callback: any): void;
    /**
     * 移动文件或目录
     */
    _move(pathFrom: any, pathTo: any, ctx: any, callback: any): void;
    /**
     * 重命名
     */
    _rename(pathFrom: any, newName: any, ctx: any, callback: any): void;
    /**
     * 属性管理器
     */
    _propertyManager(_path: any, _ctx: any, callback: any): void;
    /**
     * 锁管理器
     */
    _lockManager(_path: any, _ctx: any, callback: any): void;
}
//# sourceMappingURL=NexusFileSystem.d.ts.map