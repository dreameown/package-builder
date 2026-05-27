"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.env = void 0;
function envStr(name, fallback) {
    const v = process.env[name];
    if (!v)
        return fallback;
    const s = String(v).trim();
    return s || fallback;
}
function envInt(name, fallback) {
    const raw = process.env[name];
    if (!raw)
        return fallback;
    const n = Number.parseInt(String(raw).trim(), 10);
    return Number.isFinite(n) ? n : fallback;
}
function envBool(name, fallback) {
    const raw = process.env[name];
    if (raw === undefined || raw === null || String(raw).trim() === '')
        return fallback;
    return !/^(0|false|no|off)$/i.test(String(raw).trim());
}
exports.env = {
    port: envInt('PORT', 80),
    routingMode: envStr('ROUTING_MODE', 'auto'),
    // Must be >= max upload size; streaming proxy should not buffer in memory, but Fastify still
    // enforces bodyLimit for request parsing.
    bodyLimitBytes: envInt('BODY_LIMIT_BYTES', 11 * 1024 * 1024 * 1024),
    // User/service selection
    userIdHeader: envStr('USER_ID_HEADER', 'x-nas-user-id'),
    trustClientUserIdHeaders: envBool('TRUST_CLIENT_USER_ID_HEADERS', false),
    serviceHeader: envStr('SERVICE_HEADER', 'x-nas-service'),
    deviceIdHeader: envStr('DEVICE_ID_HEADER', 'x-nas-device-id'),
    portHeader: envStr('SERVICE_PORT_HEADER', 'x-nas-service-port'),
    // Host parsing
    baseDomain: envStr('BASE_DOMAIN', ''),
    hostSplitEnabled: envStr('HOST_SPLIT_ENABLED', 'true') !== 'false',
    // Cache
    routeCacheMs: envInt('ROUTE_CACHE_MS', 1500),
    upstreamTimeoutMs: envInt('UPSTREAM_TIMEOUT_MS', 60_000),
    deviceProxySharedSecret: envStr('GATEWAY_DEVICE_PROXY_SHARED_SECRET', 'change-me-device-proxy-secret'),
    // QoS (device-local config written by nas_all_in_one web_portal)
    qosStorePath: envStr('NAS_QOS_STORE_PATH', '/var/lib/nas/qos/qos.json'),
    /** 持久化 edge 路由片段（*.json），默认在用户数据区，与安装路径无关 */
    edgeProxyConfigDir: envStr('NAS_EDGE_PROXY_CONFIG_D', '/var/lib/nas/edge-proxy.d'),
    /** 扫描并重载合并配置的间隔（毫秒）；0 表示仅在启动与按需刷新（静态上游未命中时） */
    edgeProxyConfigScanMs: envInt('NAS_EDGE_PROXY_CONFIG_D_SCAN_MS', 10_000),
};
