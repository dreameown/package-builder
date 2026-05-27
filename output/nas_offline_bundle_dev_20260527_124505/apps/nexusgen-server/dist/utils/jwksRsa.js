"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.parseJwksToPemByKid = parseJwksToPemByKid;
const crypto_1 = require("crypto");
/**
 * 将 nas-authd 返回的 JWKS 转为 kid -> PEM(spki) 映射（仅 RSA / RS256）。
 */
function parseJwksToPemByKid(body) {
    const out = new Map();
    if (!body || typeof body !== 'object')
        return out;
    const keys = body.keys;
    if (!Array.isArray(keys))
        return out;
    for (const raw of keys) {
        if (!raw || typeof raw !== 'object')
            continue;
        const jwk = raw;
        if (String(jwk.kty || '') !== 'RSA')
            continue;
        const kid = String(jwk.kid || '').trim();
        if (!kid)
            continue;
        try {
            const key = (0, crypto_1.createPublicKey)({ key: jwk, format: 'jwk' });
            const pem = key.export({ type: 'spki', format: 'pem' });
            if (typeof pem === 'string')
                out.set(kid, pem);
        }
        catch {
            continue;
        }
    }
    return out;
}
//# sourceMappingURL=jwksRsa.js.map