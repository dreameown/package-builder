"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = __importDefault(require("express"));
const fs_2 = __importDefault(require("fs"));
const promises_1 = __importDefault(require("fs/promises"));
const node_http_1 = __importDefault(require("node:http"));
const node_https_1 = __importDefault(require("node:https"));
const path_2 = __importDefault(require("path"));
const crypto_1 = require("crypto");
const mime_types_2 = __importDefault(require("mime-types"));
const uuid_2 = require("uuid");
const authMiddleware_1 = require("../middleware/authMiddleware");
const effectiveStoragedPools_1 = require("../services/effectiveStoragedPools");
const nasStorageClient_1 = require("../services/nasStorageClient");
const nasConfigClient_1 = require("../services/nasConfigClient");
const photoStore_1 = require("../services/photoStore");
const permissionsService_1 = require("../services/permissionsService");
const storagedConfigService_1 = require("../services/storagedConfigService");
const unixSocketJson_1 = require("../utils/unixSocketJson");
const mmGatewayTransport_1 = require("../services/mmGatewayTransport");
const userFsDefaults_1 = require("../services/userFsDefaults");
const router = express_1.default.Router();
router.use(authMiddleware_1.authMiddleware);
router.use((0, authMiddleware_1.requireCapabilityByMethod)({
    GET: ['media_read', 'file_read'],
    HEAD: ['media_read', 'file_read'],
    POST: ['file_write'],
    PUT: ['file_write'],
    PATCH: ['file_write'],
    DELETE: ['file_delete'],
}));
router.use(async (_req, res, next) => {
    try {
        await (0, photoStore_1.initPhotoStore)();
        next();
    }
    catch (err) {
        res.status(500).json({ error: err?.message || 'init photo store failed' });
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
    '.avi',
    '.m4v',
    '.mkv',
    '.mov',
    '.mp4',
    '.mpeg',
    '.mpg',
    '.webm',
]);
function nowIso() {
    return new Date().toISOString();
}
function normalizeLogicalPath(value) {
    return String(value || '').replace(/\\/g, '/').trim().replace(/^\/+/, '').replace(/\/+$/, '');
}
function isImagePath(filePath) {
    const mt = String(mime_types_2.default.lookup(filePath) || '');
    return mt.startsWith('image/') || IMAGE_EXTENSIONS.has(path_2.default.extname(filePath).toLowerCase());
}
function isVideoPath(filePath) {
    const mt = String(mime_types_2.default.lookup(filePath) || '');
    return mt.startsWith('video/') || VIDEO_EXTENSIONS.has(path_2.default.extname(filePath).toLowerCase());
}
function isMediaPath(filePath) {
    return isImagePath(filePath) || isVideoPath(filePath);
}
function photoRefFromLogicalPath(logicalPath, st) {
    const name = path_2.default.basename(logicalPath);
    const mt = String(mime_types_2.default.lookup(name) || 'application/octet-stream');
    return {
        path: logicalPath,
        name,
        size: st?.size,
        mimeType: mt,
        extension: path_2.default.extname(name).replace(/^\./, '').toLowerCase(),
        updatedAt: st?.mtime.toISOString(),
    };
}
function readPage(req) {
    const limit = Math.max(1, Math.min(500, Number(req.query.limit || 100) || 100));
    const offset = Math.max(0, Number(req.query.offset || 0) || 0);
    return { limit, offset };
}
function httpStatusFromError(err) {
    const code = Number(err?.statusCode || err?.status || 0);
    if (code >= 400 && code < 600)
        return code;
    if (err?.code === 'ENOENT')
        return 404;
    if (err?.code === 'EACCES' || String(err?.message || '').startsWith('PERMISSION_DENIED'))
        return 403;
    return 500;
}
async function assertPathPerm(req, logicalPath, perm) {
    await (0, permissionsService_1.requireDirPermissionOrThrow)(req.user, logicalPath, perm);
}
async function statPhoto(logicalPath) {
    const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
    const { absPath } = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, logicalPath);
    const st = await promises_1.default.stat(absPath);
    return photoRefFromLogicalPath(logicalPath, st);
}
async function listMediaRefsForPaths(req, paths) {
    const out = [];
    for (const raw of paths) {
        const logicalPath = normalizeLogicalPath(raw);
        if (!logicalPath)
            continue;
        try {
            await assertPathPerm(req, logicalPath, permissionsService_1.Perm.Read);
            const ref = await statPhoto(logicalPath);
            if (isMediaPath(ref.name) || ref.mimeType.startsWith('image/') || ref.mimeType.startsWith('video/')) {
                out.push(ref);
            }
        }
        catch {
            // The metadata can outlive a moved/deleted media file; skip stale rows.
        }
    }
    return await annotateFavoriteRefs(req.user.userId, out);
}
async function annotateFavoriteRefs(userId, refs) {
    const favoriteRows = await photoStore_1.photoQueries.listAllFavoritePaths(userId);
    const favoritePaths = new Set(favoriteRows.map((row) => normalizeLogicalPath(row.path)).filter(Boolean));
    return refs.map((ref) => {
        const normalizedParent = normalizeLogicalPath(path_2.default.posix.dirname(ref.path));
        const favorite = favoritePaths.has(ref.path);
        return {
            ...ref,
            id: ref.path,
            parentId: normalizedParent === '.' ? '' : normalizedParent,
            favorite,
            isFavorite: favorite,
        };
    });
}
function isTrashLogicalPath(logicalPath) {
    const p = normalizeLogicalPath(logicalPath).toLowerCase();
    return p === '.trash' || p.includes('/.trash/') || p.startsWith('.trash/');
}
function isIndexOnlyRef(value) {
    const v = String(value || '').trim();
    return !v || v.startsWith('pathsha1:') || v.startsWith('sha1:') || v.startsWith('asset:');
}
function faceMemberLogicalPath(member) {
    const candidates = [
        member?.path,
        member?.Path,
        member?.logicalPath,
        member?.logical_path,
        member?.file_id,
        member?.FileID,
    ];
    for (const candidate of candidates) {
        const normalized = normalizeLogicalPath(candidate);
        if (!normalized || isIndexOnlyRef(normalized))
            continue;
        return normalized;
    }
    return '';
}
function faceMemberLogicalPathCandidates(req, member) {
    const logicalPath = faceMemberLogicalPath(member);
    if (!logicalPath)
        return [];
    const out = [];
    const add = (value) => {
        const normalized = normalizeLogicalPath(value);
        if (!normalized || out.includes(normalized))
            return;
        out.push(normalized);
    };
    const userId = normalizeLogicalPath(req.user?.userId);
    if (userId && !logicalPath.startsWith('users/')) {
        add(`users/${userId}/${logicalPath}`);
    }
    add(logicalPath);
    return out;
}
async function visibleFacePhotoRefs(req, members) {
    const visible = await visibleFaceMembers(req, members);
    return visible.map((item) => item.ref);
}
async function visibleFaceMembers(req, members) {
    const seen = new Set();
    const refs = [];
    for (const member of members) {
        for (const logicalPath of faceMemberLogicalPathCandidates(req, member)) {
            if (seen.has(logicalPath) || isTrashLogicalPath(logicalPath))
                continue;
            try {
                await assertPathPerm(req, logicalPath, permissionsService_1.Perm.Read);
                const ref = await statPhoto(logicalPath);
                if (ref.mimeType.startsWith('image/') || isImagePath(ref.name)) {
                    seen.add(logicalPath);
                    refs.push({ member, ref });
                    break;
                }
            }
            catch {
                // Face observations can outlive move-to-trash/delete operations. Hide stale members.
            }
        }
    }
    return refs;
}
function faceMemberAvatarPath(member) {
    return String(member?.avatar_path || member?.avatarPath || member?.AvatarPath || '').replace(/\\/g, '/').trim();
}
function sanitizeFaceProfile(profile, visible) {
    const avatars = Array.from(new Set(visible.map((item) => faceMemberAvatarPath(item.member)).filter(Boolean)));
    const cover = visible[0]?.ref;
    return {
        ...profile,
        primary_avatar: avatars[0] || '',
        avatars,
        count: visible.length,
        photo_count: visible.length,
        observation_count: visible.length,
        coverPath: cover?.path || '',
        cover_path: cover?.path || '',
        samplePath: cover?.path || '',
        sample_path: cover?.path || '',
        last_path: cover?.path || '',
    };
}
async function listAllFaceProfiles(ownerUserId) {
    const profiles = [];
    let offset = 0;
    const pageSize = 500;
    for (let page = 0; page < 20; page++) {
        const output = await invokeFacePipeline('face.profiles.list', { limit: pageSize, offset, owner_user_id: ownerUserId });
        const batch = Array.isArray(output?.profiles) ? output.profiles : [];
        profiles.push(...batch);
        if (!output?.has_more || batch.length === 0)
            break;
        offset += batch.length;
    }
    return profiles;
}
async function listAllFaceTimeline(faceId, ownerUserId) {
    const members = [];
    let offset = 0;
    const pageSize = 500;
    for (let page = 0; page < 20; page++) {
        const output = await invokeFacePipeline('face.profiles.timeline', { face_id: faceId, limit: pageSize, offset, owner_user_id: ownerUserId });
        const batch = Array.isArray(output?.timeline) ? output.timeline : [];
        members.push(...batch);
        if (!output?.has_more || batch.length === 0)
            break;
        offset += batch.length;
    }
    return members;
}
function paginate(items, limit, offset) {
    const total = items.length;
    const start = Math.max(0, Math.min(offset, total));
    const end = Math.max(start, Math.min(start + limit, total));
    return { page: items.slice(start, end), total, hasMore: end < total };
}
async function walkImageFiles(rootAbs, rootLogical, maxFiles) {
    const out = [];
    const stack = [{ abs: rootAbs, logical: rootLogical }];
    while (stack.length > 0 && out.length < maxFiles) {
        const cur = stack.pop();
        const entries = await promises_1.default.readdir(cur.abs, { withFileTypes: true });
        for (const entry of entries) {
            if (out.length >= maxFiles)
                break;
            if (entry.name.startsWith('.'))
                continue;
            const abs = path_2.default.join(cur.abs, entry.name);
            const logical = cur.logical ? `${cur.logical}/${entry.name}` : entry.name;
            if (entry.isDirectory()) {
                stack.push({ abs, logical });
            }
            else if (entry.isFile() && isImagePath(entry.name)) {
                const st = await promises_1.default.stat(abs);
                out.push({ logicalPath: logical.replace(/\\/g, '/'), absPath: abs, st });
            }
        }
    }
    return out;
}
async function walkMediaFiles(rootAbs, rootLogical, maxFiles) {
    const out = [];
    const stack = [{ abs: rootAbs, logical: rootLogical }];
    while (stack.length > 0 && out.length < maxFiles) {
        const cur = stack.pop();
        const entries = await promises_1.default.readdir(cur.abs, { withFileTypes: true });
        for (const entry of entries) {
            if (out.length >= maxFiles)
                break;
            if (entry.name.startsWith('.'))
                continue;
            const abs = path_2.default.join(cur.abs, entry.name);
            const logical = cur.logical ? `${cur.logical}/${entry.name}` : entry.name;
            if (entry.isDirectory()) {
                stack.push({ abs, logical });
            }
            else if (entry.isFile() && isMediaPath(entry.name)) {
                const st = await promises_1.default.stat(abs);
                out.push({ logicalPath: logical.replace(/\\/g, '/'), absPath: abs, st });
            }
        }
    }
    return out;
}
async function sha256File(absPath) {
    return await new Promise((resolve, reject) => {
        const h = (0, crypto_1.createHash)('sha256');
        const s = fs_2.default.createReadStream(absPath);
        s.on('data', (chunk) => h.update(chunk));
        s.on('error', reject);
        s.on('end', () => resolve(h.digest('hex')));
    });
}
async function invokeFacePipeline(action, input) {
    const base = String(await (0, nasConfigClient_1.getNasModuleConfigValue)('nas_mm_face_pipe', 'listen_addr') || '').trim();
    const configuredSocket = String(await (0, nasConfigClient_1.getNasModuleConfigValue)('nas_mm_face_pipe', 'listen_unix_socket') || '').trim();
    const socket = configuredSocket || (base ? '' : path_2.default.join(process.env.NAS_RUN_DIR || '/run/nas', 'mm', 'face-pipeline.sock'));
    const body = { action, input };
    if (socket) {
        const out = await (0, unixSocketJson_1.unixSocketJson)({
            socketPath: socket,
            method: 'POST',
            path: '/invoke',
            body,
            timeoutMs: 60000,
        });
        if (out.status >= 200 && out.status < 300 && out.data?.ok !== false)
            return out.data?.output ?? out.data;
        throw new Error(out.data?.error || `face pipeline failed: ${out.status} ${out.rawText.slice(0, 200)}`);
    }
    const url = base.startsWith('http') ? new URL('/invoke', base).toString() : `http://${base.replace(/\/+$/, '')}/invoke`;
    const client = url.startsWith('https:') ? node_https_1.default : node_http_1.default;
    return await new Promise((resolve, reject) => {
        const payload = JSON.stringify(body);
        const req = client.request(url, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(payload),
            },
            timeout: 60000,
        }, (res) => {
            let raw = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => raw += chunk);
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(raw);
                    if ((res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300 && parsed?.ok !== false) {
                        resolve(parsed?.output ?? parsed);
                    }
                    else {
                        reject(new Error(parsed?.error || `face pipeline failed: ${res.statusCode} ${raw.slice(0, 200)}`));
                    }
                }
                catch (err) {
                    reject(err);
                }
            });
        });
        req.on('error', reject);
        req.write(payload);
        req.end();
    });
}
async function mergeFaceProfiles(req, res, defaultTargetFaceId = '') {
    try {
        const sourceFaceId = String(req.body?.source_face_id || req.body?.sourceFaceId || req.body?.from_face_id || req.body?.fromFaceId || '').trim();
        const targetFaceId = String(req.body?.target_face_id || req.body?.targetFaceId || req.body?.to_face_id || req.body?.toFaceId || defaultTargetFaceId || '').trim();
        if (!sourceFaceId || !targetFaceId) {
            res.status(400).json({ error: 'source_face_id and target_face_id are required' });
            return;
        }
        const output = await invokeFacePipeline('face.profiles.merge', {
            source_face_id: sourceFaceId,
            target_face_id: targetFaceId,
            owner_user_id: req.user.userId,
        });
        res.json(output);
    }
    catch (err) {
        res.status(502).json({ error: err?.message || 'merge face profiles failed' });
    }
}
async function invokeAnimalPipeline(action, input) {
    const base = String(await (0, nasConfigClient_1.getNasModuleConfigValue)('nas_mm_animal_pipe', 'listen_addr') || '').trim();
    const configuredSocket = String(await (0, nasConfigClient_1.getNasModuleConfigValue)('nas_mm_animal_pipe', 'listen_unix_socket') || '').trim();
    const socket = configuredSocket || (base ? '' : path_2.default.join(process.env.NAS_RUN_DIR || '/run/nas', 'mm', 'animal-pipeline.sock'));
    const body = { action, input };
    if (socket) {
        const out = await (0, unixSocketJson_1.unixSocketJson)({
            socketPath: socket,
            method: 'POST',
            path: '/invoke',
            body,
            timeoutMs: 60000,
        });
        if (out.status >= 200 && out.status < 300 && out.data?.ok !== false)
            return out.data?.output ?? out.data;
        throw new Error(out.data?.error || `animal pipeline failed: ${out.status} ${out.rawText.slice(0, 200)}`);
    }
    const url = base.startsWith('http') ? new URL('/invoke', base).toString() : `http://${base.replace(/\/+$/, '')}/invoke`;
    const client = url.startsWith('https:') ? node_https_1.default : node_http_1.default;
    return await new Promise((resolve, reject) => {
        const payload = JSON.stringify(body);
        const req = client.request(url, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(payload),
            },
            timeout: 60000,
        }, (res) => {
            let raw = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => raw += chunk);
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(raw);
                    if ((res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300 && parsed?.ok !== false) {
                        resolve(parsed?.output ?? parsed);
                    }
                    else {
                        reject(new Error(parsed?.error || `animal pipeline failed: ${res.statusCode} ${raw.slice(0, 200)}`));
                    }
                }
                catch (err) {
                    reject(err);
                }
            });
        });
        req.on('error', reject);
        req.write(payload);
        req.end();
    });
}
async function postJsonHttp(url, body, timeoutMs) {
    const client = url.startsWith('https:') ? node_https_1.default : node_http_1.default;
    return await new Promise((resolve, reject) => {
        const payload = JSON.stringify(body);
        const req = client.request(url, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(payload),
            },
            timeout: timeoutMs,
        }, (res) => {
            let raw = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => raw += chunk);
            res.on('end', () => {
                let parsed = null;
                if (raw) {
                    try {
                        parsed = JSON.parse(raw);
                    }
                    catch {
                        parsed = { raw };
                    }
                }
                if ((res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300) {
                    resolve(parsed);
                }
                else {
                    reject(new Error(parsed?.error || `http ${res.statusCode}: ${raw.slice(0, 200)}`));
                }
            });
        });
        req.on('timeout', () => req.destroy(new Error(`http request timeout after ${timeoutMs}ms`)));
        req.on('error', reject);
        req.write(payload);
        req.end();
    });
}
function eventPathFromPoolRel(poolId, relPath) {
    const rel = normalizeLogicalPath(relPath);
    const pool = String(poolId || '').trim();
    return pool ? `${pool}/${rel}`.replace(/\/+/g, '/') : rel;
}
function pathSha1Id(pathValue) {
    return `pathsha1:${(0, crypto_1.createHash)('sha1').update(pathValue).digest('hex')}`;
}
function buildIndexEvent(params) {
    const ext = path_2.default.extname(params.logicalPath).toLowerCase();
    return {
        path: params.logicalPath,
        file_id: params.logicalPath,
        owner_user_id: params.userId,
        ext,
        mime: params.mimeType || String(mime_types_2.default.lookup(params.logicalPath) || 'application/octet-stream'),
        size_bytes: Math.max(0, Math.floor(params.sizeBytes || 0)),
        op: params.op,
        source: 'api',
        ts: Math.floor(Date.now() / 1000),
    };
}
function buildDeleteIndexEvents(params) {
    const seen = new Set();
    const out = [];
    for (const raw of params.paths) {
        const normalized = String(raw || '').replace(/\\/g, '/').trim();
        if (!normalized || seen.has(normalized))
            continue;
        seen.add(normalized);
        out.push(buildIndexEvent({
            logicalPath: normalized,
            op: 'delete',
            userId: params.userId,
        }));
        const hashedID = pathSha1Id(normalized);
        out.push({
            ...buildIndexEvent({
                logicalPath: normalized,
                op: 'delete',
                userId: params.userId,
            }),
            file_id: hashedID,
        });
    }
    return out;
}
async function notifyMmGatewayEvents(events) {
    if (events.length === 0)
        return;
    const { socket, base } = (0, mmGatewayTransport_1.getMmGatewayForSearch)();
    try {
        if (socket) {
            const out = await (0, unixSocketJson_1.unixSocketJson)({
                socketPath: socket,
                method: 'POST',
                path: '/events',
                body: events.length === 1 ? events[0] : events,
                timeoutMs: 10000,
            });
            if (out.status < 200 || out.status >= 300) {
                throw new Error(out.data?.error || `gateway events failed: ${out.status} ${out.rawText.slice(0, 200)}`);
            }
            return;
        }
        if (base) {
            await postJsonHttp(new URL('/events', base.replace(/\/+$/, '')).toString(), events.length === 1 ? events[0] : events, 10000);
            return;
        }
        console.warn('[photos.trash] nas-mm-gateway not configured; skip index events', events);
    }
    catch (err) {
        console.warn('[photos.trash] nas-mm-gateway events failed:', err?.message || err, events);
    }
}
async function notifyIndexVisibilityForRefs(paths, ownerUserId, visible) {
    const ids = new Set();
    for (const raw of paths) {
        const normalized = String(raw || '').replace(/\\/g, '/').trim();
        if (!normalized)
            continue;
        ids.add(normalized);
        ids.add(pathSha1Id(normalized));
    }
    if (ids.size === 0)
        return;
    const { socket, base } = (0, mmGatewayTransport_1.getMmGatewayForSearch)();
    const owner_user_id = visible ? ownerUserId : `__trash__:${ownerUserId}`;
    try {
        for (const file_id of ids) {
            const body = { file_id, owner_user_id, is_public: false };
            if (socket) {
                const out = await (0, unixSocketJson_1.unixSocketJson)({
                    socketPath: socket,
                    method: 'POST',
                    path: '/v1/index/policy/visibility',
                    body,
                    timeoutMs: 10000,
                });
                if (out.status < 200 || out.status >= 300) {
                    throw new Error(out.data?.error || `gateway visibility failed: ${out.status} ${out.rawText.slice(0, 200)}`);
                }
                continue;
            }
            if (base) {
                await postJsonHttp(new URL('/v1/index/policy/visibility', base.replace(/\/+$/, '')).toString(), body, 10000);
            }
        }
        if (!socket && !base) {
            console.warn('[photos.trash] nas-mm-gateway not configured; skip index visibility update', Array.from(ids));
        }
    }
    catch (err) {
        console.warn('[photos.trash] index visibility update failed:', err?.message || err, Array.from(ids));
    }
}
function photoFileRefs(logicalPath, fileRefs = []) {
    return Array.from(new Set([logicalPath, ...fileRefs].map((value) => String(value || '').replace(/\\/g, '/').trim()).filter(Boolean)));
}
async function setFaceObservationsVisible(logicalPath, ownerUserId, visible, fileRefs = []) {
    try {
        await invokeFacePipeline('face.observations.visibility', {
            file_id: logicalPath,
            path: logicalPath,
            file_refs: photoFileRefs(logicalPath, fileRefs),
            owner_user_id: ownerUserId,
            visible,
        });
    }
    catch (err) {
        console.warn('[photos.trash] face observation visibility update failed:', err?.message || err);
    }
}
async function deleteFaceObservationsForFile(logicalPath, ownerUserId, fileRefs = []) {
    try {
        await invokeFacePipeline('face.observations.delete', {
            file_id: logicalPath,
            path: logicalPath,
            file_refs: photoFileRefs(logicalPath, fileRefs),
            owner_user_id: ownerUserId,
        });
    }
    catch (err) {
        console.warn('[photos.trash] face observation delete failed:', err?.message || err);
    }
}
async function deleteAnimalObservationsForFile(logicalPath, fileRefs = []) {
    try {
        const refs = Array.from(new Set([logicalPath, ...fileRefs].map((value) => String(value || '').replace(/\\/g, '/').trim()).filter(Boolean)));
        await invokeAnimalPipeline('animal.observations.delete', {
            file_id: logicalPath,
            path: logicalPath,
            file_refs: refs,
        });
    }
    catch (err) {
        console.warn('[photos.trash] animal observation delete failed:', err?.message || err);
    }
}
router.get('/capabilities', (_req, res) => {
    res.json({
        ok: true,
        capabilities: {
            favorites: true,
            userAlbums: true,
            duplicateDetection: true,
            trash: true,
            faceSamplingAggregation: true,
            filters: ['event', 'fileType', 'albumId', 'favorite', 'path'],
            indexBackedSearch: '/api/fs/search',
        },
    });
});
router.get('/media', async (req, res) => {
    try {
        const { limit, offset } = readPage(req);
        const logicalRoot = normalizeLogicalPath(req.query.path || req.query.root || '') ||
            await (0, userFsDefaults_1.getDefaultUserAlbumLogicalPath)(req.user.userId);
        await assertPathPerm(req, logicalRoot, permissionsService_1.Perm.Read);
        const maxFiles = Math.max(1, Math.min(100000, Number(req.query.maxFiles || 50000) || 50000));
        const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
        const { absPath } = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, logicalRoot);
        const mediaFiles = await walkMediaFiles(absPath, logicalRoot, maxFiles);
        const mediaRefs = mediaFiles
            .map((file) => photoRefFromLogicalPath(file.logicalPath, file.st))
            .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
        const { page, total, hasMore } = paginate(mediaRefs, limit, offset);
        const files = await annotateFavoriteRefs(req.user.userId, page);
        res.json({ files, total, limit, offset, hasMore, root: logicalRoot });
    }
    catch (err) {
        res.status(httpStatusFromError(err)).json({ error: err?.message || 'list photo media failed' });
    }
});
router.get('/favorites', async (req, res) => {
    try {
        const { limit, offset } = readPage(req);
        const rows = await photoStore_1.photoQueries.listFavoritePaths(req.user.userId, limit, offset);
        const files = await listMediaRefsForPaths(req, rows.map((row) => row.path));
        const total = await photoStore_1.photoQueries.countFavorites(req.user.userId);
        res.json({ files, total, limit, offset });
    }
    catch (err) {
        res.status(httpStatusFromError(err)).json({ error: err?.message || 'list favorites failed' });
    }
});
router.put('/favorites', async (req, res) => {
    try {
        const logicalPath = normalizeLogicalPath(req.body?.path);
        if (!logicalPath) {
            res.status(400).json({ error: 'path is required' });
            return;
        }
        await assertPathPerm(req, logicalPath, permissionsService_1.Perm.Read);
        await photoStore_1.photoQueries.favorite(req.user.userId, logicalPath, nowIso());
        res.json({ ok: true, path: logicalPath, favorite: true });
    }
    catch (err) {
        res.status(httpStatusFromError(err)).json({ error: err?.message || 'favorite failed' });
    }
});
router.delete('/favorites', async (req, res) => {
    try {
        const logicalPath = normalizeLogicalPath(req.query.path || req.body?.path);
        if (!logicalPath) {
            res.status(400).json({ error: 'path is required' });
            return;
        }
        await photoStore_1.photoQueries.unfavorite(req.user.userId, logicalPath);
        res.json({ ok: true, path: logicalPath, favorite: false });
    }
    catch (err) {
        res.status(httpStatusFromError(err)).json({ error: err?.message || 'unfavorite failed' });
    }
});
router.get('/albums', async (req, res) => {
    try {
        const albums = await photoStore_1.photoQueries.listAlbums(req.user.userId);
        res.json({ albums });
    }
    catch (err) {
        res.status(500).json({ error: err?.message || 'list albums failed' });
    }
});
router.post('/albums', async (req, res) => {
    try {
        const name = String(req.body?.name || '').trim();
        if (!name) {
            res.status(400).json({ error: 'name is required' });
            return;
        }
        const id = (0, uuid_2.v4)();
        const createdAt = nowIso();
        const description = String(req.body?.description || '').trim() || null;
        const eventLabel = String(req.body?.event || req.body?.eventLabel || '').trim() || null;
        await photoStore_1.photoQueries.createAlbum({ id, userId: req.user.userId, name, description, eventLabel, createdAt });
        res.status(201).json({ album: { id, name, description, eventLabel, createdAt, updatedAt: createdAt } });
    }
    catch (err) {
        res.status(500).json({ error: err?.message || 'create album failed' });
    }
});
router.patch('/albums/:id', async (req, res) => {
    try {
        const album = await photoStore_1.photoQueries.findAlbum(req.params.id, req.user.userId);
        if (!album) {
            res.status(404).json({ error: 'album not found' });
            return;
        }
        const name = String(req.body?.name ?? album.name).trim();
        if (!name) {
            res.status(400).json({ error: 'name is required' });
            return;
        }
        await photoStore_1.photoQueries.updateAlbum(req.params.id, req.user.userId, name, req.body?.description === undefined ? album.description : String(req.body.description || '').trim() || null, req.body?.event === undefined && req.body?.eventLabel === undefined ? album.event_label : String(req.body?.event || req.body?.eventLabel || '').trim() || null, nowIso());
        res.json({ ok: true });
    }
    catch (err) {
        res.status(500).json({ error: err?.message || 'update album failed' });
    }
});
router.delete('/albums/:id', async (req, res) => {
    try {
        await photoStore_1.photoQueries.deleteAlbum(req.params.id, req.user.userId);
        res.json({ ok: true });
    }
    catch (err) {
        res.status(500).json({ error: err?.message || 'delete album failed' });
    }
});
router.get('/albums/:id/items', async (req, res) => {
    try {
        const { limit, offset } = readPage(req);
        const album = await photoStore_1.photoQueries.findAlbum(req.params.id, req.user.userId);
        if (!album) {
            res.status(404).json({ error: 'album not found' });
            return;
        }
        const rows = await photoStore_1.photoQueries.listAlbumItemPaths(req.params.id, req.user.userId, limit, offset);
        const files = await listMediaRefsForPaths(req, rows.map((row) => row.path));
        const total = await photoStore_1.photoQueries.countAlbumItems(req.params.id, req.user.userId);
        res.json({ album, files, total, limit, offset });
    }
    catch (err) {
        res.status(httpStatusFromError(err)).json({ error: err?.message || 'list album items failed' });
    }
});
router.post('/albums/:id/items', async (req, res) => {
    try {
        const album = await photoStore_1.photoQueries.findAlbum(req.params.id, req.user.userId);
        if (!album) {
            res.status(404).json({ error: 'album not found' });
            return;
        }
        const paths = Array.isArray(req.body?.paths) ? req.body.paths : [req.body?.path];
        const now = nowIso();
        let added = 0;
        for (const raw of paths) {
            const logicalPath = normalizeLogicalPath(raw);
            if (!logicalPath)
                continue;
            await assertPathPerm(req, logicalPath, permissionsService_1.Perm.Read);
            await photoStore_1.photoQueries.addAlbumItem(req.params.id, req.user.userId, logicalPath, now);
            added++;
        }
        await photoStore_1.photoQueries.touchAlbum(req.params.id, req.user.userId, now);
        res.json({ ok: true, added });
    }
    catch (err) {
        res.status(httpStatusFromError(err)).json({ error: err?.message || 'add album items failed' });
    }
});
router.delete('/albums/:id/items', async (req, res) => {
    try {
        const paths = Array.isArray(req.body?.paths) ? req.body.paths : [req.query.path || req.body?.path];
        let removed = 0;
        for (const raw of paths) {
            const logicalPath = normalizeLogicalPath(raw);
            if (!logicalPath)
                continue;
            await photoStore_1.photoQueries.removeAlbumItem(req.params.id, req.user.userId, logicalPath);
            removed++;
        }
        await photoStore_1.photoQueries.touchAlbum(req.params.id, req.user.userId, nowIso());
        res.json({ ok: true, removed });
    }
    catch (err) {
        res.status(500).json({ error: err?.message || 'remove album items failed' });
    }
});
router.put('/events', async (req, res) => {
    try {
        const logicalPath = normalizeLogicalPath(req.body?.path);
        const eventLabel = String(req.body?.event || req.body?.eventLabel || '').trim();
        if (!logicalPath || !eventLabel) {
            res.status(400).json({ error: 'path and event are required' });
            return;
        }
        await assertPathPerm(req, logicalPath, permissionsService_1.Perm.Read);
        await photoStore_1.photoQueries.tagEvent(req.user.userId, logicalPath, eventLabel, nowIso());
        res.json({ ok: true, path: logicalPath, event: eventLabel });
    }
    catch (err) {
        res.status(httpStatusFromError(err)).json({ error: err?.message || 'tag event failed' });
    }
});
router.delete('/events', async (req, res) => {
    try {
        const logicalPath = normalizeLogicalPath(req.query.path || req.body?.path);
        const eventLabel = String(req.query.event || req.body?.event || req.body?.eventLabel || '').trim();
        await photoStore_1.photoQueries.untagEvent(req.user.userId, logicalPath, eventLabel);
        res.json({ ok: true });
    }
    catch (err) {
        res.status(500).json({ error: err?.message || 'untag event failed' });
    }
});
router.get('/search', async (req, res) => {
    try {
        const { limit, offset } = readPage(req);
        const eventLabel = String(req.query.event || req.query.eventLabel || '').trim();
        const fileType = String(req.query.fileType || '').trim().replace(/^\./, '').toLowerCase();
        const albumId = String(req.query.albumId || '').trim();
        const favorite = String(req.query.favorite || '').trim() === '1' || String(req.query.favorite || '').toLowerCase() === 'true';
        let rows = [];
        if (albumId) {
            rows = await photoStore_1.photoQueries.listAlbumItemPaths(albumId, req.user.userId, 5000, 0);
        }
        else if (favorite) {
            rows = await photoStore_1.photoQueries.listFavoritePaths(req.user.userId, 5000, 0);
        }
        else if (eventLabel) {
            rows = await photoStore_1.photoQueries.listEventPaths(req.user.userId, eventLabel);
        }
        else {
            rows = await photoStore_1.photoQueries.listSearchSeedPaths(req.user.userId);
        }
        const all = await listMediaRefsForPaths(req, rows.map((row) => row.path));
        const filtered = fileType
            ? all.filter((item) => item.extension === fileType || item.mimeType.toLowerCase().includes(fileType))
            : all;
        res.json({
            files: filtered.slice(offset, offset + limit),
            total: filtered.length,
            limit,
            offset,
            filters: { event: eventLabel || undefined, fileType: fileType || undefined, albumId: albumId || undefined, favorite },
            indexBackedSearch: '/api/fs/search',
        });
    }
    catch (err) {
        res.status(httpStatusFromError(err)).json({ error: err?.message || 'photo search failed' });
    }
});
router.get('/duplicates', async (req, res) => {
    try {
        const logicalRoot = normalizeLogicalPath(req.query.path || req.query.root || '') ||
            await (0, userFsDefaults_1.getDefaultUserAlbumLogicalPath)(req.user.userId);
        await assertPathPerm(req, logicalRoot, permissionsService_1.Perm.Read);
        const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
        const { absPath } = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, logicalRoot);
        const maxFiles = Math.max(1, Math.min(20000, Number(req.query.maxFiles || 5000) || 5000));
        const mode = String(req.query.mode || 'exact').toLowerCase() === 'size' ? 'size' : 'exact';
        const files = await walkImageFiles(absPath, logicalRoot, maxFiles);
        const bySize = new Map();
        for (const file of files) {
            if (file.st.size <= 0)
                continue;
            const bucket = bySize.get(file.st.size) || [];
            bucket.push(file);
            bySize.set(file.st.size, bucket);
        }
        const groups = [];
        for (const [size, bucket] of bySize) {
            if (bucket.length < 2)
                continue;
            if (mode === 'size') {
                groups.push({ key: `size:${size}`, size, count: bucket.length, files: bucket.map((f) => photoRefFromLogicalPath(f.logicalPath, f.st)) });
                continue;
            }
            const byHash = new Map();
            for (const file of bucket) {
                const hash = await sha256File(file.absPath);
                const hashBucket = byHash.get(hash) || [];
                hashBucket.push(file);
                byHash.set(hash, hashBucket);
            }
            for (const [hash, hashBucket] of byHash) {
                if (hashBucket.length >= 2) {
                    groups.push({ key: hash, size, count: hashBucket.length, files: hashBucket.map((f) => photoRefFromLogicalPath(f.logicalPath, f.st)) });
                }
            }
        }
        groups.sort((a, b) => b.size * b.count - a.size * a.count);
        res.json({ groups, totalGroups: groups.length, scanned: files.length, mode });
    }
    catch (err) {
        res.status(httpStatusFromError(err)).json({ error: err?.message || 'duplicate detection failed' });
    }
});
router.get('/trash', async (req, res) => {
    try {
        const { limit, offset } = readPage(req);
        const rows = await photoStore_1.photoQueries.listTrash(req.user.userId, limit, offset);
        const total = await photoStore_1.photoQueries.countTrash(req.user.userId);
        res.json({ items: rows, total, limit, offset });
    }
    catch (err) {
        res.status(500).json({ error: err?.message || 'list trash failed' });
    }
});
router.post('/trash', async (req, res) => {
    try {
        const logicalPath = normalizeLogicalPath(req.body?.path);
        if (!logicalPath) {
            res.status(400).json({ error: 'path is required' });
            return;
        }
        await assertPathPerm(req, logicalPath, permissionsService_1.Perm.Delete);
        const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
        const src = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, logicalPath);
        const trashDirLogical = normalizeLogicalPath(req.body?.trashDir) || `users/${req.user.userId}/.trash/photos`;
        await assertPathPerm(req, trashDirLogical, permissionsService_1.Perm.Write).catch(() => undefined);
        const dstRoot = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, trashDirLogical);
        await promises_1.default.mkdir(dstRoot.absPath, { recursive: true });
        const deletedAt = nowIso();
        const trashName = `${Date.now()}-${path_2.default.basename(src.absPath)}`;
        const trashAbs = path_2.default.join(dstRoot.absPath, trashName);
        const trashPath = `${trashDirLogical}/${trashName}`.replace(/\/+/g, '/');
        await promises_1.default.rename(src.absPath, trashAbs);
        const id = (0, uuid_2.v4)();
        await photoStore_1.photoQueries.createTrashItem({
            id,
            userId: req.user.userId,
            originalPath: logicalPath,
            trashPath,
            deletedAt,
            expiresAt: req.body?.expiresAt || null,
            metadataJson: JSON.stringify({ name: path_2.default.basename(logicalPath) }),
        });
        const srcRelPath = (0, nasStorageClient_1.relPathFromAbsFile)(src.pool.mountDir, src.absPath);
        const indexRefs = [
            logicalPath,
            srcRelPath,
            eventPathFromPoolRel(src.pool.id, srcRelPath),
            src.absPath,
        ];
        await setFaceObservationsVisible(logicalPath, req.user.userId, false, indexRefs);
        void notifyIndexVisibilityForRefs(indexRefs, req.user.userId, false);
        res.json({ ok: true, item: { id, originalPath: logicalPath, trashPath, deletedAt } });
    }
    catch (err) {
        res.status(httpStatusFromError(err)).json({ error: err?.message || 'move to trash failed' });
    }
});
router.post('/trash/:id/restore', async (req, res) => {
    try {
        const item = await photoStore_1.photoQueries.findTrashItem(req.params.id, req.user.userId);
        if (!item) {
            res.status(404).json({ error: 'trash item not found' });
            return;
        }
        await assertPathPerm(req, item.original_path, permissionsService_1.Perm.Write);
        const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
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
        await photoStore_1.photoQueries.deleteTrashItem(req.params.id, req.user.userId);
        const restoredPath = restoreAbs === dst.absPath
            ? item.original_path
            : normalizeLogicalPath(`${path_2.default.dirname(item.original_path)}/${path_2.default.basename(restoreAbs)}`);
        const st = await promises_1.default.stat(restoreAbs);
        void (0, nasStorageClient_1.notifyNasFileIndexed)({
            pool_id: dst.pool.id,
            path: (0, nasStorageClient_1.relPathFromAbsFile)(dst.pool.mountDir, restoreAbs),
            size_bytes: st.size,
            mtime_unix: Math.floor(st.mtimeMs / 1000),
        });
        const restoredRelPath = (0, nasStorageClient_1.relPathFromAbsFile)(dst.pool.mountDir, restoreAbs);
        if (restoreAbs === dst.absPath) {
            const restoredRefs = [
                item.original_path,
                restoredRelPath,
                eventPathFromPoolRel(dst.pool.id, restoredRelPath),
                restoreAbs,
            ];
            await setFaceObservationsVisible(item.original_path, req.user.userId, true, restoredRefs);
            void notifyIndexVisibilityForRefs(restoredRefs, req.user.userId, true);
        }
        else {
            await deleteFaceObservationsForFile(item.original_path, req.user.userId, [
                item.trash_path,
                restoredRelPath,
                eventPathFromPoolRel(dst.pool.id, restoredRelPath),
                restoreAbs,
            ]);
            void notifyMmGatewayEvents([buildIndexEvent({
                    logicalPath: eventPathFromPoolRel(dst.pool.id, restoredRelPath),
                    op: 'upsert',
                    userId: req.user.userId,
                    sizeBytes: st.size,
                })]);
        }
        res.json({ ok: true, file: photoRefFromLogicalPath(restoredPath, st) });
    }
    catch (err) {
        res.status(httpStatusFromError(err)).json({ error: err?.message || 'restore failed' });
    }
});
router.delete('/trash/:id', async (req, res) => {
    try {
        const item = await photoStore_1.photoQueries.findTrashItem(req.params.id, req.user.userId);
        if (!item) {
            res.status(404).json({ error: 'trash item not found' });
            return;
        }
        const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
        const src = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, item.trash_path);
        await promises_1.default.rm(src.absPath, { force: true, recursive: true });
        const trashRelPath = (0, nasStorageClient_1.relPathFromAbsFile)(src.pool.mountDir, src.absPath);
        const original = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, item.original_path);
        void (0, nasStorageClient_1.notifyNasFileIndexed)({
            pool_id: original.pool.id,
            path: (0, nasStorageClient_1.relPathFromAbsFile)(original.pool.mountDir, original.absPath),
            size_bytes: 0,
            mtime_unix: 0,
            delete: true,
        });
        void notifyMmGatewayEvents(buildDeleteIndexEvents({
            paths: [
                item.original_path,
                item.trash_path,
                trashRelPath,
                eventPathFromPoolRel(src.pool.id, trashRelPath),
                src.absPath,
            ],
            userId: req.user.userId,
        }));
        void deleteFaceObservationsForFile(item.original_path, req.user.userId, [
            item.trash_path,
            trashRelPath,
            eventPathFromPoolRel(src.pool.id, trashRelPath),
            src.absPath,
        ]);
        void deleteAnimalObservationsForFile(item.original_path, [
            item.trash_path,
            trashRelPath,
            eventPathFromPoolRel(src.pool.id, trashRelPath),
            src.absPath,
        ]);
        await photoStore_1.photoQueries.deleteTrashItem(req.params.id, req.user.userId);
        res.json({ ok: true });
    }
    catch (err) {
        res.status(httpStatusFromError(err)).json({ error: err?.message || 'delete trash item failed' });
    }
});
router.get('/faces/profiles', async (req, res) => {
    try {
        const { limit, offset } = readPage(req);
        const profiles = await listAllFaceProfiles(req.user.userId);
        const filtered = [];
        for (const profile of profiles) {
            const faceId = String(profile?.face_id || profile?.faceId || profile?.id || '').trim();
            if (!faceId)
                continue;
            const members = await listAllFaceTimeline(faceId, req.user.userId);
            const visible = await visibleFaceMembers(req, members);
            if (visible.length === 0)
                continue;
            filtered.push(sanitizeFaceProfile(profile, visible));
        }
        const page = paginate(filtered, limit, offset);
        res.json({
            profiles: page.page,
            count: page.page.length,
            total: page.total,
            limit,
            offset,
            has_more: page.hasMore,
        });
    }
    catch (err) {
        res.status(502).json({ error: err?.message || 'face profiles failed' });
    }
});
router.post('/faces/profiles/merge', async (req, res) => {
    try {
        const targetFaceId = String(req.body?.targetFaceId || req.body?.target_face_id || '').trim();
        const rawSourceFaceIds = Array.isArray(req.body?.sourceFaceIds) ? req.body.sourceFaceIds : Array.isArray(req.body?.source_face_ids) ? req.body.source_face_ids : [];
        const sourceFaceIds = [...new Set(rawSourceFaceIds
                .map((id) => String(id || '').trim())
                .filter(Boolean))];
        if (!targetFaceId || sourceFaceIds.length === 0) {
            res.status(400).json({ error: 'targetFaceId and sourceFaceIds are required' });
            return;
        }
        if (sourceFaceIds.includes(targetFaceId)) {
            res.status(400).json({ error: 'sourceFaceIds must not include targetFaceId' });
            return;
        }
        const results = [];
        for (const sourceFaceId of sourceFaceIds) {
            const output = await invokeFacePipeline('face.profiles.merge', {
                source_face_id: sourceFaceId,
                target_face_id: targetFaceId,
                owner_user_id: req.user.userId,
            });
            results.push(output);
        }
        res.json({
            target_face_id: targetFaceId,
            source_face_ids: sourceFaceIds,
            merged: results.some((item) => item?.merged !== false),
            results,
        });
    }
    catch (err) {
        res.status(502).json({ error: err?.message || 'merge face profiles failed' });
    }
});
router.get('/faces/profiles/:faceId', async (req, res) => {
    try {
        const output = await invokeFacePipeline('face.profiles.get', { face_id: req.params.faceId, owner_user_id: req.user.userId });
        const profile = output?.profile || output;
        const members = await listAllFaceTimeline(req.params.faceId, req.user.userId);
        const visible = await visibleFaceMembers(req, members);
        if (visible.length === 0) {
            res.status(404).json({ error: 'face profile not found' });
            return;
        }
        res.json({ ...output, profile: sanitizeFaceProfile(profile, visible) });
    }
    catch (err) {
        res.status(502).json({ error: err?.message || 'face profile failed' });
    }
});
router.get('/faces/profiles/:faceId/timeline', async (req, res) => {
    try {
        const { limit, offset } = readPage(req);
        const members = await listAllFaceTimeline(req.params.faceId, req.user.userId);
        const photos = await visibleFacePhotoRefs(req, members);
        const page = paginate(photos, limit, offset);
        res.json({
            face_id: req.params.faceId,
            files: page.page,
            photos: page.page,
            count: page.page.length,
            total: page.total,
            limit,
            offset,
            has_more: page.hasMore,
        });
    }
    catch (err) {
        res.status(502).json({ error: err?.message || 'face timeline failed' });
    }
});
router.patch('/faces/profiles/:faceId', async (req, res) => {
    try {
        const displayName = String(req.body?.displayName || req.body?.display_name || '').trim();
        if (!displayName) {
            res.status(400).json({ error: 'displayName is required' });
            return;
        }
        const output = await invokeFacePipeline('face.profiles.rename', { face_id: req.params.faceId, display_name: displayName });
        res.json(output);
    }
    catch (err) {
        res.status(502).json({ error: err?.message || 'rename face profile failed' });
    }
});
router.post('/faces/merge', async (req, res) => {
    await mergeFaceProfiles(req, res);
});
router.post('/faces/profiles/:faceId/merge', async (req, res) => {
    await mergeFaceProfiles(req, res, req.params.faceId);
});
router.post('/faces/sample', async (req, res) => {
    try {
        const logicalPath = normalizeLogicalPath(req.body?.path);
        if (!logicalPath) {
            res.status(400).json({ error: 'path is required' });
            return;
        }
        await assertPathPerm(req, logicalPath, permissionsService_1.Perm.Read);
        const output = await invokeFacePipeline('face.pipeline.incremental', {
            path: logicalPath,
            file_id: req.body?.fileId || logicalPath,
            owner_user_id: req.user.userId,
            storage_bucket: req.body?.storageBucket || 'default',
        });
        res.json(output);
    }
    catch (err) {
        res.status(httpStatusFromError(err) === 500 ? 502 : httpStatusFromError(err)).json({ error: err?.message || 'face sample failed' });
    }
});
router.post('/faces/rebuild', async (_req, res) => {
    try {
        const output = await invokeFacePipeline('face.profiles.rebuild', {});
        res.json(output);
    }
    catch (err) {
        res.status(502).json({ error: err?.message || 'rebuild faces failed' });
    }
});
exports.default = router;
//# sourceMappingURL=photoRoutes.js.map