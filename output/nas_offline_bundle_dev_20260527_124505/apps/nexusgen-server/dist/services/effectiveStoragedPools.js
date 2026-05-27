"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.getEffectiveStoragedPools = getEffectiveStoragedPools;
const path_2 = __importDefault(require("path"));
const nasStorageClient_1 = require("./nasStorageClient");
const storagedConfigService_1 = require("./storagedConfigService");
function normalizeId(v) {
    return String(v || '').trim();
}
function mountBasename(mountDir) {
    return path_2.default.basename(String(mountDir || '').replace(/\/+$/, ''));
}
function looksLikeLayout(v) {
    if (!v || typeof v !== 'object')
        return false;
    const x = v;
    return Array.isArray(x.pools) || typeof x.default_pool_id === 'string' || typeof x.single_pool_mode === 'boolean';
}
function normalizeRemoteLayout(remote) {
    if (!remote || typeof remote !== 'object')
        return null;
    const obj = remote;
    if (looksLikeLayout(obj))
        return obj;
    if (looksLikeLayout(obj.data))
        return obj.data;
    if (looksLikeLayout(obj.layout))
        return obj.layout;
    const data = obj.data;
    if (data) {
        if (looksLikeLayout(data.layout))
            return data.layout;
        if (looksLikeLayout(data.data))
            return data.data;
    }
    return obj;
}
function mergeRemoteAndLocalPools(remote, localPools) {
    const local = (0, storagedConfigService_1.enabledStoragedPools)(localPools);
    const remotePools = Array.isArray(remote.pools) ? remote.pools : [];
    const matchedLocal = new Set();
    const merged = [];
    for (const rp of remotePools) {
        const remoteId = normalizeId(rp?.pool_id);
        if (!remoteId)
            continue;
        let match = local.find(p => p.id === remoteId && !matchedLocal.has(p.id)) ||
            local.find(p => mountBasename(p.mountDir) === remoteId && !matchedLocal.has(p.id));
        if (!match && local.length === 1) {
            match = local[0];
        }
        if (!match) {
            continue;
        }
        matchedLocal.add(match.id);
        merged.push({
            ...match,
            id: remoteId,
            userHidden: rp?.user_hidden === true,
            enabled: true,
        });
    }
    for (const pool of local) {
        if (matchedLocal.has(pool.id))
            continue;
        merged.push(pool);
    }
    const defaultPoolId = normalizeId(remote.default_pool_id);
    if (defaultPoolId) {
        merged.sort((a, b) => {
            if (a.id === defaultPoolId)
                return -1;
            if (b.id === defaultPoolId)
                return 1;
            return 0;
        });
    }
    return merged;
}
async function getEffectiveStoragedPools() {
    const localPools = (0, storagedConfigService_1.loadStoragedPools)();
    const remote = normalizeRemoteLayout((await (0, nasStorageClient_1.fetchNasStorageLayoutRemote)()));
    if (!remote || typeof remote !== 'object') {
        return (0, storagedConfigService_1.enabledStoragedPools)(localPools);
    }
    const merged = mergeRemoteAndLocalPools(remote, localPools);
    return (0, storagedConfigService_1.enabledStoragedPools)(merged);
}
//# sourceMappingURL=effectiveStoragedPools.js.map