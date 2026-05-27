"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.executeAgentToolViaSystem = executeAgentToolViaSystem;
exports.getAgentToolsViaSystem = getAgentToolsViaSystem;
exports.triggerAgentToolsManualUpdate = triggerAgentToolsManualUpdate;
exports.getAgentPromptPackViaSystem = getAgentPromptPackViaSystem;
exports.getAgentPromptManifestMetaViaSystem = getAgentPromptManifestMetaViaSystem;
const unixSocketJson_1 = require("../utils/unixSocketJson");
const serviceRegistryClient_1 = require("./serviceRegistryClient");
const SERVICE_NAME = String(process.env.AGENT_TOOLS_SERVICE_NAME || "agent-tools").trim() || "agent-tools";
const BASE_URL = String(process.env.AGENT_TOOLS_SYSTEM_BASE_URL || "http://127.0.0.1:3320").replace(/\/+$/, "");
const UPDATE_KEY = String(process.env.AGENT_TOOLS_UPDATE_KEY || "").trim();
async function parseJsonSafe(res) {
    try {
        return await res.json();
    }
    catch {
        return null;
    }
}
async function tryResolveUnixSocket() {
    try {
        return await (0, serviceRegistryClient_1.resolveServiceSocket)(SERVICE_NAME);
    }
    catch {
        return null;
    }
}
async function callViaUnixSocket(params) {
    const out = await (0, unixSocketJson_1.unixSocketJson)({
        socketPath: params.socketPath,
        method: params.method,
        path: params.path,
        body: params.body,
        timeoutMs: 10000,
    });
    if (out.status < 200 || out.status >= 300) {
        throw new Error(`agent-tools-system unix call failed: status=${out.status} raw=${out.rawText}`);
    }
    return out.data;
}
async function executeAgentToolViaSystem(toolName, parameters, userId) {
    const unixSock = await tryResolveUnixSocket();
    if (unixSock) {
        const data = await callViaUnixSocket({
            socketPath: unixSock,
            method: "POST",
            path: "/api/tools/execute",
            body: { toolName, parameters, userId },
        });
        if (!data?.ok) {
            throw new Error(String(data?.message || "agent-tools-system execute failed"));
        }
        return data.result;
    }
    const res = await fetch(`${BASE_URL}/api/tools/execute`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ toolName, parameters, userId }),
    });
    const data = await parseJsonSafe(res);
    if (!res.ok || !data?.ok) {
        throw new Error(String(data?.message || `agent-tools-system execute failed (${res.status})`));
    }
    return data.result;
}
async function getAgentToolsViaSystem() {
    const unixSock = await tryResolveUnixSocket();
    if (unixSock) {
        const data = await callViaUnixSocket({
            socketPath: unixSock,
            method: "GET",
            path: "/api/tools",
        });
        if (!data?.ok || !Array.isArray(data?.tools)) {
            throw new Error(String(data?.message || "agent-tools-system tools fetch failed"));
        }
        return data.tools;
    }
    const res = await fetch(`${BASE_URL}/api/tools`);
    const data = await parseJsonSafe(res);
    if (!res.ok || !data?.ok || !Array.isArray(data?.tools)) {
        throw new Error(String(data?.message || `agent-tools-system tools fetch failed (${res.status})`));
    }
    return data.tools;
}
async function triggerAgentToolsManualUpdate() {
    const unixSock = await tryResolveUnixSocket();
    if (unixSock) {
        const data = await callViaUnixSocket({
            socketPath: unixSock,
            method: "POST",
            path: "/api/tools/update/manual",
            body: UPDATE_KEY ? { updateKey: UPDATE_KEY } : {},
        });
        if (!data?.ok) {
            throw new Error(String(data?.message || "agent-tools-system update failed"));
        }
        return data;
    }
    const headers = { "Content-Type": "application/json" };
    if (UPDATE_KEY)
        headers["x-agent-tools-update-key"] = UPDATE_KEY;
    const res = await fetch(`${BASE_URL}/api/tools/update/manual`, {
        method: "POST",
        headers,
        body: JSON.stringify(UPDATE_KEY ? { updateKey: UPDATE_KEY } : {}),
    });
    const data = await parseJsonSafe(res);
    if (!res.ok || !data?.ok) {
        throw new Error(String(data?.message || `agent-tools-system update failed (${res.status})`));
    }
    return data;
}
async function getAgentPromptPackViaSystem() {
    const unixSock = await tryResolveUnixSocket();
    if (unixSock) {
        const data = await callViaUnixSocket({
            socketPath: unixSock,
            method: "GET",
            path: "/api/tools/prompt",
        });
        if (!data?.ok || !Array.isArray(data?.tools)) {
            throw new Error(String(data?.message || "agent-tools-system prompt fetch failed"));
        }
        return {
            tools: data.tools,
            toolRules: Array.isArray(data.toolRules) ? data.toolRules.map((x) => String(x)) : [],
        };
    }
    const res = await fetch(`${BASE_URL}/api/tools/prompt`);
    const data = await parseJsonSafe(res);
    if (!res.ok || !data?.ok || !Array.isArray(data?.tools)) {
        throw new Error(String(data?.message || `agent-tools-system prompt fetch failed (${res.status})`));
    }
    return {
        tools: data.tools,
        toolRules: Array.isArray(data.toolRules) ? data.toolRules.map((x) => String(x)) : [],
        manifest: data.manifest,
    };
}
async function getAgentPromptManifestMetaViaSystem() {
    const unixSock = await tryResolveUnixSocket();
    if (unixSock) {
        const data = await callViaUnixSocket({
            socketPath: unixSock,
            method: "GET",
            path: "/api/tools/manifest/meta",
        });
        if (!data?.ok || typeof data?.version !== "string") {
            throw new Error(String(data?.message || "agent-tools-system manifest meta fetch failed"));
        }
        return {
            version: String(data.version),
            etag: String(data.etag || ""),
            nextPollSec: Number(data.nextPollSec || 300),
            updatedAt: String(data.updatedAt || new Date().toISOString()),
        };
    }
    const res = await fetch(`${BASE_URL}/api/tools/manifest/meta`);
    const data = await parseJsonSafe(res);
    if (!res.ok || !data?.ok || typeof data?.version !== "string") {
        throw new Error(String(data?.message || `agent-tools-system manifest meta fetch failed (${res.status})`));
    }
    return {
        version: String(data.version),
        etag: String(data.etag || ""),
        nextPollSec: Number(data.nextPollSec || 300),
        updatedAt: String(data.updatedAt || new Date().toISOString()),
    };
}
//# sourceMappingURL=agentToolsSystemClient.js.map