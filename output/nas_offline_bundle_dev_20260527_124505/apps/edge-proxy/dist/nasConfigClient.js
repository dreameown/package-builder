"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getNasConfigValue = getNasConfigValue;
const unixSocketJson_1 = require("./unixSocketJson");
const serviceRegistryClient_1 = require("./serviceRegistryClient");
const nasConfigCache = new Map();
function normalizeValue(v) {
    if (v === null || v === undefined)
        return '';
    return String(v).trim();
}
async function queryConfigOnce(socketPath, key) {
    const keyEnc = encodeURIComponent(key);
    const out = await (0, unixSocketJson_1.unixSocketJson)({
        socketPath,
        method: 'GET',
        path: `/v1/config/${keyEnc}`,
        timeoutMs: 2000,
    });
    if (out.status >= 200 && out.status < 300) {
        const v = normalizeValue(out.data?.value);
        return v ? v : null;
    }
    return null;
}
async function resolveConfigSocketPath() {
    return ((await (0, serviceRegistryClient_1.resolveServiceSocket)('nas-config')) ||
        (await (0, serviceRegistryClient_1.resolveServiceSocket)('nas-configd')) ||
        (await (0, serviceRegistryClient_1.resolveServiceSocket)('nas-config-server')) ||
        '');
}
async function fetchNasConfigValue(key) {
    const socketPath = await resolveConfigSocketPath();
    if (!socketPath)
        return null;
    return await queryConfigOnce(socketPath, key);
}
async function getNasConfigValue(key) {
    const cacheHit = nasConfigCache.get(key);
    if (cacheHit)
        return cacheHit;
    const value = await fetchNasConfigValue(key);
    if (!value)
        return null;
    nasConfigCache.set(key, value);
    return value;
}
