"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.fileService = exports.FileService = void 0;
const fs_2 = __importDefault(require("fs"));
const path_2 = __importDefault(require("path"));
const uuid_2 = require("uuid");
const mime_types_2 = __importDefault(require("mime-types"));
const db_2 = require("../database/db");
const fileProcessor_1 = require("./fileProcessor");
const aiService_1 = require("./aiService");
const nasIndexSearchClient_1 = require("./nasIndexSearchClient");
// 上传目录统一走环境变量，默认与 pm2 配置保持一致。
const UPLOAD_DIR = process.env.UPLOAD_DIR || '/data/uploads';
const THUMBNAIL_DIR = path_2.default.join(UPLOAD_DIR, 'thumbnails');
const POST_UPLOAD_ASYNC_ANALYSIS = process.env.POST_UPLOAD_ASYNC_ANALYSIS === 'true';
function normalizeFileSearchSource(raw) {
    const v = String(raw || '').trim().toLowerCase();
    if (v === 'index')
        return 'index';
    if (v === 'sqlite')
        return 'sqlite';
    return 'auto';
}
function currentFileSearchSource() {
    return normalizeFileSearchSource(process.env.NAS_FILE_SEARCH_SOURCE || process.env.NAS_SEARCH_SOURCE);
}
// 确保上传目录存在
if (!fs_2.default.existsSync(UPLOAD_DIR)) {
    fs_2.default.mkdirSync(UPLOAD_DIR, { recursive: true });
}
// 初始化数据库（异步）
(0, db_2.initDatabase)().catch(err => {
    console.error('数据库初始化失败:', err);
});
class FileService {
    /**
     * 上传文件
     */
    async uploadFile(file, parentId, tags, userId) {
        console.log('\n╔════════════════════════════════════════════════════════════╗');
        console.log('║           🚀 开始处理文件上传                              ║');
        console.log('╚════════════════════════════════════════════════════════════╝');
        console.log('📄 文件名:', file.originalname);
        console.log('📦 文件大小:', (file.size / 1024).toFixed(2), 'KB');
        console.log('📋 MIME类型:', file.mimetype);
        console.log('🏷️  用户标签:', tags || '无');
        console.log('📁 父目录ID:', parentId || '根目录');
        console.log('👤 用户ID:', userId || '无');
        const fileId = (0, uuid_2.v4)();
        const extension = path_2.default.extname(file.originalname);
        const filename = `${fileId}${extension}`;
        const filePath = path_2.default.join(UPLOAD_DIR, filename);
        console.log('🆔 生成文件ID:', fileId);
        console.log('💾 保存路径:', filePath);
        // 保存文件
        fs_2.default.writeFileSync(filePath, file.buffer);
        console.log('✅ 文件保存成功');
        // 获取父目录路径
        let parentPath = '';
        if (parentId) {
            const parent = await db_2.fileQueries.findById(parentId);
            if (!parent || !parent.is_directory) {
                throw new Error('父目录不存在或不是目录');
            }
            parentPath = parent.path;
        }
        // 逻辑路径用于展示/目录结构。若同目录同名，自动生成“副本”名称，避免 path 唯一约束冲突。
        let finalOriginalName = await this.generateUniqueName(file.originalname, parentId);
        let fullPath = parentPath ? path_2.default.join(parentPath, finalOriginalName) : finalOriginalName;
        const mimeType = file.mimetype || mime_types_2.default.lookup(file.originalname) || 'application/octet-stream';
        // 上传阶段仅做“落盘+入库”，不进行缩略图/预览/AI 等重处理。
        const processed = { extractedText: undefined, thumbnailPath: undefined, previewPath: undefined };
        // 用户提供的标签直接使用
        const finalTags = tags;
        if (finalTags) {
            console.log('🏷️  使用用户提供的标签:', finalTags);
        }
        console.log('\n💾 保存到数据库（基本信息）...');
        for (let attempt = 0; attempt < 5; attempt += 1) {
            try {
                await db_2.fileQueries.insert(fileId, filename, finalOriginalName, fullPath, file.size, mimeType, extension, parentId || null, 0, processed.thumbnailPath || null, null, // aiSummary - 异步更新
                processed.extractedText || null, null, // aiEmbedding - 已移除
                finalTags ? JSON.stringify(finalTags) : null, userId || null, processed.previewPath || null);
                break;
            }
            catch (error) {
                const isPathConflict = error?.code === 'SQLITE_CONSTRAINT_UNIQUE' &&
                    String(error?.message || '').includes('files.path');
                if (!isPathConflict || attempt === 4) {
                    throw error;
                }
                // 并发上传同名文件时，重算一个新名字再重试。
                finalOriginalName = await this.generateUniqueName(file.originalname, parentId);
                fullPath = parentPath ? path_2.default.join(parentPath, finalOriginalName) : finalOriginalName;
            }
        }
        console.log('✅ 数据库保存成功');
        // 先保存基本信息到数据库（不包含 AI 分析结果）
        const fileMetadata = {
            id: fileId,
            filename,
            originalName: finalOriginalName,
            path: fullPath,
            size: file.size,
            mimeType,
            extension,
            createdAt: new Date(),
            updatedAt: new Date(),
            parentId,
            isDirectory: false,
            thumbnailPath: processed.thumbnailPath,
            previewPath: processed.previewPath,
            aiSummary: undefined, // 稍后异步更新
            extractedText: processed.extractedText,
            tags: finalTags,
            userId,
        };
        console.log('\n╔════════════════════════════════════════════════════════════╗');
        console.log('║           ✅ 文件上传处理完成（立即返回）                 ║');
        console.log('╚════════════════════════════════════════════════════════════╝');
        console.log('📄 文件:', finalOriginalName);
        console.log('🆔 ID:', fileId);
        console.log('🏷️  标签:', finalTags || '无');
        console.log('🖼️  缩略图: 已禁用（按需预览）');
        console.log('⏱️  上传耗时: < 100ms（快速返回）');
        console.log('🔄 后处理: 默认关闭（可用 POST_UPLOAD_ASYNC_ANALYSIS=true 开启）');
        console.log('════════════════════════════════════════════════════════════\n');
        // 可选：开启后才执行异步 AI 后处理，默认关闭，避免上传后立即消耗资源。
        if (POST_UPLOAD_ASYNC_ANALYSIS) {
            this.processAIAnalysisAsync(fileId, finalOriginalName, filePath, mimeType, processed.extractedText, finalTags);
        }
        return fileMetadata;
    }
    processAIAnalysisAsync(fileId, originalName, filePath, mimeType, extractedText, existingTags) {
        setImmediate(async () => {
            console.log('\n🔄 [后台任务] 开始后台处理...');
            console.log('📄 文件ID:', fileId);
            console.log('📝 文件名:', originalName);
            try {
                // 0. Office 文档先生成 PDF 预览（优先于 AI 分析）
                const officeTypes = [
                    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                    'application/msword',
                    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                    'application/vnd.ms-excel',
                    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
                    'application/vnd.ms-powerpoint',
                ];
                if (officeTypes.includes(mimeType)) {
                    console.log('\n📄 [后台] 开始 Office → PDF 转换...');
                    const previewPdf = await (0, fileProcessor_1.convertOfficeToPdf)(filePath, THUMBNAIL_DIR, fileId);
                    if (previewPdf) {
                        await db_2.fileQueries.updatePreviewPath(fileId, previewPdf);
                        console.log('✅ [后台] PDF 预览已写入数据库:', previewPdf);
                    }
                    else {
                        console.log('⚠️  [后台] Office PDF 转换失败或未启用，预览不可用');
                    }
                }
                let finalTags = existingTags;
                let aiSummary;
                // 1. 如果是图片且没有用户标签，生成图片标签
                let aestheticScore = null;
                if (mimeType.startsWith('image/')) {
                    if (!finalTags) {
                        console.log('\n🏷️  [后台] 开始生成图片标签...');
                        const autoTags = await (0, aiService_1.generateImageTags)(filePath, mimeType);
                        if (autoTags.length > 0) {
                            finalTags = autoTags;
                            console.log('✅ [后台] 自动生成标签:', finalTags);
                        }
                        else {
                            console.log('⚠️  [后台] 未生成标签');
                        }
                    }
                    // 生成美学评分
                    console.log('\n🎨 [后台] 开始生成美学评分...');
                    aestheticScore = await (0, aiService_1.generateAestheticScore)(filePath, mimeType);
                    if (aestheticScore) {
                        console.log('✅ [后台] 美学评分:', aestheticScore);
                        await db_2.fileQueries.updateAestheticScore(fileId, aestheticScore);
                    }
                    else {
                        console.log('⚠️  [后台] 未生成美学评分');
                    }
                }
                // 2. 生成 AI 摘要
                console.log('\n📝 [后台] 开始生成文件摘要...');
                aiSummary = await (0, aiService_1.generateSummary)(originalName, extractedText, mimeType);
                if (aiSummary) {
                    console.log('✅ [后台] 摘要生成完成:', aiSummary);
                }
                else {
                    console.log('⚠️  [后台] 未生成摘要');
                }
                // 3. 更新数据库（只更新 AI 相关字段）
                if (aiSummary || finalTags) {
                    console.log('\n💾 [后台] 更新数据库（AI 分析结果）...');
                    const currentFile = await db_2.fileQueries.findById(fileId);
                    if (currentFile) {
                        await db_2.fileQueries.update(currentFile.filename, currentFile.path, currentFile.parent_id, currentFile.thumbnail_path, aiSummary || currentFile.ai_summary, currentFile.extracted_text, null, finalTags ? JSON.stringify(finalTags) : currentFile.tags, fileId);
                        console.log('✅ [后台] 数据库更新成功');
                    }
                }
                console.log('\n╔════════════════════════════════════════════════════════════╗');
                console.log('║           ✅ 后台处理完成                                  ║');
                console.log('╚════════════════════════════════════════════════════════════╝');
                console.log('📄 文件:', originalName);
                console.log('🆔 ID:', fileId);
                console.log('📝 摘要:', aiSummary || '无');
                console.log('🏷️  标签:', finalTags || '无');
                console.log('🎨 美学评分:', aestheticScore || '无');
                console.log('════════════════════════════════════════════════════════════\n');
            }
            catch (error) {
                console.error('\n❌ [后台] 处理失败:', error.message);
                console.error('📄 文件:', originalName);
                console.error('🆔 ID:', fileId);
                console.error('⚠️  文件上传已完成，仅后台处理失败（不影响文件使用）\n');
            }
        });
    }
    /**
     * 创建目录
     */
    async createDirectory(name, parentId, userId) {
        const dirId = (0, uuid_2.v4)();
        // 目录是逻辑概念（由数据库维护），不创建物理目录。
        // 获取父目录路径
        let parentPath = '';
        if (parentId) {
            const parent = await db_2.fileQueries.findById(parentId);
            if (!parent || !parent.is_directory) {
                throw new Error('父目录不存在或不是目录');
            }
            parentPath = parent.path;
        }
        const fullPath = parentPath ? path_2.default.join(parentPath, name) : name;
        // 保存到数据库
        const dirMetadata = {
            id: dirId,
            filename: name,
            originalName: name,
            path: fullPath,
            size: 0,
            mimeType: 'inode/directory',
            extension: '',
            createdAt: new Date(),
            updatedAt: new Date(),
            parentId,
            isDirectory: true,
            userId,
        };
        await db_2.fileQueries.insert(dirId, name, name, fullPath, 0, 'inode/directory', '', parentId || null, 1, null, // thumbnailPath
        null, // aiSummary
        null, // extractedText
        null, // aiEmbedding
        null, // tags
        userId || null);
        return dirMetadata;
    }
    /**
     * 获取文件列表
     */
    async listFiles(query) {
        const page = query.page || 1;
        const limit = query.limit || 50;
        const offset = (page - 1) * limit;
        let files;
        let total;
        if (query.search) {
            const source = currentFileSearchSource();
            if (source !== 'sqlite') {
                if (!(0, nasIndexSearchClient_1.isNasIndexSearchEnabled)()) {
                    throw new Error('NAS 文件搜索索引未配置，暂时无法搜索文件');
                }
                const fromIndex = await (0, nasIndexSearchClient_1.searchFilesViaNasIndex)(query);
                if (fromIndex) {
                    files = fromIndex.files;
                    total = fromIndex.total;
                }
                else {
                    const mode = source === 'index' ? 'NAS_FILE_SEARCH_SOURCE=index' : 'NAS_FILE_SEARCH_SOURCE=auto';
                    throw new Error(`${mode} 但 index 查询失败，暂时无法搜索文件`);
                }
            }
            else {
                const searchResult = await db_2.fileQueries.search(query.search, limit, offset, query.fileType, query.minAestheticScore, query.userId);
                files = searchResult.files;
                total = searchResult.total;
            }
        }
        else {
            // 非搜索模式，按parentId过滤
            files = await db_2.fileQueries.findByParentId(query.parentId || null, limit, offset, query.minAestheticScore, query.userId);
            total = await db_2.fileQueries.countByParentId(query.parentId || null, query.minAestheticScore, query.userId);
        }
        return {
            files: files.map(db_2.rowToFileMetadata),
            total,
            page,
            limit,
        };
    }
    /**
     * 获取文件详情
     */
    async getFileById(id) {
        const row = await db_2.fileQueries.findById(id);
        return row ? (0, db_2.rowToFileMetadata)(row) : null;
    }
    /**
     * 下载文件
     */
    async downloadFile(id) {
        const metadata = await this.getFileById(id);
        if (!metadata) {
            throw new Error('文件不存在');
        }
        if (metadata.isDirectory) {
            throw new Error('不能下载目录');
        }
        const filePath = path_2.default.join(UPLOAD_DIR, metadata.filename);
        if (!fs_2.default.existsSync(filePath)) {
            throw new Error('文件不存在');
        }
        return { filePath, metadata };
    }
    /**
     * 删除文件
     */
    async deleteFile(id) {
        const metadata = await this.getFileById(id);
        if (!metadata) {
            throw new Error('文件不存在');
        }
        // 如果是目录，递归删除子文件
        if (metadata.isDirectory) {
            const children = await db_2.fileQueries.findByParentId(id, 1000, 0);
            for (const child of children) {
                await this.deleteFile(child.id);
            }
        }
        else {
            // 删除物理文件
            const filePath = path_2.default.join(UPLOAD_DIR, metadata.filename);
            if (fs_2.default.existsSync(filePath)) {
                fs_2.default.unlinkSync(filePath);
            }
            // 删除缩略图
            if (metadata.thumbnailPath && fs_2.default.existsSync(metadata.thumbnailPath)) {
                fs_2.default.unlinkSync(metadata.thumbnailPath);
            }
            // 删除预览
            if (metadata.previewPath && fs_2.default.existsSync(metadata.previewPath)) {
                fs_2.default.unlinkSync(metadata.previewPath);
            }
        }
        // 从数据库删除
        await db_2.fileQueries.delete(id);
    }
    /**
     * 重命名文件
     */
    async renameFile(id, newName) {
        const metadata = await this.getFileById(id);
        if (!metadata) {
            throw new Error('文件不存在');
        }
        console.log(`[重命名] 开始重命名: id=${id}, 旧名称=${metadata.originalName}, 新名称=${newName}, 是文件夹=${metadata.isDirectory}`);
        // 计算新的路径
        const newPath = path_2.default.dirname(metadata.path) === '.'
            ? newName
            : path_2.default.join(path_2.default.dirname(metadata.path), newName);
        console.log(`[重命名] 路径更新: 旧路径=${metadata.path}, 新路径=${newPath}`);
        // 如果是文件夹，需要更新所有子文件的路径
        // 注意：文件夹的物理路径是 UPLOAD_DIR/id（UUID），不需要重命名物理目录
        if (metadata.isDirectory) {
            // 更新所有子文件的路径（递归更新）
            const updateChildrenPaths = async (parentId, oldParentPath, newParentPath) => {
                const children = await db_2.fileQueries.findByParentId(parentId, 10000, 0);
                console.log(`[重命名] 找到 ${children.length} 个子文件/文件夹需要更新路径`);
                for (const child of children) {
                    const childMetadata = (0, db_2.rowToFileMetadata)(child);
                    // 计算新的子文件路径：将旧路径中的父路径部分替换为新路径
                    const oldChildPath = childMetadata.path;
                    let newChildPath;
                    // 确保路径替换正确：使用 path.sep 或 '/' 作为分隔符
                    const normalizedOldPath = oldParentPath.replace(/\\/g, '/');
                    const normalizedNewPath = newParentPath.replace(/\\/g, '/');
                    const normalizedChildPath = oldChildPath.replace(/\\/g, '/');
                    if (normalizedChildPath.startsWith(normalizedOldPath + '/') || normalizedChildPath === normalizedOldPath) {
                        // 子路径以旧父路径开头，替换为新父路径
                        newChildPath = normalizedChildPath.replace(normalizedOldPath, normalizedNewPath);
                        // 恢复平台特定的路径分隔符
                        newChildPath = newChildPath.replace(/\//g, path_2.default.sep);
                    }
                    else {
                        // 否则，直接使用新父路径 + 文件名
                        newChildPath = path_2.default.join(newParentPath, childMetadata.filename);
                    }
                    console.log(`[重命名] 更新子文件路径: ${oldChildPath} -> ${newChildPath}`);
                    // 更新子文件的路径
                    await db_2.fileQueries.update(childMetadata.filename, newChildPath, childMetadata.parentId || null, childMetadata.thumbnailPath || null, childMetadata.aiSummary || null, childMetadata.extractedText || null, childMetadata.aiEmbedding ? JSON.stringify(childMetadata.aiEmbedding) : null, childMetadata.tags ? JSON.stringify(childMetadata.tags) : null, childMetadata.id);
                    // 如果是子文件夹，递归更新其子文件
                    if (childMetadata.isDirectory) {
                        await updateChildrenPaths(childMetadata.id, oldChildPath, newChildPath);
                    }
                }
            };
            // 更新所有子文件的路径
            await updateChildrenPaths(id, metadata.path, newPath);
        }
        else {
            // 文件的物理文件名固定为 `${id}${extension}`（即 metadata.filename），重命名只影响展示名称与逻辑路径。
        }
        // 更新数据库中的文件/文件夹信息（使用专门的 rename 函数，同时更新 filename, original_name, path）
        console.log(`[重命名] 更新数据库: filename=${newName}, path=${newPath}`);
        await db_2.fileQueries.rename(id, newName, newPath);
        const updated = await this.getFileById(id);
        console.log(`[重命名] 完成: 新名称=${updated?.originalName}, 新路径=${updated?.path}`);
        return updated;
    }
    /**
     * 生成同级下不重复的新文件名
     */
    async generateUniqueName(baseName, parentId) {
        const parentMeta = parentId ? await this.getFileById(parentId) : null;
        const parentPath = parentMeta?.path || '';
        const ext = path_2.default.extname(baseName);
        const nameOnly = ext ? baseName.slice(0, -ext.length) : baseName;
        let candidate = baseName;
        let counter = 1;
        while (true) {
            const fullPath = parentPath ? path_2.default.join(parentPath, candidate) : candidate;
            const existing = await db_2.fileQueries.findByPath(fullPath);
            if (!existing)
                return candidate;
            counter += 1;
            const suffix = counter > 2 ? ` ${counter - 1}` : '';
            candidate = `${nameOnly} - 副本${suffix}${ext}`;
        }
    }
    /**
     * 复制文件（仅文件，不含文件夹）
     */
    async copyFile(id, targetParentId) {
        const source = await this.getFileById(id);
        if (!source) {
            throw new Error('文件不存在');
        }
        if (source.isDirectory) {
            throw new Error('暂不支持复制文件夹');
        }
        if (targetParentId) {
            const targetParent = await this.getFileById(targetParentId);
            if (!targetParent || !targetParent.isDirectory) {
                throw new Error('目标目录不存在或不是目录');
            }
        }
        const parentPath = targetParentId
            ? (await this.getFileById(targetParentId))?.path || ''
            : '';
        const newName = await this.generateUniqueName(source.originalName, targetParentId);
        const newId = (0, uuid_2.v4)();
        const newFilename = `${newId}${source.extension}`;
        const newLogicalPath = parentPath ? path_2.default.join(parentPath, newName) : newName;
        // 复制物理文件：直接从本地文件系统复制
        const targetPath = path_2.default.join(UPLOAD_DIR, newFilename);
        fs_2.default.mkdirSync(UPLOAD_DIR, { recursive: true });
        const sourcePath = path_2.default.join(UPLOAD_DIR, source.filename);
        fs_2.default.copyFileSync(sourcePath, targetPath);
        // 复制缩略图（如果存在）
        let newThumbnail = undefined;
        if (source.thumbnailPath && fs_2.default.existsSync(source.thumbnailPath)) {
            const thumbExt = path_2.default.extname(source.thumbnailPath) || '.jpg';
            newThumbnail = path_2.default.join(THUMBNAIL_DIR, `${newId}_thumb${thumbExt}`);
            try {
                fs_2.default.copyFileSync(source.thumbnailPath, newThumbnail);
            }
            catch (err) {
                console.warn('复制缩略图失败，继续复制文件', err);
                newThumbnail = undefined;
            }
        }
        // 复制预览（如果存在）
        let newPreview = undefined;
        if (source.previewPath && fs_2.default.existsSync(source.previewPath)) {
            const prevExt = path_2.default.extname(source.previewPath) || '.pdf';
            newPreview = path_2.default.join(THUMBNAIL_DIR, `${newId}_preview${prevExt}`);
            try {
                fs_2.default.copyFileSync(source.previewPath, newPreview);
            }
            catch (err) {
                console.warn('复制预览失败，继续复制文件', err);
                newPreview = undefined;
            }
        }
        const metadata = {
            ...source,
            id: newId,
            filename: newFilename,
            originalName: newName,
            path: newLogicalPath,
            parentId: targetParentId,
            createdAt: new Date(),
            updatedAt: new Date(),
            thumbnailPath: newThumbnail,
            previewPath: newPreview,
        };
        await db_2.fileQueries.insert(metadata.id, metadata.filename, metadata.originalName, metadata.path, metadata.size, metadata.mimeType, metadata.extension, metadata.parentId || null, metadata.isDirectory ? 1 : 0, metadata.thumbnailPath || null, metadata.aiSummary || null, metadata.extractedText || null, metadata.aiEmbedding ? JSON.stringify(metadata.aiEmbedding) : null, metadata.tags ? JSON.stringify(metadata.tags) : null, metadata.userId || null, metadata.previewPath || null);
        return metadata;
    }
    /**
     * 移动文件
     */
    async moveFile(id, targetParentId) {
        const metadata = await this.getFileById(id);
        if (!metadata) {
            throw new Error('文件不存在');
        }
        // 验证目标目录
        if (targetParentId) {
            const target = await this.getFileById(targetParentId);
            if (!target || !target.isDirectory) {
                throw new Error('目标目录不存在或不是目录');
            }
        }
        // 逻辑路径应跟随“展示名称”（originalName），物理文件名固定为 metadata.filename
        const newPath = targetParentId
            ? path_2.default.join((await this.getFileById(targetParentId)).path, metadata.originalName)
            : metadata.originalName;
        await db_2.fileQueries.update(metadata.filename, newPath, targetParentId || null, metadata.thumbnailPath || null, metadata.aiSummary || null, metadata.extractedText || null, metadata.aiEmbedding ? JSON.stringify(metadata.aiEmbedding) : null, metadata.tags ? JSON.stringify(metadata.tags) : null, id);
        return (await this.getFileById(id));
    }
}
exports.FileService = FileService;
exports.fileService = new FileService();
//# sourceMappingURL=fileService.js.map