"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.compactVisibilityTokens = compactVisibilityTokens;
exports.resolveRequesterVisibilityTokens = resolveRequesterVisibilityTokens;
exports.resolveRequesterReadablePrefixes = resolveRequesterReadablePrefixes;
exports.invalidateVisibilityTokenCache = invalidateVisibilityTokenCache;
exports.visibilityTokenResolverStats = visibilityTokenResolverStats;
exports.visibilityTokensForFile = visibilityTokensForFile;
const db_2 = require("../database/db");
const nasLocalAclClient_1 = require("./nasLocalAclClient");
const permissionsService_1 = require("./permissionsService");
const tokenCache = new Map();
const inflight = new Map();
let lastStats = {
    cacheHits: 0,
    cacheMisses: 0,
    inflightHits: 0,
    invalidations: 0,
    lastUserId: '',
    lastTokenCount: 0,
    lastResolvedAt: 0,
};
function cacheTtlMs() {
    const n = Number(process.env.NAS_VISIBILITY_TOKEN_CACHE_TTL_MS || 5000);
    if (!Number.isFinite(n) || n < 0)
        return 5000;
    return Math.min(n, 60000);
}
function warnLargeTokenSet(userId, tokens) {
    const warnAt = Number(process.env.NAS_VISIBILITY_TOKEN_WARN_AT || 1000);
    if (Number.isFinite(warnAt) && warnAt > 0 && tokens.length > warnAt) {
        console.warn('[visibility] large requester token set', { userId, tokenCount: tokens.length });
    }
}
function normalizePathPrefix(p) {
    return String(p || '').trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
}
function addToken(out, token) {
    const t = String(token || '').trim();
    if (t)
        out.add(t);
}
function addReadablePathToken(out, rule) {
    const mask = Number(rule.mask || 0);
    if ((mask & permissionsService_1.Perm.Read) === 0)
        return;
    const prefix = normalizePathPrefix(String(rule.path_prefix || rule.pathPrefix || ''));
    if (!prefix)
        return;
    addToken(out, `p:${prefix}`);
}
function compactVisibilityTokens(tokens) {
    const nonPath = new Set();
    const paths = new Set();
    for (const token of tokens) {
        const t = String(token || '').trim();
        if (!t)
            continue;
        if (t.startsWith('p:')) {
            const p = normalizePathPrefix(t.slice(2));
            if (p)
                paths.add(p);
        }
        else {
            nonPath.add(t);
        }
    }
    const compactPaths = [];
    const sortedPaths = [...paths].sort((a, b) => a.length - b.length || a.localeCompare(b));
    for (const p of sortedPaths) {
        const covered = compactPaths.some(parent => p === parent || p.startsWith(parent + '/'));
        if (!covered)
            compactPaths.push(p);
    }
    return [...nonPath, ...compactPaths.map(p => `p:${p}`)].sort();
}
async function requesterTokensFromNasLocalAcl(userId, out) {
    const userRules = await (0, nasLocalAclClient_1.nasLocalAclListRules)({ principal_type: 'user', principal_name: userId });
    for (const rule of userRules)
        addReadablePathToken(out, rule);
    const groups = await (0, nasLocalAclClient_1.nasLocalAclListUserGroups)(userId);
    for (const group of groups) {
        addToken(out, `g:${group.name}`);
        const groupRules = await (0, nasLocalAclClient_1.nasLocalAclListRules)({ principal_type: 'group', principal_name: group.name });
        for (const rule of groupRules)
            addReadablePathToken(out, rule);
    }
}
async function requesterTokensFromSqlite(userId, out) {
    const userRules = await db_2.pathAclQueries.listByPrincipal('user', userId);
    for (const rule of userRules)
        addReadablePathToken(out, rule);
    const groups = (await db_2.groupQueries.listUserGroups(userId));
    const groupIds = groups.map(g => String(g.group_id || g.id || '').trim()).filter(Boolean);
    for (const groupId of groupIds)
        addToken(out, `g:${groupId}`);
    if (groupIds.length > 0) {
        const allGroups = await db_2.groupQueries.list();
        const byID = new Map(allGroups.map((g) => [String(g.id || '').trim(), String(g.name || '').trim()]));
        for (const groupId of groupIds)
            addToken(out, `g:${byID.get(groupId) || ''}`);
    }
    const groupRules = groupIds.length ? await db_2.pathAclQueries.listForPrincipals('group', groupIds) : [];
    for (const rule of groupRules)
        addReadablePathToken(out, rule);
}
async function resolveRequesterVisibilityTokens(userId) {
    const uid = String(userId || '').trim();
    const ttl = cacheTtlMs();
    const now = Date.now();
    if (ttl > 0) {
        const cached = tokenCache.get(uid);
        if (cached && cached.expiresAt > now) {
            lastStats.cacheHits += 1;
            return cached.tokens;
        }
        const pending = inflight.get(uid);
        if (pending) {
            lastStats.inflightHits += 1;
            return pending;
        }
    }
    lastStats.cacheMisses += 1;
    const work = resolveRequesterVisibilityTokensUncached(uid);
    if (ttl > 0)
        inflight.set(uid, work);
    try {
        const tokens = compactVisibilityTokens(await work);
        warnLargeTokenSet(uid, tokens);
        lastStats.lastUserId = uid;
        lastStats.lastTokenCount = tokens.length;
        lastStats.lastResolvedAt = Date.now();
        if (ttl > 0)
            tokenCache.set(uid, { tokens, expiresAt: Date.now() + ttl });
        return tokens;
    }
    finally {
        inflight.delete(uid);
    }
}
async function resolveRequesterReadablePrefixes(userId) {
    const tokens = await resolveRequesterVisibilityTokens(userId);
    return tokens
        .filter(t => t.startsWith('p:'))
        .map(t => normalizePathPrefix(t.slice(2)))
        .filter(Boolean);
}
async function resolveRequesterVisibilityTokensUncached(uid) {
    const out = new Set();
    addToken(out, 'public');
    addToken(out, 'legacy');
    if (uid)
        addToken(out, `u:${uid}`);
    try {
        if (uid && await (0, nasLocalAclClient_1.isNasLocalAclEnabled)()) {
            await requesterTokensFromNasLocalAcl(uid, out);
            return [...out].sort();
        }
    }
    catch (err) {
        console.warn('[visibility] nas-local-acl token resolution failed; fallback to sqlite ACL', err);
    }
    if (uid) {
        await requesterTokensFromSqlite(uid, out);
    }
    return [...out].sort();
}
function invalidateVisibilityTokenCache(userId) {
    const uid = String(userId || '').trim();
    if (uid) {
        tokenCache.delete(uid);
        lastStats.invalidations += 1;
        return;
    }
    tokenCache.clear();
    lastStats.invalidations += 1;
}
function visibilityTokenResolverStats() {
    return {
        ...lastStats,
        cacheSize: tokenCache.size,
        inflightSize: inflight.size,
        ttlMs: cacheTtlMs(),
    };
}
function visibilityTokensForFile(input) {
    const out = new Set();
    const owner = String(input.ownerUserId || '').trim();
    if (owner)
        addToken(out, `u:${owner}`);
    if (input.isPublic)
        addToken(out, 'public');
    const p = normalizePathPrefix(String(input.path || ''));
    if (p) {
        const parts = p.split('/').filter(Boolean);
        for (let i = 1; i <= parts.length; i += 1) {
            addToken(out, `p:${parts.slice(0, i).join('/')}`);
        }
    }
    for (const tok of input.extraTokens || [])
        addToken(out, tok);
    return [...out].sort();
}
//# sourceMappingURL=visibilityResolver.js.map