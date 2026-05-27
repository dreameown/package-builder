"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.matchServiceFromHeaderRoutes = matchServiceFromHeaderRoutes;
exports.isConfiguredStaticService = isConfiguredStaticService;
exports.loadMergedEdgeConfig = loadMergedEdgeConfig;
exports.loadServiceUpstreamsFromNasConfig = loadServiceUpstreamsFromNasConfig;
exports.warmRouteCache = warmRouteCache;
exports.resolveUpstream = resolveUpstream;
const edgeConfigDir_1 = require("./edgeConfigDir");
const env_1 = require("./env");
const nasSystemdClient_1 = require("./nasSystemdClient");
const serviceRegistryClient_1 = require("./serviceRegistryClient");
const unixSocketJson_1 = require("./unixSocketJson");
const cache = new Map();
const containerRouteIndex = new Map();
let indexWarmAt = 0;
let refreshInFlight = null;
/** 未命中 service_upstreams / 容器路由时的固定上游（与 defaults 里 web 一致）。 */
const defaultWebUpstream = { kind: 'tcp', host: '127.0.0.1', port: 81 };
/** 来自 nas-config GET /v1/config/nas_nexusgen_edge：service_upstreams + 可选 header_routes */
let serviceUpstreams = Object.create(null);
let headerRouteRules = [];
function headerFirstVal(v) {
    if (Array.isArray(v))
        return (v[0] || '').trim() || null;
    return (String(v || '').trim() || null);
}
function normalizeHeaderKey(name) {
    return String(name || '').trim().toLowerCase();
}
function getHeaderInsensitive(headers, name) {
    const want = normalizeHeaderKey(name);
    for (const [k, v] of Object.entries(headers)) {
        if (normalizeHeaderKey(k) === want) {
            return headerFirstVal(v);
        }
    }
    return null;
}
function ruleMatchesHeaderValue(rule, headerVal) {
    const v = headerVal.trim();
    if (rule.value !== undefined && String(rule.value) !== v) {
        return false;
    }
    if (rule.value_prefix !== undefined && !v.startsWith(String(rule.value_prefix))) {
        return false;
    }
    if (rule.value_contains !== undefined && !v.includes(String(rule.value_contains))) {
        return false;
    }
    // 若未指定任何 value 条件，则要求头存在且非空
    if (rule.value === undefined &&
        rule.value_prefix === undefined &&
        rule.value_contains === undefined) {
        return v.length > 0;
    }
    return true;
}
/**
 * 按 nas_nexusgen_edge.header_routes 解析目标 service（OTA 热更新，与 service_upstreams 同一次加载）。
 */
function matchServiceFromHeaderRoutes(headers) {
    for (const rule of headerRouteRules) {
        const h = String(rule.header || '').trim();
        if (!h)
            continue;
        const raw = getHeaderInsensitive(headers, h);
        if (raw === null)
            continue;
        if (ruleMatchesHeaderValue(rule, raw)) {
            return String(rule.service || '').trim().toLowerCase() || null;
        }
    }
    return null;
}
function isConfiguredStaticService(name) {
    const k = String(name || '').trim().toLowerCase();
    return k !== '' && Object.prototype.hasOwnProperty.call(serviceUpstreams, k);
}
function parseNasNexusgenEdgeModule(rawVal) {
    if (rawVal === null || rawVal === undefined) {
        throw new Error('edge: nas_nexusgen_edge.value 为空（请在 nas-config / OTA 写入 nas_nexusgen_edge 模块 JSON）');
    }
    let parsed;
    if (typeof rawVal === 'string') {
        const s = rawVal.trim();
        if (!s) {
            throw new Error('edge: nas_nexusgen_edge.value 为空字符串');
        }
        try {
            parsed = JSON.parse(s);
        }
        catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            throw new Error(`edge: nas_nexusgen_edge.value JSON 解析失败: ${msg}`);
        }
    }
    else if (typeof rawVal === 'object' && !Array.isArray(rawVal)) {
        parsed = rawVal;
    }
    else {
        throw new Error('edge: nas_nexusgen_edge.value 须为 JSON 对象或其字符串编码');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('edge: nas_nexusgen_edge 顶层必须是 JSON 对象');
    }
    return parsed;
}
async function fetchNasNexusgenEdgeJson() {
    const sock = await (0, serviceRegistryClient_1.resolveServiceSocket)('nas-config');
    if (!sock) {
        throw new Error('edge: nas-config 未在 service-registry 注册');
    }
    const out = await (0, unixSocketJson_1.unixSocketJson)({
        socketPath: sock,
        method: 'GET',
        path: `/v1/config/${encodeURIComponent('nas_nexusgen_edge')}`,
        timeoutMs: 3000,
    });
    if (out.status < 200 || out.status >= 300 || !out.data) {
        throw new Error(`edge: 读取 nas_nexusgen_edge 失败 HTTP ${out.status}`);
    }
    return parseNasNexusgenEdgeModule(out.data.value);
}
function parseServiceUpstreamsObject(su) {
    if (!su || typeof su !== 'object' || Array.isArray(su)) {
        throw new Error('edge: 缺少对象字段 service_upstreams');
    }
    const next = Object.create(null);
    for (const [k, v] of Object.entries(su)) {
        const key = String(k || '').trim().toLowerCase();
        if (!key || !v || typeof v !== 'object' || Array.isArray(v)) {
            continue;
        }
        const cfg = v;
        const socketPath = String(cfg.socket_path || '').trim();
        if (socketPath) {
            next[key] = { kind: 'unix', socketPath };
            continue;
        }
        const port = Number(cfg.port);
        if (!Number.isFinite(port) || port <= 0 || port > 65535)
            continue;
        const host = String(cfg.host || '127.0.0.1').trim() || '127.0.0.1';
        next[key] = { kind: 'tcp', host, port: Math.floor(port) };
    }
    return next;
}
function parseHeaderRoutesInput(rawHr) {
    if (rawHr === undefined || rawHr === null) {
        return [];
    }
    if (!Array.isArray(rawHr)) {
        throw new Error('edge: header_routes 必须是数组');
    }
    const parsed = [];
    for (const item of rawHr) {
        if (!item || typeof item !== 'object' || Array.isArray(item))
            continue;
        const o = item;
        const header = String(o.header || '').trim();
        const service = String(o.service || '').trim();
        if (!header || !service)
            continue;
        const pr = Number(o.priority);
        parsed.push({
            header,
            service,
            value: o.value !== undefined ? String(o.value) : undefined,
            value_prefix: o.value_prefix !== undefined ? String(o.value_prefix) : undefined,
            value_contains: o.value_contains !== undefined ? String(o.value_contains) : undefined,
            priority: Number.isFinite(pr) ? pr : 0,
        });
    }
    parsed.sort((a, b) => (b.priority || 0) - (a.priority || 0));
    return parsed;
}
/** 上游表仅信任 nas-config 下发的 nas_nexusgen_edge（含 nas_all_in_one Provider 注入）；不在此进程重复默认端口。 */
function applyMergedEdgeModule(mod) {
    const upstreams = parseServiceUpstreamsObject(mod.service_upstreams);
    if (Object.keys(upstreams).length === 0) {
        throw new Error('edge: service_upstreams 为空或无任何合法配置');
    }
    serviceUpstreams = upstreams;
    headerRouteRules = parseHeaderRoutesInput(mod.header_routes);
    cache.clear();
}
/**
 * 合并 nas-config(nas_nexusgen_edge) 与 NAS_EDGE_PROXY_CONFIG_D 下 *.json 片段后应用。
 */
async function loadMergedEdgeConfig() {
    const base = await fetchNasNexusgenEdgeJson();
    const dir = String(env_1.env.edgeProxyConfigDir || '').trim();
    const fragments = dir ? await (0, edgeConfigDir_1.readEdgeConfigFragments)(dir) : [];
    const merged = (0, edgeConfigDir_1.mergeNasEdgeWithFragments)(base, fragments);
    applyMergedEdgeModule(merged);
}
/** @deprecated 使用 loadMergedEdgeConfig */
async function loadServiceUpstreamsFromNasConfig() {
    await loadMergedEdgeConfig();
}
/**
 * 解析静态上游；若当前内存表无该 service，再从 nas-config 整表拉取一次后重试。
 */
async function resolveStaticUpstream(service) {
    const k = String(service || '').trim().toLowerCase();
    if (!k)
        return null;
    let up = serviceUpstreams[k];
    if (up)
        return up;
    await loadMergedEdgeConfig();
    up = serviceUpstreams[k];
    return up || null;
}
function cacheKey(k) {
    return [k.userId, k.service, k.deviceId || ''].join('|');
}
function indexKey(service, userId, deviceId) {
    return [service, userId, deviceId || ''].join('|');
}
function parsePortLabel(labels, key) {
    const raw = String(labels?.[key] || '').trim();
    if (!raw)
        return null;
    const n = Number.parseInt(raw, 10);
    if (!Number.isFinite(n) || n <= 0 || n > 65535)
        return null;
    return n;
}
async function rebuildContainerRouteIndex() {
    const containers = await (0, nasSystemdClient_1.listContainers)(false);
    const next = new Map();
    for (const c of containers) {
        const labels = c.labels || {};
        const service = String(labels['com.nexusgen.store.app_id'] || '').trim();
        const userId = String(labels['com.nexusgen.store.user_id'] || '').trim();
        if (!service || !userId)
            continue;
        const ip = String(c.ip_address || '').trim();
        if (!ip)
            continue;
        const port = parsePortLabel(labels, 'com.nexusgen.store.web_port') ||
            parsePortLabel(labels, 'com.nexusgen.store.port') ||
            null;
        if (!port)
            continue;
        const deviceId = String(labels['com.nexusgen.store.device_id'] || '').trim() || undefined;
        next.set(indexKey(service, userId, deviceId), { ip, port });
        const noDevKey = indexKey(service, userId);
        if (!next.has(noDevKey))
            next.set(noDevKey, { ip, port });
    }
    containerRouteIndex.clear();
    for (const [k, v] of next)
        containerRouteIndex.set(k, v);
    indexWarmAt = Date.now();
}
async function refreshContainerRouteIndexIfNeeded(force = false) {
    const stale = Date.now() - indexWarmAt > env_1.env.routeCacheMs;
    if (!force && !stale && containerRouteIndex.size > 0)
        return;
    if (refreshInFlight)
        return refreshInFlight;
    refreshInFlight = rebuildContainerRouteIndex().finally(() => {
        refreshInFlight = null;
    });
    return refreshInFlight;
}
function lookupContainerIndexed(k) {
    const exact = containerRouteIndex.get(indexKey(k.service, k.userId, k.deviceId));
    if (exact)
        return exact;
    const byUser = containerRouteIndex.get(indexKey(k.service, k.userId));
    if (byUser)
        return byUser;
    return null;
}
async function warmRouteCache() {
    await loadMergedEdgeConfig();
    await refreshContainerRouteIndexIfNeeded(true);
}
async function resolveUpstream(k) {
    const ck = cacheKey(k);
    const now = Date.now();
    const hit = cache.get(ck);
    if (hit && hit.expiresAt > now)
        return hit.upstream;
    const staticUpstream = await resolveStaticUpstream(k.service);
    if (staticUpstream) {
        cache.set(ck, { expiresAt: now + env_1.env.routeCacheMs, upstream: staticUpstream });
        return staticUpstream;
    }
    await refreshContainerRouteIndexIfNeeded(false);
    let dyn = lookupContainerIndexed(k);
    if (!dyn) {
        await refreshContainerRouteIndexIfNeeded(true);
        dyn = lookupContainerIndexed(k);
    }
    if (dyn) {
        const upstream = {
            kind: 'tcp',
            host: dyn.ip,
            port: (k.portHint && Number.isFinite(k.portHint) ? k.portHint : null) || dyn.port,
        };
        cache.set(ck, { expiresAt: now + env_1.env.routeCacheMs, upstream });
        return upstream;
    }
    const web = serviceUpstreams['web'];
    const fallback = web || defaultWebUpstream;
    cache.set(ck, { expiresAt: now + env_1.env.routeCacheMs, upstream: fallback });
    return fallback;
}
