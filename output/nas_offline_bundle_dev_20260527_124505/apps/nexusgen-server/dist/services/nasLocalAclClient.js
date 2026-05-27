"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getNasLocalAclSocket = getNasLocalAclSocket;
exports.isNasLocalAclEnabled = isNasLocalAclEnabled;
exports.nasLocalAclCheck = nasLocalAclCheck;
exports.nasLocalAclProvisionUser = nasLocalAclProvisionUser;
exports.nasLocalAclListUserGroups = nasLocalAclListUserGroups;
exports.nasLocalAclListRules = nasLocalAclListRules;
exports.nasLocalAclUpsertRule = nasLocalAclUpsertRule;
const unixSocketJson_1 = require("../utils/unixSocketJson");
const serviceRegistryClient_1 = require("./serviceRegistryClient");
/**
 * nas_all_in_one 本地 ACL 服务（推荐通过 service discovery + unix socket 访问）
 *
 * 服务名约定：nas-local-acl
 * - 由系统的 service-registry 提供 socket 路径解析
 * - socket 上跑的是 HTTP/JSON（与 unixSocketJson 兼容）
 */
async function getNasLocalAclSocket() {
    return (await (0, serviceRegistryClient_1.resolveServiceSocket)('nas-local-acl')) || '';
}
async function isNasLocalAclEnabled() {
    const s = await getNasLocalAclSocket();
    return Boolean(s);
}
async function nasLocalAclCheck(input) {
    const socketPath = await getNasLocalAclSocket();
    if (!socketPath)
        throw new Error('nas-local-acl socket not resolved via service discovery');
    const out = await (0, unixSocketJson_1.unixSocketJson)({
        socketPath,
        method: 'POST',
        path: '/api/local/acl/check',
        body: input,
        timeoutMs: 5000,
    });
    if (out.status < 200 || out.status >= 300) {
        throw new Error(`nas-local-acl check failed with status ${out.status}: ${out.rawText || ''}`.trim());
    }
    const data = (out.data ?? {});
    return {
        ok: Boolean(data.ok),
        mask: Number(data.mask ?? 0),
        matched_prefix: data.matched_prefix ? String(data.matched_prefix) : undefined,
    };
}
async function nasLocalAclProvisionUser(input) {
    const socketPath = await getNasLocalAclSocket();
    if (!socketPath)
        throw new Error('nas-local-acl socket not resolved via service discovery');
    const out = await (0, unixSocketJson_1.unixSocketJson)({
        socketPath,
        method: 'POST',
        path: '/api/local/provision/user',
        body: input,
        timeoutMs: 10000,
    });
    if (out.status < 200 || out.status >= 300) {
        throw new Error(`nas-local-acl provision user failed with status ${out.status}: ${out.rawText || ''}`.trim());
    }
}
async function nasLocalAclListUserGroups(userName) {
    const socketPath = await getNasLocalAclSocket();
    if (!socketPath)
        throw new Error('nas-local-acl socket not resolved via service discovery');
    const out = await (0, unixSocketJson_1.unixSocketJson)({
        socketPath,
        method: 'GET',
        path: `/api/local/users/groups?user_name=${encodeURIComponent(userName)}`,
        timeoutMs: 5000,
    });
    if (out.status < 200 || out.status >= 300) {
        throw new Error(`nas-local-acl groups failed with status ${out.status}: ${out.rawText || ''}`.trim());
    }
    const groups = Array.isArray(out.data?.groups) ? out.data.groups : [];
    return groups
        .map((g) => ({ id: Number(g?.id || 0), name: String(g?.name || '').trim() }))
        .filter((g) => g.id > 0 && g.name);
}
async function nasLocalAclListRules(input) {
    const socketPath = await getNasLocalAclSocket();
    if (!socketPath)
        throw new Error('nas-local-acl socket not resolved via service discovery');
    const qs = new URLSearchParams({
        principal_type: input.principal_type,
        principal_name: input.principal_name,
    });
    const out = await (0, unixSocketJson_1.unixSocketJson)({
        socketPath,
        method: 'GET',
        path: `/api/local/acl/rules?${qs.toString()}`,
        timeoutMs: 5000,
    });
    if (out.status < 200 || out.status >= 300) {
        throw new Error(`nas-local-acl rules failed with status ${out.status}: ${out.rawText || ''}`.trim());
    }
    const rules = Array.isArray(out.data?.rules) ? out.data.rules : [];
    return rules
        .map((r) => ({ path_prefix: String(r?.path_prefix || '').trim(), mask: Number(r?.mask || 0) }))
        .filter((r) => r.path_prefix);
}
async function nasLocalAclUpsertRule(input) {
    const socketPath = await getNasLocalAclSocket();
    if (!socketPath)
        throw new Error('nas-local-acl socket not resolved via service discovery');
    const out = await (0, unixSocketJson_1.unixSocketJson)({
        socketPath,
        method: 'POST',
        path: '/api/local/acl/rules',
        body: input,
        timeoutMs: 5000,
    });
    if (out.status < 200 || out.status >= 300) {
        throw new Error(`nas-local-acl upsert rule failed with status ${out.status}: ${out.rawText || ''}`.trim());
    }
}
//# sourceMappingURL=nasLocalAclClient.js.map