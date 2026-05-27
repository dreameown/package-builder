"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.pullImage = pullImage;
exports.createContainer = createContainer;
exports.startContainer = startContainer;
exports.stopContainer = stopContainer;
exports.removeContainer = removeContainer;
exports.removeImage = removeImage;
exports.health = health;
exports.getAppCenterApps = getAppCenterApps;
exports.putAppCenterApps = putAppCenterApps;
const unixSocketJson_1 = require("../utils/unixSocketJson");
const serviceRegistryClient_1 = require("./serviceRegistryClient");
async function resolveSystemdSocket() {
    return ((await (0, serviceRegistryClient_1.resolveServiceSocket)('nas-systemd')) ||
        (await (0, serviceRegistryClient_1.resolveServiceSocket)('nas-systemd-agent')) ||
        null);
}
async function call(method, path, body) {
    const socketPath = await resolveSystemdSocket();
    if (!socketPath) {
        throw new Error('nas-systemd socket 未找到（请检查 service-registry 是否注册 nas-systemd）');
    }
    const out = await (0, unixSocketJson_1.unixSocketJson)({ socketPath, method, path, body, timeoutMs: 20000 });
    if (out.status < 200 || out.status >= 300) {
        throw new Error(`nas-systemd 请求失败: ${method} ${path}, status=${out.status}, raw=${out.rawText}`);
    }
    return (out.data || {});
}
async function pullImage(image) {
    await call('POST', '/api/v1/images/pull', { image });
}
async function createContainer(req) {
    return await call('POST', '/api/v1/containers', req);
}
async function startContainer(idOrName) {
    await call('POST', `/api/v1/containers/${encodeURIComponent(idOrName)}/start`);
}
async function stopContainer(idOrName) {
    await call('POST', `/api/v1/containers/${encodeURIComponent(idOrName)}/stop?timeout=10`);
}
async function removeContainer(idOrName, force = true) {
    await call('DELETE', `/api/v1/containers/${encodeURIComponent(idOrName)}?force=${force ? 'true' : 'false'}`);
}
async function removeImage(imageIdOrRef, force = false) {
    await call('DELETE', `/api/v1/images/${encodeURIComponent(imageIdOrRef)}?force=${force ? 'true' : 'false'}`);
}
async function health() {
    try {
        const socketPath = await resolveSystemdSocket();
        if (!socketPath)
            return false;
        const out = await (0, unixSocketJson_1.unixSocketJson)({
            socketPath,
            method: 'GET',
            path: '/health',
            timeoutMs: 3000,
        });
        return out.status >= 200 && out.status < 300;
    }
    catch {
        return false;
    }
}
async function getAppCenterApps() {
    return await call('GET', '/api/v1/app-center/apps');
}
async function putAppCenterApps(payload) {
    return await call('PUT', '/api/v1/app-center/apps', payload);
}
//# sourceMappingURL=nasSystemdDockerClient.js.map