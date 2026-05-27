"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.searchLocalFilesAgent = searchLocalFilesAgent;
exports.searchLocalImagesAgent = searchLocalImagesAgent;
exports.readLocalImageAgent = readLocalImageAgent;
exports.readLocalFileAgent = readLocalFileAgent;
exports.deleteLocalFileAgent = deleteLocalFileAgent;
exports.writeLocalFileAgent = writeLocalFileAgent;
exports.getAgentTools = getAgentTools;
exports.executeAgentTool = executeAgentTool;
const promises_1 = __importDefault(require("fs/promises"));
const path_2 = __importDefault(require("path"));
const child_process_1 = require("child_process");
const util_1 = require("util");
const effectiveStoragedPools_1 = require("./effectiveStoragedPools");
const nasStorageClient_1 = require("./nasStorageClient");
const userFsDefaults_1 = require("./userFsDefaults");
const storagedConfigService_1 = require("./storagedConfigService");
const nasIndexSearchClient_1 = require("./nasIndexSearchClient");
const toolRegistry_1 = require("./toolRegistry");
const execAsync = (0, util_1.promisify)(child_process_1.exec);
const NAS_MM_GATEWAY_TIMEOUT_MS = 12000;
function normalizeAgentSearchSource(raw) {
    const v = String(raw || '')
        .trim()
        .toLowerCase();
    if (v === 'index')
        return 'index';
    if (v === 'file')
        return 'file';
    return 'auto';
}
function getAgentSearchSource() {
    return normalizeAgentSearchSource(process.env.NAS_AGENT_SEARCH_SOURCE || process.env.NAS_SEARCH_SOURCE);
}
function getNasMmGatewayBaseUrl() {
    return String(process.env.NAS_MM_GATEWAY_HTTP_BASE || '').trim().replace(/\/+$/, '');
}
function normalizeAbsPathForCompare(p) {
    return path_2.default.resolve(String(p || '')).replace(/\\/g, '/').replace(/\/+$/, '');
}
function isSameOrSubPath(child, parent) {
    const c = normalizeAbsPathForCompare(child);
    const p = normalizeAbsPathForCompare(parent);
    return c === p || c.startsWith(`${p}/`);
}
function resolveAbsPathFromIndexCandidate(candidatePath, poolMountDir, searchRoot) {
    const normalized = String(candidatePath || '').trim().replace(/\\/g, '/');
    if (!normalized)
        return [];
    const candidates = [];
    if (path_2.default.isAbsolute(normalized)) {
        candidates.push(path_2.default.resolve(normalized));
    }
    const strippedLeading = (0, nasIndexSearchClient_1.normalizeIndexPathForDb)(normalized).replace(/^\/+/, '');
    if (strippedLeading) {
        candidates.push(path_2.default.resolve(poolMountDir, strippedLeading));
        candidates.push(path_2.default.resolve(searchRoot, strippedLeading));
    }
    const deduped = [];
    const seen = new Set();
    for (const c of candidates) {
        const n = normalizeAbsPathForCompare(c);
        if (!seen.has(n)) {
            seen.add(n);
            deduped.push(c);
        }
    }
    return deduped;
}
function fileMetaFromAbsPath(absPath, stat, poolMountDir) {
    const filename = path_2.default.basename(absPath);
    const ext = path_2.default.extname(filename).toLowerCase();
    const relPath = path_2.default.relative(poolMountDir, absPath).replace(/\\/g, '/');
    const encodedRelPath = encodeURIComponent(relPath);
    const mimeType = getMimeType(ext);
    const isImage = mimeType.startsWith('image/');
    return {
        id: relPath,
        filename,
        originalName: filename,
        path: relPath,
        size: stat.size,
        mimeType,
        extension: ext,
        createdAt: stat.birthtime || stat.ctime || new Date(),
        updatedAt: stat.mtime || new Date(),
        isDirectory: false,
        parentId: path_2.default.dirname(relPath) || undefined,
        thumbnailPath: isImage ? `/api/fs/thumbnail?path=${encodedRelPath}` : undefined,
        previewPath: `/api/fs/download?path=${encodedRelPath}`,
        downloadPath: `/api/fs/download?path=${encodedRelPath}`,
        tags: [],
    };
}
function extractIndexPaths(resp) {
    const out = [];
    if (Array.isArray(resp.unified_hits)) {
        for (const it of resp.unified_hits) {
            const p = it?.path;
            if (typeof p === 'string' && p.trim()) {
                out.push(p.trim());
            }
        }
    }
    return out;
}
async function queryIndexSearchPaths(params) {
    const base = getNasMmGatewayBaseUrl();
    if (!base)
        return null;
    const url = new URL(`${base}/v1/search/multimodal`);
    const logical = String(params.logicalDir || '').replace(/^\/+/, '').trim();
    const payload = {
        query: params.query.trim(),
        limit: Math.min(100, params.limit),
        offset: 0,
        intent: params.intent || 'hybrid',
    };
    if (Array.isArray(params.moduleIds) && params.moduleIds.length > 0) {
        payload.module_ids = params.moduleIds;
    }
    if (params.searchMode === 'fast') {
        payload.search_mode = 'fast';
        payload.skip_auto_vectorize = true;
        payload.text_candidate_k = Math.min(100, params.limit);
    }
    const filters = {};
    if (logical) {
        filters.path_contains = logical;
    }
    if (params.isImageOnly) {
        filters.is_image = true;
    }
    if (Object.keys(filters).length > 0) {
        payload.filters = filters;
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), NAS_MM_GATEWAY_TIMEOUT_MS);
    try {
        const res = await fetch(url.toString(), {
            method: 'POST',
            signal: ac.signal,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
        });
        if (!res.ok)
            return null;
        const json = (await res.json());
        if (!json?.ok)
            return null;
        const paths = extractIndexPaths(json);
        const total = typeof json.unified_total === 'number'
            ? json.unified_total
            : typeof json.unified_count === 'number'
                ? json.unified_count
                : paths.length;
        return { paths, total };
    }
    catch {
        return null;
    }
    finally {
        clearTimeout(timer);
    }
}
async function collectFileMetadataFromIndexPaths(indexPaths, poolMountDir, searchRoot, limit, filter) {
    const out = [];
    const seen = new Set();
    for (const p of indexPaths) {
        const absCandidates = resolveAbsPathFromIndexCandidate(p, poolMountDir, searchRoot);
        for (const absPath of absCandidates) {
            const normalized = normalizeAbsPathForCompare(absPath);
            if (seen.has(normalized) || !isSameOrSubPath(absPath, searchRoot))
                continue;
            let stat;
            try {
                stat = await promises_1.default.stat(absPath);
            }
            catch {
                continue;
            }
            if (!stat.isFile())
                continue;
            const meta = fileMetaFromAbsPath(absPath, stat, poolMountDir);
            if (!filter(meta))
                continue;
            out.push(meta);
            seen.add(normalized);
            if (out.length >= limit)
                return out;
            break;
        }
    }
    return out;
}
/**
 * Agent 工具定义
 * 供 AI 搜索模块使用的工具
 */
// 文件类型关键词映射
const FILE_TYPE_KEYWORDS = {
    'word': ['docx', 'doc'],
    'excel': ['xlsx', 'xls'],
    'pdf': ['pdf'],
    'ppt': ['pptx', 'ppt'],
    'powerpoint': ['pptx', 'ppt'],
    '文档': ['docx', 'doc', 'pdf', 'txt'],
    '表格': ['xlsx', 'xls', 'csv'],
    '演示': ['pptx', 'ppt'],
};
function normalizeAgentLogicalPath(p) {
    return String(p || '')
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .replace(/\/+$/, '');
}
function isUnderOrEqualUserRoot(candidate, userRoot) {
    const c = normalizeAgentLogicalPath(candidate);
    const u = normalizeAgentLogicalPath(userRoot);
    if (!u)
        return false;
    return c === u || c.startsWith(`${u}/`);
}
/**
 * 解析写入/搜索用的逻辑目录：始终落在 users/<userId>/documents 树下（与 fsRoutes、userFsDefaults 一致）。
 * parentId 可为相对子路径（如 notes）或已规范化的 users/... 路径（不得越权到其他用户）。
 */
function buildAgentUserLogicalDir(parentId, userId) {
    const uid = String(userId || '').trim();
    if (!uid) {
        const err = new Error('需要用户身份才能访问个人文件目录');
        err.statusCode = 401;
        throw err;
    }
    const userRoot = (0, userFsDefaults_1.getDefaultUserDocumentLogicalPathSync)(uid);
    const normParent = normalizeAgentLogicalPath(String(parentId || ''));
    if (!normParent) {
        return userRoot;
    }
    if (normParent.startsWith('users/')) {
        if (!isUnderOrEqualUserRoot(normParent, userRoot)) {
            const err = new Error('parentId 必须位于当前用户的文档目录下');
            err.statusCode = 403;
            throw err;
        }
        return normParent;
    }
    return normalizeAgentLogicalPath(`${userRoot}/${normParent}`);
}
function resolveAgentSearchLogicalDir(parentId, userId) {
    try {
        const logicalDir = buildAgentUserLogicalDir(parentId, userId);
        return { ok: true, logicalDir };
    }
    catch (e) {
        return { ok: false, message: String(e?.message || '路径无效') };
    }
}
/**
 * 搜索本地文件 Agent（非图片文件）
 * 使用 find 命令直接搜索存储池目录，不依赖 SQLite 索引
 * @param query 搜索关键词
 * @param parentId 可选：相对子目录（如 notes）或 users/... 逻辑路径，限定在当前用户文档树下
 * @param limit 返回结果数量限制
 * @param userId 用户ID（可选，用于确定用户专属目录）
 * @returns 匹配的文件列表
 */
async function searchLocalFilesAgent(query, _parentId, limit = 50, userId) {
    console.log('\n========== searchLocalFilesAgent 调试信息 ==========');
    console.log('📝 原始查询:', query);
    console.log('🔢 参数: limit =', limit, ', userId =', userId);
    const searchTerm = query.trim();
    if (!searchTerm) {
        return {
            success: false,
            files: [],
            total: 0,
            message: '搜索关键词不能为空',
        };
    }
    // 检查是否是文件类型关键词
    const fileTypeExtensions = FILE_TYPE_KEYWORDS[searchTerm.toLowerCase()];
    console.log('🔍 文件类型关键词检查:', searchTerm, '-> extensions:', fileTypeExtensions || 'none');
    try {
        console.log('🔍 正在获取存储池配置...');
        const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
        console.log('📦 有效存储池数量:', pools.length);
        if (pools.length === 0) {
            console.error('❌ 未配置存储池');
            return { success: false, files: [], total: 0, message: '未配置存储池' };
        }
        const searchResolved = resolveAgentSearchLogicalDir(_parentId, userId);
        if (!searchResolved.ok) {
            return {
                success: false,
                files: [],
                total: 0,
                message: searchResolved.message,
            };
        }
        const logicalSearchDir = searchResolved.logicalDir;
        console.log('📁 搜索逻辑目录（用户隔离）:', logicalSearchDir);
        let pool;
        let searchRoot;
        try {
            const resolved = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, logicalSearchDir);
            pool = resolved.pool;
            searchRoot = resolved.absPath;
        }
        catch (e) {
            console.error('❌ 路径解析失败:', e);
            return {
                success: false,
                files: [],
                total: 0,
                message: `路径解析失败: ${e?.message || '未知错误'}`,
            };
        }
        console.log(`🔎 [池 ${pool.id}] 搜索根目录(绝对路径):`, searchRoot);
        try {
            await promises_1.default.access(searchRoot);
        }
        catch {
            console.log(`   ⚠️  目录不存在: ${searchRoot}`);
            return {
                success: true,
                files: [],
                total: 0,
                message: `个人文件目录尚未创建或不可访问（${logicalSearchDir}）`,
            };
        }
        const source = getAgentSearchSource();
        const indexMode = String(process.env.NAS_INDEX_SEARCH_MODE || 'auto').trim().toLowerCase() || 'auto';
        const intent = indexMode === 'vector' ? 'semantic' : 'hybrid';
        const isFastIndexMode = indexMode === 'fast';
        const moduleIds = indexMode === 'text' || isFastIndexMode ? ['text-index-module'] : undefined;
        if (source !== 'file') {
            const indexParams = {
                query: searchTerm,
                limit,
                logicalDir: logicalSearchDir,
                intent,
                moduleIds,
            };
            if (isFastIndexMode) {
                indexParams.searchMode = 'fast';
            }
            const indexResult = await queryIndexSearchPaths(indexParams);
            if (indexResult) {
                const files = await collectFileMetadataFromIndexPaths(indexResult.paths, pool.mountDir, searchRoot, limit, (meta) => {
                    if (meta.mimeType.startsWith('image/'))
                        return false;
                    if (fileTypeExtensions && fileTypeExtensions.length > 0) {
                        const ext = String(meta.extension || '').toLowerCase().replace(/^\./, '');
                        return fileTypeExtensions.includes(ext);
                    }
                    return true;
                });
                return {
                    success: true,
                    files,
                    total: indexResult.total,
                    message: `通过 NAS Index 找到 ${files.length} 个文件`,
                };
            }
            if (source === 'index') {
                return {
                    success: false,
                    files: [],
                    total: 0,
                    message: '已强制使用 NAS Index 搜索，但聚合搜索查询失败（请检查 NAS_MM_GATEWAY_HTTP_BASE）',
                };
            }
        }
        const escapedTerm = searchTerm.replace(/'/g, "'\\''");
        const extCondition = fileTypeExtensions && fileTypeExtensions.length > 0
            ? fileTypeExtensions.map((ext) => `-iname '*.${ext}'`).join(' -o ')
            : '';
        let findCmd;
        if (extCondition) {
            findCmd = `find '${searchRoot.replace(/'/g, "'\\''")}' -type f \\( ${extCondition} \\) -not -name '*.bak' 2>/dev/null | head -n ${limit}`;
        }
        else {
            findCmd = `find '${searchRoot.replace(/'/g, "'\\''")}' -type f -iname '*${escapedTerm}*' -not -name '*.bak' 2>/dev/null | head -n ${limit}`;
        }
        console.log(`   🖥️  执行: ${findCmd}`);
        const allResults = [];
        try {
            const { stdout } = await execAsync(findCmd, { timeout: 10000 });
            const paths = stdout
                .split('\n')
                .map((p) => p.trim())
                .filter((p) => p.length > 0);
            console.log(`   ✅ find 返回 ${paths.length} 个结果`);
            for (const absPath of paths) {
                try {
                    const stat = await promises_1.default.stat(absPath);
                    if (!stat.isFile())
                        continue;
                    const relPath = path_2.default.relative(pool.mountDir, absPath);
                    const filename = path_2.default.basename(absPath);
                    const ext = path_2.default.extname(filename).toLowerCase();
                    const encodedRelPath = encodeURIComponent(relPath);
                    const mimeType = getMimeType(ext);
                    const isImage = mimeType.startsWith('image/');
                    const meta = {
                        id: relPath,
                        filename,
                        originalName: filename,
                        path: relPath,
                        size: stat.size,
                        mimeType,
                        extension: ext,
                        createdAt: stat.birthtime || stat.ctime || new Date(),
                        updatedAt: stat.mtime || new Date(),
                        isDirectory: false,
                        parentId: path_2.default.dirname(relPath),
                        thumbnailPath: isImage ? `/api/fs/thumbnail?path=${encodedRelPath}` : undefined,
                        previewPath: `/api/fs/download?path=${encodedRelPath}`,
                        downloadPath: `/api/fs/download?path=${encodedRelPath}`,
                        tags: [],
                    };
                    allResults.push(meta);
                }
                catch {
                    console.log(`   ⚠️  无法获取文件信息，跳过: ${absPath}`);
                }
            }
        }
        catch (execErr) {
            console.error(`   ❌ find 执行失败: ${execErr.message}`);
            return {
                success: false,
                files: [],
                total: 0,
                message: `搜索执行失败: ${execErr.message || '未知错误'}`,
            };
        }
        console.log('📊 总共找到文件:', allResults.length);
        const resultFiles = allResults.slice(0, limit);
        if (allResults.length === 0) {
            return {
                success: true,
                files: [],
                total: 0,
                message: `在存储池中未找到匹配 "${searchTerm}" 的文件`,
            };
        }
        const extDesc = fileTypeExtensions ? `${fileTypeExtensions.join('/')} 类型` : `"${searchTerm}"`;
        return {
            success: true,
            files: resultFiles,
            total: allResults.length,
            message: `在存储池中找到 ${allResults.length} 个匹配 ${extDesc} 的文件`,
        };
    }
    catch (error) {
        console.error('❌ [searchLocalFilesAgent] 搜索失败:', error);
        return {
            success: false,
            files: [],
            total: 0,
            message: `搜索失败: ${error.message || '未知错误'}`,
        };
    }
}
/**
 * 根据扩展名返回 MIME 类型
 */
function getMimeType(ext) {
    const map = {
        '.txt': 'text/plain',
        '.md': 'text/markdown',
        '.pdf': 'application/pdf',
        '.doc': 'application/msword',
        '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        '.xls': 'application/vnd.ms-excel',
        '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        '.ppt': 'application/vnd.ms-powerpoint',
        '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        '.csv': 'text/csv',
        '.json': 'application/json',
        '.xml': 'application/xml',
        '.html': 'text/html',
        '.css': 'text/css',
        '.js': 'application/javascript',
        '.ts': 'text/typescript',
        '.py': 'text/x-python',
        '.go': 'text/x-go',
        '.rs': 'text/x-rust',
        '.java': 'text/x-java',
        '.zip': 'application/zip',
        '.tar': 'application/x-tar',
        '.gz': 'application/gzip',
        '.mp3': 'audio/mpeg',
        '.mp4': 'video/mp4',
        '.avi': 'video/x-msvideo',
        '.mov': 'video/quicktime',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.webp': 'image/webp',
        '.svg': 'image/svg+xml',
    };
    return map[ext] || 'application/octet-stream';
}
/**
 * 搜索本地图片 Agent
 * 使用 find 命令直接搜索存储池目录，不依赖 SQLite 索引
 * @param query 搜索关键词（使用 * 或空字符串返回所有图片）
 * @param minAestheticScore 最低美学评分（可选，find 无法过滤，仅记录）
 * @param limit 返回结果数量限制
 * @param userId 用户ID（可选，用于确定用户专属目录）
 * @returns 匹配的图片列表
 */
async function searchLocalImagesAgent(query, minAestheticScore, limit = 50, userId) {
    console.log('\n========== searchLocalImagesAgent 调试信息 ==========');
    console.log('📝 原始查询:', query);
    console.log('🔢 参数: limit =', limit, ', minAestheticScore =', minAestheticScore, ', userId =', userId);
    const searchTerm = query.trim();
    const scoreInfo = minAestheticScore ? `（评分≥${minAestheticScore}，find无法过滤此条件）` : '';
    try {
        console.log('🔍 正在获取存储池配置...');
        const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
        console.log('📦 有效存储池数量:', pools.length);
        if (pools.length === 0) {
            console.error('❌ 未配置存储池');
            return { success: false, files: [], total: 0, message: '未配置存储池' };
        }
        const searchResolved = resolveAgentSearchLogicalDir(undefined, userId);
        if (!searchResolved.ok) {
            return {
                success: false,
                files: [],
                total: 0,
                message: searchResolved.message,
            };
        }
        const logicalSearchDir = searchResolved.logicalDir;
        console.log('📁 图片搜索逻辑目录（用户隔离）:', logicalSearchDir);
        let pool;
        let searchRoot;
        try {
            const resolved = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, logicalSearchDir);
            pool = resolved.pool;
            searchRoot = resolved.absPath;
        }
        catch (e) {
            console.error('❌ 路径解析失败:', e);
            return {
                success: false,
                files: [],
                total: 0,
                message: `路径解析失败: ${e?.message || '未知错误'}`,
            };
        }
        console.log(`🔎 [池 ${pool.id}] 搜索根目录(绝对路径):`, searchRoot);
        try {
            await promises_1.default.access(searchRoot);
        }
        catch {
            console.log(`   ⚠️  目录不存在: ${searchRoot}`);
            return {
                success: true,
                files: [],
                total: 0,
                message: `个人文件目录尚未创建或不可访问（${logicalSearchDir}）${scoreInfo}`,
            };
        }
        const source = getAgentSearchSource();
        const imageSearchMode = String(process.env.NAS_INDEX_IMAGE_SEARCH_MODE || 'like').trim().toLowerCase();
        const imageIntent = imageSearchMode === 'vector' ? 'semantic' : 'hybrid';
        if (source !== 'file') {
            const indexResult = await queryIndexSearchPaths({
                query: searchTerm === '*' ? '' : searchTerm,
                limit,
                logicalDir: logicalSearchDir,
                intent: imageIntent,
                moduleIds: ['mm-index-module'],
                isImageOnly: true,
            });
            if (indexResult) {
                const files = await collectFileMetadataFromIndexPaths(indexResult.paths, pool.mountDir, searchRoot, limit, (meta) => meta.mimeType.startsWith('image/'));
                const extra = minAestheticScore ? '（索引模式暂不支持 minAestheticScore 精确过滤）' : '';
                return {
                    success: true,
                    files,
                    total: indexResult.total,
                    message: `通过 NAS Index 找到 ${files.length} 张图片${extra}`,
                };
            }
            if (source === 'index') {
                return {
                    success: false,
                    files: [],
                    total: 0,
                    message: '已强制使用 NAS Index 图片搜索，但聚合搜索查询失败（请检查 NAS_MM_GATEWAY_HTTP_BASE）',
                };
            }
        }
        const imageExtensions = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'tiff', 'tif', 'heic', 'heif', 'svg', 'ico', 'raw'];
        const extCondition = imageExtensions.map(ext => `-iname '*.${ext}'`).join(' -o ');
        const listAll = !searchTerm || searchTerm === '*';
        if (listAll) {
            console.log('🔍 搜索所有图片模式');
        }
        const searchRootQuoted = searchRoot.replace(/'/g, "'\\''");
        let findCmd;
        if (listAll) {
            findCmd = `find '${searchRootQuoted}' -type f \\( ${extCondition} \\) -not -name '*.bak' 2>/dev/null | head -n ${limit}`;
        }
        else {
            const escapedTerm = searchTerm.replace(/'/g, "'\\''");
            findCmd = `find '${searchRootQuoted}' -type f \\( ${extCondition} \\) -iname '*${escapedTerm}*' -not -name '*.bak' 2>/dev/null | head -n ${limit}`;
        }
        console.log(`   🖥️  执行: ${findCmd}`);
        const allResults = [];
        try {
            const { stdout } = await execAsync(findCmd, { timeout: 10000 });
            const paths = stdout
                .split('\n')
                .map((p) => p.trim())
                .filter((p) => p.length > 0);
            console.log(`   ✅ find 返回 ${paths.length} 个结果`);
            for (const absPath of paths) {
                try {
                    const stat = await promises_1.default.stat(absPath);
                    if (!stat.isFile())
                        continue;
                    const relPath = path_2.default.relative(pool.mountDir, absPath);
                    const filename = path_2.default.basename(absPath);
                    const ext = path_2.default.extname(filename).toLowerCase();
                    const encodedRelPath = encodeURIComponent(relPath);
                    const mimeType = getMimeType(ext);
                    const isImage = mimeType.startsWith('image/');
                    const meta = {
                        id: relPath,
                        filename,
                        originalName: filename,
                        path: relPath,
                        size: stat.size,
                        mimeType,
                        extension: ext,
                        createdAt: stat.birthtime || stat.ctime || new Date(),
                        updatedAt: stat.mtime || new Date(),
                        isDirectory: false,
                        parentId: path_2.default.dirname(relPath) || undefined,
                        thumbnailPath: isImage ? `/api/fs/thumbnail?path=${encodedRelPath}` : undefined,
                        previewPath: `/api/fs/download?path=${encodedRelPath}`,
                        downloadPath: `/api/fs/download?path=${encodedRelPath}`,
                        tags: [],
                    };
                    allResults.push(meta);
                }
                catch {
                    console.log(`   ⚠️  无法获取文件信息，跳过: ${absPath}`);
                }
            }
        }
        catch (execErr) {
            console.error(`   ❌ find 执行失败: ${execErr.message}`);
            return {
                success: false,
                files: [],
                total: 0,
                message: `搜索执行失败: ${execErr.message || '未知错误'}`,
            };
        }
        console.log('📊 总共找到图片:', allResults.length);
        // 按更新时间倒序
        allResults.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
        const resultFiles = allResults.slice(0, limit);
        if (allResults.length === 0) {
            const msg = listAll ? '在存储池中未找到任何图片' : `在存储池中未找到匹配 "${searchTerm}" 的图片`;
            return {
                success: true,
                files: [],
                total: 0,
                message: msg + scoreInfo,
            };
        }
        return {
            success: true,
            files: resultFiles,
            total: allResults.length,
            message: `在存储池中找到 ${allResults.length} 张图片${scoreInfo}`,
        };
    }
    catch (error) {
        console.error('❌ [searchLocalImagesAgent] 搜索失败:', error);
        return {
            success: false,
            files: [],
            total: 0,
            message: `搜索失败: ${error.message || '未知错误'}`,
        };
    }
}
/**
 * 读取本地图片 Agent
 * @param fileId 文件ID
 * @param userId 用户ID（可选，用于用户隔离）
 * @returns 图片信息和 base64 数据
 */
async function readLocalImageAgent(fileId, userId) {
    void fileId;
    void userId;
    return {
        success: false,
        message: '该功能已下线：旧版 UPLOAD_DIR 本地落盘已移除，请通过 /api/fs/download 读取文件',
    };
}
/**
 * 读取本地文件 Agent
 * @param fileId 文件ID
 * @param userId 用户ID（可选，用于用户隔离）
 * @returns 文件信息和内容
 */
async function readLocalFileAgent(fileId, userId) {
    void fileId;
    void userId;
    return {
        success: false,
        message: '该功能已下线：旧版 UPLOAD_DIR 本地落盘已移除，请通过 /api/fs/download 读取文件',
    };
}
/**
 * 删除本地文件 Agent
 * @param fileId 文件ID
 * @param confirm 确认删除（可选，用于安全确认）
 * @returns 删除结果
 */
async function deleteLocalFileAgent(fileId, confirm = true) {
    void fileId;
    void confirm;
    return {
        success: false,
        message: '该功能已下线：旧版 UPLOAD_DIR 本地落盘已移除，请通过 /api/fs 删除文件/目录',
    };
}
/**
 * 写入本地文件 Agent
 * @param filename 文件名（支持 .txt 和 .md）
 * @param content 文件内容
 * @param parentId 父目录逻辑路径（可选，如 'notes'，会自动拼接到用户文档目录下）
 * @param userId 用户ID（可选，用于确定用户专属目录）
 * @returns 写入结果
 */
async function writeLocalFileAgent(filename, content, parentId, userId) {
    console.log('\n========== writeLocalFileAgent 调试信息 ==========');
    console.log('📝 filename:', filename);
    console.log('📄 content length:', content.length, 'chars');
    console.log('📁 parentId:', parentId);
    console.log('👤 userId:', userId);
    try {
        // 验证文件名
        const trimmedFilename = String(filename || '').trim();
        if (!trimmedFilename) {
            return { success: false, message: '文件名不能为空' };
        }
        // 只允许 .txt 和 .md 文件
        const ext = path_2.default.extname(trimmedFilename).toLowerCase();
        if (!['.txt', '.md'].includes(ext)) {
            return { success: false, message: '仅支持 .txt 和 .md 格式的文件' };
        }
        let logicalDir;
        try {
            logicalDir = buildAgentUserLogicalDir(parentId, userId);
        }
        catch (e) {
            const code = e?.statusCode;
            if (code === 401 || code === 403) {
                return { success: false, message: String(e?.message || '无权访问该路径') };
            }
            return { success: false, message: String(e?.message || '路径无效') };
        }
        console.log('🔗 logicalDir (用户文档逻辑路径):', logicalDir);
        // 获取存储池配置
        console.log('🔍 正在获取存储池配置...');
        const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
        console.log('📦 有效存储池数量:', pools.length);
        if (pools.length === 0) {
            console.error('❌ 未配置存储池');
            return { success: false, message: '未配置存储池' };
        }
        for (let i = 0; i < pools.length; i++) {
            const p = pools[i];
            console.log(`   [池 ${i}] id=${p.id}, mountDir=${p.mountDir}, enabled=${p.enabled}`);
        }
        // 与 fsRoutes 一致：默认池 + users/<uid>/documents/... 逻辑路径
        console.log('🔗 正在解析路径... logicalDir =', logicalDir);
        const { pool, absPath: absDir, relPath } = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, logicalDir);
        console.log('✅ 路径解析结果:');
        console.log('   pool.id:', pool.id);
        console.log('   pool.mountDir:', pool.mountDir);
        console.log('   absDir (目标目录绝对路径):', absDir);
        console.log('   relPath (相对路径):', relPath);
        // 确保目录存在
        console.log('📂 确保目录存在:', absDir);
        await promises_1.default.mkdir(absDir, { recursive: true });
        const dirStat = await promises_1.default.stat(absDir);
        if (!dirStat.isDirectory()) {
            console.error('❌ 目标路径不是有效目录:', absDir);
            return { success: false, message: '目标路径不是有效目录' };
        }
        console.log('✅ 目录已就绪');
        // 构建完整文件路径
        const dest = path_2.default.join(absDir, trimmedFilename);
        console.log('📄 目标文件路径:', dest);
        // 检查文件是否已存在
        let actionDesc = 'create';
        try {
            await promises_1.default.stat(dest);
            actionDesc = 'overwrite';
            console.log('⚠️  文件已存在，将覆盖');
        }
        catch {
            console.log('🆕 文件不存在，将创建');
        }
        console.log('✍️  开始写入文件 (action=' + actionDesc + ')...');
        await promises_1.default.writeFile(dest, content, 'utf8');
        const dstStat = await promises_1.default.stat(dest);
        console.log('✅ 文件写入成功! action=' + actionDesc + ', size=' + dstStat.size + ' bytes');
        // 构建逻辑文件路径
        const logicalFile = `${logicalDir ? logicalDir + '/' : ''}${trimmedFilename}`.replace(/^\/+/, '');
        console.log('📋 逻辑文件路径 (logicalFile):', logicalFile);
        // 通知索引系统
        const relIndexed = (0, nasStorageClient_1.relPathForUploadedFile)(relPath, trimmedFilename);
        await (0, nasStorageClient_1.notifyNasFileIndexed)({
            pool_id: pool.id,
            path: relIndexed,
            size_bytes: dstStat.size,
            mtime_unix: Math.floor(dstStat.mtimeMs / 1000),
        });
        // 构建文件元数据
        const fileMetadata = {
            id: logicalFile,
            filename: trimmedFilename,
            originalName: trimmedFilename,
            path: logicalFile,
            size: dstStat.size,
            mimeType: ext === '.md' ? 'text/markdown' : 'text/plain',
            extension: ext,
            createdAt: dstStat.birthtime || dstStat.ctime || new Date(),
            updatedAt: dstStat.mtime || new Date(),
            isDirectory: false,
            parentId: logicalDir || undefined,
            tags: [],
        };
        console.log(`✅ [writeLocalFileAgent] 文件已创建: logical=${logicalFile}, action=${actionDesc}`);
        return {
            success: true,
            message: `文件 "${trimmedFilename}" 已成功${actionDesc === 'overwrite' ? '覆盖' : '创建'}，路径: ${logicalFile}`,
            file: fileMetadata,
        };
    }
    catch (error) {
        console.error('❌ [writeLocalFileAgent] 写入文件失败:', error);
        return {
            success: false,
            message: `创建文件失败: ${error.message || '未知错误'}`,
        };
    }
}
/**
 * 获取可用的 Agent 工具定义
 * 用于本地 OpenAI-compatible Function Calling
 */
function getAgentTools() {
    return [
        {
            name: 'searchLocalFiles',
            description: '搜索本地文件系统中的非图片文件（文档、视频、音频等）。可以根据文件名、路径或内容进行搜索。',
            enabled: true,
            promptHint: '当需要查看文件详情时，先调用 searchLocalFiles 获取 fileId，再进行后续操作。',
            parameters: {
                type: 'object',
                properties: {
                    query: {
                        type: 'string',
                        description: '搜索关键词，可以是文件名、路径或内容的一部分',
                    },
                    parentId: {
                        type: 'string',
                        description: '可选：父目录ID，用于在指定目录下搜索',
                    },
                    limit: {
                        type: 'number',
                        description: '可选：返回结果数量限制，默认50',
                        default: 50,
                    },
                },
                required: ['query'],
            },
        },
        {
            name: 'searchLocalFolders',
            description: '搜索或列出本地文件夹/目录。用户询问本地有哪些文件夹、查看目录、搜索资料夹时使用。',
            enabled: true,
            promptHint: '当用户要求列出或搜索文件夹/目录时，调用 searchLocalFolders，不要用 searchLocalFiles 代替。',
            parameters: {
                type: 'object',
                properties: {
                    query: {
                        type: 'string',
                        description: '可选：文件夹名或路径关键词；留空则列出父目录下的直接子文件夹',
                    },
                    parentId: {
                        type: 'string',
                        description: '可选：父目录 ID 或逻辑路径',
                    },
                    limit: {
                        type: 'number',
                        description: '可选：返回结果数量限制，默认50',
                        default: 50,
                    },
                    recursive: {
                        type: 'boolean',
                        description: '可选：是否递归搜索子目录',
                    },
                },
            },
        },
        {
            name: 'searchLocalImages',
            description: '搜索本地图片/照片。可以根据图片名称、AI生成的标签或描述进行搜索，支持按美学评分筛选。',
            enabled: true,
            promptHint: 'searchLocalImages 仅返回图片列表与标识信息，不会直接返回图片像素内容。',
            parameters: {
                type: 'object',
                properties: {
                    query: {
                        type: 'string',
                        description: '搜索关键词，可以是图片名称、标签（如"风景"、"人物"、"美食"）或AI描述',
                    },
                    minAestheticScore: {
                        type: 'number',
                        description: '可选：最低美学评分（1-10分），用于筛选高质量图片。例如：8分以上为优秀，9分以上为精选',
                    },
                    limit: {
                        type: 'number',
                        description: '可选：返回结果数量限制，默认50',
                        default: 50,
                    },
                },
                required: ['query'],
            },
        },
        {
            name: 'deleteLocalFile',
            description: '（已下线）旧版 UPLOAD_DIR 本地落盘删除工具已移除；请通过 /api/fs 删除文件/目录。',
            enabled: false,
            promptHint: '该工具已下线，不应调用。',
            parameters: { type: 'object', properties: {}, required: [] },
        },
        {
            name: 'writeLocalFile',
            description: '创建或写入本地文本文件。支持 .txt 和 .md 格式。可用于创建笔记、文档、Markdown文件等。不传 parentId 时自动写入用户文档目录（users/<uid>/documents/），传相对路径（如 notes）会自动拼接用户目录。',
            enabled: true,
            promptHint: 'writeLocalFile 仅支持 .txt/.md，filename 与 content 为必填。',
            parameters: {
                type: 'object',
                properties: {
                    filename: { type: 'string', description: '文件名，必须以 .txt 或 .md 结尾，例如：笔记.txt 或 README.md' },
                    content: { type: 'string', description: '要写入文件的内容' },
                    parentId: { type: 'string', description: '可选：父目录相对路径（如 notes 或 todos），会自动拼接到 users/<当前用户>/documents/ 下；也可传绝对逻辑路径如 users/uid/documents/notes' },
                },
                required: ['filename', 'content'],
            },
        },
    ];
}
/**
 * 执行 Agent 工具调用
 * @param toolName 工具名称
 * @param parameters 工具参数
 * @param userId 用户ID（可选，用于用户隔离）
 * @returns 工具执行结果
 */
async function executeAgentTool(toolName, parameters, userId) {
    switch (toolName) {
        case 'searchLocalFiles':
            return await searchLocalFilesAgent(parameters.query, parameters.parentId, parameters.limit || 50, userId);
        case 'searchLocalFolders':
            return await (0, toolRegistry_1.executeRegisteredToolCall)('searchLocalFolders', {
                query: parameters.query,
                parentId: parameters.parentId,
                limit: parameters.limit || 50,
                recursive: parameters.recursive,
            }, { userId: userId || 'default' });
        case 'searchLocalImages':
            return await searchLocalImagesAgent(parameters.query, parameters.minAestheticScore, parameters.limit || 50, userId);
        case 'deleteLocalFile':
            return await deleteLocalFileAgent(parameters.fileId, parameters.confirm !== false // 默认需要确认
            );
        case 'writeLocalFile':
            return await writeLocalFileAgent(parameters.filename, parameters.content, parameters.parentId, userId);
        default:
            return {
                success: false,
                message: `未知的工具: ${toolName}`,
            };
    }
}
//# sourceMappingURL=agentService.js.map