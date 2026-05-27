"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.getStoragedConfigPath = getStoragedConfigPath;
exports.discoverSeaweedMountDirs = discoverSeaweedMountDirs;
exports.loadStoragedPools = loadStoragedPools;
exports.applyDefaultPoolVisibility = applyDefaultPoolVisibility;
exports.enabledStoragedPools = enabledStoragedPools;
exports.isSinglePoolMode = isSinglePoolMode;
exports.resolvePoolPath = resolvePoolPath;
exports.resolveDefaultPoolPath = resolveDefaultPoolPath;
const fs_2 = __importDefault(require("fs"));
const path_2 = __importDefault(require("path"));
const env_1 = require("../utils/env");
const runtimeConfig_1 = require("../config/runtimeConfig");
function getStoragedConfigPath() {
    const fromRt = (0, runtimeConfig_1.getRuntimeConfigOptional)()?.derived.storagedConfigPath?.trim();
    if (fromRt)
        return fromRt;
    return (0, env_1.envOr)('NAS_STORAGED_CONFIG_PATH', '/etc/nas/nas_storaged.json');
}
function normalizeDir(p) {
    const s = String(p || '').trim();
    if (!s)
        return '';
    return s.replace(/\/+$/, '') || s;
}
function makePoolIdFromMount(mountDir) {
    const norm = normalizeDir(mountDir);
    if (!norm)
        return '';
    return norm.replace(/^\/+/, '').replace(/[^a-zA-Z0-9_-]+/g, '_') || 'mnt';
}
/**
 * Auto-discover SeaweedFS mount points.
 *
 * This avoids hardcoding upload paths in config; actual writable targets come from current mounts.
 * - On Linux, read `/proc/mounts`
 * - Prefer mount points under `/mnt` (configurable via `NAS_STORAGED_MOUNT_PREFIX`)
 * - Heuristically match seaweed/fuse mount types
 */
function discoverSeaweedMountDirs() {
    const mountPrefix = normalizeDir((0, env_1.envOr)('NAS_STORAGED_MOUNT_PREFIX', '/mnt')) || '/mnt';
    const procMounts = '/proc/mounts';
    if (!fs_2.default.existsSync(procMounts))
        return [];
    let raw = '';
    try {
        raw = fs_2.default.readFileSync(procMounts, 'utf8');
    }
    catch {
        return [];
    }
    if (!raw.trim())
        return [];
    const out = [];
    const seen = new Set();
    const scan = (allowMountPrefix) => {
        for (const line of raw.split('\n')) {
            const l = line.trim();
            if (!l)
                continue;
            // /proc/mounts fields: <src> <mountpoint> <fstype> <opts> ...
            const parts = l.split(/\s+/);
            if (parts.length < 3)
                continue;
            const src = parts[0] || '';
            const mountpoint = parts[1] || '';
            const fstype = parts[2] || '';
            const mp = normalizeDir(mountpoint);
            if (!mp)
                continue;
            if (allowMountPrefix &&
                mountPrefix &&
                !(mp === mountPrefix || mp.startsWith(mountPrefix + '/'))) {
                continue;
            }
            const f = fstype.toLowerCase();
            const s = src.toLowerCase();
            // common cases: fuse.seaweedfs / fuse / seaweedfs / weed / filer
            const looksLikeSeaweed = f.includes('seaweed') ||
                s.includes('seaweed') ||
                s.includes('weed') ||
                s.includes('filer') ||
                (f.startsWith('fuse') && (l.toLowerCase().includes('seaweed') || l.toLowerCase().includes('weed')));
            if (!looksLikeSeaweed)
                continue;
            if (!seen.has(mp)) {
                seen.add(mp);
                out.push(mp);
            }
        }
    };
    // First pass: prefer mountPrefix filtered discovery.
    scan(true);
    // Second pass: if nothing found, relax mountPrefix constraint to avoid env mismatch.
    if (out.length === 0) {
        scan(false);
    }
    // Prefer deterministic order
    out.sort((a, b) => a.localeCompare(b));
    return out;
}
function loadStoragedPools() {
    const cfgPath = getStoragedConfigPath();
    let raw = '';
    try {
        raw = fs_2.default.readFileSync(cfgPath, 'utf8');
    }
    catch {
        raw = '';
    }
    const autoDiscover = (0, env_1.envBool)('NAS_STORAGED_AUTO_DISCOVER', true);
    let cfg;
    try {
        cfg = raw.trim() ? JSON.parse(raw) : {};
    }
    catch {
        cfg = {};
    }
    const pools = Array.isArray(cfg.pools) ? cfg.pools : [];
    const out = [];
    for (const p of pools) {
        const id = String(p?.id || '').trim();
        const mountDir = normalizeDir(String(p?.mount_dir || '').trim());
        if (!id || !mountDir)
            continue;
        out.push({
            id,
            rootDir: p?.root_dir ? String(p.root_dir) : undefined,
            mountDir,
            enabled: p?.enabled !== undefined ? Boolean(p.enabled) : true,
        });
    }
    if (!autoDiscover) {
        return applyDefaultPoolVisibility(out);
    }
    // Merge auto-discovered mounts (do not override existing ids/mountDirs)
    const existingMounts = new Set(out.map(p => path_2.default.resolve(p.mountDir)));
    const existingIds = new Set(out.map(p => p.id));
    const discovered = discoverSeaweedMountDirs();
    for (const mountDir of discovered) {
        const abs = path_2.default.resolve(mountDir);
        if (existingMounts.has(abs))
            continue;
        let id = makePoolIdFromMount(mountDir);
        if (!id)
            continue;
        if (existingIds.has(id)) {
            // ensure stable uniqueness
            let i = 2;
            while (existingIds.has(`${id}_${i}`))
                i += 1;
            id = `${id}_${i}`;
        }
        existingIds.add(id);
        existingMounts.add(abs);
        out.push({ id, mountDir, enabled: true });
    }
    return applyDefaultPoolVisibility(out);
}
/**
 * 配置顺序中第一个已启用池为默认池；存在多个已启用池时，默认池标记为 userHidden（与 nas_all_in_one ComputeStorageLayout 一致）。
 */
function applyDefaultPoolVisibility(pools) {
    const enabled = pools.filter(p => p.enabled !== false && p.id && p.mountDir);
    if (enabled.length <= 1) {
        return pools.map(p => ({ ...p, userHidden: false }));
    }
    const defaultId = enabled[0]?.id;
    return pools.map(p => ({
        ...p,
        userHidden: p.id === defaultId,
    }));
}
/** 已启用且可解析路径的池（与 fs 路由所用列表一致） */
function enabledStoragedPools(pools) {
    return pools.filter(p => p.enabled !== false && p.id && p.mountDir);
}
/** 默认按单实例单挂载：仅一个已启用池时为 true，逻辑路径可不带 pool_id 前缀（album/file/…） */
function isSinglePoolMode(pools) {
    return enabledStoragedPools(pools).length === 1;
}
function resolvePoolPath(pools, logicalPath) {
    const enabled = enabledStoragedPools(pools);
    const norm = String(logicalPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const parts = norm.split('/').filter(Boolean);
    // 单池：路径相对「数据池根」，兼容旧版 `poolId/...` 前缀
    if (enabled.length === 1) {
        const pool = enabled[0];
        let relPath;
        if (parts.length >= 1 && parts[0] === pool.id) {
            relPath = parts.slice(1).join('/');
        }
        else {
            relPath = norm;
        }
        const base = path_2.default.resolve(pool.mountDir);
        const abs = path_2.default.resolve(path_2.default.join(base, relPath));
        if (abs !== base && !abs.startsWith(base + path_2.default.sep)) {
            const err = new Error('INVALID_PATH');
            err.statusCode = 400;
            throw err;
        }
        return { pool, absPath: abs, relPath };
    }
    const poolId = parts[0] || '';
    const pool = pools.find(p => p.id === poolId);
    if (!pool) {
        const err = new Error('POOL_NOT_FOUND');
        err.statusCode = 404;
        throw err;
    }
    const relPath = parts.slice(1).join('/');
    const base = path_2.default.resolve(pool.mountDir);
    const abs = path_2.default.resolve(path_2.default.join(base, relPath));
    if (abs !== base && !abs.startsWith(base + path_2.default.sep)) {
        const err = new Error('INVALID_PATH');
        err.statusCode = 400;
        throw err;
    }
    return { pool, absPath: abs, relPath };
}
/**
 * 单默认 pool 解析：
 * - logicalPath 必须是相对逻辑路径（如 `users/documents/<uid>`）
 * - 不要求逻辑路径携带 poolId 前缀
 * - 只使用 enabled 的第一个 pool 作为默认挂载（与 getEffectiveStoragedPools 顺序一致；默认池顺序由远端 layout 等决定）
 */
function resolveDefaultPoolPath(pools, logicalPath) {
    const enabled = enabledStoragedPools(pools);
    const pool = enabled[0];
    if (!pool) {
        const err = new Error('POOL_NOT_FOUND');
        err.statusCode = 404;
        throw err;
    }
    const norm = String(logicalPath || '')
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .replace(/\/+$/, '');
    const mountSuffix = path_2.default
        .resolve(pool.mountDir)
        .replace(/\\/g, '/')
        .replace(/\/+$/, '')
        .replace(/^\/+/, '');
    // Strip accidental repeated FUSE mount segments from logical paths (e.g. mnt/tank/mnt/tank/...).
    let stripped = norm;
    while (mountSuffix && stripped.startsWith(mountSuffix + '/')) {
        stripped = stripped.slice(mountSuffix.length + 1);
    }
    // Mis-encoded paths: "<poolId>/<userUuid>/..." while files live under users/<userUuid>/...
    const uuidSeg = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const parts0 = stripped.split('/').filter(Boolean);
    if (parts0.length >= 2 &&
        parts0[0] === pool.id &&
        uuidSeg.test(parts0[1]) &&
        !stripped.startsWith('users/')) {
        stripped = ['users', parts0[1], ...parts0.slice(2)].join('/');
    }
    // 若旧数据携带默认 poolId 前缀（例如 `poolId/users/documents/...`），去掉前缀再拼 abs。
    const prefix = `${pool.id}/`;
    const relPath = stripped.startsWith(prefix) ? stripped.slice(prefix.length) : stripped;
    const base = path_2.default.resolve(pool.mountDir);
    const abs = path_2.default.resolve(path_2.default.join(base, relPath));
    if (abs !== base && !abs.startsWith(base + path_2.default.sep)) {
        const err = new Error('INVALID_PATH');
        err.statusCode = 400;
        throw err;
    }
    return { pool, absPath: abs, relPath };
}
//# sourceMappingURL=storagedConfigService.js.map