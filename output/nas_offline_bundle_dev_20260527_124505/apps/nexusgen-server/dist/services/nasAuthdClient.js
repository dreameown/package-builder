"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getNasAuthdSocket = getNasAuthdSocket;
exports.isNasAuthdEnabled = isNasAuthdEnabled;
exports.nasAuthdVerifyByEmail = nasAuthdVerifyByEmail;
exports.nasAuthdCreateSession = nasAuthdCreateSession;
exports.nasAuthdUserInfo = nasAuthdUserInfo;
exports.nasAuthdListUsers = nasAuthdListUsers;
exports.nasAuthdJson = nasAuthdJson;
exports.nasAuthdUpsertUser = nasAuthdUpsertUser;
exports.nasAuthdPatchUser = nasAuthdPatchUser;
exports.nasAuthdDeleteUser = nasAuthdDeleteUser;
const unixSocketJson_1 = require("../utils/unixSocketJson");
const serviceRegistryClient_1 = require("./serviceRegistryClient");
async function getNasAuthdSocket() {
    // 统一通过 service-registry 解析 nas-authd 的 unix socket。
    return (await (0, serviceRegistryClient_1.resolveServiceSocket)('nas-authd')) || '';
}
async function isNasAuthdEnabled() {
    const socket = await getNasAuthdSocket();
    return Boolean(socket);
}
/** 仅验密（如 WebDAV），仍走 nas-authd，由其对上游 password-auth 代理 /v1/users/verify */
async function nasAuthdVerifyByEmail(email, password) {
    const socketPath = await getNasAuthdSocket();
    if (!socketPath)
        throw new Error('nas-authd socket not resolved via service discovery');
    const out = await (0, unixSocketJson_1.unixSocketJson)({
        socketPath,
        method: 'POST',
        path: '/v1/users/verify',
        body: { email, password },
        timeoutMs: 5000,
    });
    if (out.status < 200 || out.status >= 300) {
        throw new Error(`nas-authd verify failed with status ${out.status}: ${out.rawText || ''}`.trim());
    }
    return (out.data ?? {});
}
/**
 * 登录会话：由 nas-authd 验密并签发 JWT（本服务不再签发）。
 */
async function nasAuthdCreateSession(email, password) {
    const socketPath = await getNasAuthdSocket();
    if (!socketPath)
        throw new Error('nas-authd socket not resolved via service discovery');
    const out = await (0, unixSocketJson_1.unixSocketJson)({
        socketPath,
        method: 'POST',
        path: '/v1/sessions',
        body: { email, password },
        timeoutMs: 5000,
    });
    if (out.status < 200 || out.status >= 300) {
        let msg = `nas-authd session failed with status ${out.status}`;
        const d = out.data;
        if (d?.error)
            msg = d.error;
        else if (out.rawText)
            msg = `${msg}: ${out.rawText || ''}`.trim();
        throw new Error(msg);
    }
    return (out.data ?? {});
}
async function nasAuthdUserInfo(userId) {
    const socketPath = await getNasAuthdSocket();
    if (!socketPath)
        throw new Error('nas-authd socket not resolved via service discovery');
    const out = await (0, unixSocketJson_1.unixSocketJson)({
        socketPath,
        method: 'GET',
        path: `/v1/users/info?user_id=${encodeURIComponent(userId)}`,
        timeoutMs: 5000,
    });
    if (out.status < 200 || out.status >= 300) {
        throw new Error(`nas-authd user info failed with status ${out.status}: ${out.rawText || ''}`.trim());
    }
    return (out.data ?? {});
}
async function nasAuthdListUsers(q) {
    const socketPath = await getNasAuthdSocket();
    if (!socketPath)
        throw new Error('nas-authd socket not resolved via service discovery');
    const qs = q ? `?q=${encodeURIComponent(q)}` : '';
    const out = await (0, unixSocketJson_1.unixSocketJson)({
        socketPath,
        method: 'GET',
        path: `/v1/users${qs}`,
        timeoutMs: 5000,
    });
    if (out.status < 200 || out.status >= 300) {
        throw new Error(`nas-authd list users failed with status ${out.status}: ${out.rawText || ''}`.trim());
    }
    return (out.data ?? { users: [], total: 0 });
}
async function nasAuthdJson(method, path, body, timeoutMs = 5000, headers) {
    const socketPath = await getNasAuthdSocket();
    if (!socketPath)
        throw new Error('nas-authd socket not resolved via service discovery');
    const out = await (0, unixSocketJson_1.unixSocketJson)({
        socketPath,
        method,
        path,
        headers,
        body,
        timeoutMs,
    });
    if (out.status < 200 || out.status >= 300) {
        const d = out.data;
        throw new Error(d?.error || out.rawText || `nas-authd ${method} ${path} failed with status ${out.status}`);
    }
    return (out.data ?? {});
}
async function nasAuthdUpsertUser(input) {
    const socketPath = await getNasAuthdSocket();
    if (!socketPath)
        throw new Error('nas-authd socket not resolved via service discovery');
    const out = await (0, unixSocketJson_1.unixSocketJson)({
        socketPath,
        method: 'POST',
        path: '/v1/users',
        body: input,
        timeoutMs: 5000,
    });
    if (out.status < 200 || out.status >= 300) {
        throw new Error(`nas-authd upsert user failed with status ${out.status}: ${out.rawText || ''}`.trim());
    }
    return (out.data ?? {});
}
async function nasAuthdPatchUser(input) {
    const socketPath = await getNasAuthdSocket();
    if (!socketPath)
        throw new Error('nas-authd socket not resolved via service discovery');
    const out = await (0, unixSocketJson_1.unixSocketJson)({
        socketPath,
        method: 'PATCH',
        path: '/v1/users',
        body: input,
        timeoutMs: 5000,
    });
    if (out.status < 200 || out.status >= 300) {
        throw new Error(`nas-authd patch user failed with status ${out.status}: ${out.rawText || ''}`.trim());
    }
    return (out.data ?? {});
}
async function nasAuthdDeleteUser(userId) {
    const socketPath = await getNasAuthdSocket();
    if (!socketPath)
        throw new Error('nas-authd socket not resolved via service discovery');
    const out = await (0, unixSocketJson_1.unixSocketJson)({
        socketPath,
        method: 'DELETE',
        path: `/v1/users?user_id=${encodeURIComponent(userId)}`,
        timeoutMs: 5000,
    });
    if (out.status < 200 || out.status >= 300) {
        throw new Error(`nas-authd delete user failed with status ${out.status}: ${out.rawText || ''}`.trim());
    }
    return (out.data ?? {});
}
//# sourceMappingURL=nasAuthdClient.js.map