"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.authMiddleware = authMiddleware;
exports.userCapabilities = userCapabilities;
exports.hasAnyCapability = hasAnyCapability;
exports.requireAnyCapability = requireAnyCapability;
exports.requireCapabilityByMethod = requireCapabilityByMethod;
exports.optionalAuthMiddleware = optionalAuthMiddleware;
exports.adminMiddleware = adminMiddleware;
const crypto_1 = require("crypto");
const nasAuthdJwt_1 = require("../services/nasAuthdJwt");
/**
 * 认证中间件 - 验证 JWT Token
 * 支持两种方式传递 token：
 * 1. Authorization Header: Bearer <token>
 * 2. URL 查询参数: ?token=<token> (用于图片等资源直接访问)
 */
function authMiddleware(req, res, next) {
    let token;
    // 优先从 Authorization Header 获取
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
        token = authHeader.substring(7);
    }
    // 如果 Header 中没有，尝试从 URL 查询参数获取
    if (!token && req.query.token) {
        token = req.query.token;
    }
    const gatewayPayload = verifyTrustedGatewayUser(req);
    if (!token && !gatewayPayload) {
        res.status(401).json({ error: '未提供认证令牌' });
        return;
    }
    const payload = token ? (0, nasAuthdJwt_1.verifyNasAuthdAccessToken)(token) : null;
    if (payload) {
        req.user = payload;
        next();
        return;
    }
    if (gatewayPayload) {
        req.user = gatewayPayload;
        next();
        return;
    }
    res.status(401).json({ error: '认证令牌无效或已过期' });
}
function userCapabilities(user) {
    const values = [
        ...(Array.isArray(user?.capabilities) ? user.capabilities : []),
        ...(Array.isArray(user?.scopes) ? user.scopes : []),
    ];
    return new Set(values.map(v => String(v || '').trim()).filter(Boolean));
}
function hasAnyCapability(user, required) {
    if (!user)
        return false;
    if (user.role === 'admin')
        return true;
    const caps = userCapabilities(user);
    if (caps.has('system_admin'))
        return true;
    return required.some(scope => caps.has(scope));
}
function requireAnyCapability(required) {
    return (req, res, next) => {
        if (hasAnyCapability(req.user, required)) {
            next();
            return;
        }
        res.status(403).json({
            error: '权限不足',
            required,
        });
    };
}
function requireCapabilityByMethod(policy) {
    return (req, res, next) => {
        const required = policy[req.method.toUpperCase()];
        if (!required || required.length === 0 || hasAnyCapability(req.user, required)) {
            next();
            return;
        }
        res.status(403).json({
            error: '权限不足',
            required,
        });
    };
}
/**
 * 可选认证中间件 - 如果有 Token 则验证，没有也放行
 */
function optionalAuthMiddleware(req, _res, next) {
    const gatewayPayload = verifyTrustedGatewayUser(req);
    if (gatewayPayload) {
        req.user = gatewayPayload;
        next();
        return;
    }
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
        const token = authHeader.substring(7);
        const payload = (0, nasAuthdJwt_1.verifyNasAuthdAccessToken)(token);
        if (payload) {
            req.user = payload;
        }
    }
    next();
}
function verifyTrustedGatewayUser(req) {
    const proxyMark = String(req.headers['x-ng-gateway-proxy'] || '').trim();
    const tsRaw = String(req.headers['x-ng-gateway-ts'] || '').trim();
    const nonce = String(req.headers['x-ng-gateway-nonce'] || '').trim();
    const sig = String(req.headers['x-ng-gateway-sig'] || '').trim();
    const deviceId = String(req.headers['x-ng-device-id'] || '').trim();
    const userId = String(req.headers['x-ng-user-id'] || '').trim();
    const role = String(req.headers['x-ng-user-role'] || '').trim() === 'admin' ? 'admin' : 'user';
    if (proxyMark !== '1' || !tsRaw || !nonce || !sig || !deviceId || !userId) {
        return null;
    }
    const ts = Number(tsRaw);
    if (!Number.isFinite(ts))
        return null;
    // 5 分钟有效窗口，防止重放攻击。
    if (Math.abs(Date.now() - ts) > 5 * 60 * 1000)
        return null;
    const secret = process.env.GATEWAY_DEVICE_PROXY_SHARED_SECRET || 'change-me-device-proxy-secret';
    const path = req.originalUrl || req.url || '/';
    const base = `${deviceId}|${ts}|${nonce}|${req.method}|${path}`;
    const expected = (0, crypto_1.createHmac)('sha256', secret).update(base).digest('hex');
    try {
        const ok = (0, crypto_1.timingSafeEqual)(Buffer.from(sig, 'utf8'), Buffer.from(expected, 'utf8'));
        if (!ok)
            return null;
    }
    catch {
        return null;
    }
    const capabilities = parseHeaderList(String(req.headers['x-ng-user-capabilities'] || ''));
    const scopes = parseHeaderList(String(req.headers['x-ng-user-scopes'] || ''));
    return {
        userId,
        username: userId,
        role,
        capabilities,
        scopes,
    };
}
function parseHeaderList(raw) {
    return raw
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
}
/**
 * 管理员权限中间件 - 必须是管理员才能访问
 */
function adminMiddleware(req, res, next) {
    if (!req.user) {
        res.status(401).json({ error: '未认证' });
        return;
    }
    if (req.user.role !== 'admin' && !hasAnyCapability(req.user, ['system_admin'])) {
        res.status(403).json({ error: '需要管理员权限' });
        return;
    }
    next();
}
//# sourceMappingURL=authMiddleware.js.map