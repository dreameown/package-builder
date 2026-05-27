"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.getRuntimeConfig = getRuntimeConfig;
exports.getRuntimeConfigOptional = getRuntimeConfigOptional;
exports.loadRuntimeConfig = loadRuntimeConfig;
exports.configString = configString;
exports.configStringSafe = configStringSafe;
/**
 * =============================================================================
 * NexusGen Server 配置来源分类（本文件为唯一权威说明；业务代码勿散落读 env）
 * =============================================================================
 *
 * A. 进程引导（Environment — 在连上 nas-config 之前就必须存在）
 *    - NAS_SERVICE_REGISTRY_SOCKET
 *      用途：找到 service-registry，再解析 nas-config 的 Unix socket。
 *      谁写：systemd / PM2 / 容器 entrypoint。不应在业务代码里写死路径。
 *    - NODE_ENV
 *      用途：Node/工具链约定的运行模式（development | production 等）。
 *    - PORT（可选）
 *      用途：本进程 HTTP 监听端口；若 nas-config 未下发 NAS_NEXUSGEN_API_PORT / PORT 扁平键，则用此 env。
 *      合并顺序见 loadRuntimeConfig()（扁平键优先于 env）。
 *
 * B. 系统核心（nas-config — nas_all_in_one Provider / keySpecs + 模块 JSON）
 *    - 扁平键：HTTP GET /v1/config 返回的全部字符串键（如 NAS_RUN_DIR、NAS_STORAGED_CONFIG_PATH、
 *      NAS_THUMBNAIL_CACHE_DIR、CHAT_API_BASE_URL、NAS_MM_GATEWAY_HTTP_BASE、REDIS_HOST …）。
 *      单一事实来源：nas_all_in_one/pkg/config/defaults.go 等，OTA/设备侧覆盖。
 *    - 模块键：GET /v1/config/<module>，如 nas_file_gateway、nas_mm_gateway、nas_nexusgen_edge。
 *      结构型配置（listen_unix_socket、users_base_path、service_upstreams）只应出现在这里。
 *
 * C. 运行时推导（仅内存 snapshot — 禁止再写回 process.env）
 *    - NasRuntimeSnapshot.derived：由 B 中扁平键 + 模块字段计算（如绝对路径 UDS、storaged 路径）。
 *
 * D. 迁移期兼容（configString / configStringSafe）
 *    - 若扁平键未下发，允许同名环境变量作为后备；新功能应把默认值放进 nas_all_in_one，而不是加新 env。
 *    - 模型网关密钥（LOCAL_CHAT_API_KEY、CHAT_API_KEY 等）：目标应迁入 nas-config/设备密钥存储；在迁入前可仅经 configString 读取。
 *
 * E. PM2 / 安装器应尽量减少的项
 *    - 仅保留 A 类 + NODE_ENV、PORT、TMPDIR（及 TMP/TEMP）；其余由 nas-config 下发。
 *
 * 加载契约：bootstrap 必须先 loadRuntimeConfig()，再 listen。
 * getRuntimeConfig() / .derived / modules 仅在加载后可用。
 * configString() 可在任意时刻调用：快照未就绪时只用 process.env + 默认值，加载后优先扁平键。
 * =============================================================================
 */
const path_2 = __importDefault(require("path"));
const unixSocketJson_1 = require("../utils/unixSocketJson");
let snap = null;
function getRuntimeConfig() {
    if (!snap) {
        throw new Error('runtime config not loaded: call loadRuntimeConfig() in bootstrap before any nas-config read');
    }
    return snap;
}
function getRuntimeConfigOptional() {
    return snap;
}
function pickByPath(obj, field) {
    const key = String(field || '').trim();
    if (!key)
        return undefined;
    if (!key.includes('.'))
        return obj[key];
    let cur = obj;
    for (const part of key.split('.')) {
        const p = String(part || '').trim();
        if (!p || cur === null || typeof cur !== 'object' || Array.isArray(cur))
            return undefined;
        cur = cur[p];
    }
    return cur;
}
function asTrimString(v) {
    if (v === null || v === undefined)
        return '';
    return String(v).trim();
}
function resolveUnderRunDir(runDir, p) {
    const s = p.trim();
    if (!s)
        return '';
    return path_2.default.isAbsolute(s) ? s : path_2.default.join(runDir, s);
}
async function registryResolve(registrySocket, serviceName) {
    const out = await (0, unixSocketJson_1.unixSocketJson)({
        socketPath: registrySocket,
        method: 'GET',
        path: `/v1/services/${encodeURIComponent(serviceName)}`,
        timeoutMs: 5000,
    });
    if (out.status === 404)
        return null;
    if (out.status < 200 || out.status >= 300) {
        throw new Error(`service-registry: ${serviceName} HTTP ${out.status} ${out.rawText?.slice(0, 200)}`);
    }
    const sp = asTrimString(out.data?.socket_path);
    return sp || null;
}
async function fetchFlatConfig(nasConfigSocket) {
    const out = await (0, unixSocketJson_1.unixSocketJson)({
        socketPath: nasConfigSocket,
        method: 'GET',
        path: '/v1/config',
        timeoutMs: 8000,
    });
    if (out.status < 200 || out.status >= 300 || !out.data || typeof out.data !== 'object') {
        throw new Error(`nas-config bulk GET /v1/config failed: HTTP ${out.status}`);
    }
    const flat = {};
    for (const [k, v] of Object.entries(out.data)) {
        if (v === null || v === undefined)
            continue;
        const s = String(v).trim();
        if (s)
            flat[k] = s;
    }
    return flat;
}
async function fetchModuleJson(nasConfigSocket, moduleName) {
    const out = await (0, unixSocketJson_1.unixSocketJson)({
        socketPath: nasConfigSocket,
        method: 'GET',
        path: `/v1/config/${encodeURIComponent(moduleName)}`,
        timeoutMs: 8000,
    });
    if (out.status < 200 || out.status >= 300) {
        return null;
    }
    const raw = out.data?.value ?? out.data;
    if (raw === null || raw === undefined)
        return null;
    if (typeof raw === 'object' && !Array.isArray(raw)) {
        return raw;
    }
    if (typeof raw === 'string') {
        const t = raw.trim();
        if (!t)
            return null;
        try {
            const p = JSON.parse(t);
            if (p && typeof p === 'object' && !Array.isArray(p))
                return p;
        }
        catch {
            return null;
        }
    }
    return null;
}
async function loadRuntimeConfig(args) {
    const registrySocket = String(args.registrySocket || '').trim();
    if (!registrySocket) {
        throw new Error('loadRuntimeConfig: registrySocket is empty (set NAS_SERVICE_REGISTRY_SOCKET)');
    }
    const nasConfigSock = (await registryResolve(registrySocket, 'nas-config')) ||
        (await registryResolve(registrySocket, 'nas-configd')) ||
        (await registryResolve(registrySocket, 'nas-config-server'));
    if (!nasConfigSock) {
        throw new Error('loadRuntimeConfig: nas-config not registered in service-registry');
    }
    const flat = await fetchFlatConfig(nasConfigSock);
    const [nasFileGateway, nasMmGateway] = await Promise.all([
        fetchModuleJson(nasConfigSock, 'nas_file_gateway'),
        fetchModuleJson(nasConfigSock, 'nas_mm_gateway'),
    ]);
    const runDir = flat['NAS_RUN_DIR'] || '/run/nas';
    const storagedConfigPath = flat['NAS_STORAGED_CONFIG_PATH'] || '/etc/nas/nas_storaged.json';
    const fgListen = asTrimString(nasFileGateway ? pickByPath(nasFileGateway, 'listen_unix_socket') : '');
    const nasFileGatewaySocket = fgListen ? resolveUnderRunDir(runDir, fgListen) : '';
    const mmListen = asTrimString(nasMmGateway ? pickByPath(nasMmGateway, 'http.listen_unix_socket') : '') ||
        asTrimString(nasMmGateway ? pickByPath(nasMmGateway, 'listen_unix_socket') : '');
    const nasMmGatewaySocket = mmListen ? resolveUnderRunDir(runDir, mmListen) : '';
    const nasFileGatewayBaseUrl = (flat['NAS_FILE_GATEWAY_BASE_URL'] || '').replace(/\/+$/, '');
    const nasMmGatewayHttpBase = (flat['NAS_MM_GATEWAY_HTTP_BASE'] || '').replace(/\/+$/, '');
    const portRaw = flat['NAS_NEXUSGEN_API_PORT'] || flat['PORT'] || process.env.PORT || '3000';
    const listenPort = Math.floor(Number(portRaw));
    const nodeEnv = process.env.NODE_ENV || 'production';
    snap = {
        registrySocket,
        flat,
        modules: {
            nas_file_gateway: nasFileGateway,
            nas_mm_gateway: nasMmGateway,
        },
        derived: {
            nasFileGatewaySocket,
            nasFileGatewayBaseUrl,
            nasMmGatewaySocket,
            nasMmGatewayHttpBase,
            nasRunDir: runDir,
            storagedConfigPath,
            listenPort: Number.isFinite(listenPort) && listenPort > 0 ? listenPort : 3000,
            nodeEnv,
        },
    };
}
/**
 * 读扁平键：优先 nas-config 快照，否则同名环境变量（可在 loadRuntimeConfig 之前调用，例如路由模块顶层的 multer）。
 */
function configString(key, defaultValue = '') {
    const k = String(key || '').trim();
    if (!k)
        return defaultValue;
    const fromFlat = getRuntimeConfigOptional()?.flat[k];
    if (fromFlat)
        return fromFlat;
    return process.env[k]?.trim() || defaultValue;
}
/** @deprecated 与 configString 行为相同，保留别名便于语义标注「早期路径」 */
function configStringSafe(key, defaultValue = '') {
    return configString(key, defaultValue);
}
//# sourceMappingURL=runtimeConfig.js.map