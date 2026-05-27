"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.isNasIndexSearchEnabled = isNasIndexSearchEnabled;
exports.normalizeIndexPathForDb = normalizeIndexPathForDb;
exports.searchFilesViaNasIndex = searchFilesViaNasIndex;
const promises_1 = __importDefault(require("fs/promises"));
const path_2 = __importDefault(require("path"));
const mime_types_2 = __importDefault(require("mime-types"));
const db_2 = require("../database/db");
const runtimeConfig_1 = require("../config/runtimeConfig");
const unixSocketJson_1 = require("../utils/unixSocketJson");
const effectiveStoragedPools_1 = require("./effectiveStoragedPools");
const storagedConfigService_1 = require("./storagedConfigService");
const permissionsService_1 = require("./permissionsService");
const nasConfigClient_1 = require("./nasConfigClient");
const thumbnailCache_1 = require("../utils/thumbnailCache");
const userMemoryPersonalizationService_1 = require("./userMemoryPersonalizationService");
const visibilityResolver_1 = require("./visibilityResolver");
const fsSearchFilters_1 = require("../utils/fsSearchFilters");
/**
 * 将文件搜索委托给 nas-mm-gateway 聚合检索：
 * POST /v1/search/multimodal（多模态融合）
 * 命中优先与业务库 files.path 对齐；业务库未登记时，再按 /api/fs/search 的 storaged 逻辑解析。
 */
const DEFAULT_TIMEOUT_MS = 15000;
const IMAGE_EXTENSIONS = new Set([
    'jpg',
    'jpeg',
    'png',
    'gif',
    'webp',
    'bmp',
    'tiff',
    'tif',
    'heic',
    'heif',
    'svg',
    'ico',
    'raw',
    'avif',
    'dng',
    'cr2',
    'cr3',
    'nef',
    'arw',
    'orf',
    'rw2',
]);
const VIDEO_EXTENSIONS = new Set([
    'mp4',
    'm4v',
    'mov',
    'webm',
    'mkv',
    'avi',
]);
function supportsThumbnail(name, mimeType) {
    const mt = String(mimeType || '').toLowerCase();
    const ext = path_2.default.extname(name || '').replace(/^\./, '').toLowerCase();
    return mt.startsWith('image/') || mt.startsWith('video/') || IMAGE_EXTENSIONS.has(ext) || VIDEO_EXTENSIONS.has(ext);
}
function isNasIndexSearchEnabled() {
    const target = nasIndexGatewayTarget();
    return Boolean(target.socket || target.base);
}
function normalizeIndexPathForDb(indexPath) {
    let s = String(indexPath || '').replace(/\\/g, '/').trim();
    const strip = process.env.NAS_INDEX_PATH_STRIP_PREFIX?.trim();
    if (strip) {
        const n = strip.replace(/\\/g, '/').replace(/\/+$/, '');
        if (n && (s === n || s.startsWith(n + '/'))) {
            s = s.slice(n.length).replace(/^\/+/, '');
        }
    }
    return s;
}
function nasIndexGatewayTarget() {
    const derived = (0, runtimeConfig_1.getRuntimeConfigOptional)()?.derived;
    const socket = derived?.nasMmGatewaySocket?.trim() || '';
    const base = (derived?.nasMmGatewayHttpBase?.trim() ||
        (0, runtimeConfig_1.configString)('NAS_MM_GATEWAY_HTTP_BASE')).replace(/\/+$/, '');
    return { socket, base };
}
function isRecord(v) {
    return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}
function readStringFieldFromRecord(obj, keys) {
    for (const key of keys) {
        const v = obj[key];
        if (typeof v === 'string' && v.trim())
            return v.trim();
    }
    return '';
}
function readStringField(hit, keys) {
    const direct = readStringFieldFromRecord(hit, keys);
    if (direct)
        return direct;
    const nestedKeys = ['payload', 'metadata', 'meta', 'source', 'document'];
    for (const nestedKey of nestedKeys) {
        const nested = hit[nestedKey];
        if (!isRecord(nested))
            continue;
        const nestedValue = readStringFieldFromRecord(nested, keys);
        if (nestedValue)
            return nestedValue;
    }
    return '';
}
function hitToSimilarity(hit) {
    const unified = typeof hit.unified_score === 'number' ? hit.unified_score : undefined;
    if (unified != null && Number.isFinite(unified)) {
        return Math.max(0, Math.min(100, unified * 25));
    }
    const candidates = [hit.best_score, hit.score, hit.similarity];
    for (const raw of candidates) {
        if (typeof raw !== 'number' || !Number.isFinite(raw))
            continue;
        if (raw >= 0 && raw <= 1)
            return Math.max(0, Math.min(100, raw * 100));
        if (raw > 4 && raw <= 100)
            return Math.max(0, Math.min(100, raw));
    }
    return undefined;
}
function cloneWithSimilarity(row, similarity) {
    if (similarity == null)
        return row;
    return { ...row, similarity };
}
function attachSimilarityFromCandidate(row, candidate) {
    return cloneWithSimilarity(row, candidate.similarity);
}
function candidatePathFromHit(hit) {
    // Keep this in sync with /api/fs/search: path, file_id, asset_id, payload.path.
    const directPath = readStringFieldFromRecord(hit, ['path']);
    if (directPath)
        return directPath;
    const fileId = readStringFieldFromRecord(hit, ['file_id']);
    if (fileId)
        return fileId;
    const assetId = readStringFieldFromRecord(hit, ['asset_id']);
    if (assetId)
        return assetId;
    const payload = hit.payload;
    if (isRecord(payload)) {
        const payloadPath = readStringFieldFromRecord(payload, ['path']);
        if (payloadPath)
            return payloadPath;
    }
    const broad = readStringField(hit, [
        'logical_path',
        'relative_path',
        'file_path',
        'storage_path',
        'object_path',
    ]);
    return broad;
}
function candidateIdFromHit(hit) {
    return readStringField(hit, ['file_id', 'asset_id', 'id']);
}
function extractCandidatesFromKeywordResponse(j) {
    const out = [];
    if (Array.isArray(j.unified_hits)) {
        for (const it of j.unified_hits) {
            const pathCandidate = candidatePathFromHit(it);
            const idCandidate = candidateIdFromHit(it);
            const candidate = {};
            if (pathCandidate) {
                candidate.path = normalizeIndexPathForDb(pathCandidate);
            }
            if (idCandidate) {
                candidate.id = idCandidate;
                if (!candidate.path) {
                    candidate.path = normalizeIndexPathForDb(idCandidate);
                }
            }
            const similarity = hitToSimilarity(it);
            if (similarity != null) {
                candidate.similarity = similarity;
            }
            if (candidate.path || candidate.id) {
                out.push(candidate);
            }
        }
    }
    return out;
}
function compactString(v) {
    if (v === null || v === undefined)
        return undefined;
    const s = String(v).trim();
    if (!s)
        return undefined;
    return s.length > 160 ? `${s.slice(0, 157)}...` : s;
}
function sampleGatewayHit(hit) {
    if (!hit)
        return undefined;
    const payload = hit.payload && typeof hit.payload === 'object'
        ? hit.payload
        : undefined;
    return {
        keys: Object.keys(hit).slice(0, 20),
        path: compactString(hit.path),
        file_id: compactString(hit.file_id),
        asset_id: compactString(hit.asset_id),
        id: compactString(hit.id),
        payloadKeys: payload ? Object.keys(payload).slice(0, 20) : undefined,
        payloadPath: payload ? compactString(payload.path) : undefined,
    };
}
function sampleResolvedRow(row) {
    if (!row)
        return undefined;
    return {
        id: compactString(row.id),
        path: compactString(row.path),
        filename: compactString(row.filename ?? row.name ?? row.original_name ?? row.originalName),
        mimeType: compactString(row.mime_type ?? row.mimeType),
        extension: compactString(row.extension),
    };
}
async function resolveGatewayHitCandidates(candidates, userId) {
    if (candidates.length === 0)
        return [];
    const ids = candidates.map((c) => c.id).filter((id) => Boolean(id));
    const paths = candidates.map((c) => c.path).filter((p) => Boolean(p));
    const [rowsById, rowsByPath] = await Promise.all([
        db_2.fileQueries.findByIdsOrdered(ids, userId),
        db_2.fileQueries.findByPathsOrdered(paths, userId),
    ]);
    const byId = new Map(rowsById.map((row) => [String(row.id), row]));
    const byPath = new Map(rowsByPath.map((row) => [String(row.path), row]));
    let pools = null;
    const variantsByCandidate = new Map();
    const hasUnresolvedCandidates = candidates.some((candidate) => {
        return !((candidate.id ? byId.get(candidate.id) : undefined)
            || (candidate.path ? byPath.get(candidate.path) : undefined));
    });
    if (userId && hasUnresolvedCandidates) {
        pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
        const variantPaths = [];
        for (const candidate of candidates) {
            const variants = logicalPathVariantsForCandidate(candidate, pools, userId);
            variantsByCandidate.set(candidate, variants);
            for (const p of variants) {
                if (!byPath.has(p))
                    variantPaths.push(p);
            }
        }
        const rowsByVariantPath = await db_2.fileQueries.findByPathsOrdered(variantPaths, userId);
        for (const row of rowsByVariantPath) {
            byPath.set(String(row.path), row);
        }
    }
    const seen = new Set();
    const rows = [];
    for (const candidate of candidates) {
        const row = (candidate.id ? byId.get(candidate.id) : undefined)
            || (candidate.path ? byPath.get(candidate.path) : undefined)
            || (variantsByCandidate.get(candidate) || [])
                .map((p) => byPath.get(p))
                .find(Boolean);
        if (row) {
            if (seen.has(String(row.id)))
                continue;
            seen.add(String(row.id));
            rows.push(attachSimilarityFromCandidate(row, candidate));
            continue;
        }
        if (!userId)
            continue;
        if (!pools) {
            pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
        }
        const storageRow = await resolveGatewayHitCandidateFromStorage(candidate, pools, userId);
        if (!storageRow || seen.has(String(storageRow.id)))
            continue;
        seen.add(String(storageRow.id));
        rows.push(storageRow);
    }
    return rows;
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
function toLogicalPathFromGatewayPath(inputPath, pools) {
    const raw = String(inputPath || '').replace(/\\/g, '/').trim();
    if (!raw)
        return '';
    let strippedRaw = raw;
    const strip = (0, runtimeConfig_1.configString)('NAS_INDEX_PATH_STRIP_PREFIX');
    if (strip) {
        const n = strip.replace(/\\/g, '/').replace(/\/+$/, '');
        if (n && (strippedRaw === n || strippedRaw.startsWith(`${n}/`))) {
            strippedRaw = strippedRaw.slice(n.length);
        }
    }
    const trimmed = strippedRaw.trim();
    if (!trimmed)
        return '';
    if (!path_2.default.isAbsolute(trimmed)) {
        return trimmed.replace(/^\/+/, '');
    }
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
    return normalizedAbs.replace(/^\/+/, '');
}
function startsWithPoolId(logicalPath, pools) {
    const first = String(logicalPath || '').split('/').filter(Boolean)[0] || '';
    return (0, storagedConfigService_1.enabledStoragedPools)(pools).some((pool) => pool.id === first);
}
function addUniquePath(out, value) {
    const norm = String(value || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
    if (norm && !out.includes(norm))
        out.push(norm);
}
function addPoolPathVariants(out, logicalPath, pools) {
    addUniquePath(out, logicalPath);
    const enabled = (0, storagedConfigService_1.enabledStoragedPools)(pools);
    if (enabled.length <= 1 || startsWithPoolId(logicalPath, enabled))
        return;
    for (const pool of enabled) {
        addUniquePath(out, `${pool.id}/${logicalPath}`);
    }
}
function logicalPathVariantsForRaw(raw, pools, userId) {
    const logical = toLogicalPathFromGatewayPath(raw, pools)
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .replace(/\/+$/, '');
    if (!logical)
        return [];
    const out = [];
    const uid = String(userId || '').trim();
    const hasPool = startsWithPoolId(logical, pools);
    const withoutPool = hasPool ? logical.split('/').slice(1).join('/') : logical;
    if (uid && withoutPool && !withoutPool.startsWith('users/')) {
        const userScoped = `users/${uid}/${withoutPool}`.replace(/\/+/g, '/');
        if (hasPool) {
            const poolId = logical.split('/').filter(Boolean)[0];
            addUniquePath(out, `${poolId}/${userScoped}`);
        }
        else {
            addPoolPathVariants(out, userScoped, pools);
        }
    }
    addPoolPathVariants(out, logical, pools);
    return out;
}
function logicalPathVariantsForCandidate(candidate, pools, userId) {
    const out = [];
    for (const raw of [candidate.path, candidate.id]) {
        const s = String(raw || '').trim();
        if (!s)
            continue;
        for (const variant of logicalPathVariantsForRaw(s, pools, userId)) {
            addUniquePath(out, variant);
        }
    }
    return out;
}
function withoutPoolPrefix(logicalPath, pools) {
    const norm = String(logicalPath || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
    if (!startsWithPoolId(norm, pools))
        return norm;
    return norm.split('/').filter(Boolean).slice(1).join('/');
}
function isRequesterOwnedLogicalPath(logicalPath, pools, userId) {
    const uid = String(userId || '').trim();
    if (!uid)
        return false;
    const noPool = withoutPoolPrefix(logicalPath, pools);
    return noPool === `users/${uid}` || noPool.startsWith(`users/${uid}/`);
}
async function requireReadOrRequesterOwnedPath(params) {
    try {
        await (0, permissionsService_1.requireDirPermissionOrThrow)({ userId: params.userId, role: 'user' }, params.logicalPath, permissionsService_1.Perm.Read);
        return;
    }
    catch (err) {
        if (isRequesterOwnedLogicalPath(params.logicalPath, params.pools, params.userId)) {
            return;
        }
        throw err;
    }
}
async function thumbnailMetaForAbsPath(absPath, publicPath) {
    if (!publicPath)
        return { thumbnailPath: null, thumbnailStatus: 'unsupported' };
    const root = await (0, nasConfigClient_1.getNasConfigValue)('NAS_THUMBNAIL_CACHE_DIR');
    const cachePath = (0, thumbnailCache_1.thumbnailCacheFilePath)(absPath, root || undefined);
    try {
        const st = await promises_1.default.stat(cachePath);
        if (st.isFile() && st.size > 0) {
            return { thumbnailPath: publicPath, thumbnailStatus: 'ready' };
        }
    }
    catch {
        // no thumbnail yet
    }
    return { thumbnailPath: publicPath, thumbnailStatus: 'missing' };
}
async function fileJsonFromStat(params) {
    const ext = params.isDirectory ? '' : path_2.default.extname(params.name || '');
    const mt = params.isDirectory ? 'inode/directory' : (mime_types_2.default.lookup(params.name) || 'application/octet-stream');
    const encodedLogicalPath = encodeURIComponent(params.logicalPath);
    const fsDownloadPath = `/api/fs/download?path=${encodedLogicalPath}`;
    const canThumbnail = supportsThumbnail(params.name, mt);
    const publicThumbnailPath = canThumbnail ? `/api/fs/thumbnail?path=${encodedLogicalPath}` : null;
    const thumbnail = await thumbnailMetaForAbsPath(params.absPath, publicThumbnailPath);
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
        thumbnailPath: thumbnail.thumbnailPath,
        thumbnailStatus: thumbnail.thumbnailStatus,
        previewPath: params.isDirectory ? null : fsDownloadPath,
        downloadPath: params.isDirectory ? null : fsDownloadPath,
        tags: [],
    };
}
async function resolveGatewayHitCandidateFromStorage(candidate, pools, userId) {
    const rawCandidates = [candidate.path, candidate.id]
        .map((v) => String(v || '').trim())
        .filter(Boolean);
    for (const raw of rawCandidates) {
        for (const logicalPath of logicalPathVariantsForRaw(raw, pools, userId)) {
            try {
                await requireReadOrRequesterOwnedPath({ userId, pools, logicalPath });
                const { absPath } = (0, storagedConfigService_1.resolvePoolPath)(pools, logicalPath);
                const st = await promises_1.default.stat(absPath);
                return cloneWithSimilarity(await fileJsonFromStat({
                    logicalPath,
                    name: path_2.default.basename(absPath),
                    isDirectory: st.isDirectory(),
                    st,
                    absPath,
                }), candidate.similarity);
            }
            catch {
                continue;
            }
        }
    }
    return null;
}
async function sampleCandidateResolutionDebug(candidate, userId) {
    if (!candidate || !userId)
        return undefined;
    try {
        const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
        const rawValues = [candidate.path, candidate.id]
            .map((v) => String(v || '').trim())
            .filter(Boolean);
        const variants = [];
        for (const raw of rawValues) {
            for (const variant of logicalPathVariantsForRaw(raw, pools, userId)) {
                addUniquePath(variants, variant);
            }
        }
        return {
            variants: variants.slice(0, 12),
            pools: pools.map((p) => ({
                id: p.id,
                mountDir: compactString(p.mountDir),
                rootDir: compactString(p.rootDir),
            })).slice(0, 6),
        };
    }
    catch (err) {
        return { error: compactString(err?.message || err) };
    }
}
function estimateTotal(j, offset, resolvedLen, limit) {
    if (typeof j.unified_total === 'number' && j.unified_total >= 0) {
        return j.unified_total;
    }
    const count = typeof j.unified_count === 'number' ? j.unified_count : resolvedLen;
    if (count < limit) {
        return offset + count;
    }
    return offset + count + 1;
}
function normalizeIntent(raw, fallback) {
    const v = String(raw || '').trim().toLowerCase();
    if (v === 'semantic' || v === 'identity' || v === 'hybrid')
        return v;
    return fallback;
}
function passesFileFilters(row, fileType, minAestheticScore) {
    if (fileType) {
        const ext = String(row.extension || '').toLowerCase().replace(/^\./, '');
        const ft = fileType.toLowerCase().replace(/^\./, '');
        const rowMime = String(row.mime_type ?? row.mimeType ?? '').toLowerCase();
        if (ft === 'image') {
            if (!rowMime.startsWith('image/') && !IMAGE_EXTENSIONS.has(ext)) {
                return false;
            }
        }
        else if (ext !== ft && !rowMime.includes(ft)) {
            return false;
        }
    }
    if (minAestheticScore != null && minAestheticScore > 0) {
        const sc = row.aesthetic_score ?? row.aestheticScore;
        if (sc == null || Number(sc) < minAestheticScore) {
            return false;
        }
    }
    return true;
}
/**
 * 通过聚合索引服务解析搜索：返回 null 表示索引链路未产出可用结果，由调用方决定后续策略。
 */
async function searchFilesViaNasIndex(query) {
    if (!isNasIndexSearchEnabled() || !query.search?.trim()) {
        return null;
    }
    const searchText = query.search.trim();
    const { socket, base } = nasIndexGatewayTarget();
    const page = query.page || 1;
    const limit = query.limit || 50;
    const offset = (page - 1) * limit;
    const mode = (query.indexSearchMode ||
        process.env.NAS_INDEX_SEARCH_MODE ||
        'auto');
    const intent = normalizeIntent(query.indexSearchIntent, mode === 'vector' ? 'semantic' : 'hybrid');
    const url = base ? new URL(`${base}/v1/search/multimodal`) : null;
    const searchDbg = process.env.NAS_DEBUG_SEARCH_TIMING === '1';
    const t0 = Date.now();
    const fileType = String(query.fileType || '').trim().toLowerCase().replace(/^\./, '');
    const requesterVisibilityTokens = query.userId ? await (0, visibilityResolver_1.resolveRequesterVisibilityTokens)(query.userId) : [];
    const parentPath = String(query.parentId || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '').trim();
    const pathFilterPools = parentPath ? await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)() : [];
    const buildPayload = async (includeGatewayTypeFilters) => {
        const payload = {
            query: searchText,
            limit: Math.min(100, limit),
            offset,
            intent,
        };
        if (query.userId) {
            payload.requester_user_id = query.userId;
            payload.requester_visibility_tokens = requesterVisibilityTokens;
        }
        if (query.includeExplanation) {
            payload.include_explanation = true;
        }
        if (mode === 'text' || mode === 'fast') {
            payload.module_ids = ['text-index-module'];
        }
        if (mode === 'fast') {
            payload.search_mode = 'fast';
            payload.skip_auto_vectorize = true;
            payload.text_candidate_k = Math.min(100, limit);
        }
        const filters = {};
        if (parentPath) {
            const pathContains = (0, fsSearchFilters_1.buildGatewayPathContainsFilter)(parentPath, pathFilterPools, query.userId);
            if (pathContains)
                filters.path_contains = pathContains;
        }
        if (includeGatewayTypeFilters && fileType) {
            if (fileType === 'image') {
                filters.is_image = true;
            }
            else {
                payload.file_types = [fileType];
            }
        }
        if (query.minAestheticScore != null && query.minAestheticScore > 0) {
            filters.score_min = query.minAestheticScore;
        }
        if (Object.keys(filters).length > 0) {
            payload.filters = filters;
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
    const requestGateway = async (payload, relaxedTypeFilter) => {
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(), DEFAULT_TIMEOUT_MS);
        let res;
        try {
            if (searchDbg) {
                console.log('[debug][nas-index-search] gateway request', {
                    transport: socket ? 'uds' : 'http',
                    socket: socket || undefined,
                    url: url?.toString(),
                    mode,
                    intent,
                    limit,
                    visibilityTokenCount: requesterVisibilityTokens.length,
                    relaxedTypeFilter,
                });
            }
            if (socket) {
                const out = await (0, unixSocketJson_1.unixSocketJson)({
                    socketPath: socket,
                    method: 'POST',
                    path: '/v1/search/multimodal',
                    timeoutMs: DEFAULT_TIMEOUT_MS,
                    body: payload,
                });
                if (out.status < 200 || out.status >= 300) {
                    console.warn(`[nas-index-search] uds ${out.status}: ${String(out.rawText || '').slice(0, 200)}`);
                    return null;
                }
                res = new Response(JSON.stringify(out.data || {}), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                });
            }
            else if (url) {
                res = await fetch(url.toString(), {
                    method: 'POST',
                    signal: ac.signal,
                    headers: {
                        'content-type': 'application/json',
                        ...(query.userId ? { 'x-nas-user-id': query.userId } : {}),
                    },
                    body: JSON.stringify(payload),
                });
            }
            else {
                return null;
            }
            if (searchDbg) {
                console.log('[debug][nas-index-search] gateway_ms', Date.now() - t0, {
                    mode,
                    intent,
                    limit,
                    relaxedTypeFilter,
                });
            }
        }
        catch (e) {
            console.warn('[nas-index-search] request failed:', e?.message || e);
            return null;
        }
        finally {
            clearTimeout(t);
        }
        if (!res.ok) {
            const txt = await res.text().catch(() => '');
            console.warn(`[nas-index-search] ${res.status}: ${txt.slice(0, 200)}`);
            return null;
        }
        try {
            const j = (await res.json());
            if (!j.ok) {
                return null;
            }
            return j;
        }
        catch {
            return null;
        }
    };
    let j = await requestGateway(await buildPayload(true), false);
    if (!j) {
        return null;
    }
    let candidates = extractCandidatesFromKeywordResponse(j);
    if (candidates.length === 0 && fileType) {
        console.log('[nas-index-search] zero hits with gateway file type filter; retrying without type filter', {
            fileType,
            mode,
            intent,
        });
        const retryJson = await requestGateway(await buildPayload(false), true);
        const retryCandidates = retryJson ? extractCandidatesFromKeywordResponse(retryJson) : [];
        if (retryJson && retryCandidates.length > 0) {
            j = retryJson;
            candidates = retryCandidates;
        }
    }
    if (candidates.length === 0) {
        const unifiedHits = Array.isArray(j.unified_hits) ? j.unified_hits.length : 0;
        if (unifiedHits > 0) {
            console.warn('[nas-index-search] gateway returned hits but no usable path/id candidate was extracted', {
                gatewayTotal: j.unified_total,
                unifiedHits,
                hitSample: sampleGatewayHit(j.unified_hits?.[0]),
                fileType,
                mode,
                intent,
            });
        }
        return null;
    }
    const tDb = Date.now();
    const rowsOrdered = await resolveGatewayHitCandidates(candidates, query.userId);
    if (candidates.length > 0 && rowsOrdered.length === 0) {
        const resolutionSample = await sampleCandidateResolutionDebug(candidates[0], query.userId);
        console.warn('[nas-index-search] gateway hits could not be resolved via files table or storaged', {
            gatewayTotal: j.unified_total,
            unifiedHits: Array.isArray(j.unified_hits) ? j.unified_hits.length : 0,
            candidates: candidates.length,
            candidateSample: candidates[0],
            resolutionSample,
            hitSample: sampleGatewayHit(j.unified_hits?.[0]),
            userId: query.userId,
            fileType,
            mode,
            intent,
        });
        return null;
    }
    const files = rowsOrdered.filter((r) => passesFileFilters(r, query.fileType, query.minAestheticScore));
    if (rowsOrdered.length > 0 && files.length === 0) {
        console.warn('[nas-index-search] resolved gateway hits were dropped by local file filters', {
            gatewayTotal: j.unified_total,
            unifiedHits: Array.isArray(j.unified_hits) ? j.unified_hits.length : 0,
            candidates: candidates.length,
            resolvedRows: rowsOrdered.length,
            rowSample: sampleResolvedRow(rowsOrdered[0]),
            fileType,
            minAestheticScore: query.minAestheticScore,
            mode,
            intent,
        });
    }
    if (searchDbg) {
        console.log('[debug][nas-index-search] db_resolve_ms', Date.now() - tDb, {
            candidates: candidates.length,
            rows: rowsOrdered.length,
        });
        console.log('[debug][nas-index-search] total_ms', Date.now() - t0);
    }
    const personalizedFiles = await (0, userMemoryPersonalizationService_1.rerankFilesByPersonalMemory)(query.userId, searchText, files);
    const total = estimateTotal(j, offset, personalizedFiles.length, limit);
    return {
        files: personalizedFiles,
        total,
        indexMode: 'multimodal',
    };
}
//# sourceMappingURL=nasIndexSearchClient.js.map