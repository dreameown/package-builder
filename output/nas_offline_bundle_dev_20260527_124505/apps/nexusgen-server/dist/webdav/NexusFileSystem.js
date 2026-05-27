// @ts-nocheck
"use strict";
/**
 * NexusGen 自定义 WebDAV 文件系统适配器
 * 将 WebDAV 操作映射到现有的 fileService 和 fileQueries
 * 支持用户文件隔离
 */
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.NexusFileSystem = void 0;
const webdav_server_1 = require("webdav-server");
const fs_1 = __importDefault(require("fs"));
const path_1 = __importDefault(require("path"));
const uuid_1 = require("uuid");
const mime_types_1 = __importDefault(require("mime-types"));
const db_1 = require("../database/db");
const UPLOAD_DIR = process.env.UPLOAD_DIR || './uploads';
/**
 * 将 WebDAV 路径转换为数据库中的逻辑路径
 */
function webdavPathToDbPath(webdavPath) {
    const pathStr = webdavPath.toString();
    return pathStr.replace(/^\/+/, '').replace(/\/+$/, '');
}
/**
 * 从 WebDAV 上下文中获取用户信息
 */
function getUserFromContext(ctx) {
    const user = ctx?.context?.user;
    if (user && user.userId && !user.isDefaultUser) {
        return {
            userId: user.userId, // 所有用户都只能看到自己的文件
            isAdmin: user.isAdministrator,
        };
    }
    return { userId: undefined, isAdmin: false };
}
/**
 * 从 WebDAV 上下文中获取用户ID（用于创建文件时关联）
 */
function getCreatorUserId(ctx) {
    const user = ctx?.context?.user;
    if (user && user.userId && !user.isDefaultUser) {
        return user.userId;
    }
    return undefined;
}
/**
 * 根据逻辑路径查找文件记录（带用户过滤）
 * 支持多级路径，如 "folder1/folder2/file.txt"
 */
async function findByLogicalPath(logicalPath, userId) {
    if (!logicalPath || logicalPath === '') {
        // 根目录
        return {
            id: 'root',
            filename: '',
            original_name: '',
            path: '',
            size: 0,
            mime_type: 'inode/directory',
            extension: '',
            is_directory: 1,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            parent_id: null,
            user_id: userId,
        };
    }
    // 解析路径，逐级查找
    const parts = logicalPath.split('/').filter(p => p);
    let currentParentId = null;
    let currentFile = null;
    for (const part of parts) {
        currentFile = await db_1.fileQueries.findByPathOrName(part, currentParentId, userId);
        if (!currentFile) {
            // 也尝试用完整路径查找（兼容旧数据）
            const file = await db_1.fileQueries.findByPath(logicalPath);
            if (file && (!userId || !file.user_id || file.user_id === userId)) {
                return file;
            }
            return null;
        }
        currentParentId = currentFile.id;
    }
    return currentFile;
}
/**
 * 自定义文件系统序列化器
 */
class NexusFileSystemSerializer {
    uid() {
        return 'NexusFileSystemSerializer-1.0.0';
    }
    serialize(_fs, callback) {
        callback(undefined, {});
    }
    unserialize(_serializedData, callback) {
        callback(undefined, new NexusFileSystem());
    }
}
/**
 * NexusGen 自定义文件系统
 */
class NexusFileSystem extends webdav_server_1.v2.FileSystem {
    constructor() {
        super(new NexusFileSystemSerializer());
    }
    /**
     * 获取资源类型（文件/目录）
     */
    _type(path, ctx, callback) {
        const dbPath = webdavPathToDbPath(path);
        const { userId } = getUserFromContext(ctx);
        findByLogicalPath(dbPath, userId)
            .then((file) => {
            if (!file) {
                callback(webdav_server_1.v2.Errors.ResourceNotFound);
                return;
            }
            callback(undefined, file.is_directory ? webdav_server_1.v2.ResourceType.Directory : webdav_server_1.v2.ResourceType.File);
        })
            .catch((err) => {
            console.error('[WebDAV] _type error:', err);
            callback(webdav_server_1.v2.Errors.ResourceNotFound);
        });
    }
    /**
     * 获取文件大小
     */
    _size(path, ctx, callback) {
        const dbPath = webdavPathToDbPath(path);
        const { userId } = getUserFromContext(ctx);
        findByLogicalPath(dbPath, userId)
            .then((file) => {
            if (!file) {
                callback(webdav_server_1.v2.Errors.ResourceNotFound);
                return;
            }
            callback(undefined, file.size || 0);
        })
            .catch((err) => {
            console.error('[WebDAV] _size error:', err);
            callback(webdav_server_1.v2.Errors.ResourceNotFound);
        });
    }
    /**
     * 获取 MIME 类型
     */
    _mimeType(path, ctx, callback) {
        const dbPath = webdavPathToDbPath(path);
        const { userId } = getUserFromContext(ctx);
        findByLogicalPath(dbPath, userId)
            .then((file) => {
            if (!file) {
                callback(webdav_server_1.v2.Errors.ResourceNotFound);
                return;
            }
            callback(undefined, file.mime_type || 'application/octet-stream');
        })
            .catch((err) => {
            console.error('[WebDAV] _mimeType error:', err);
            callback(webdav_server_1.v2.Errors.ResourceNotFound);
        });
    }
    /**
     * 获取最后修改时间
     */
    _lastModifiedDate(path, ctx, callback) {
        const dbPath = webdavPathToDbPath(path);
        const { userId } = getUserFromContext(ctx);
        findByLogicalPath(dbPath, userId)
            .then((file) => {
            if (!file) {
                callback(webdav_server_1.v2.Errors.ResourceNotFound);
                return;
            }
            const date = file.updated_at ? new Date(file.updated_at).getTime() : Date.now();
            callback(undefined, date);
        })
            .catch((err) => {
            console.error('[WebDAV] _lastModifiedDate error:', err);
            callback(webdav_server_1.v2.Errors.ResourceNotFound);
        });
    }
    /**
     * 获取创建时间
     */
    _creationDate(path, ctx, callback) {
        const dbPath = webdavPathToDbPath(path);
        const { userId } = getUserFromContext(ctx);
        findByLogicalPath(dbPath, userId)
            .then((file) => {
            if (!file) {
                callback(webdav_server_1.v2.Errors.ResourceNotFound);
                return;
            }
            const date = file.created_at ? new Date(file.created_at).getTime() : Date.now();
            callback(undefined, date);
        })
            .catch((err) => {
            console.error('[WebDAV] _creationDate error:', err);
            callback(webdav_server_1.v2.Errors.ResourceNotFound);
        });
    }
    /**
     * 读取目录内容
     */
    _readDir(path, ctx, callback) {
        const dbPath = webdavPathToDbPath(path);
        const { userId } = getUserFromContext(ctx);
        const user = ctx?.context?.user;
        console.log(`[WebDAV] _readDir: path=${dbPath}, userId=${userId}, username=${user?.username}, isAdmin=${user?.isAdministrator}`);
        (async () => {
            try {
                // 查找当前目录
                const dir = await findByLogicalPath(dbPath, userId);
                if (!dir) {
                    console.log(`[WebDAV] _readDir: 目录不存在 path=${dbPath}`);
                    callback(webdav_server_1.v2.Errors.ResourceNotFound);
                    return;
                }
                // 获取父目录 ID
                const parentId = dir.id === 'root' ? null : dir.id;
                // 查询子文件/目录（带用户过滤）
                const children = await db_1.fileQueries.findByParentId(parentId, 10000, 0, undefined, userId);
                console.log(`[WebDAV] _readDir: parentId=${parentId}, userId=${userId}, 找到 ${children.length} 个文件`);
                // 返回文件名列表
                const names = children.map((child) => child.original_name || child.filename);
                callback(undefined, names);
            }
            catch (err) {
                console.error('[WebDAV] _readDir error:', err);
                callback(webdav_server_1.v2.Errors.ResourceNotFound);
            }
        })();
    }
    /**
     * 创建文件或目录
     */
    _create(path, ctx, callback) {
        const dbPath = webdavPathToDbPath(path);
        const parentPath = path.getParent().toString().replace(/^\/+/, '').replace(/\/+$/, '');
        const name = path.fileName();
        const { userId } = getUserFromContext(ctx);
        const creatorUserId = getCreatorUserId(ctx); // 创建文件时使用实际用户ID
        (async () => {
            try {
                // 检查是否已存在
                const existing = await findByLogicalPath(dbPath, userId);
                if (existing) {
                    callback(webdav_server_1.v2.Errors.ResourceAlreadyExists);
                    return;
                }
                // 查找父目录
                let parentId = null;
                if (parentPath) {
                    const parent = await findByLogicalPath(parentPath, userId);
                    if (!parent || !parent.is_directory) {
                        callback(webdav_server_1.v2.Errors.ResourceNotFound);
                        return;
                    }
                    parentId = parent.id;
                }
                if (ctx.type.isDirectory) {
                    // 创建目录
                    const dirId = (0, uuid_1.v4)();
                    const dirPhysicalPath = path_1.default.join(UPLOAD_DIR, dirId);
                    fs_1.default.mkdirSync(dirPhysicalPath, { recursive: true });
                    await db_1.fileQueries.insert(dirId, name, name, dbPath, 0, 'inode/directory', '', parentId, 1, null, null, null, null, null, creatorUserId || null);
                    console.log(`[WebDAV] 创建目录: ${dbPath} (用户: ${creatorUserId || 'anonymous'})`);
                    callback();
                }
                else {
                    // 创建空文件
                    const fileId = (0, uuid_1.v4)();
                    const extension = path_1.default.extname(name);
                    const filename = `${fileId}${extension}`;
                    const filePath = path_1.default.join(UPLOAD_DIR, filename);
                    fs_1.default.writeFileSync(filePath, '');
                    const mimeType = mime_types_1.default.lookup(name) || 'application/octet-stream';
                    await db_1.fileQueries.insert(fileId, filename, name, dbPath, 0, mimeType, extension, parentId, 0, null, null, null, null, null, creatorUserId || null);
                    console.log(`[WebDAV] 创建文件: ${dbPath} (用户: ${creatorUserId || 'anonymous'})`);
                    callback();
                }
            }
            catch (err) {
                console.error('[WebDAV] _create error:', err);
                callback(webdav_server_1.v2.Errors.InvalidOperation);
            }
        })();
    }
    /**
     * 删除文件或目录
     */
    _delete(path, ctx, callback) {
        const dbPath = webdavPathToDbPath(path);
        const { userId } = getUserFromContext(ctx);
        (async () => {
            try {
                const file = await findByLogicalPath(dbPath, userId);
                if (!file || file.id === 'root') {
                    callback(webdav_server_1.v2.Errors.ResourceNotFound);
                    return;
                }
                // 递归删除函数
                const deleteRecursive = async (fileRecord) => {
                    if (fileRecord.is_directory) {
                        // 获取所有子文件（带用户过滤）
                        const children = await db_1.fileQueries.findByParentId(fileRecord.id, 10000, 0, undefined, userId);
                        for (const child of children) {
                            await deleteRecursive(child);
                        }
                        // 删除物理目录
                        const dirPath = path_1.default.join(UPLOAD_DIR, fileRecord.id);
                        if (fs_1.default.existsSync(dirPath)) {
                            fs_1.default.rmdirSync(dirPath, { recursive: true });
                        }
                    }
                    else {
                        // 删除物理文件
                        const filePath = path_1.default.join(UPLOAD_DIR, fileRecord.filename);
                        if (fs_1.default.existsSync(filePath)) {
                            fs_1.default.unlinkSync(filePath);
                        }
                        // 删除缩略图
                        if (fileRecord.thumbnail_path && fs_1.default.existsSync(fileRecord.thumbnail_path)) {
                            fs_1.default.unlinkSync(fileRecord.thumbnail_path);
                        }
                    }
                    // 从数据库删除
                    await db_1.fileQueries.delete(fileRecord.id);
                };
                await deleteRecursive(file);
                console.log(`[WebDAV] 删除: ${dbPath} (用户: ${getCreatorUserId(ctx) || 'anonymous'})`);
                callback();
            }
            catch (err) {
                console.error('[WebDAV] _delete error:', err);
                callback(webdav_server_1.v2.Errors.InvalidOperation);
            }
        })();
    }
    /**
     * 打开读取流（下载文件）
     */
    _openReadStream(path, ctx, callback) {
        const dbPath = webdavPathToDbPath(path);
        const { userId } = getUserFromContext(ctx);
        (async () => {
            try {
                const file = await findByLogicalPath(dbPath, userId);
                if (!file) {
                    callback(webdav_server_1.v2.Errors.ResourceNotFound);
                    return;
                }
                if (file.is_directory) {
                    callback(webdav_server_1.v2.Errors.InvalidOperation);
                    return;
                }
                const filePath = path_1.default.join(UPLOAD_DIR, file.filename);
                if (!fs_1.default.existsSync(filePath)) {
                    callback(webdav_server_1.v2.Errors.ResourceNotFound);
                    return;
                }
                const stream = fs_1.default.createReadStream(filePath);
                callback(undefined, stream);
            }
            catch (err) {
                console.error('[WebDAV] _openReadStream error:', err);
                callback(webdav_server_1.v2.Errors.ResourceNotFound);
            }
        })();
    }
    /**
     * 打开写入流（上传文件）
     */
    _openWriteStream(path, ctx, callback) {
        const dbPath = webdavPathToDbPath(path);
        const parentPath = path.getParent().toString().replace(/^\/+/, '').replace(/\/+$/, '');
        const name = path.fileName();
        const { userId } = getUserFromContext(ctx);
        const creatorUserId = getCreatorUserId(ctx); // 创建文件时使用实际用户ID
        (async () => {
            try {
                // 查找父目录
                let parentId = null;
                if (parentPath) {
                    const parent = await findByLogicalPath(parentPath, userId);
                    if (!parent || !parent.is_directory) {
                        callback(webdav_server_1.v2.Errors.ResourceNotFound);
                        return;
                    }
                    parentId = parent.id;
                }
                // 检查文件是否已存在
                const file = await findByLogicalPath(dbPath, userId);
                let fileId;
                let filename;
                let filePath;
                let isNew = false;
                if (file) {
                    // 文件已存在，覆盖写入
                    fileId = file.id;
                    filename = file.filename;
                    filePath = path_1.default.join(UPLOAD_DIR, filename);
                }
                else {
                    // 新文件
                    isNew = true;
                    fileId = (0, uuid_1.v4)();
                    const extension = path_1.default.extname(name);
                    filename = `${fileId}${extension}`;
                    filePath = path_1.default.join(UPLOAD_DIR, filename);
                }
                // 创建写入流
                const writeStream = fs_1.default.createWriteStream(filePath);
                // 保存文件引用用于 finish 事件
                const existingFile = file;
                // 监听写入完成
                writeStream.on('finish', async () => {
                    try {
                        const stats = fs_1.default.statSync(filePath);
                        const mimeType = mime_types_1.default.lookup(name) || 'application/octet-stream';
                        const extension = path_1.default.extname(name);
                        if (isNew) {
                            // 插入新记录（带用户ID）
                            await db_1.fileQueries.insert(fileId, filename, name, dbPath, stats.size, mimeType, extension, parentId, 0, null, null, null, null, null, creatorUserId || null);
                            console.log(`[WebDAV] 上传新文件: ${dbPath} (${stats.size} bytes, 用户: ${creatorUserId || 'anonymous'})`);
                        }
                        else if (existingFile) {
                            // 更新现有记录的大小
                            await db_1.fileQueries.updateSize(fileId, stats.size);
                            console.log(`[WebDAV] 更新文件: ${dbPath} (${stats.size} bytes)`);
                        }
                    }
                    catch (err) {
                        console.error('[WebDAV] 写入完成后更新数据库失败:', err);
                    }
                });
                callback(undefined, writeStream);
            }
            catch (err) {
                console.error('[WebDAV] _openWriteStream error:', err);
                callback(webdav_server_1.v2.Errors.InvalidOperation);
            }
        })();
    }
    /**
     * 复制文件或目录
     */
    _copy(pathFrom, pathTo, ctx, callback) {
        const fromDbPath = webdavPathToDbPath(pathFrom);
        const toDbPath = webdavPathToDbPath(pathTo);
        const toParentPath = pathTo.getParent().toString().replace(/^\/+/, '').replace(/\/+$/, '');
        const toName = pathTo.fileName();
        const { userId } = getUserFromContext(ctx);
        const creatorUserId = getCreatorUserId(ctx);
        (async () => {
            try {
                const source = await findByLogicalPath(fromDbPath, userId);
                if (!source || source.id === 'root') {
                    callback(webdav_server_1.v2.Errors.ResourceNotFound);
                    return;
                }
                // 查找目标父目录
                let targetParentId = null;
                if (toParentPath) {
                    const targetParent = await findByLogicalPath(toParentPath, userId);
                    if (!targetParent || !targetParent.is_directory) {
                        callback(webdav_server_1.v2.Errors.ResourceNotFound);
                        return;
                    }
                    targetParentId = targetParent.id;
                }
                // 检查目标是否已存在
                const existing = await findByLogicalPath(toDbPath, userId);
                const overwrite = existing !== null;
                if (source.is_directory) {
                    // 暂不支持复制目录
                    callback(webdav_server_1.v2.Errors.InvalidOperation);
                    return;
                }
                // 复制文件
                const newId = (0, uuid_1.v4)();
                const extension = source.extension || path_1.default.extname(toName);
                const newFilename = `${newId}${extension}`;
                const sourcePath = path_1.default.join(UPLOAD_DIR, source.filename);
                const targetPath = path_1.default.join(UPLOAD_DIR, newFilename);
                fs_1.default.copyFileSync(sourcePath, targetPath);
                if (overwrite) {
                    // 删除旧文件
                    const oldPath = path_1.default.join(UPLOAD_DIR, existing.filename);
                    if (fs_1.default.existsSync(oldPath)) {
                        fs_1.default.unlinkSync(oldPath);
                    }
                    await db_1.fileQueries.delete(existing.id);
                }
                const stats = fs_1.default.statSync(targetPath);
                await db_1.fileQueries.insert(newId, newFilename, toName, toDbPath, stats.size, source.mime_type, extension, targetParentId, 0, null, source.ai_summary, source.extracted_text, source.ai_embedding, source.tags, creatorUserId || null);
                console.log(`[WebDAV] 复制: ${fromDbPath} -> ${toDbPath} (用户: ${creatorUserId || 'anonymous'})`);
                callback(undefined, overwrite);
            }
            catch (err) {
                console.error('[WebDAV] _copy error:', err);
                callback(webdav_server_1.v2.Errors.InvalidOperation);
            }
        })();
    }
    /**
     * 移动文件或目录
     */
    _move(pathFrom, pathTo, ctx, callback) {
        const fromDbPath = webdavPathToDbPath(pathFrom);
        const toDbPath = webdavPathToDbPath(pathTo);
        const toParentPath = pathTo.getParent().toString().replace(/^\/+/, '').replace(/\/+$/, '');
        const toName = pathTo.fileName();
        const { userId } = getUserFromContext(ctx);
        (async () => {
            try {
                const source = await findByLogicalPath(fromDbPath, userId);
                if (!source || source.id === 'root') {
                    callback(webdav_server_1.v2.Errors.ResourceNotFound);
                    return;
                }
                // 查找目标父目录
                let targetParentId = null;
                if (toParentPath) {
                    const targetParent = await findByLogicalPath(toParentPath, userId);
                    if (!targetParent || !targetParent.is_directory) {
                        callback(webdav_server_1.v2.Errors.ResourceNotFound);
                        return;
                    }
                    targetParentId = targetParent.id;
                }
                // 检查目标是否已存在
                const existing = await findByLogicalPath(toDbPath, userId);
                const overwrite = existing !== null;
                if (overwrite) {
                    // 删除目标文件
                    const oldPath = path_1.default.join(UPLOAD_DIR, existing.filename);
                    if (fs_1.default.existsSync(oldPath)) {
                        fs_1.default.unlinkSync(oldPath);
                    }
                    await db_1.fileQueries.delete(existing.id);
                }
                // 更新数据库记录
                await db_1.fileQueries.rename(source.id, toName, toDbPath);
                // 如果父目录变了，也要更新 parent_id
                if (source.parent_id !== targetParentId) {
                    await db_1.fileQueries.update(source.filename, toDbPath, targetParentId, source.thumbnail_path, source.ai_summary, source.extracted_text, source.ai_embedding, source.tags, source.id);
                }
                console.log(`[WebDAV] 移动: ${fromDbPath} -> ${toDbPath} (用户: ${getCreatorUserId(ctx) || 'anonymous'})`);
                callback(undefined, overwrite);
            }
            catch (err) {
                console.error('[WebDAV] _move error:', err);
                callback(webdav_server_1.v2.Errors.InvalidOperation);
            }
        })();
    }
    /**
     * 重命名
     */
    _rename(pathFrom, newName, ctx, callback) {
        const fromDbPath = webdavPathToDbPath(pathFrom);
        const parentPath = pathFrom.getParent().toString().replace(/^\/+/, '').replace(/\/+$/, '');
        const newDbPath = parentPath ? `${parentPath}/${newName}` : newName;
        const { userId } = getUserFromContext(ctx);
        (async () => {
            try {
                const source = await findByLogicalPath(fromDbPath, userId);
                if (!source || source.id === 'root') {
                    callback(webdav_server_1.v2.Errors.ResourceNotFound);
                    return;
                }
                // 检查新名称是否已存在
                const existing = await findByLogicalPath(newDbPath, userId);
                if (existing) {
                    callback(webdav_server_1.v2.Errors.ResourceAlreadyExists);
                    return;
                }
                // 更新数据库
                await db_1.fileQueries.rename(source.id, newName, newDbPath);
                console.log(`[WebDAV] 重命名: ${fromDbPath} -> ${newDbPath} (用户: ${getCreatorUserId(ctx) || 'anonymous'})`);
                callback(undefined, false);
            }
            catch (err) {
                console.error('[WebDAV] _rename error:', err);
                callback(webdav_server_1.v2.Errors.InvalidOperation);
            }
        })();
    }
    /**
     * 属性管理器
     */
    _propertyManager(_path, _ctx, callback) {
        callback(undefined, new webdav_server_1.v2.LocalPropertyManager());
    }
    /**
     * 锁管理器
     */
    _lockManager(_path, _ctx, callback) {
        callback(undefined, new webdav_server_1.v2.LocalLockManager());
    }
}
exports.NexusFileSystem = NexusFileSystem;
//# sourceMappingURL=NexusFileSystem.js.map