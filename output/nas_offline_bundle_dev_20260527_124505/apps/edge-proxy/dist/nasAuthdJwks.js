"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.initNasAuthdJwksForEdge = initNasAuthdJwksForEdge;
exports.scheduleNasAuthdJwksRefreshEdge = scheduleNasAuthdJwksRefreshEdge;
exports.verifyBearerUserId = verifyBearerUserId;
const jsonwebtoken_1 = __importDefault(require("jsonwebtoken"));
const nasConfigClient_1 = require("./nasConfigClient");
const jwksRsa_1 = require("./jwksRsa");
const serviceRegistryClient_1 = require("./serviceRegistryClient");
const unixSocketJson_1 = require("./unixSocketJson");
/** 来自 nas-config，缺省 nas-authd */
let resolvedIssuer = 'nas-authd';
let jwksPemByKid = null;
let jwksRefreshMs = 0;
let cachedAuthdSocket = null;
let jwksPaths = ['/v1/jwks', '/jwks', '/v1/auth/jwks'];
async function refreshFromSocket(socketPath) {
    let lastErr = '';
    for (const path of jwksPaths) {
        const out = await (0, unixSocketJson_1.unixSocketJson)({
            socketPath,
            method: 'GET',
            path,
            timeoutMs: 10_000,
        });
        if (out.status >= 200 && out.status < 300 && out.data) {
            const map = (0, jwksRsa_1.parseJwksToPemByKid)(out.data);
            if (map.size > 0) {
                jwksPemByKid = map;
                return;
            }
            lastErr = `path=${path} parsed no RSA keys`;
            continue;
        }
        lastErr = `path=${path} status=${out.status} raw=${(out.rawText || '').slice(0, 200)}`;
    }
    throw new Error(`GET JWKS failed, tried: ${jwksPaths.join(', ')}, last=${lastErr}`);
}
async function initNasAuthdJwksForEdge() {
    resolvedIssuer = (await (0, nasConfigClient_1.getNasConfigValue)('NAS_AUTHD_JWT_ISS')) || 'nas-authd';
    const refreshRaw = await (0, nasConfigClient_1.getNasConfigValue)('NAS_AUTHD_JWKS_REFRESH_MS');
    const n = Number.parseInt(String(refreshRaw || '').trim(), 10);
    jwksRefreshMs = Number.isFinite(n) && n >= 10_000 ? n : 0;
    const pathsRaw = (await (0, nasConfigClient_1.getNasConfigValue)('NAS_AUTHD_JWKS_PATHS')) || '';
    const parsedPaths = String(pathsRaw)
        .split(/[,\s]+/)
        .map(s => s.trim())
        .filter(Boolean)
        .map(s => (s.startsWith('/') ? s : `/${s}`));
    if (parsedPaths.length > 0) {
        jwksPaths = parsedPaths;
    }
    const sock = await (0, serviceRegistryClient_1.resolveServiceSocket)('nas-authd');
    if (!sock) {
        // 方案 A：严格鉴权模式。启动阶段必须拿到可用 JWKS，否则直接失败，让进程管理器重试拉起。
        throw new Error('[edge-proxy] service-registry 未解析到 nas-authd，无法初始化 JWKS（严格鉴权模式）');
    }
    cachedAuthdSocket = sock;
    // 方案 A：严格鉴权模式。启动阶段必须拿到可用 JWKS，否则直接失败，让进程管理器重试拉起。
    await refreshFromSocket(sock);
}
function scheduleNasAuthdJwksRefreshEdge() {
    if (jwksRefreshMs < 10_000 || !cachedAuthdSocket)
        return;
    setInterval(() => {
        refreshFromSocket(cachedAuthdSocket).catch(err => console.error('[edge-proxy] JWKS refresh failed:', err));
    }, jwksRefreshMs);
}
function selectPemForToken(token) {
    const map = jwksPemByKid;
    if (!map || map.size === 0)
        return null;
    const decoded = jsonwebtoken_1.default.decode(token, { complete: true });
    if (!decoded || typeof decoded === 'string')
        return null;
    const kid = decoded.header.kid;
    if (kid && map.has(String(kid))) {
        return map.get(String(kid)) ?? null;
    }
    return map.values().next().value ?? null;
}
function verifyBearerUserId(token) {
    const pem = selectPemForToken(token);
    if (!pem)
        return 'anonymous';
    try {
        const payload = jsonwebtoken_1.default.verify(token, pem, {
            algorithms: ['RS256'],
            issuer: resolvedIssuer,
        });
        const userId = String(payload?.userId || payload?.sub || '').trim();
        return userId || 'anonymous';
    }
    catch {
        return 'anonymous';
    }
}
