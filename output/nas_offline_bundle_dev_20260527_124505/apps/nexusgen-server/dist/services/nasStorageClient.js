"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.fetchNasStorageLayoutRemote = fetchNasStorageLayoutRemote;
exports.notifyNasFileIndexed = notifyNasFileIndexed;
exports.logicalPathToPoolRel = logicalPathToPoolRel;
exports.relPathForUploadedFile = relPathForUploadedFile;
exports.relPathFromAbsFile = relPathFromAbsFile;
/**
 * 与 nas_all_in_one（all-in-one / web_portal）HTTP 对接：存储布局、索引回写。
 */
const path_2 = __importDefault(require("path"));
const storagedConfigService_1 = require("./storagedConfigService");
function nasHttpBase() {
    const raw = process.env.NAS_HTTP_BASE_URL?.trim();
    return raw || 'http://127.0.0.1:8080';
}
async function fetchNasStorageLayoutRemote() {
    const base = nasHttpBase().replace(/\/+$/, '');
    const url = `${base}/api/storage/layout`;
    try {
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(), 5000);
        const r = await fetch(url, { signal: ac.signal });
        clearTimeout(t);
        if (!r.ok) {
            console.warn(`[nas-storage] GET ${url} -> ${r.status}`);
            return null;
        }
        const j = (await r.json());
        if (j && typeof j.error === 'string' && j.error) {
            return null;
        }
        return j;
    }
    catch (e) {
        console.warn('[nas-storage] layout fetch failed:', e?.message || e);
        return null;
    }
}
async function notifyNasFileIndexed(payload) {
    if (process.env.NAS_INDEX_NOTIFY === '0' || process.env.NAS_INDEX_NOTIFY === 'false') {
        return;
    }
    const base = nasHttpBase().replace(/\/+$/, '');
    const url = `${base}/api/storage/files/index`;
    try {
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(), 8000);
        const body = {
            pool_id: payload.pool_id,
            path: payload.path.replace(/\\/g, '/'),
            size_bytes: payload.size_bytes,
            mtime_unix: payload.mtime_unix,
        };
        if (payload.delete) {
            body.delete = true;
        }
        const r = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: ac.signal,
        });
        clearTimeout(t);
        if (!r.ok) {
            const txt = await r.text().catch(() => '');
            console.warn(`[nas-storage] index notify ${r.status}: ${txt.slice(0, 200)}`);
        }
    }
    catch (e) {
        console.warn('[nas-storage] index notify failed:', e?.message || e);
    }
}
/** 逻辑路径对应的、相对 pool 挂载根的相对路径（POSIX）；单池时路径可无 pool_id 前缀 */
function logicalPathToPoolRel(logicalFilePath) {
    const pools = (0, storagedConfigService_1.loadStoragedPools)();
    const enabled = (0, storagedConfigService_1.enabledStoragedPools)(pools);
    const norm = String(logicalFilePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const parts = norm.split('/').filter(Boolean);
    if (enabled.length === 1) {
        const pool = enabled[0];
        if (parts.length >= 1 && parts[0] === pool.id) {
            return { poolId: pool.id, rel: parts.slice(1).join('/') };
        }
        return { poolId: pool.id, rel: norm };
    }
    const poolId = parts[0] || '';
    const rel = parts.slice(1).join('/');
    return { poolId, rel };
}
function relPathForUploadedFile(dirRel, filename) {
    const d = String(dirRel || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const f = String(filename || '').trim();
    if (!d)
        return f;
    return `${d}/${f}`;
}
function relPathFromAbsFile(poolMountDir, absFilePath) {
    const rel = path_2.default.relative(poolMountDir, absFilePath);
    return rel.replace(/\\/g, '/');
}
//# sourceMappingURL=nasStorageClient.js.map