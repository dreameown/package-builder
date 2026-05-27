"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getCenterAppStoreUrl = getCenterAppStoreUrl;
exports.centerAppStoreJson = centerAppStoreJson;
const nasConfigClient_1 = require("../services/nasConfigClient");
function normalizeBaseUrl(url) {
    return url.replace(/\/+$/, '');
}
function stripTrailingAuth(url) {
    // 有些部署会误把 APP_STORE_URL 配到 auth 服务（形如 https://host/auth）
    // 这里做一次兜底纠正，避免请求变成 /auth/app-store/api/*
    return url.replace(/\/auth$/i, '');
}
function ensureAppStorePrefix(baseUrl) {
    const u = normalizeBaseUrl(baseUrl);
    return /\/app-store$/i.test(u) ? u : `${u}/app-store`;
}
async function getCenterAppStoreUrl() {
    // 统一仅从 nas-config socket 读取，避免 env 与中心配置不一致。
    const fromPrimary = await (0, nasConfigClient_1.getNasConfigValue)('NAS_APP_STORE_BASE_URL');
    const fromLegacy = fromPrimary ? '' : await (0, nasConfigClient_1.getNasConfigValue)('NAS_CENTER_APP_STORE_URL');
    const v = fromPrimary || fromLegacy || '';
    console.log(`[app-store-debug] config resolved: primary=${fromPrimary ? 'hit' : 'miss'} legacy=${fromLegacy ? 'hit' : 'miss'} value=${v || '<empty>'}`);
    return v ? stripTrailingAuth(normalizeBaseUrl(v)) : '';
}
async function centerAppStoreJson(method, apiPath, body) {
    console.log(`[app-store-debug] request start method=${method} apiPath=${apiPath}`);
    const baseUrl = await getCenterAppStoreUrl();
    if (!baseUrl) {
        console.error('[app-store-debug] request aborted: app-store base url is empty');
        return { status: 500, data: null, rawText: 'nas-config socket missing or NAS_APP_STORE_BASE_URL not configured' };
    }
    // 统一走 center-gateway 的 /app-store/api/*，不要再做多候选尝试，避免逻辑复杂且难排查。
    const url = `${ensureAppStorePrefix(baseUrl)}${apiPath}`;
    console.log(`[app-store-debug] upstream fetch ${method} ${url}`);
    const resp = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const rawText = await resp.text();
    console.log(`[app-store-debug] upstream response status=${resp.status} body=${rawText ? rawText.slice(0, 300) : '<empty>'}`);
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
//# sourceMappingURL=centerAppStore.js.map