"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getNasModuleConfigValue = getNasModuleConfigValue;
exports.getNasConfigValue = getNasConfigValue;
exports.warmupNasConfig = warmupNasConfig;
exports.hydrateProcessEnvFromNasConfig = hydrateProcessEnvFromNasConfig;
const unixSocketJson_1 = require("../utils/unixSocketJson");
const runtimeConfig_1 = require("../config/runtimeConfig");
const serviceRegistryClient_1 = require("./serviceRegistryClient");
const nasConfigCache = new Map();
const nasModuleConfigCache = new Map();
function normalizeValue(v) {
    if (v === null || v === undefined)
        return '';
    return String(v).trim();
}
function pickByPath(obj, field) {
    const key = String(field || '').trim();
    if (!key)
        return undefined;
    if (!key.includes('.'))
        return obj[key];
    let cur = obj;
    for (const part of key.split('.')) {
        const p = String(part || '').trim();
        if (!p || !cur || typeof cur !== 'object' || Array.isArray(cur))
            return undefined;
        cur = cur[p];
    }
    return cur;
}
function pickModuleValue(raw, field) {
    if (!raw)
        return null;
    const v = normalizeValue(pickByPath(raw, field));
    return v || null;
}
/** Must stay in sync with file-gateway HMAC verifier — do not use startup snapshot or long-lived cache. */
function isVolatileModuleField(moduleName, field) {
    return moduleName === 'nas_file_gateway' && field === 'upload_token_secret';
}
async function resolveConfigSocketPath() {
    return ((await (0, serviceRegistryClient_1.resolveServiceSocket)('nas-config')) ||
        (await (0, serviceRegistryClient_1.resolveServiceSocket)('nas-configd')) ||
        (await (0, serviceRegistryClient_1.resolveServiceSocket)('nas-config-server')) ||
        '');
}
async function queryConfigOnce(socketPath, key) {
    const keyEnc = encodeURIComponent(key);
    const out = await (0, unixSocketJson_1.unixSocketJson)({
        socketPath,
        method: 'GET',
        path: `/v1/config/${keyEnc}`,
        timeoutMs: 2000,
    });
    if (out.status >= 200 && out.status < 300) {
        return normalizeValue(out.data?.value) || null;
    }
    return null;
}
async function fetchNasConfigValue(key) {
    const socketPath = await resolveConfigSocketPath();
    if (!socketPath)
        return null;
    return await queryConfigOnce(socketPath, key);
}
async function getNasModuleConfigValue(moduleName, field) {
    const mod = String(moduleName || '').trim();
    const key = String(field || '').trim();
    if (!mod || !key)
        return null;
    const cacheKey = `${mod}::${key}`;
    const volatile = isVolatileModuleField(mod, key);
    if (!volatile) {
        const hit = nasModuleConfigCache.get(cacheKey);
        if (hit)
            return hit;
    }
    if (!volatile) {
        const snap = (0, runtimeConfig_1.getRuntimeConfigOptional)();
        const modObj = snap?.modules[mod];
        if (modObj) {
            const value = pickModuleValue(modObj, key);
            if (value) {
                nasModuleConfigCache.set(cacheKey, value);
                return value;
            }
        }
    }
    const socketPath = await resolveConfigSocketPath();
    if (!socketPath)
        return null;
    try {
        const out = await (0, unixSocketJson_1.unixSocketJson)({
            socketPath,
            method: 'GET',
            path: `/v1/config/${encodeURIComponent(mod)}`,
            timeoutMs: 2000,
        });
        if (out.status >= 200 && out.status < 300) {
            const raw = out.data?.value ?? out.data;
            let parsed = null;
            if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
                parsed = raw;
            }
            else if (typeof raw === 'string' && raw.trim()) {
                try {
                    const p = JSON.parse(raw);
                    if (p && typeof p === 'object' && !Array.isArray(p))
                        parsed = p;
                }
                catch {
                    // ignore
                }
            }
            const value = pickModuleValue(parsed, key);
            if (value && !volatile) {
                nasModuleConfigCache.set(cacheKey, value);
            }
            return value;
        }
    }
    catch {
        // ignore
    }
    return null;
}
async function getNasConfigValue(key) {
    const k = String(key || '').trim();
    if (!k)
        return null;
    const snap = (0, runtimeConfig_1.getRuntimeConfigOptional)();
    if (snap?.flat[k]) {
        return snap.flat[k];
    }
    const cacheHit = nasConfigCache.get(k);
    if (cacheHit)
        return cacheHit;
    const value = await fetchNasConfigValue(k);
    if (!value)
        return null;
    nasConfigCache.set(k, value);
    return value;
}
async function warmupNasConfig(keys) {
    for (const rawKey of keys) {
        const key = String(rawKey || '').trim();
        if (!key)
            continue;
        if (nasConfigCache.get(key))
            continue;
        const v = await getNasConfigValue(key);
        if (!v) {
            throw new Error(`nas-config missing required key: ${key}`);
        }
        nasConfigCache.set(key, v);
    }
}
/** @deprecated 已由 loadRuntimeConfig 一次性填充；保留空实现以免旧脚本 import 报错 */
async function hydrateProcessEnvFromNasConfig(_keys) {
    void _keys;
}
//# sourceMappingURL=nasConfigClient.js.map