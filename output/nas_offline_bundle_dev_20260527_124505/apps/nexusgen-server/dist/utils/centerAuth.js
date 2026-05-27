"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getCenterAuthUrl = getCenterAuthUrl;
exports.centerAuthJson = centerAuthJson;
const nasConfigClient_1 = require("../services/nasConfigClient");
async function getCenterAuthUrl() {
    // 统一仅从 nas-config socket 读取，避免 env 与中心配置不一致。
    return (await (0, nasConfigClient_1.getNasConfigValue)('NAS_CENTER_AUTH_URL')) || '';
}
async function centerAuthJson(method, apiPath, body) {
    const baseUrl = await getCenterAuthUrl();
    if (!baseUrl) {
        return { status: 500, data: null, rawText: 'nas-config socket missing or NAS_CENTER_AUTH_URL not configured' };
    }
    const url = `${baseUrl}${apiPath}`;
    const resp = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const rawText = await resp.text();
    let data = null;
    if (rawText) {
        try {
            data = JSON.parse(rawText);
        }
        catch {
            data = null;
        }
    }
    return { status: resp.status, data, rawText };
}
//# sourceMappingURL=centerAuth.js.map