"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.initNasAuthdJwtVerification = initNasAuthdJwtVerification;
exports.refreshNasAuthdJwksCache = refreshNasAuthdJwksCache;
exports.scheduleNasAuthdJwksRefresh = scheduleNasAuthdJwksRefresh;
exports.verifyNasAuthdAccessToken = verifyNasAuthdAccessToken;
const jsonwebtoken_1 = __importDefault(require("jsonwebtoken"));
const jwksRsa_1 = require("../utils/jwksRsa");
const unixSocketJson_1 = require("../utils/unixSocketJson");
const nasConfigClient_1 = require("./nasConfigClient");
const nasAuthdClient_2 = require("./nasAuthdClient");
/** 由 nas-config 提供，缺省 nas-authd */
let jwtIssuer = 'nas-authd';
let jwksPemByKid = null;
let jwksRefreshMs = 0;
let jwksPaths = ['/v1/jwks', '/jwks', '/v1/auth/jwks'];
/**
 * 仅从 service-registry -> nas-authd 拉取 /v1/jwks；签发方与密钥只在 authd。
 * JWT issuer / JWKS 刷新间隔从 nas-config 读取。
 */
async function initNasAuthdJwtVerification() {
    jwtIssuer = (await (0, nasConfigClient_1.getNasConfigValue)('NAS_AUTHD_JWT_ISS')) || 'nas-authd';
    const refreshRaw = await (0, nasConfigClient_1.getNasConfigValue)('NAS_AUTHD_JWKS_REFRESH_MS');
    const n = Number.parseInt(String(refreshRaw || '').trim(), 10);
    jwksRefreshMs = Number.isFinite(n) && n >= 10000 ? n : 0;
    const pathsRaw = (await (0, nasConfigClient_1.getNasConfigValue)('NAS_AUTHD_JWKS_PATHS')) || '';
    const parsedPaths = String(pathsRaw)
        .split(/[,\s]+/)
        .map(s => s.trim())
        .filter(Boolean)
        .map(s => (s.startsWith('/') ? s : `/${s}`));
    if (parsedPaths.length > 0) {
        jwksPaths = parsedPaths;
    }
    const socketPath = await (0, nasAuthdClient_2.getNasAuthdSocket)();
    if (!socketPath) {
        throw new Error('service-registry 未解析到 nas-authd，无法拉取 /v1/jwks');
    }
    await refreshJwksFromSocket(socketPath);
}
async function refreshJwksFromSocket(socketPath) {
    let lastErr = '';
    for (const path of jwksPaths) {
        const out = await (0, unixSocketJson_1.unixSocketJson)({
            socketPath,
            method: 'GET',
            path,
            timeoutMs: 10000,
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
    throw new Error(`拉取 JWKS 失败，已尝试: ${jwksPaths.join(', ')}，last=${lastErr}`);
}
/** 手动/定时刷新 JWKS */
async function refreshNasAuthdJwksCache() {
    const socketPath = await (0, nasAuthdClient_2.getNasAuthdSocket)();
    if (!socketPath) {
        throw new Error('无法解析 nas-authd socket，无法刷新 JWKS');
    }
    await refreshJwksFromSocket(socketPath);
}
function scheduleNasAuthdJwksRefresh() {
    if (jwksRefreshMs < 10000)
        return;
    setInterval(() => {
        refreshNasAuthdJwksCache().catch(err => console.error('[nas-authd JWKS] refresh failed:', err));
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
function verifyNasAuthdAccessToken(token) {
    const pem = selectPemForToken(token);
    if (!pem)
        return null;
    try {
        const decoded = jsonwebtoken_1.default.verify(token, pem, {
            algorithms: ['RS256'],
            issuer: jwtIssuer,
        });
        const userId = String(decoded.userId || decoded.sub || '').trim();
        if (!userId)
            return null;
        const role = decoded.role === 'admin' ? 'admin' : 'user';
        const capabilities = normalizeStringArray(decoded.capabilities);
        const scopes = normalizeStringArray(decoded.scopes);
        return {
            userId,
            username: String(decoded.username || decoded.email || userId),
            role,
            capabilities,
            scopes,
        };
    }
    catch {
        return null;
    }
}
function normalizeStringArray(value) {
    if (!Array.isArray(value))
        return [];
    const out = [];
    for (const item of value) {
        const s = String(item || '').trim();
        if (s && !out.includes(s))
            out.push(s);
    }
    return out;
}
//# sourceMappingURL=nasAuthdJwt.js.map