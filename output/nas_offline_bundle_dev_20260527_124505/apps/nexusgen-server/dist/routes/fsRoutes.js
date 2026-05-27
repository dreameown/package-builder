"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.parseFsListPagination = parseFsListPagination;
exports.listDirEntries = listDirEntries;
const express_1 = __importDefault(require("express"));
const fs_2 = __importDefault(require("fs"));
const promises_1 = __importDefault(require("fs/promises"));
const node_http_1 = __importDefault(require("node:http"));
const node_https_1 = __importDefault(require("node:https"));
const path_2 = __importDefault(require("path"));
const promises_2 = require("node:stream/promises");
const crypto_1 = require("crypto");
const uuid_2 = require("uuid");
const multer_1 = __importDefault(require("multer"));
const mime_types_2 = __importDefault(require("mime-types"));
const authMiddleware_1 = require("../middleware/authMiddleware");
const permissionsService_1 = require("../services/permissionsService");
const nasLocalAclClient_1 = require("../services/nasLocalAclClient");
const db_2 = require("../database/db");
const storagedConfigService_1 = require("../services/storagedConfigService");
const nasStorageClient_1 = require("../services/nasStorageClient");
const thumbnailCache_1 = require("../utils/thumbnailCache");
const userFsDefaults_1 = require("../services/userFsDefaults");
const effectiveStoragedPools_1 = require("../services/effectiveStoragedPools");
const unixSocketJson_1 = require("../utils/unixSocketJson");
const nasConfigClient_1 = require("../services/nasConfigClient");
const visibilityResolver_1 = require("../services/visibilityResolver");
const mmGatewayTransport_1 = require("../services/mmGatewayTransport");
const runtimeConfig_1 = require("../config/runtimeConfig");
const userMemoryPersonalizationService_1 = require("../services/userMemoryPersonalizationService");
const fileTrashStore_1 = require("../services/fileTrashStore");
const fsSearchFilters_1 = require("../utils/fsSearchFilters");
const router = express_1.default.Router();
router.use(authMiddleware_1.authMiddleware);
router.use((0, authMiddleware_1.requireCapabilityByMethod)({
    GET: ['file_read', 'media_read'],
    HEAD: ['file_read', 'media_read'],
    POST: ['file_write'],
    PUT: ['file_write'],
    PATCH: ['file_write'],
    DELETE: ['file_delete'],
}));
router.use(async (_req, res, next) => {
    try {
        await (0, fileTrashStore_1.initFileTrashStore)();
        next();
    }
    catch (err) {
        res.status(500).json({ error: err?.message || 'init file trash store failed' });
    }
});
const IMAGE_EXTENSIONS = new Set([
    '.jpg',
    '.jpeg',
    '.png',
    '.gif',
    '.webp',
    '.bmp',
    '.tif',
    '.tiff',
    '.heic',
    '.heif',
    '.avif',
    '.raw',
    '.dng',
    '.cr2',
    '.cr3',
    '.nef',
    '.arw',
    '.orf',
    '.rw2',
]);
const VIDEO_EXTENSIONS = new Set([
    '.mp4',
    '.m4v',
    '.mov',
    '.webm',
    '.mkv',
    '.avi',
]);
function isImageLikeFile(name, contentType) {
    const mt = String(contentType || '').toLowerCase();
    return mt.startsWith('image/') || IMAGE_EXTENSIONS.has(path_2.default.extname(name || '').toLowerCase());
}
function isVideoLikeFile(name, contentType) {
    const mt = String(contentType || '').toLowerCase();
    return mt.startsWith('video/') || VIDEO_EXTENSIONS.has(path_2.default.extname(name || '').toLowerCase());
}
function hasHiddenPathSegment(value) {
    return String(value || '')
        .replace(/\\/g, '/')
        .split('/')
        .some((segment) => segment.length > 0 && segment.startsWith('.'));
}
function base64urlEncode(buf) {
    return buf
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, '');
}
function base64urlEncodeJson(obj) {
    return base64urlEncode(Buffer.from(JSON.stringify(obj), 'utf8'));
}
async function uploadTokenSecret() {
    // Always read via nas-config (getNasModuleConfigValue skips cache for this field) so HMAC matches file-gateway.
    const fromModule = await (0, nasConfigClient_1.getNasModuleConfigValue)('nas_file_gateway', 'upload_token_secret');
    if (fromModule && String(fromModule).trim()) {
        return String(fromModule).trim();
    }
    return '';
}
async function signUploadToken(payload) {
    const secret = await uploadTokenSecret();
    if (!secret) {
        throw new Error('upload token secret is not configured (nas-config GET /v1/config/nas_file_gateway → JSON field upload_token_secret)');
    }
    const p64 = base64urlEncodeJson(payload);
    const sig = (0, crypto_1.createHmac)('sha256', secret).update(p64).digest();
    return `${p64}.${base64urlEncode(sig)}`;
}
function safeFilename(name) {
    const raw = decodeMultipartUtf8Filename(String(name || '').trim() || 'upload.bin');
    // NOTE: JS `\w` is only [A-Za-z0-9_]; it does NOT include CJK. The old pattern turned every
    // Chinese character into `_` (e.g. NexusGen报告.pdf → NexusGen____.pdf). Keep Unicode letters
    // and numbers; strip only path/control and a few cross-OS-hostile characters.
    let base = path_2.default.basename(raw).normalize('NFC');
    base = base.replace(/[/\\\u0000-\u001f]/g, '_');
    base = base.replace(/[:*?"<>|]/g, '_');
    base = base.replace(/[^\p{L}\p{N}.\-_+()\s]/gu, '_');
    base = base.replace(/\s+/g, ' ').trim();
    if (!base || base === '.' || base === '..')
        return 'upload.bin';
    return base;
}
/**
 * 直传准备：生成一次性 upload token + 返回 file-gateway 同域反代 URL
 * POST /api/fs/upload/prepare
 * body: { path: <logicalDir>, filename: <string>, size?: number, bucket?: string }
 *
 * client uploads via:
 *   PUT /v1/files/write?path=<logical>   (handled by edge-proxy -> file-gateway)
 *   Header: X-NAS-Upload-Token: <token>
 *   Body: raw bytes (application/octet-stream)
 */
router.post('/upload/prepare', async (req, res) => {
    try {
        const logicalDir = await resolveClientLogicalPath(req, String(req.body?.path || '').trim());
        const filename = safeFilename(String(req.body?.filename || req.body?.name || '').trim());
        const size = Number(req.body?.size || 0) || 0;
        const maxBytesEnv = parseInt((0, runtimeConfig_1.configString)('MAX_FILE_SIZE', '10737418240'));
        const maxBytes = size > 0 ? Math.min(Math.max(1, size), maxBytesEnv) : maxBytesEnv;
        const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
        await assertDirPerm(req, logicalDir, permissionsService_1.Perm.Write);
        const { pool } = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, logicalDir);
        const logicalFile = `${logicalDir.replace(/\/+$/, '')}/${filename}`.replace(/^\/+/, '');
        const { relPath: uploadRelPath } = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, logicalFile);
        const ownerUserId = ownerUserIdFromLogicalPath(logicalFile, pools, req.user.userId);
        const expMs = Date.now() + 5 * 60 * 1000; // 5 min
        const token = await signUploadToken({
            v: 1,
            user_id: ownerUserId,
            bucket: pool.id || 'default',
            path: uploadRelPath,
            exp_ms: expMs,
            max_bytes: maxBytes,
        });
        const uploadUrl = `/v1/files/write?path=${encodeURIComponent(uploadRelPath)}`;
        const commitUrl = `/api/fs/upload/commit`;
        res.json({
            ok: true,
            uploadUrl,
            commitUrl,
            headers: {
                'X-NAS-Upload-Token': token,
                'Content-Type': 'application/octet-stream',
            },
            expiresAt: expMs,
            logicalPath: logicalFile,
        });
    }
    catch (err) {
        const code = httpStatusFromFsError(err);
        res.status(code).json({ error: err?.message || 'prepare upload failed' });
    }
});
/**
 * 直传写入兜底：当客户端所在传输层无法把 /v1/files/write 正确路由到
 * file-gateway 时，允许经 API 服务按同一 upload token 代理原始字节。
 * PUT /api/fs/upload/write?path=<logicalFilePath>
 */
router.put('/upload/write', async (req, res) => {
    try {
        const logical = String(req.query.path || '').trim();
        if (!logical) {
            res.status(400).json({ error: 'path is required' });
            return;
        }
        const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
        await assertDirPerm(req, logical, permissionsService_1.Perm.Write);
        const { pool, relPath } = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, logical);
        const ownerUserId = ownerUserIdFromLogicalPath(logical, pools, req.user.userId);
        await fileGatewayProxyWrite(relPath, ownerUserId, pool.id || 'default', req, res);
    }
    catch (err) {
        const code = httpStatusFromFsError(err);
        res.status(code).json({ error: err?.message || 'upload write failed' });
    }
});
/**
 * 直传提交：上传完成后由客户端调用，触发索引事件并返回文件元数据
 * POST /api/fs/upload/commit
 * body: { path: <logicalFilePath> }
 */
router.post('/upload/commit', async (req, res) => {
    try {
        const logical = String(req.body?.path || req.body?.logicalPath || '').trim();
        if (!logical) {
            res.status(400).json({ error: 'path is required' });
            return;
        }
        const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
        await assertDirPerm(req, logical, permissionsService_1.Perm.Write);
        const { pool, relPath } = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, logical);
        const ownerUserId = ownerUserIdFromLogicalPath(logical, pools, req.user.userId);
        const meta = await fileGatewayHead(relPath, ownerUserId, pool.id || 'default');
        void (0, nasStorageClient_1.notifyNasFileIndexed)({
            pool_id: pool.id,
            path: relPath,
            size_bytes: meta.size,
            mtime_unix: Math.floor(meta.mtime.getTime() / 1000),
        });
        res.json({
            ok: true,
            file: fileJsonFromGatewayMeta({
                logicalPath: logical,
                name: path_2.default.basename(logical),
                meta,
            }),
        });
    }
    catch (err) {
        const code = httpStatusFromFsError(err);
        res.status(code).json({ error: err?.message || 'commit upload failed' });
    }
});
function fileGatewayEndpoint() {
    const d = (0, runtimeConfig_1.getRuntimeConfig)().derived;
    return { socket: d.nasFileGatewaySocket, base: d.nasFileGatewayBaseUrl };
}
function applyFileGatewayDownloadHeaders(res, gwRes, opts) {
    const code = gwRes.statusCode || 502;
    res.status(code);
    for (const k of [
        'content-type',
        'content-length',
        'content-range',
        'accept-ranges',
        'etag',
        'last-modified',
        'cache-control',
        'x-nas-content-sha256',
        'x-nas-content-length',
    ]) {
        const v = gwRes.headers[k];
        if (typeof v === 'string' && v.trim())
            res.setHeader(k, v);
    }
    res.setHeader('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Length, Content-Range, Content-Type, ETag, Last-Modified, X-NAS-Content-SHA256, X-NAS-Content-Length');
    if (code >= 200 && code < 300 && opts?.contentDispositionFilename) {
        const filename = opts.contentDispositionFilename;
        const dispFn = String(filename || '').replace(/[^\x20-\x7e]/g, '_');
        res.setHeader('Content-Disposition', `inline; filename="${dispFn.replace(/"/g, '_')}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
    }
}
function quoteEtag(value) {
    const v = String(value || '').trim().replace(/^W\//, '').replace(/^"|"$/g, '');
    return `"${v.replace(/"/g, '')}"`;
}
function weakFileEtag(prefix, st) {
    return `W/${quoteEtag(`${prefix}-${st.size}-${Math.floor(st.mtimeMs)}`)}`;
}
function requestEtagMatches(req, etag) {
    const raw = String(req.headers['if-none-match'] || '').trim();
    if (!raw)
        return false;
    if (raw === '*')
        return true;
    const current = etag.replace(/^W\//, '');
    return raw
        .split(',')
        .map(v => v.trim())
        .some(v => v === etag || v.replace(/^W\//, '') === current);
}
function requestNotModifiedByDate(req, st) {
    const raw = String(req.headers['if-modified-since'] || '').trim();
    if (!raw)
        return false;
    const sinceMs = Date.parse(raw);
    if (!Number.isFinite(sinceMs))
        return false;
    return Math.floor(st.mtimeMs / 1000) <= Math.floor(sinceMs / 1000);
}
function maybeSendNotModified(req, res, etag, st) {
    if (requestEtagMatches(req, etag) || (st ? requestNotModifiedByDate(req, st) : false)) {
        res.status(304).end();
        return true;
    }
    return false;
}
function fileGatewayStatusError(statusCode, message) {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
}
function metaFromGatewayHeaders(headers, filename) {
    const len = Number.parseInt(String(headers['content-length'] || ''), 10);
    const lastModified = String(headers['last-modified'] || '').trim();
    const mtimeMs = lastModified ? Date.parse(lastModified) : NaN;
    const contentType = String(headers['content-type'] || '').trim() ||
        String(mime_types_2.default.lookup(filename) || 'application/octet-stream');
    return {
        size: Number.isFinite(len) && len >= 0 ? len : 0,
        mtime: Number.isFinite(mtimeMs) ? new Date(mtimeMs) : new Date(),
        contentType,
    };
}
function requestHeader(req, name) {
    const v = req.headers[name.toLowerCase()];
    if (Array.isArray(v))
        return String(v[0] || '');
    return String(v || '');
}
function applyFileGatewayWriteHeaders(res, gwRes) {
    const code = gwRes.statusCode || 502;
    res.status(code);
    for (const k of [
        'content-type',
        'content-length',
        'cache-control',
        'x-nas-upload-offset',
        'x-nas-upload-total',
        'x-nas-content-sha256',
    ]) {
        const v = gwRes.headers[k];
        if (v !== undefined)
            res.setHeader(k, v);
    }
    res.setHeader('Access-Control-Expose-Headers', 'X-NAS-Upload-Offset, X-NAS-Upload-Total, X-NAS-Content-SHA256, Content-Length, Content-Type');
}
async function fileGatewayProxyWrite(logicalPath, userId, bucket, req, res) {
    const { socket, base } = fileGatewayEndpoint();
    if (!socket && !base)
        throw new Error('file-gateway 未配置：nas-config 模块 nas_file_gateway.listen_unix_socket');
    const qp = encodeURIComponent(logicalPath);
    const contentType = requestHeader(req, 'content-type') || 'application/octet-stream';
    const uploadToken = requestHeader(req, 'x-nas-upload-token');
    const contentLength = requestHeader(req, 'content-length');
    const contentRange = requestHeader(req, 'content-range');
    const nasContentSHA256 = requestHeader(req, 'x-nas-content-sha256');
    const contentSHA256 = requestHeader(req, 'x-content-sha256');
    const amzChecksumSHA256 = requestHeader(req, 'x-amz-checksum-sha256');
    const digest = requestHeader(req, 'digest');
    const headers = {
        'X-NAS-User-Id': userId,
        'X-NAS-Storage-Bucket': bucket,
        'Content-Type': contentType,
    };
    if (uploadToken)
        headers['X-NAS-Upload-Token'] = uploadToken;
    if (contentLength)
        headers['Content-Length'] = contentLength;
    if (contentRange)
        headers['Content-Range'] = contentRange;
    if (nasContentSHA256)
        headers['X-NAS-Content-SHA256'] = nasContentSHA256;
    if (contentSHA256)
        headers['X-Content-SHA256'] = contentSHA256;
    if (amzChecksumSHA256)
        headers['X-Amz-Checksum-Sha256'] = amzChecksumSHA256;
    if (digest)
        headers.Digest = digest;
    if (socket) {
        await new Promise((resolve, reject) => {
            const gwReq = node_http_1.default.request({
                socketPath: socket,
                method: 'PUT',
                path: `/v1/files/write?path=${qp}`,
                headers,
            }, gwRes => {
                applyFileGatewayWriteHeaders(res, gwRes);
                gwRes.on('error', reject);
                (0, promises_2.pipeline)(gwRes, res).then(resolve, reject);
            });
            gwReq.on('error', reject);
            req.on('error', reject);
            (0, promises_2.pipeline)(req, gwReq).catch(reject);
        });
        return;
    }
    const target = new URL(`${base}/v1/files/write?path=${qp}`);
    const client = target.protocol === 'https:' ? node_https_1.default : node_http_1.default;
    await new Promise((resolve, reject) => {
        const gwReq = client.request({
            protocol: target.protocol,
            hostname: target.hostname,
            port: target.port,
            path: `${target.pathname}${target.search}`,
            method: 'PUT',
            headers,
        }, gwRes => {
            applyFileGatewayWriteHeaders(res, gwRes);
            gwRes.on('error', reject);
            (0, promises_2.pipeline)(gwRes, res).then(resolve, reject);
        });
        gwReq.on('error', reject);
        req.on('error', reject);
        (0, promises_2.pipeline)(req, gwReq).catch(reject);
    });
}
async function fileGatewayHead(logicalPath, userId, bucket) {
    const { socket, base } = fileGatewayEndpoint();
    if (!socket && !base)
        throw new Error('file-gateway 未配置：nas-config 模块 nas_file_gateway.listen_unix_socket');
    const qp = encodeURIComponent(logicalPath);
    const headers = {
        'X-NAS-User-Id': userId,
        'X-NAS-Storage-Bucket': bucket,
    };
    const filename = path_2.default.basename(logicalPath);
    if (socket) {
        return await new Promise((resolve, reject) => {
            const gwReq = node_http_1.default.request({
                socketPath: socket,
                method: 'HEAD',
                path: `/v1/files/download?path=${qp}`,
                headers,
            }, gwRes => {
                gwRes.resume();
                gwRes.on('end', () => {
                    const code = gwRes.statusCode || 502;
                    if (code < 200 || code >= 300) {
                        reject(fileGatewayStatusError(code === 404 ? 404 : 502, `file-gateway HEAD failed: ${code}`));
                        return;
                    }
                    resolve(metaFromGatewayHeaders(gwRes.headers, filename));
                });
            });
            gwReq.on('error', reject);
            gwReq.end();
        });
    }
    const target = new URL(`${base}/v1/files/download?path=${qp}`);
    const client = target.protocol === 'https:' ? node_https_1.default : node_http_1.default;
    return await new Promise((resolve, reject) => {
        const gwReq = client.request({
            protocol: target.protocol,
            hostname: target.hostname,
            port: target.port,
            path: `${target.pathname}${target.search}`,
            method: 'HEAD',
            headers,
        }, gwRes => {
            gwRes.resume();
            gwRes.on('end', () => {
                const code = gwRes.statusCode || 502;
                if (code < 200 || code >= 300) {
                    reject(fileGatewayStatusError(code === 404 ? 404 : 502, `file-gateway HEAD failed: ${code}`));
                    return;
                }
                resolve(metaFromGatewayHeaders(gwRes.headers, filename));
            });
        });
        gwReq.on('error', reject);
        gwReq.end();
    });
}
/** 下载/缩略图原图字节经 file-gateway（与浏览器 PUT 直传同一套路径语义）；根路径见 nas-config 模块 nas_file_gateway.users_base_path */
async function fileGatewayProxyDownload(logicalPath, userId, bucket, req, res, opts) {
    const { socket, base } = fileGatewayEndpoint();
    if (!socket && !base)
        throw new Error('file-gateway 未配置：nas-config 模块 nas_file_gateway.listen_unix_socket');
    const qp = encodeURIComponent(logicalPath);
    const range = String(req.headers.range || '').trim();
    const method = req.method === 'HEAD' ? 'HEAD' : 'GET';
    const headers = {
        'X-NAS-User-Id': userId,
        'X-NAS-Storage-Bucket': bucket,
    };
    if (range)
        headers.Range = range;
    for (const k of ['if-none-match', 'if-modified-since', 'if-range']) {
        const v = String(req.headers[k] || '').trim();
        if (v)
            headers[k] = v;
    }
    if (socket) {
        await new Promise((resolve, reject) => {
            const gwReq = node_http_1.default.request({
                socketPath: socket,
                method,
                path: `/v1/files/download?path=${qp}`,
                headers,
            }, gwRes => {
                applyFileGatewayDownloadHeaders(res, gwRes, opts);
                gwRes.on('error', reject);
                if (method === 'HEAD') {
                    gwRes.resume();
                    gwRes.on('end', () => {
                        res.end();
                        resolve();
                    });
                    return;
                }
                (0, promises_2.pipeline)(gwRes, res).then(resolve, reject);
            });
            gwReq.on('error', reject);
            gwReq.end();
        });
        return;
    }
    const target = new URL(`${base}/v1/files/download?path=${qp}`);
    const client = target.protocol === 'https:' ? node_https_1.default : node_http_1.default;
    await new Promise((resolve, reject) => {
        const gwReq = client.request({
            protocol: target.protocol,
            hostname: target.hostname,
            port: target.port,
            path: `${target.pathname}${target.search}`,
            method,
            headers,
        }, gwRes => {
            applyFileGatewayDownloadHeaders(res, gwRes, opts);
            gwRes.on('error', reject);
            if (method === 'HEAD') {
                gwRes.resume();
                gwRes.on('end', () => {
                    res.end();
                    resolve();
                });
                return;
            }
            (0, promises_2.pipeline)(gwRes, res).then(resolve, reject);
        });
        gwReq.on('error', reject);
        gwReq.end();
    });
}
async function fileGatewayChecksum(logicalPath, userId, bucket) {
    const { socket, base } = fileGatewayEndpoint();
    if (!socket && !base)
        throw new Error('file-gateway 未配置：nas-config 模块 nas_file_gateway.listen_unix_socket');
    const qp = encodeURIComponent(logicalPath);
    const headers = {
        'X-NAS-User-Id': userId,
        'X-NAS-Storage-Bucket': bucket,
    };
    const readResponse = async (gwRes) => {
        const chunks = [];
        for await (const chunk of gwRes) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const code = gwRes.statusCode || 502;
        if (code < 200 || code >= 300) {
            throw fileGatewayStatusError(code === 404 ? 404 : 502, `file-gateway checksum failed: ${code}`);
        }
        const raw = Buffer.concat(chunks).toString('utf8');
        const parsed = raw ? JSON.parse(raw) : {};
        return {
            bytes: Number(parsed.bytes || gwRes.headers['x-nas-content-length'] || 0),
            content_sha256: String(parsed.content_sha256 || gwRes.headers['x-nas-content-sha256'] || ''),
        };
    };
    if (socket) {
        return await new Promise((resolve, reject) => {
            const gwReq = node_http_1.default.request({
                socketPath: socket,
                method: 'GET',
                path: `/v1/files/checksum?path=${qp}`,
                headers,
            }, gwRes => {
                readResponse(gwRes).then(resolve, reject);
            });
            gwReq.on('error', reject);
            gwReq.end();
        });
    }
    const target = new URL(`${base}/v1/files/checksum?path=${qp}`);
    const client = target.protocol === 'https:' ? node_https_1.default : node_http_1.default;
    return await new Promise((resolve, reject) => {
        const gwReq = client.request({
            protocol: target.protocol,
            hostname: target.hostname,
            port: target.port,
            path: `${target.pathname}${target.search}`,
            method: 'GET',
            headers,
        }, gwRes => {
            readResponse(gwRes).then(resolve, reject);
        });
        gwReq.on('error', reject);
        gwReq.end();
    });
}
/** 将 fs/权限错误映射为 HTTP 状态码；未识别时返回 500 */
function httpStatusFromFsError(err) {
    if (err && typeof err.statusCode === 'number')
        return err.statusCode;
    const msg = String(err?.message || '');
    if (msg.startsWith('PERMISSION_DENIED'))
        return 403;
    const c = err?.code;
    if (c === 'ENOENT')
        return 404;
    if (c === 'EACCES' || c === 'EPERM')
        return 403;
    if (c === 'ENOSPC')
        return 507;
    if (c === 'EROFS')
        return 403;
    return 500;
}
function toLogicalPathFromGatewayPath(inputPath, pools) {
    const raw = String(inputPath || '').replace(/\\/g, '/').trim();
    if (!raw)
        return '';
    // Apply optional strip prefix but preserve absolute-vs-relative.
    let strippedRaw = raw;
    const strip = (0, runtimeConfig_1.configString)('NAS_INDEX_PATH_STRIP_PREFIX');
    if (strip) {
        const n = strip.replace(/\\/g, '/').replace(/\/+$/, '');
        if (n && (strippedRaw === n || strippedRaw.startsWith(n + '/'))) {
            strippedRaw = strippedRaw.slice(n.length);
        }
    }
    const trimmed = strippedRaw.trim();
    if (!trimmed)
        return '';
    if (!path_2.default.isAbsolute(trimmed)) {
        return trimmed.replace(/^\/+/, '');
    }
    // If gateway returns absolute filesystem paths, auto-relativize by pool mount/root dirs.
    const normalizedAbs = path_2.default.resolve(trimmed).replace(/\\/g, '/');
    for (const pool of pools) {
        const bases = [pool.mountDir, pool.rootDir].filter(Boolean);
        for (const b of bases) {
            const base = path_2.default.resolve(String(b || '/')).replace(/\\/g, '/').replace(/\/+$/, '');
            if (!base)
                continue;
            if (normalizedAbs === base)
                return '';
            if (normalizedAbs.startsWith(`${base}/`)) {
                const rel = normalizedAbs.slice(base.length + 1).replace(/^\/+/, '');
                if (!rel)
                    return '';
                return (0, storagedConfigService_1.isSinglePoolMode)(pools) ? rel : `${pool.id}/${rel}`;
            }
        }
    }
    // Last fallback: treat as logical-like absolute.
    return normalizedAbs.replace(/^\/+/, '');
}
function startsWithPoolId(logicalPath, pools) {
    const first = String(logicalPath || '').split('/').filter(Boolean)[0] || '';
    return (0, storagedConfigService_1.enabledStoragedPools)(pools).some((pool) => pool.id === first);
}
function addUniqueLogicalPath(out, value) {
    const norm = String(value || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
    if (norm && !out.includes(norm))
        out.push(norm);
}
function addPoolPathVariants(out, logicalPath, pools) {
    addUniqueLogicalPath(out, logicalPath);
    const enabled = (0, storagedConfigService_1.enabledStoragedPools)(pools);
    if (enabled.length <= 1 || startsWithPoolId(logicalPath, enabled))
        return;
    for (const pool of enabled) {
        addUniqueLogicalPath(out, `${pool.id}/${logicalPath}`);
    }
}
function logicalPathVariantsForGatewayRaw(raw, pools, requesterUserId) {
    const logical = toLogicalPathFromGatewayPath(raw, pools)
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .replace(/\/+$/, '');
    if (!logical)
        return [];
    const out = [];
    const uid = String(requesterUserId || '').trim();
    const hasPool = startsWithPoolId(logical, pools);
    const parts = logical.split('/').filter(Boolean);
    const withoutPool = hasPool ? parts.slice(1).join('/') : logical;
    // file-gateway returns user-relative paths such as documents/a.png.
    // Storaged stores them as users/<uid>/documents/a.png.
    if (uid && withoutPool && !withoutPool.startsWith('users/')) {
        const userScoped = `users/${uid}/${withoutPool}`.replace(/\/+/g, '/');
        if (hasPool) {
            addUniqueLogicalPath(out, `${parts[0]}/${userScoped}`);
        }
        else {
            addPoolPathVariants(out, userScoped, pools);
        }
    }
    addPoolPathVariants(out, logical, pools);
    return out;
}
function withoutPoolPrefix(logicalPath, pools) {
    const norm = String(logicalPath || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
    if (!startsWithPoolId(norm, pools))
        return norm;
    return norm.split('/').filter(Boolean).slice(1).join('/');
}
function ownerUserIdFromLogicalPath(logicalPath, pools, fallbackUserId) {
    const noPool = withoutPoolPrefix(logicalPath, pools);
    const parts = noPool.split('/').filter(Boolean);
    if (parts.length >= 2 && parts[0] === 'users') {
        return parts[1];
    }
    return fallbackUserId;
}
function isRequesterOwnedLogicalPath(logicalPath, pools, userId) {
    const uid = String(userId || '').trim();
    if (!uid)
        return false;
    const noPool = withoutPoolPrefix(logicalPath, pools);
    return noPool === `users/${uid}` || noPool.startsWith(`users/${uid}/`);
}
async function assertReadOrRequesterOwnedPath(req, pools, logicalPath) {
    try {
        await assertDirPerm(req, logicalPath, permissionsService_1.Perm.Read);
        return;
    }
    catch (err) {
        if (isRequesterOwnedLogicalPath(logicalPath, pools, req.user.userId)) {
            return;
        }
        throw err;
    }
}
function normalizeSearchScopePrefix(p) {
    return String(p || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
}
function standardUserRootDirDisplayName(logicalDir, dirName) {
    const parts = String(logicalDir || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
    if (parts.length < 2 || parts[0] !== 'users')
        return dirName;
    switch (dirName) {
        case 'documents': return '文档';
        case 'photos': return '相册';
        case 'videos': return '影视';
        default: return dirName;
    }
}
function sharedOwnerFromPrefix(pathPrefix, pools) {
    const noPool = withoutPoolPrefix(pathPrefix, pools);
    const parts = noPool.split('/').filter(Boolean);
    if (parts.length >= 3 && parts[0] === 'users' && parts[2] === 'share') {
        return parts[1];
    }
    return '';
}
function addReadableSharedPrefix(out, rule, pools, requesterUserId) {
    const mask = Number(rule.mask || 0);
    if ((mask & permissionsService_1.Perm.Read) === 0)
        return;
    const prefix = normalizeSearchScopePrefix(String(rule.path_prefix || rule.pathPrefix || ''));
    if (!prefix)
        return;
    const owner = sharedOwnerFromPrefix(prefix, pools);
    if (!owner || owner === requesterUserId)
        return;
    out.add(prefix);
}
async function readableSharedPrefixesFromNasLocalAcl(userId, pools) {
    const prefixes = new Set();
    const userRules = await (0, nasLocalAclClient_1.nasLocalAclListRules)({ principal_type: 'user', principal_name: userId });
    for (const rule of userRules)
        addReadableSharedPrefix(prefixes, rule, pools, userId);
    const groups = await (0, nasLocalAclClient_1.nasLocalAclListUserGroups)(userId);
    for (const group of groups) {
        const groupRules = await (0, nasLocalAclClient_1.nasLocalAclListRules)({ principal_type: 'group', principal_name: group.name });
        for (const rule of groupRules)
            addReadableSharedPrefix(prefixes, rule, pools, userId);
    }
    return [...prefixes];
}
async function readableSharedPrefixesFromSqlite(userId, pools) {
    const prefixes = new Set();
    const userRules = await db_2.pathAclQueries.listByPrincipal('user', userId);
    for (const rule of userRules)
        addReadableSharedPrefix(prefixes, rule, pools, userId);
    const memberGroupIds = (await db_2.groupQueries.listUserGroups(userId)).map(r => String(r.group_id));
    const groupRules = memberGroupIds.length ? await db_2.pathAclQueries.listForPrincipals('group', memberGroupIds) : [];
    for (const rule of groupRules)
        addReadableSharedPrefix(prefixes, rule, pools, userId);
    return [...prefixes];
}
async function readableSharedPrefixesForUser(userId, pools) {
    try {
        if (await (0, nasLocalAclClient_1.isNasLocalAclEnabled)()) {
            return await readableSharedPrefixesFromNasLocalAcl(userId, pools);
        }
    }
    catch (err) {
        console.warn('[api/fs/shared/search] nas-local-acl prefix discovery failed; fallback to sqlite rules', err);
    }
    return await readableSharedPrefixesFromSqlite(userId, pools);
}
function logGatewaySearchErr(context, err) {
    const e = err;
    const msg = e?.message || String(err);
    const cause = e?.cause instanceof Error
        ? e.cause.message
        : e?.cause != null
            ? String(e.cause)
            : '';
    console.error(`[api/fs/search] ${context}: ${msg}${cause ? ` | cause: ${cause}` : ''}`);
}
function readHitPath(hit) {
    const p = hit.path;
    if (typeof p === 'string' && p.trim())
        return p.trim();
    const fid = hit.file_id;
    if (typeof fid === 'string' && fid.trim())
        return fid.trim();
    const aid = hit.asset_id;
    if (typeof aid === 'string' && aid.trim())
        return aid.trim();
    const payload = hit.payload;
    const pp = payload?.path;
    if (typeof pp === 'string' && pp.trim())
        return pp.trim();
    return '';
}
function hitToSimilarity(hit) {
    const uni = typeof hit.unified_score === 'number' ? hit.unified_score : undefined;
    if (uni != null && Number.isFinite(uni))
        return Math.max(0, Math.min(100, uni * 25));
    const best = typeof hit.best_score === 'number' ? hit.best_score : undefined;
    if (best != null && best >= 0 && best <= 1)
        return Math.max(0, Math.min(100, best * 100));
    const raw = typeof hit.score === 'number' ? hit.score : undefined;
    if (raw != null && raw >= 0 && raw <= 1)
        return Math.max(0, Math.min(100, raw * 100));
    return undefined;
}
function extractMultimodalHits(body) {
    const out = [];
    if (!Array.isArray(body.unified_hits))
        return out;
    for (const h of body.unified_hits) {
        const logical = readHitPath(h);
        if (!logical)
            continue;
        out.push({
            path: logical,
            similarity: hitToSimilarity(h),
            raw: h,
        });
    }
    return out;
}
function toLogicalParent(logicalPath) {
    const norm = String(logicalPath || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
    if (!norm)
        return null;
    const parts = norm.split('/').filter(Boolean);
    if (parts.length <= 1)
        return null;
    return parts.slice(0, -1).join('/');
}
const MAX_FS_LIST_LIMIT = 500;
function parsePositiveInteger(value) {
    const raw = Array.isArray(value) ? value[0] : value;
    const n = Number.parseInt(String(raw ?? '').trim(), 10);
    if (!Number.isFinite(n) || n <= 0)
        return undefined;
    return n;
}
function parseFsListPagination(query) {
    const page = parsePositiveInteger(query.page) ?? 1;
    const requestedLimit = parsePositiveInteger(query.limit);
    return {
        page,
        limit: requestedLimit === undefined ? undefined : Math.min(requestedLimit, MAX_FS_LIST_LIMIT),
    };
}
async function thumbnailMetaForAbsPath(absPath, publicPath) {
    if (!publicPath) {
        return { thumbnailPath: null, thumbnailStatus: 'unsupported' };
    }
    const root = await (0, nasConfigClient_1.getNasConfigValue)('NAS_THUMBNAIL_CACHE_DIR');
    const cachePath = (0, thumbnailCache_1.thumbnailCacheFilePath)(absPath, root || undefined);
    try {
        const st = await promises_1.default.stat(cachePath);
        if (st.isFile() && st.size > 0) {
            return { thumbnailPath: publicPath, thumbnailStatus: 'ready', thumbnailCachePath: cachePath };
        }
    }
    catch {
        // no thumbnail yet
    }
    return { thumbnailPath: publicPath, thumbnailStatus: 'missing', thumbnailCachePath: cachePath };
}
async function sleep(ms) {
    await new Promise((resolve) => setTimeout(resolve, ms));
}
function parseThumbnailDimension(raw) {
    const value = Number.parseInt(String(raw || ''), 10);
    if (!Number.isFinite(value) || value <= 0)
        return undefined;
    return Math.max(64, Math.min(384, value));
}
function thumbnailSizeHintFromQuery(req, absPath) {
    const maxWidth = parseThumbnailDimension(req.query.max_width);
    const maxHeight = parseThumbnailDimension(req.query.max_height);
    if (!maxWidth && !maxHeight) {
        return { cacheKeyPath: absPath };
    }
    const width = maxWidth || maxHeight || 256;
    const height = maxHeight || maxWidth || 256;
    return {
        maxWidth: width,
        maxHeight: height,
        cacheKeyPath: `${absPath}#thumb-${width}x${height}`,
    };
}
async function tryGenerateThumbnail(params) {
    const configuredSocketPath = await (0, nasConfigClient_1.getNasModuleConfigValue)('nas_mm_thumbnail', 'listen_unix_socket');
    const fallbackSocketPath = path_2.default.join(process.env.NAS_RUN_DIR || '/run/nas', 'mm', 'thumbnail.sock');
    const socketPath = configuredSocketPath ||
        (fs_2.default.existsSync(fallbackSocketPath) ? fallbackSocketPath : '');
    const debug = {
        socketPath,
        configuredSocketPath: configuredSocketPath || null,
        fallbackSocketPath,
        logicalPath: params.logicalPath,
        cacheKeyPath: params.cacheKeyPath || params.absPath,
    };
    if (!socketPath) {
        console.warn('[fs.thumbnail] nas_mm_thumbnail listen_unix_socket is not configured');
        return { cachePaths: [], debug: { ...debug, error: 'thumbnail socket not configured' } };
    }
    try {
        const out = await (0, unixSocketJson_1.unixSocketJson)({
            socketPath,
            method: 'POST',
            path: '/invoke',
            timeoutMs: 20000,
            body: {
                action: 'image.thumbnail',
                input: {
                    path: params.logicalPath,
                    cache_key_path: params.cacheKeyPath || params.absPath,
                    owner_user_id: params.userId,
                    storage_bucket: params.bucket,
                    include_base64_in_response: true,
                    ...(params.maxWidth ? { max_width: params.maxWidth } : {}),
                    ...(params.maxHeight ? { max_height: params.maxHeight } : {}),
                },
            },
        });
        if (out.status < 200 || out.status >= 300) {
            console.warn('[fs.thumbnail] thumbnail module returned non-2xx', {
                status: out.status,
                rawText: out.rawText?.slice(0, 500),
            });
            return { cachePaths: [], debug: { ...debug, status: out.status, rawText: out.rawText?.slice(0, 500), error: 'module non-2xx' } };
        }
        const data = out.data;
        if (data?.ok === false) {
            console.warn('[fs.thumbnail] thumbnail module returned error', {
                path: params.logicalPath,
                cacheKeyPath: params.cacheKeyPath || params.absPath,
                socketPath,
                error: data?.error || 'unknown module error',
            });
            return { cachePaths: [], debug: { ...debug, status: out.status, moduleOk: false, moduleError: data?.error || 'unknown module error' } };
        }
        const output = data?.output || data?.thumbnail || data?.data?.output || data;
        const thumbnail = output?.thumbnail || output;
        const cachePaths = [thumbnail?.thumbnail_disk_path, output?.thumbnail_disk_path]
            .filter((v) => typeof v === 'string' && v.trim())
            .map((v) => String(v).trim());
        const b64 = thumbnail?.thumbnail_base64 || output?.thumbnail_base64;
        if (typeof b64 === 'string' && b64.trim()) {
            try {
                const inlineJpeg = Buffer.from(b64.trim(), 'base64');
                if (inlineJpeg.byteLength > 0) {
                    return { inlineJpeg, cachePaths, debug: { ...debug, status: out.status, moduleOk: data?.ok, cachePaths, inlineBytes: inlineJpeg.byteLength } };
                }
            }
            catch (err) {
                console.warn('[fs.thumbnail] failed to decode inline thumbnail', err);
            }
        }
        if (cachePaths.length === 0) {
            console.warn('[fs.thumbnail] thumbnail module returned no thumbnail payload', {
                path: params.logicalPath,
                cacheKeyPath: params.cacheKeyPath || params.absPath,
                socketPath,
                rawText: out.rawText?.slice(0, 500),
            });
        }
        return { cachePaths, debug: { ...debug, status: out.status, moduleOk: data?.ok, cachePaths, rawText: out.rawText?.slice(0, 500) } };
    }
    catch (err) {
        console.warn('[fs.thumbnail] thumbnail generation failed', {
            path: params.logicalPath,
            cacheKeyPath: params.cacheKeyPath || params.absPath,
            err,
        });
        // Thumbnail generation is best-effort; callers can retry later.
        return { cachePaths: [], debug: { ...debug, error: err instanceof Error ? err.message : String(err) } };
    }
}
function fileJsonFromStat(params) {
    const ext = params.isDirectory ? '' : path_2.default.extname(params.name || '');
    const mt = params.isDirectory ? 'inode/directory' : (mime_types_2.default.lookup(params.name) || 'application/octet-stream');
    const encodedLogicalPath = encodeURIComponent(params.logicalPath);
    const fsDownloadPath = `/api/fs/download?path=${encodedLogicalPath}`;
    const isImage = isImageLikeFile(params.name, mt);
    const isVideo = isVideoLikeFile(params.name, mt);
    const supportsThumbnail = isImage || isVideo;
    const thumbnail = params.thumbnail;
    return {
        id: params.logicalPath,
        filename: params.name,
        name: params.name,
        originalName: params.name,
        path: params.logicalPath,
        size: params.isDirectory ? 0 : params.st.size,
        mimeType: mt,
        extension: ext,
        createdAt: (params.st.birthtime || params.st.ctime || new Date()).toISOString(),
        updatedAt: (params.st.mtime || new Date()).toISOString(),
        isDirectory: params.isDirectory,
        parentId: toLogicalParent(params.logicalPath),
        thumbnailPath: thumbnail?.thumbnailPath || null,
        thumbnailStatus: thumbnail?.thumbnailStatus || (supportsThumbnail ? 'unknown' : 'unsupported'),
        previewPath: params.isDirectory ? null : fsDownloadPath,
        downloadPath: params.isDirectory ? null : fsDownloadPath,
        tags: [],
    };
}
function fileJsonFromTrashRow(row) {
    const metadata = parseLooseJson(row?.metadata_json);
    const originalPath = String(row?.original_path || '').replace(/\\/g, '/');
    const trashPath = String(row?.trash_path || '').replace(/\\/g, '/');
    const name = String(metadata?.name || path_2.default.basename(originalPath) || path_2.default.basename(trashPath) || '回收站项目');
    const mt = String(metadata?.mimeType || mime_types_2.default.lookup(name) || 'application/octet-stream');
    const isDirectory = metadata?.isDirectory === true || mt === 'inode/directory';
    const size = Number(metadata?.size || 0);
    const encodedTrashPath = encodeURIComponent(trashPath);
    const fsDownloadPath = isDirectory ? null : `/api/fs/download?path=${encodedTrashPath}`;
    const isImage = isImageLikeFile(name, mt);
    const isVideo = isVideoLikeFile(name, mt);
    const thumbnailPath = !isDirectory && (isImage || isVideo) ? `/api/fs/thumbnail?path=${encodedTrashPath}` : null;
    return {
        id: String(row?.id || ''),
        filename: name,
        name,
        originalName: name,
        path: trashPath,
        originalPath,
        trashPath,
        deletedAt: row?.deleted_at || null,
        expiresAt: row?.expires_at || null,
        size,
        mimeType: mt,
        extension: isDirectory ? '' : path_2.default.extname(name),
        createdAt: row?.deleted_at || null,
        updatedAt: row?.deleted_at || null,
        isDirectory,
        parentId: toLogicalParent(originalPath),
        thumbnailPath,
        thumbnailStatus: thumbnailPath ? 'unknown' : 'unsupported',
        previewPath: fsDownloadPath,
        downloadPath: fsDownloadPath,
        tags: [],
    };
}
function parseLooseJson(value) {
    if (!value || typeof value !== 'string')
        return {};
    try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === 'object' ? parsed : {};
    }
    catch {
        return {};
    }
}
async function fileJsonFromStatWithThumbnail(params) {
    const mt = params.isDirectory ? 'inode/directory' : (mime_types_2.default.lookup(params.name) || 'application/octet-stream');
    const encodedLogicalPath = encodeURIComponent(params.logicalPath);
    const isImage = isImageLikeFile(params.name, mt);
    const isVideo = isVideoLikeFile(params.name, mt);
    const supportsThumbnail = isImage || isVideo;
    const publicPath = supportsThumbnail ? `/api/fs/thumbnail?path=${encodedLogicalPath}` : null;
    const thumbnail = params.includeThumbnailStatus
        ? await thumbnailMetaForAbsPath(params.absPath, publicPath)
        : {
            thumbnailPath: publicPath,
            thumbnailStatus: supportsThumbnail ? 'unknown' : 'unsupported',
        };
    return fileJsonFromStat({ ...params, thumbnail });
}
function fileJsonFromGatewayMeta(params) {
    const ext = path_2.default.extname(params.name || '');
    const encodedLogicalPath = encodeURIComponent(params.logicalPath);
    const fsDownloadPath = `/api/fs/download?path=${encodedLogicalPath}`;
    const mt = params.meta.contentType || String(mime_types_2.default.lookup(params.name) || 'application/octet-stream');
    const isImage = isImageLikeFile(params.name, mt);
    const isVideo = isVideoLikeFile(params.name, mt);
    const supportsThumbnail = isImage || isVideo;
    const publicPath = supportsThumbnail ? `/api/fs/thumbnail?path=${encodedLogicalPath}` : null;
    const updated = params.meta.mtime.toISOString();
    return {
        id: params.logicalPath,
        filename: params.name,
        name: params.name,
        originalName: params.name,
        path: params.logicalPath,
        size: params.meta.size,
        mimeType: mt,
        extension: ext,
        createdAt: updated,
        updatedAt: updated,
        isDirectory: false,
        parentId: toLogicalParent(params.logicalPath),
        thumbnailPath: publicPath,
        thumbnailStatus: supportsThumbnail ? 'unknown' : 'unsupported',
        previewPath: fsDownloadPath,
        downloadPath: fsDownloadPath,
        tags: [],
    };
}
async function listDirEntries(absDir, logicalDir, pagination = { page: 1 }, options = {}) {
    const dirents = await promises_1.default.readdir(absDir, { withFileTypes: true });
    const visibleEntries = (await Promise.all(dirents
        .filter((d) => d.name !== '.' && d.name !== '..' && !d.name.startsWith('.'))
        .map(async (dirent) => {
        const absPath = path_2.default.join(absDir, dirent.name);
        try {
            return { dirent, absPath, st: await promises_1.default.stat(absPath) };
        }
        catch {
            return null;
        }
    })))
        .filter((entry) => entry !== null)
        .sort((a, b) => {
        const timeDiff = fileIngestTimeMs(b.st) - fileIngestTimeMs(a.st);
        if (timeDiff !== 0)
            return timeDiff;
        return String(a.dirent.name).localeCompare(String(b.dirent.name));
    });
    const total = visibleEntries.length;
    const page = Math.max(1, pagination.page || 1);
    const limit = pagination.limit ?? total;
    const offset = limit > 0 ? (page - 1) * limit : 0;
    const pageEntries = limit > 0 ? visibleEntries.slice(offset, offset + limit) : [];
    const items = [];
    for (const { dirent: d, absPath: childAbs, st } of pageEntries) {
        const childLogical = logicalDir ? `${logicalDir}/${d.name}` : d.name;
        const isDirectory = d.isDirectory();
        const displayName = isDirectory ? standardUserRootDirDisplayName(logicalDir, d.name) : d.name;
        items.push(await fileJsonFromStatWithThumbnail({
            logicalPath: childLogical,
            name: displayName,
            isDirectory,
            st,
            absPath: childAbs,
            includeThumbnailStatus: options.includeThumbnailStatus === true,
        }));
    }
    return { items, total, page, limit };
}
function fileIngestTimeMs(st) {
    for (const value of [st.birthtimeMs, st.ctimeMs, st.mtimeMs]) {
        if (Number.isFinite(value) && value > 0)
            return value;
    }
    return 0;
}
async function assertDirPerm(req, logicalPath, required) {
    await (0, permissionsService_1.requireDirPermissionOrThrow)({ userId: req.user.userId, role: req.user.role }, logicalPath, required);
}
/**
 * multipart 里文件名常为 UTF-8 字节被误解析为 ISO-8859-1（每个字节一个 U+00xx）。
 * 若串中已含 BMP 以上字符则视为已是正确 Unicode，不再转换。
 */
function decodeMultipartUtf8Filename(name) {
    const s = String(name || '');
    if (!s)
        return s;
    for (let i = 0; i < s.length; i++) {
        if (s.charCodeAt(i) > 255)
            return s;
    }
    try {
        return Buffer.from(s, 'latin1').toString('utf8');
    }
    catch {
        return s;
    }
}
async function ensureLogicalDirExists(pools, logicalPath) {
    const { absPath } = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, logicalPath);
    await promises_1.default.mkdir(absPath, { recursive: true });
    return promises_1.default.stat(absPath);
}
async function notifyCopiedEntryIndexed(pool, absPath) {
    const st = await promises_1.default.stat(absPath);
    if (st.isDirectory()) {
        const entries = await promises_1.default.readdir(absPath, { withFileTypes: true });
        await Promise.all(entries.map((entry) => notifyCopiedEntryIndexed(pool, path_2.default.join(absPath, entry.name))));
        return;
    }
    if (!st.isFile())
        return;
    void (0, nasStorageClient_1.notifyNasFileIndexed)({
        pool_id: pool.id,
        path: (0, nasStorageClient_1.relPathFromAbsFile)(pool.mountDir, absPath),
        size_bytes: st.size,
        mtime_unix: Math.floor(st.mtimeMs / 1000),
    });
}
async function resolveClientLogicalPath(req, logicalPath) {
    const raw = String(logicalPath || '').trim();
    if (!raw) {
        return await (0, userFsDefaults_1.getDefaultUserDocumentLogicalPath)(req.user.userId);
    }
    const norm = raw.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
    if (!norm) {
        return await (0, userFsDefaults_1.getDefaultUserDocumentLogicalPath)(req.user.userId);
    }
    return norm;
}
async function resolveClientListLogicalPath(req, logicalPath) {
    const raw = String(logicalPath || '').trim();
    if (!raw) {
        return await (0, userFsDefaults_1.getDefaultUserRootLogicalPath)(req.user.userId);
    }
    const norm = raw.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
    if (!norm) {
        return await (0, userFsDefaults_1.getDefaultUserRootLogicalPath)(req.user.userId);
    }
    return norm;
}
async function ensureStandardUserRootDirs(userId, pools) {
    const userRoot = await (0, userFsDefaults_1.getDefaultUserRootLogicalPath)(userId);
    const dirs = [
        userRoot,
        `${userRoot}/documents`,
        `${userRoot}/photos`,
        `${userRoot}/videos`,
    ];
    await Promise.all(dirs.map(async (logical) => {
        const { absPath } = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, logical);
        await promises_1.default.mkdir(absPath, { recursive: true });
    }));
}
/** 空列表路径显示 users/<uid>；写入类空路径仍默认 users/<uid>/documents。 */
/**
 * 列出“盘根目录”（SeaweedFS mount pools）
 * GET /api/fs/roots
 */
router.get('/roots', async (req, res) => {
    try {
        const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
        const visible = (pp) => req.user.role === 'admin' ? pp : pp.filter(p => !p.userHidden);
        if (req.user.role === 'admin') {
            res.json({
                roots: visible(pools).map(p => ({
                    id: p.id,
                    displayName: (0, storagedConfigService_1.isSinglePoolMode)(pools) ? '数据池' : p.id,
                    userHidden: p.userHidden === true,
                })),
            });
            return;
        }
        const allowed = [];
        for (const p of visible(pools)) {
            try {
                await assertDirPerm(req, p.id, permissionsService_1.Perm.Read);
                allowed.push({
                    id: p.id,
                    displayName: (0, storagedConfigService_1.isSinglePoolMode)(pools) ? '数据池' : p.id,
                    userHidden: p.userHidden === true,
                });
            }
            catch {
                // ignore
            }
        }
        res.json({ roots: allowed });
    }
    catch (err) {
        res.status(500).json({ error: err?.message || 'list roots failed' });
    }
});
/**
 * 列出目录
 * GET /api/fs/list?path=<logicalPath>
 * - path 为空：按当前用户默认文件目录列出内容，兼容网页端默认直接请求空 path
 */
router.get('/list', async (req, res) => {
    try {
        const p = String(req.query.path || '').trim();
        const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
        const requestedPath = await resolveClientListLogicalPath(req, p);
        const defaultUserRoot = await (0, userFsDefaults_1.getDefaultUserRootLogicalPath)(req.user.userId);
        if (requestedPath === defaultUserRoot) {
            await ensureStandardUserRootDirs(req.user.userId, pools);
        }
        // non-root
        try {
            await assertDirPerm(req, requestedPath, permissionsService_1.Perm.Read);
        }
        catch (err) {
            const errMsg = String(err?.message || '');
            // Auto-provision user ACL when they first access their own default docs dir.
            if (errMsg.startsWith('PERMISSION_DENIED:read:') &&
                errMsg.includes(requestedPath) &&
                requestedPath === defaultUserRoot) {
                if (await (0, nasLocalAclClient_1.isNasLocalAclEnabled)()) {
                    for (const pool of pools) {
                        await (0, nasLocalAclClient_1.nasLocalAclProvisionUser)({ pool_id: pool.id, user_name: req.user.userId });
                    }
                    // Retry once after provisioning.
                    await assertDirPerm(req, requestedPath, permissionsService_1.Perm.Read);
                }
                else {
                    // SQLite fallback: ensure the user can at least read/write their default docs root.
                    // This prevents first-login / first-provision scenarios from failing with 403.
                    const id = `auto_${req.user.userId}_${requestedPath}`;
                    await db_2.pathAclQueries.upsert(id, 'user', req.user.userId, requestedPath, permissionsService_1.Perm.Read | permissionsService_1.Perm.Write | permissionsService_1.Perm.Delete);
                    await assertDirPerm(req, requestedPath, permissionsService_1.Perm.Read);
                }
            }
            else {
                throw err;
            }
        }
        const st = await ensureLogicalDirExists(pools, requestedPath);
        if (!st.isDirectory()) {
            res.status(400).json({ error: 'NOT_A_DIRECTORY' });
            return;
        }
        const { absPath } = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, requestedPath);
        const pagination = parseFsListPagination(req.query);
        const includeThumbnailStatus = req.query.includeThumbnailStatus === '1' ||
            req.query.includeThumbnailStatus === 'true' ||
            req.query.include_thumbnail_status === '1' ||
            req.query.include_thumbnail_status === 'true';
        const page = await listDirEntries(absPath, requestedPath, pagination, {
            includeThumbnailStatus,
        });
        res.json({ files: page.items, total: page.total, page: page.page, limit: page.limit });
    }
    catch (err) {
        const code = httpStatusFromFsError(err);
        res.status(code).json({ error: err?.message || 'list failed' });
    }
});
/**
 * 聚合多模态搜索：POST {NAS_MM_GATEWAY_HTTP_BASE}/v1/search/multimodal（nas-mm-gateway），
 * 并行查询网关内所有带 search 能力的模块并融合结果；返回与 /api/fs/list 同结构。
 * GET /api/fs/search?q=&limit=&offset=&mode=auto|vector|text|fast&path=&intent=&type=
 * GET /api/fs/shared/search?q=&limit=&offset=&mode=auto|vector|text|fast&intent=&type=
 */
async function handleFsSearch(req, res, options = {}) {
    const searchDbg = (0, runtimeConfig_1.configString)('NAS_DEBUG_SEARCH_TIMING') === '1';
    const tRoute0 = Date.now();
    const { socket: gatewaySocket, base: gatewayBaseRaw } = (0, mmGatewayTransport_1.getMmGatewayForSearch)();
    const gatewayBase = gatewayBaseRaw.replace(/\/+$/, '');
    if (!gatewaySocket && !gatewayBase) {
        res.status(501).json({
            error: 'nas_mm_gateway 未配置：nas-config 模块 nas_mm_gateway.http.listen_unix_socket（见 nas_all_in_one defaults NAS_MM_GATEWAY）；或扁平键 NAS_MM_GATEWAY_HTTP_BASE',
        });
        return;
    }
    const q = String(req.query.q || req.query.query || '').trim();
    if (!q) {
        res.json({ files: [], total: 0, page: 1, limit: 0 });
        return;
    }
    const limit = Math.max(1, Math.min(200, Number(req.query.limit || 50) || 50));
    const offset = Math.max(0, Number(req.query.offset || 0) || 0);
    const modeRaw = String(req.query.mode || '').trim().toLowerCase();
    const mode = modeRaw === 'vector' || modeRaw === 'text' || modeRaw === 'fast'
        ? modeRaw
        : 'auto';
    const prefixRaw = String(req.query.path || req.query.parentId || '').trim();
    const prefix = prefixRaw.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
    const fileType = String(req.query.type || req.query.fileType || '').trim().toLowerCase().replace(/^\./, '');
    const intentRaw = String(req.query.intent || '').trim().toLowerCase();
    const intentAllowed = intentRaw === 'semantic' || intentRaw === 'identity' || intentRaw === 'hybrid';
    const intent = intentAllowed
        ? intentRaw
        : mode === 'vector'
            ? 'semantic'
            : 'hybrid';
    const tPools0 = Date.now();
    const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
    const msPools = Date.now() - tPools0;
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 60000);
    let body;
    try {
        const gatewayLimit = Math.min(limit, 100);
        const t0 = Date.now();
        const requesterVisibilityTokens = await (0, visibilityResolver_1.resolveRequesterVisibilityTokens)(req.user.userId);
        const buildSearchPayload = (includeGatewayPathFilter) => {
            const payload = {
                query: q,
                limit: gatewayLimit,
                offset,
                requester_user_id: req.user.userId,
                requester_visibility_tokens: requesterVisibilityTokens,
                intent,
            };
            const filters = {};
            if (prefix && includeGatewayPathFilter) {
                const pathContains = (0, fsSearchFilters_1.buildGatewayPathContainsFilter)(prefix, pools, req.user?.userId);
                if (pathContains)
                    filters.path_contains = pathContains;
            }
            if (Object.keys(filters).length > 0) {
                payload.filters = filters;
            }
            if (mode === 'text' || mode === 'fast') {
                payload.module_ids = ['text-index-module'];
            }
            if (mode === 'fast') {
                payload.search_mode = 'fast';
                payload.skip_auto_vectorize = true;
                payload.text_candidate_k = gatewayLimit;
            }
            const embBase = (0, runtimeConfig_1.configString)('NAS_MM_SEARCH_EMBEDDING_BASE_URL');
            const embModel = (0, runtimeConfig_1.configString)('NAS_MM_SEARCH_EMBEDDING_MODEL');
            const embKey = (0, runtimeConfig_1.configString)('NAS_MM_SEARCH_EMBEDDING_API_KEY');
            if (embBase)
                payload.embedding_base_url = embBase;
            if (embModel)
                payload.embedding_model = embModel;
            if (embKey)
                payload.embedding_api_key = embKey;
            return payload;
        };
        const requestGateway = async (payload, relaxedPathFilter, sendErrorResponse) => {
            console.log('[api/fs/search] → nas-mm-gateway POST /v1/search/multimodal', {
                transport: gatewaySocket ? 'uds' : 'http',
                socket: gatewaySocket || undefined,
                url: gatewaySocket ? undefined : new URL(`${gatewayBase}/v1/search/multimodal`).toString(),
                userId: req.user.userId,
                qLen: q.length,
                limit: gatewayLimit,
                offset,
                intent,
                mode,
                fileType,
                filters: payload.filters,
                relaxedPathFilter,
                visibilityTokenCount: requesterVisibilityTokens.length,
                moduleIds: payload.module_ids,
            });
            let nextBody;
            if (gatewaySocket) {
                const out = await (0, unixSocketJson_1.unixSocketJson)({
                    socketPath: gatewaySocket,
                    method: 'POST',
                    path: '/v1/search/multimodal',
                    timeoutMs: 60000,
                    body: payload,
                });
                if (out.status < 200 || out.status >= 300) {
                    console.error('[api/fs/search] gateway UDS error', {
                        status: out.status,
                        bodyHead: String(out.rawText || '').slice(0, 400),
                        ms: Date.now() - t0,
                        relaxedPathFilter,
                    });
                    if (sendErrorResponse) {
                        res.status(502).json({ error: `gateway search failed: ${out.status} ${String(out.rawText || '').slice(0, 200)}` });
                    }
                    return null;
                }
                nextBody = (out.data || {});
            }
            else {
                const searchUrl = new URL(`${gatewayBase}/v1/search/multimodal`).toString();
                const r = await fetch(searchUrl, {
                    method: 'POST',
                    signal: ac.signal,
                    headers: {
                        'content-type': 'application/json',
                        'x-nas-user-id': req.user.userId,
                    },
                    body: JSON.stringify(payload),
                });
                if (!r.ok) {
                    const txt = await r.text().catch(() => '');
                    console.error('[api/fs/search] gateway HTTP error', {
                        status: r.status,
                        bodyHead: txt.slice(0, 400),
                        ms: Date.now() - t0,
                        relaxedPathFilter,
                    });
                    if (sendErrorResponse) {
                        res.status(502).json({ error: `gateway search failed: ${r.status} ${txt.slice(0, 200)}` });
                    }
                    return null;
                }
                nextBody = (await r.json());
            }
            if (nextBody.ok === false) {
                console.error('[api/fs/search] gateway ok=false', { error: nextBody.error, ms: Date.now() - t0, relaxedPathFilter });
                if (sendErrorResponse) {
                    res.status(502).json({ error: nextBody.error || 'gateway search failed' });
                }
                return null;
            }
            console.log('[api/fs/search] gateway ok', {
                ms: Date.now() - t0,
                unifiedCount: Array.isArray(nextBody.unified_hits) ? nextBody.unified_hits.length : 0,
                queried: nextBody.queried_modules,
                moduleErrors: nextBody.module_errors,
                relaxedPathFilter,
            });
            return nextBody;
        };
        const firstBody = await requestGateway(buildSearchPayload(true), false, true);
        if (!firstBody) {
            return;
        }
        body = firstBody;
        if (prefix && extractMultimodalHits(body).length === 0) {
            console.log('[api/fs/search] retrying without gateway path filter', { prefix, mode, intent, fileType });
            const relaxedBody = await requestGateway(buildSearchPayload(false), true, false);
            if (relaxedBody && extractMultimodalHits(relaxedBody).length > 0) {
                body = relaxedBody;
            }
        }
        if (searchDbg) {
            console.log('[debug][api/fs/search] gateway_ms', Date.now() - t0);
        }
    }
    catch (err) {
        logGatewaySearchErr('gateway fetch/parse', err);
        res.status(502).json({ error: err?.message || 'gateway search failed' });
        return;
    }
    finally {
        clearTimeout(t);
    }
    const tMap0 = Date.now();
    const hits = extractMultimodalHits(body).flatMap((h) => {
        const variants = logicalPathVariantsForGatewayRaw(h.path, pools, req.user?.userId);
        return variants.map((logicalPath) => ({
            ...h,
            path: logicalPath,
            pathVariants: variants,
        }));
    });
    const scopePrefixes = options.sharedOnly
        ? await readableSharedPrefixesForUser(req.user.userId, pools)
        : prefix.length > 0
            ? logicalPathVariantsForGatewayRaw(prefix, pools, req.user?.userId)
            : [];
    if (options.sharedOnly && scopePrefixes.length === 0) {
        res.json({
            files: [],
            total: 0,
            page: Math.floor(offset / Math.max(1, limit)) + 1,
            limit,
            indexMode: 'multimodal',
            sharedOnly: true,
            sharedPrefixes: [],
            queriedModules: body.queried_modules,
            moduleErrors: body.module_errors,
        });
        return;
    }
    const filteredHits = scopePrefixes.length > 0
        ? hits.filter((h) => scopePrefixes.some((scopePrefix) => h.path === scopePrefix || h.path.startsWith(scopePrefix + '/')))
        : hits;
    const visibleHits = filteredHits.filter((h) => !hasHiddenPathSegment(h.path));
    const files = [];
    const seenFiles = new Set();
    let droppedByPerm = 0;
    let droppedByResolveOrStat = 0;
    const droppedSamples = [];
    for (const h of visibleHits) {
        const logicalPath = h.path;
        try {
            await assertReadOrRequesterOwnedPath(req, pools, logicalPath);
        }
        catch {
            droppedByPerm++;
            continue;
        }
        try {
            const { absPath } = (0, storagedConfigService_1.resolvePoolPath)(pools, logicalPath);
            const st = await promises_1.default.stat(absPath);
            const meta = await fileJsonFromStatWithThumbnail({
                logicalPath,
                name: path_2.default.basename(absPath),
                isDirectory: st.isDirectory(),
                st,
                absPath,
            });
            if (!(0, fsSearchFilters_1.matchesSearchFileType)(meta, fileType)) {
                continue;
            }
            if (typeof h.similarity === 'number') {
                meta.similarity = h.similarity;
            }
            const dedupeKey = String(meta.path || logicalPath);
            if (seenFiles.has(dedupeKey))
                continue;
            seenFiles.add(dedupeKey);
            files.push(meta);
        }
        catch (err) {
            // ignore missing files / resolution errors
            droppedByResolveOrStat++;
            if (droppedSamples.length < 3) {
                droppedSamples.push({
                    logicalPath,
                    pathVariants: h.pathVariants,
                    errCode: err?.code,
                    errMessage: err?.message,
                    rawPath: String(h.raw?.path || h.raw?.file_id || h.raw?.asset_id || ''),
                });
            }
            continue;
        }
    }
    const msMap = Date.now() - tMap0;
    console.log('[api/fs/search] map-to-files', {
        gatewayTotal: typeof body.unified_total === 'number' ? body.unified_total : undefined,
        unifiedHits: Array.isArray(body.unified_hits) ? body.unified_hits.length : 0,
        extractedHits: hits.length,
        afterPrefix: filteredHits.length,
        afterHiddenFilter: visibleHits.length,
        files: files.length,
        droppedByPerm,
        droppedByResolveOrStat,
        pools: pools.map((p) => ({ id: p.id, mountDir: p.mountDir, rootDir: p.rootDir })),
        droppedSamples,
    });
    if (searchDbg) {
        console.log('[debug][api/fs/search] timing_ms', {
            pools: msPools,
            mapHitsAndStat: msMap,
            routeTotal: Date.now() - tRoute0,
        });
    }
    const personalizedFiles = await (0, userMemoryPersonalizationService_1.rerankFilesByPersonalMemory)(req.user?.userId, q, files);
    const totalFromGateway = typeof body.unified_total === 'number' ? body.unified_total : undefined;
    const total = scopePrefixes.length > 0
        ? personalizedFiles.length
        : totalFromGateway !== undefined
            ? totalFromGateway
            : personalizedFiles.length;
    const page = Math.floor(offset / Math.max(1, limit)) + 1;
    res.json({
        files: personalizedFiles,
        total,
        page,
        limit,
        indexMode: 'multimodal',
        sharedOnly: options.sharedOnly === true,
        sharedPrefixes: options.sharedOnly ? scopePrefixes : undefined,
        queriedModules: body.queried_modules,
        moduleErrors: body.module_errors,
    });
}
router.get('/search', async (req, res) => {
    await handleFsSearch(req, res);
});
router.get('/shared/search', async (req, res) => {
    await handleFsSearch(req, res, { sharedOnly: true });
});
// mkdir 兼容 JSON / multipart/form-data（字段：path/name）
const mkdirUpload = (0, multer_1.default)({
    storage: multer_1.default.memoryStorage(),
    limits: {
        fieldSize: parseInt((0, runtimeConfig_1.configString)('MAX_FIELD_SIZE', '10485760')),
    },
}).none();
function maybeParseMkdirMultipart(req, res, next) {
    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    if (contentType.startsWith('multipart/form-data')) {
        return mkdirUpload(req, res, next);
    }
    next();
}
/**
 * 创建目录
 * POST /api/fs/mkdir
 * body: { path: <logicalParentDir>, name: <folderName> }
 */
router.post('/mkdir', maybeParseMkdirMultipart, async (req, res) => {
    try {
        const parent = await resolveClientLogicalPath(req, String(req.body?.path || '').trim());
        const name = String(req.body?.name || '').trim();
        if (!parent || !name) {
            res.status(400).json({ error: 'path and name are required' });
            return;
        }
        const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
        try {
            await assertDirPerm(req, parent, permissionsService_1.Perm.Write);
        }
        catch (err) {
            const defaultLogical = await (0, userFsDefaults_1.getDefaultUserDocumentLogicalPath)(req.user.userId);
            if (err?.message?.startsWith('PERMISSION_DENIED:write:') && parent === defaultLogical) {
                if (await (0, nasLocalAclClient_1.isNasLocalAclEnabled)()) {
                    for (const pool of pools) {
                        await (0, nasLocalAclClient_1.nasLocalAclProvisionUser)({ pool_id: pool.id, user_name: req.user.userId });
                    }
                }
                else {
                    const id = `auto_${req.user.userId}_${parent}_mkdir`;
                    await db_2.pathAclQueries.upsert(id, 'user', req.user.userId, parent, permissionsService_1.Perm.Read | permissionsService_1.Perm.Write | permissionsService_1.Perm.Delete);
                }
                await assertDirPerm(req, parent, permissionsService_1.Perm.Write);
            }
            else {
                throw err;
            }
        }
        const { absPath: absParent } = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, parent);
        const parentSt = await promises_1.default.stat(absParent);
        if (!parentSt.isDirectory()) {
            res.status(400).json({ error: 'NOT_A_DIRECTORY' });
            return;
        }
        const absNew = path_2.default.join(absParent, name);
        await promises_1.default.mkdir(absNew, { recursive: false });
        const st = await promises_1.default.stat(absNew);
        const logical = `${parent.replace(/\/+$/, '')}/${name}`.replace(/^\/+/, '');
        res.status(201).json(await fileJsonFromStatWithThumbnail({ logicalPath: logical, name, isDirectory: true, st, absPath: absNew }));
    }
    catch (err) {
        const code = err?.code === 'EEXIST' ? 409 : httpStatusFromFsError(err);
        res.status(code).json({ error: err?.message || 'mkdir failed' });
    }
});
/**
 * 下载文件（或用于图片/视频预览）
 * GET/HEAD /api/fs/download?path=<logicalFilePath>
 */
async function handleDownload(req, res) {
    try {
        const logical = String(req.query.path || '').trim();
        if (!logical) {
            res.status(400).json({ error: 'path is required' });
            return;
        }
        const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
        await assertDirPerm(req, logical, permissionsService_1.Perm.Read);
        const { pool, relPath } = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, logical);
        const ownerUserId = ownerUserIdFromLogicalPath(relPath, pools, req.user.userId);
        const filename = path_2.default.basename(logical);
        await fileGatewayProxyDownload(relPath, ownerUserId, pool.id || 'default', req, res, {
            contentDispositionFilename: filename,
        });
    }
    catch (err) {
        const code = httpStatusFromFsError(err);
        res.status(code).json({ error: err?.message || 'download failed' });
    }
}
router.get('/download', handleDownload);
router.head('/download', handleDownload);
/**
 * 文件完整性校验
 * GET /api/fs/checksum?path=<logicalFilePath>
 */
router.get('/checksum', async (req, res) => {
    try {
        const logical = String(req.query.path || '').trim();
        if (!logical) {
            res.status(400).json({ error: 'path is required' });
            return;
        }
        const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
        await assertDirPerm(req, logical, permissionsService_1.Perm.Read);
        const { pool, relPath } = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, logical);
        const ownerUserId = ownerUserIdFromLogicalPath(relPath, pools, req.user.userId);
        const result = await fileGatewayChecksum(relPath, ownerUserId, pool.id || 'default');
        res.json({
            ok: true,
            path: relPath,
            algorithm: 'sha256',
            bytes: result.bytes,
            content_sha256: result.content_sha256,
        });
    }
    catch (err) {
        const code = httpStatusFromFsError(err);
        res.status(code).json({ error: err?.message || 'checksum failed' });
    }
});
/**
 * 媒体缩略图访问入口
 * GET /api/fs/thumbnail?path=<logicalFilePath>
 *
 * 图片和视频都交给 thumbnail-module 处理，只返回 NAS_THUMBNAIL_CACHE_DIR
 * （与 nas_all_in_one 统一配置一致）下的 JPEG；未命中时返回
 * THUMBNAIL_NOT_READY，避免列表页误下载原文件。
 */
router.get('/thumbnail', async (req, res) => {
    try {
        const logical = String(req.query.path || '').trim();
        const debugResponse = req.query.debug === '1' || req.query.debug === 'true';
        if (!logical) {
            res.status(400).json({ error: 'path is required' });
            return;
        }
        const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
        await assertDirPerm(req, logical, permissionsService_1.Perm.Read);
        const { absPath, pool, relPath } = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, logical);
        const ownerUserId = ownerUserIdFromLogicalPath(relPath, pools, req.user.userId);
        const thumbnailSourcePath = relPath || logical;
        const sourceStat = await promises_1.default.stat(absPath);
        if (!sourceStat.isFile()) {
            res.status(400).json({ error: 'THUMBNAIL_SOURCE_NOT_FILE' });
            return;
        }
        const filename = path_2.default.basename(logical);
        const contentType = String(mime_types_2.default.lookup(filename) || 'application/octet-stream');
        const isImage = isImageLikeFile(filename, contentType);
        const isVideo = isVideoLikeFile(filename, contentType);
        if (!isImage && !isVideo) {
            res.status(400).json({ error: 'UNSUPPORTED_THUMBNAIL_FILE' });
            return;
        }
        const sendThumbnailBuffer = (buf) => {
            if (res.headersSent)
                return true;
            const etag = `W/"thumb-inline-${buf.byteLength}"`;
            res.setHeader('Content-Type', 'image/jpeg');
            res.setHeader('Cache-Control', 'private, max-age=300');
            res.setHeader('ETag', etag);
            res.setHeader('Content-Length', buf.byteLength);
            if (maybeSendNotModified(req, res, etag))
                return true;
            res.end(buf);
            return true;
        };
        const sendThumbnailFile = async (cachePath) => {
            if (!cachePath || res.headersSent)
                return false;
            try {
                const cst = await promises_1.default.stat(cachePath);
                if (cst.isFile() && cst.size > 0) {
                    const etag = weakFileEtag('thumb', cst);
                    res.setHeader('Content-Type', 'image/jpeg');
                    res.setHeader('Cache-Control', 'private, max-age=86400');
                    res.setHeader('Accept-Ranges', 'bytes');
                    res.setHeader('ETag', etag);
                    res.setHeader('Last-Modified', cst.mtime.toUTCString());
                    if (maybeSendNotModified(req, res, etag, cst))
                        return true;
                    res.setHeader('Content-Length', cst.size);
                    fs_2.default.createReadStream(cachePath).pipe(res);
                    return true;
                }
            }
            catch {
                // no cache yet
            }
            return false;
        };
        const sizeHint = thumbnailSizeHintFromQuery(req, absPath);
        let lastCandidatePaths = [];
        const sendCachedThumbnail = async (extraPaths = []) => {
            const thumbnailRoot = await (0, nasConfigClient_1.getNasConfigValue)('NAS_THUMBNAIL_CACHE_DIR');
            const cachePath = (0, thumbnailCache_1.thumbnailCacheFilePath)(sizeHint.cacheKeyPath, thumbnailRoot || undefined);
            const candidatePaths = Array.from(new Set([cachePath, ...extraPaths].filter(Boolean)));
            lastCandidatePaths = candidatePaths;
            for (const p of candidatePaths) {
                if (await sendThumbnailFile(p))
                    return true;
            }
            return false;
        };
        if (await sendCachedThumbnail())
            return;
        const generated = await tryGenerateThumbnail({
            logicalPath: thumbnailSourcePath,
            absPath,
            userId: ownerUserId,
            bucket: pool.id || 'default',
            cacheKeyPath: sizeHint.cacheKeyPath,
            maxWidth: sizeHint.maxWidth,
            maxHeight: sizeHint.maxHeight,
        });
        if (generated.inlineJpeg) {
            sendThumbnailBuffer(generated.inlineJpeg);
            return;
        }
        for (let i = 0; i < 6; i++) {
            if (await sendCachedThumbnail(generated.cachePaths))
                return;
            await sleep(50);
        }
        console.warn('[fs.thumbnail] thumbnail not ready after generation attempt', {
            path: logical,
            cacheKeyPath: sizeHint.cacheKeyPath,
            generatedCachePaths: generated.cachePaths,
            isImage,
            isVideo,
        });
        res.setHeader('Cache-Control', 'private, max-age=10');
        res.status(202).json({
            error: 'THUMBNAIL_NOT_READY',
            ...(debugResponse
                ? {
                    debug: {
                        path: logical,
                        absPath,
                        contentType,
                        isImage,
                        isVideo,
                        cacheKeyPath: sizeHint.cacheKeyPath,
                        candidatePaths: lastCandidatePaths,
                        generatedCachePaths: generated.cachePaths,
                        generation: generated.debug,
                    },
                }
                : {}),
        });
    }
    catch (err) {
        const code = httpStatusFromFsError(err);
        res.status(code).json({ error: err?.message || 'thumbnail failed' });
    }
});
/**
 * 文件管理回收站列表
 * GET /api/fs/trash
 */
router.get('/trash', async (req, res) => {
    try {
        const limit = Math.max(1, Math.min(500, Number(req.query.limit || 100) || 100));
        const offset = Math.max(0, Number(req.query.offset || 0) || 0);
        const rows = await fileTrashStore_1.fileTrashQueries.listTrash(req.user.userId, limit, offset);
        const total = await fileTrashStore_1.fileTrashQueries.countTrash(req.user.userId);
        res.json({ files: rows.map(fileJsonFromTrashRow), items: rows, total, limit, offset });
    }
    catch (err) {
        res.status(500).json({ error: err?.message || 'list file trash failed' });
    }
});
/**
 * 文件管理移入回收站
 * POST /api/fs/trash
 */
router.post('/trash', async (req, res) => {
    try {
        const logical = String(req.body?.path || req.query.path || '').trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
        if (!logical) {
            res.status(400).json({ error: 'path is required' });
            return;
        }
        const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
        await assertDirPerm(req, logical, permissionsService_1.Perm.Delete);
        const src = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, logical);
        const st = await promises_1.default.stat(src.absPath);
        const trashDirLogical = String(req.body?.trashDir || `users/${req.user.userId}/.trash/files`)
            .trim()
            .replace(/\\/g, '/')
            .replace(/^\/+/, '')
            .replace(/\/+$/, '');
        await assertDirPerm(req, trashDirLogical, permissionsService_1.Perm.Write).catch(() => undefined);
        const dstRoot = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, trashDirLogical);
        await promises_1.default.mkdir(dstRoot.absPath, { recursive: true });
        const deletedAt = new Date().toISOString();
        const trashName = `${Date.now()}-${path_2.default.basename(src.absPath)}`;
        const trashAbs = path_2.default.join(dstRoot.absPath, trashName);
        const trashPath = `${trashDirLogical}/${trashName}`.replace(/\/+/g, '/');
        await promises_1.default.rename(src.absPath, trashAbs);
        const id = (0, uuid_2.v4)();
        await fileTrashStore_1.fileTrashQueries.createTrashItem({
            id,
            userId: req.user.userId,
            originalPath: logical,
            trashPath,
            deletedAt,
            expiresAt: req.body?.expiresAt || null,
            metadataJson: JSON.stringify({
                name: path_2.default.basename(logical),
                size: st.isDirectory() ? 0 : st.size,
                mimeType: st.isDirectory() ? 'inode/directory' : String(mime_types_2.default.lookup(logical) || 'application/octet-stream'),
                isDirectory: st.isDirectory(),
            }),
        });
        if (!st.isDirectory()) {
            const rel = (0, nasStorageClient_1.relPathFromAbsFile)(src.pool.mountDir, src.absPath);
            void (0, nasStorageClient_1.notifyNasFileIndexed)({
                pool_id: src.pool.id,
                path: rel,
                size_bytes: 0,
                mtime_unix: 0,
                delete: true,
            });
        }
        res.json({ ok: true, item: { id, originalPath: logical, trashPath, deletedAt } });
    }
    catch (err) {
        const code = httpStatusFromFsError(err);
        res.status(code).json({ error: err?.message || 'move to file trash failed' });
    }
});
/**
 * 文件管理回收站还原
 * POST /api/fs/trash/:id/restore
 */
router.post('/trash/:id/restore', async (req, res) => {
    try {
        const item = await fileTrashStore_1.fileTrashQueries.findTrashItem(req.params.id, req.user.userId);
        if (!item) {
            res.status(404).json({ error: 'trash item not found' });
            return;
        }
        const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
        await assertDirPerm(req, item.original_path, permissionsService_1.Perm.Write);
        const src = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, item.trash_path);
        const dst = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, item.original_path);
        await promises_1.default.mkdir(path_2.default.dirname(dst.absPath), { recursive: true });
        let restoreAbs = dst.absPath;
        if (fs_2.default.existsSync(restoreAbs)) {
            const ext = path_2.default.extname(restoreAbs);
            const base = restoreAbs.slice(0, restoreAbs.length - ext.length);
            restoreAbs = `${base}.restored-${Date.now()}${ext}`;
        }
        await promises_1.default.rename(src.absPath, restoreAbs);
        await fileTrashStore_1.fileTrashQueries.deleteTrashItem(req.params.id, req.user.userId);
        const restoredPath = restoreAbs === dst.absPath
            ? item.original_path
            : `${path_2.default.dirname(item.original_path)}/${path_2.default.basename(restoreAbs)}`.replace(/\\/g, '/').replace(/\/+/g, '/');
        const st = await promises_1.default.stat(restoreAbs);
        if (!st.isDirectory()) {
            void (0, nasStorageClient_1.notifyNasFileIndexed)({
                pool_id: dst.pool.id,
                path: (0, nasStorageClient_1.relPathFromAbsFile)(dst.pool.mountDir, restoreAbs),
                size_bytes: st.size,
                mtime_unix: Math.floor(st.mtimeMs / 1000),
            });
        }
        res.json({
            ok: true,
            file: fileJsonFromStat({
                logicalPath: restoredPath,
                name: path_2.default.basename(restoredPath),
                isDirectory: st.isDirectory(),
                st,
                absPath: restoreAbs,
            }),
        });
    }
    catch (err) {
        const code = httpStatusFromFsError(err);
        res.status(code).json({ error: err?.message || 'restore file trash failed' });
    }
});
/**
 * 文件管理回收站永久删除
 * DELETE /api/fs/trash/:id
 */
router.delete('/trash/:id', async (req, res) => {
    try {
        const item = await fileTrashStore_1.fileTrashQueries.findTrashItem(req.params.id, req.user.userId);
        if (!item) {
            res.status(404).json({ error: 'trash item not found' });
            return;
        }
        const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
        const src = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, item.trash_path);
        await promises_1.default.rm(src.absPath, { force: true, recursive: true });
        await fileTrashStore_1.fileTrashQueries.deleteTrashItem(req.params.id, req.user.userId);
        res.json({ ok: true });
    }
    catch (err) {
        const code = httpStatusFromFsError(err);
        res.status(code).json({ error: err?.message || 'delete file trash item failed' });
    }
});
/**
 * 删除文件/目录
 * DELETE /api/fs?path=<logicalPath>
 */
router.delete('/', async (req, res) => {
    try {
        const logical = String(req.query.path || '').trim();
        if (!logical) {
            res.status(400).json({ error: 'path is required' });
            return;
        }
        const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
        await assertDirPerm(req, logical, permissionsService_1.Perm.Delete);
        const { absPath, pool } = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, logical);
        const st = await promises_1.default.stat(absPath);
        if (st.isDirectory()) {
            await promises_1.default.rm(absPath, { recursive: true, force: true });
        }
        else {
            await promises_1.default.unlink(absPath);
            const rel = (0, nasStorageClient_1.relPathFromAbsFile)(pool.mountDir, absPath);
            void (0, nasStorageClient_1.notifyNasFileIndexed)({
                pool_id: pool.id,
                path: rel,
                size_bytes: 0,
                mtime_unix: 0,
                delete: true,
            });
        }
        res.json({ status: 'ok' });
    }
    catch (err) {
        const code = httpStatusFromFsError(err);
        res.status(code).json({ error: err?.message || 'delete failed' });
    }
});
/**
 * 重命名（同目录）
 * PATCH /api/fs/rename
 * body: { path: <logicalPath>, newName: <string> }
 */
router.patch('/rename', async (req, res) => {
    try {
        const logical = String(req.body?.path || '').trim();
        const newName = String(req.body?.newName || '').trim();
        if (!logical || !newName) {
            res.status(400).json({ error: 'path and newName are required' });
            return;
        }
        const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
        await assertDirPerm(req, logical, permissionsService_1.Perm.Write);
        const { absPath } = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, logical);
        const parentAbs = path_2.default.dirname(absPath);
        const nextAbs = path_2.default.join(parentAbs, newName);
        await promises_1.default.rename(absPath, nextAbs);
        const parentLogical = toLogicalParent(logical) || '';
        const nextLogical = parentLogical ? `${parentLogical}/${newName}` : newName;
        const st = await promises_1.default.stat(nextAbs);
        res.json(await fileJsonFromStatWithThumbnail({ logicalPath: nextLogical, name: newName, isDirectory: st.isDirectory(), st, absPath: nextAbs }));
    }
    catch (err) {
        const code = httpStatusFromFsError(err);
        res.status(code).json({ error: err?.message || 'rename failed' });
    }
});
/**
 * 移动（跨目录/同盘）
 * PATCH /api/fs/move
 * body: { path: <logicalPath>, targetDir: <logicalDirPath> }
 */
router.patch('/move', async (req, res) => {
    try {
        const logical = String(req.body?.path || '').trim();
        const targetDir = String(req.body?.targetDir || '').trim();
        if (!logical || !targetDir) {
            res.status(400).json({ error: 'path and targetDir are required' });
            return;
        }
        const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
        await assertDirPerm(req, logical, permissionsService_1.Perm.Write);
        await assertDirPerm(req, targetDir, permissionsService_1.Perm.Write);
        const src = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, logical);
        const dst = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, targetDir);
        const dstDirSt = await promises_1.default.stat(dst.absPath);
        if (!dstDirSt.isDirectory()) {
            res.status(400).json({ error: 'TARGET_NOT_A_DIRECTORY' });
            return;
        }
        const base = path_2.default.basename(src.absPath);
        const nextAbs = path_2.default.join(dst.absPath, base);
        await promises_1.default.rename(src.absPath, nextAbs);
        const nextLogical = `${targetDir.replace(/\/+$/, '')}/${base}`.replace(/^\/+/, '');
        const st = await promises_1.default.stat(nextAbs);
        res.json(await fileJsonFromStatWithThumbnail({ logicalPath: nextLogical, name: base, isDirectory: st.isDirectory(), st, absPath: nextAbs }));
    }
    catch (err) {
        const code = httpStatusFromFsError(err);
        res.status(code).json({ error: err?.message || 'move failed' });
    }
});
/**
 * 复制文件/目录
 * POST /api/fs/copy
 * body: { path: <logicalPath>, targetDir: <logicalDirPath>, newName?: <string>, overwrite?: boolean }
 */
router.post('/copy', async (req, res) => {
    try {
        const logical = String(req.body?.path || '').trim();
        const targetDir = String(req.body?.targetDir || req.body?.destination || '').trim();
        const overwrite = req.body?.overwrite === true || req.body?.overwrite === 'true' || req.body?.overwrite === 1;
        if (!logical || !targetDir) {
            res.status(400).json({ error: 'path and targetDir are required' });
            return;
        }
        const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
        await assertDirPerm(req, logical, permissionsService_1.Perm.Read);
        await assertDirPerm(req, targetDir, permissionsService_1.Perm.Write);
        const src = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, logical);
        const dst = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, targetDir);
        const srcSt = await promises_1.default.stat(src.absPath);
        const dstDirSt = await promises_1.default.stat(dst.absPath);
        if (!dstDirSt.isDirectory()) {
            res.status(400).json({ error: 'TARGET_NOT_A_DIRECTORY' });
            return;
        }
        const requestedName = String(req.body?.newName || '').trim();
        const base = requestedName ? path_2.default.basename(requestedName) : path_2.default.basename(src.absPath);
        if (!base || base === '.' || base === '..') {
            res.status(400).json({ error: 'invalid newName' });
            return;
        }
        const nextAbs = path_2.default.join(dst.absPath, base);
        if (!overwrite && fs_2.default.existsSync(nextAbs)) {
            res.status(409).json({ error: 'TARGET_EXISTS' });
            return;
        }
        if (srcSt.isDirectory()) {
            await promises_1.default.cp(src.absPath, nextAbs, { recursive: true, force: overwrite, errorOnExist: !overwrite });
        }
        else {
            await promises_1.default.copyFile(src.absPath, nextAbs, overwrite ? 0 : fs_2.default.constants.COPYFILE_EXCL);
        }
        const nextLogical = `${targetDir.replace(/\/+$/, '')}/${base}`.replace(/^\/+/, '');
        const st = await promises_1.default.stat(nextAbs);
        void notifyCopiedEntryIndexed(dst.pool, nextAbs);
        res.status(201).json(await fileJsonFromStatWithThumbnail({
            logicalPath: nextLogical,
            name: base,
            isDirectory: st.isDirectory(),
            st,
            absPath: nextAbs,
        }));
    }
    catch (err) {
        const code = err?.code === 'EEXIST' ? 409 : httpStatusFromFsError(err);
        res.status(code).json({ error: err?.message || 'copy failed' });
    }
});
exports.default = router;
//# sourceMappingURL=fsRoutes.js.map