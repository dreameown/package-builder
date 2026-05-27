"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.resolveUserId = resolveUserId;
const env_1 = require("./env");
const nasAuthdJwks_1 = require("./nasAuthdJwks");
function headerFirst(v) {
    if (Array.isArray(v))
        return (v[0] || '').trim() || null;
    return (String(v || '').trim() || null);
}
function bearerToken(headers) {
    const raw = headerFirst(headers.authorization);
    if (!raw)
        return null;
    const m = raw.match(/^Bearer\s+(.+)$/i);
    return m ? String(m[1] || '').trim() || null : null;
}
function queryToken(url) {
    const raw = String(url || '');
    const i = raw.indexOf('?');
    if (i < 0)
        return null;
    try {
        const qs = raw.slice(i + 1);
        const u = new URLSearchParams(qs);
        const t = String(u.get('token') || '').trim();
        return t || null;
    }
    catch {
        return null;
    }
}
function userIdFromHeaders(headers) {
    if (!env_1.env.trustClientUserIdHeaders)
        return null;
    // Legacy/internal compatibility only. Public clients must authenticate with JWT.
    const candidates = [env_1.env.userIdHeader, 'x-ng-user-id', 'x_ng_user_id'];
    for (const key of candidates) {
        const fromHeader = headerFirst(headers[key]);
        if (fromHeader)
            return fromHeader;
    }
    return null;
}
function resolveUserId(headers, url) {
    const fromHeader = userIdFromHeaders(headers);
    if (fromHeader)
        return fromHeader;
    const token = bearerToken(headers) || queryToken(url);
    if (!token) {
        return 'anonymous';
    }
    return (0, nasAuthdJwks_1.verifyBearerUserId)(token);
}
