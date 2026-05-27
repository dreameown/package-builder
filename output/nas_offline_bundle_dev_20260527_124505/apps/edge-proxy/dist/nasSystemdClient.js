"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.listContainers = listContainers;
exports.getContainer = getContainer;
const serviceRegistryClient_1 = require("./serviceRegistryClient");
const unixSocketJson_1 = require("./unixSocketJson");
let cachedSystemdSocket = null;
async function resolveSystemdSocket() {
    if (cachedSystemdSocket)
        return cachedSystemdSocket;
    const p = (await (0, serviceRegistryClient_1.resolveServiceSocket)('nas-systemd')) ||
        (await (0, serviceRegistryClient_1.resolveServiceSocket)('nas-systemd-agent'));
    if (!p) {
        throw new Error('service-registry 未解析到 nas-systemd（或 nas-systemd-agent）');
    }
    cachedSystemdSocket = p;
    return p;
}
async function call(method, path, body) {
    const socketPath = await resolveSystemdSocket();
    const out = await (0, unixSocketJson_1.unixSocketJson)({ socketPath, method, path, body, timeoutMs: 20_000 });
    if (out.status < 200 || out.status >= 300) {
        throw new Error(`nas-systemd 请求失败: ${method} ${path}, status=${out.status}, raw=${String(out.rawText || '').slice(0, 300)}`);
    }
    return (out.data || {});
}
async function listContainers(all) {
    const q = all ? '?all=true' : '';
    const out = await call('GET', `/api/v1/containers${q}`);
    return Array.isArray(out) ? out : [];
}
async function getContainer(idOrName) {
    return await call('GET', `/api/v1/containers/${encodeURIComponent(idOrName)}`);
}
