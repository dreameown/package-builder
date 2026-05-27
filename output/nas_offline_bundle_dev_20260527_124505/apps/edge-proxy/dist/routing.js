"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.buildRouteKey = buildRouteKey;
const env_1 = require("./env");
const routeResolver_1 = require("./routeResolver");
const userAuth_1 = require("./userAuth");
function headerFirst(v) {
    if (Array.isArray(v))
        return (v[0] || '').trim() || null;
    return (String(v || '').trim() || null);
}
function parsePort(v) {
    if (!v)
        return null;
    const n = Number.parseInt(v, 10);
    if (!Number.isFinite(n) || n <= 0 || n > 65535)
        return null;
    return n;
}
function defaultServiceFromUrl(url) {
    const p = String(url || '');
    if (p.startsWith('/hls/') ||
        p.startsWith('/direct') ||
        p.startsWith('/remux') ||
        p.startsWith('/audio-transcode') ||
        p.startsWith('/stream') ||
        p.startsWith('/subtitle')) {
        return 'playback-control';
    }
    // 浏览器 / PWA：下载与缩略图走 nexusgen /api/fs/*（服务端再调 file-gateway UDS）；勿把此类 URL 指到 file-gateway 直连（edge 未做路径改写）。
    if (p.startsWith('/api/fs/'))
        return 'api';
    if (p.startsWith('/api/v1/files/') || p.startsWith('/v1/files/'))
        return 'file-gateway';
    if (p.startsWith('/api/ai/chat/stream'))
        return 'llm';
    if (p.startsWith('/api/ai/chat/tool'))
        return 'api';
    if (p.startsWith('/api/ai/'))
        return 'api';
    if (p.startsWith('/api'))
        return 'api';
    return 'web';
}
function resolveByHeader(headers, portHint) {
    const fromEdgeConfig = (0, routeResolver_1.matchServiceFromHeaderRoutes)(headers);
    const fromPrimaryHeader = headerFirst(headers[env_1.env.serviceHeader]);
    const service = fromEdgeConfig || fromPrimaryHeader;
    if (!service)
        return null;
    const svc = String(service || '').trim().toLowerCase();
    if (!svc)
        return null;
    const deviceId = headerFirst(headers[env_1.env.deviceIdHeader]) || undefined;
    return { service: svc, deviceId, portHint };
}
/**
 * 显式 header 表达调用方意图，优先级高于 URL 推导。
 * 无 header 时才按 URL 推导 api / file-gateway / playback-control / web。
 */
async function buildRouteKey(input) {
    const userId = (0, userAuth_1.resolveUserId)(input.headers, input.url);
    const byHeaderPort = parsePort(headerFirst(input.headers[env_1.env.portHeader]));
    const portHint = byHeaderPort || undefined;
    let extra = resolveByHeader(input.headers, portHint);
    if (!extra) {
        await (0, routeResolver_1.loadMergedEdgeConfig)();
        extra = resolveByHeader(input.headers, portHint);
    }
    if (extra) {
        return { userId, ...extra };
    }
    return { userId, service: defaultServiceFromUrl(input.url), portHint };
}
