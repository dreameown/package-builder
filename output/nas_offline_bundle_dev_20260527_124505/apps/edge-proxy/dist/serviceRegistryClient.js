"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.getRegistrySocketPath = getRegistrySocketPath;
exports.resolveServiceSocket = resolveServiceSocket;
const unixSocketJson_1 = require("./unixSocketJson");
const DEFAULT_TTL_MS = (() => {
    const n = Number(process.env.NAS_SERVICE_REGISTRY_TTL_MS);
    return Number.isFinite(n) && n > 0 ? n : 60 * 60 * 1000;
})();
let cache = Object.create(null);
function getFromCache(serviceName) {
    const now = Date.now();
    const entry = cache[serviceName];
    if (!entry)
        return null;
    if (entry.expiresAt <= now) {
        delete cache[serviceName];
        return null;
    }
    return entry.socketPath;
}
function setCache(serviceName, socketPath) {
    cache[serviceName] = {
        socketPath,
        expiresAt: Date.now() + DEFAULT_TTL_MS,
    };
}
/** 仅 bootstrap：与 nexusgen server 一致，由 nas_all_in_one 注入 service-registry Unix socket */
function getRegistrySocketPath() {
    const v = process.env.NAS_SERVICE_REGISTRY_SOCKET;
    return v && String(v).trim() ? String(v).trim() : null;
}
async function resolveServiceSocketOnce(serviceName) {
    const registrySocket = getRegistrySocketPath();
    if (!registrySocket)
        return null;
    const out = await (0, unixSocketJson_1.unixSocketJson)({
        socketPath: registrySocket,
        method: 'GET',
        path: `/v1/services/${encodeURIComponent(serviceName)}`,
        timeoutMs: 3000,
    });
    if (out.status === 404)
        return null;
    if (out.status < 200 || out.status >= 300) {
        throw new Error(`service-registry resolve failed for ${serviceName}: status=${out.status}`);
    }
    const info = out.data;
    if (!info || !info.socket_path)
        return null;
    return info.socket_path;
}
async function getNamespacesFromConfig() {
    const { getNasConfigValue } = await Promise.resolve().then(() => __importStar(require('./nasConfigClient')));
    const [root, user] = await Promise.all([
        getNasConfigValue('SERVICE_REGISTRY_ROOT_NAMESPACE'),
        getNasConfigValue('SERVICE_REGISTRY_USER_NAMESPACE'),
    ]);
    const rootNS = root && String(root).trim() ? String(root).trim() : null;
    const userNS = user && String(user).trim() ? String(user).trim() : null;
    return { rootNS, userNS };
}
async function resolveServiceSocket(serviceName) {
    const cached = getFromCache(serviceName);
    if (cached)
        return cached;
    const resolvedExact = await resolveServiceSocketOnce(serviceName);
    if (resolvedExact) {
        setCache(serviceName, resolvedExact);
        return resolvedExact;
    }
    const { rootNS, userNS } = await getNamespacesFromConfig();
    const candidates = [];
    if (rootNS)
        candidates.push(`${rootNS}/${serviceName}`);
    if (userNS)
        candidates.push(`${userNS}/${serviceName}`);
    for (const candidate of candidates) {
        const resolved = await resolveServiceSocketOnce(candidate);
        if (resolved) {
            setCache(serviceName, resolved);
            return resolved;
        }
    }
    return null;
}
