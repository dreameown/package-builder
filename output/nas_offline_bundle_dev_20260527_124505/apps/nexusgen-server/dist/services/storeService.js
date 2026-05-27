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
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.storeService = void 0;
const fs_2 = __importDefault(require("fs"));
const os_1 = __importDefault(require("os"));
const path_2 = __importDefault(require("path"));
const child_process_1 = require("child_process");
const util_1 = require("util");
const db_2 = require("../database/db");
const centerAppStore_1 = require("../utils/centerAppStore");
const nasSystemdDocker = __importStar(require("./nasSystemdDockerClient"));
const storagedConfigService_1 = require("./storagedConfigService");
const execAsync = (0, util_1.promisify)(child_process_1.exec);
const STORE_REMOTE_TTL_MS = parseInt(process.env.STORE_REMOTE_TTL_MS || '60000', 10);
let remoteCache = null;
function userIdSafe(userId) {
    const v = String(userId || '').trim().toLowerCase();
    if (!v)
        return 'anon';
    return v.replace(/[^a-z0-9]/g, '').slice(0, 24) || 'anon';
}
async function loadAppDefinitionsWithRemote(filters) {
    const now = Date.now();
    if (remoteCache && remoteCache.expiresAt > now) {
        return remoteCache.apps;
    }
    const qp = new URLSearchParams();
    if (filters.type)
        qp.set('type', filters.type);
    if (filters.category)
        qp.set('category', filters.category);
    if (filters.search)
        qp.set('search', filters.search);
    if (filters.channel)
        qp.set('channel', filters.channel);
    if (filters.platform)
        qp.set('platform', filters.platform);
    if (filters.clientVersion)
        qp.set('clientVersion', filters.clientVersion);
    const apiPath = `/api/apps${qp.toString() ? `?${qp.toString()}` : ''}`;
    const resp = await (0, centerAppStore_1.centerAppStoreJson)('GET', apiPath);
    if (resp.status >= 200 && resp.status < 300 && Array.isArray(resp.data)) {
        remoteCache = {
            apps: resp.data,
            expiresAt: now + (Number.isFinite(STORE_REMOTE_TTL_MS) ? STORE_REMOTE_TTL_MS : 60000),
        };
        return resp.data;
    }
    // 不再回退本地 JSON：远端不可用就直接报错，避免“看起来 200 但其实是旧数据/空数据”。
    const rawPreview = String(resp.rawText || '').slice(0, 300);
    if (resp.status >= 200 && resp.status < 300) {
        throw new Error(`center-app-store returned 2xx but body is not a JSON array. status=${resp.status} raw=${rawPreview}`);
    }
    throw new Error(`center-app-store request failed. status=${resp.status} raw=${rawPreview}`);
}
function safeParseConfig(config) {
    try {
        return JSON.parse(config || '{}');
    }
    catch {
        return {};
    }
}
function normalizeAccessConfig(raw) {
    const mode = String(raw?.mode || '').trim().toLowerCase();
    const normMode = mode === 'public' || mode === 'users' || mode === 'groups' || mode === 'private' ? mode : 'private';
    const userIds = Array.isArray(raw?.userIds) ? raw.userIds.map((v) => String(v)).filter(Boolean) : [];
    const groupIds = Array.isArray(raw?.groupIds) ? raw.groupIds.map((v) => String(v)).filter(Boolean) : [];
    return { mode: normMode, userIds, groupIds };
}
async function isUserAllowedByAccess(access, userId) {
    const uid = String(userId || '').trim();
    if (!uid)
        return false;
    if (access.mode === 'public')
        return true;
    if (access.mode === 'private')
        return false;
    if (access.mode === 'users')
        return access.userIds.includes(uid);
    if (access.mode === 'groups') {
        const rows = await db_2.groupQueries.listUserGroups(uid);
        const myGroupIds = new Set(rows.map(r => String(r.group_id)));
        return access.groupIds.some(g => myGroupIds.has(String(g)));
    }
    return false;
}
async function checkUserAllowed(inst, userId) {
    if (!inst)
        return false;
    const uid = String(userId || '').trim();
    if (!uid)
        return false;
    if (String(inst.user_id || '') === uid)
        return true;
    const cfg = safeParseConfig(String(inst.config || '{}'));
    const access = normalizeAccessConfig(cfg?.access);
    return await isUserAllowedByAccess(access, uid);
}
function resolveWebPort(app) {
    if (app.webPort)
        return app.webPort;
    const ports = app.ports ? Object.keys(app.ports) : [];
    if (ports.length === 0)
        return null;
    // ports 定义通常为 hostPort -> containerPort；在“无宿主端口映射”模式下要使用容器端口。
    const firstKey = ports[0];
    const containerPort = Number(app.ports?.[firstKey]);
    if (Number.isFinite(containerPort) && containerPort > 0)
        return containerPort;
    const fallbackHostPort = Number(firstKey);
    return Number.isFinite(fallbackHostPort) ? fallbackHostPort : null;
}
function sanitizeDockerRef(input, fallback) {
    const v = String(input || '').trim().toLowerCase();
    if (!v)
        return fallback;
    if (!/^[a-z0-9][a-z0-9._/-]*(:[a-z0-9][a-z0-9._-]*)?$/.test(v)) {
        return fallback;
    }
    return v;
}
function sanitizeContainerName(input, fallback) {
    const v = String(input || '').trim().toLowerCase();
    if (!v)
        return fallback;
    if (!/^[a-z0-9][a-z0-9_.-]{1,120}$/.test(v)) {
        return fallback;
    }
    return v;
}
function nasStateDir() {
    const v = String(process.env.NAS_STATE_DIR || '').trim();
    return v || '/var/lib/nas';
}
function appIdSafe(appId) {
    const v = String(appId || '').trim();
    if (!v)
        return 'app';
    // Keep it filesystem-friendly; store app ids are usually short slugs.
    const s = v.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
    return s.slice(0, 120) || 'app';
}
function isPathInside(absPath, root) {
    const p = path_2.default.resolve(absPath);
    const r = path_2.default.resolve(root);
    return p === r || p.startsWith(r + path_2.default.sep);
}
function storeAppHostRoot(userId, appId) {
    return path_2.default.resolve(nasStateDir(), 'store-apps', userIdSafe(userId), appIdSafe(appId));
}
function currentUserDataRoots(userId) {
    const uid = String(userId || '').trim();
    if (!uid)
        return [];
    return (0, storagedConfigService_1.enabledStoragedPools)((0, storagedConfigService_1.loadStoragedPools)()).map(pool => path_2.default.resolve(pool.mountDir, 'users', uid));
}
/**
 * Normalize host bind sources for store-defined volumes.
 *
 * Goal (ISO / read-only rootfs): never allow `./...` relative binds to accidentally land on the
 * read-only install tree. Relative sources are rewritten under:
 *   ${NAS_STATE_DIR}/store-apps/<user>/<app>/<relativePath>
 *
 * Absolute binds are intentionally narrow: only the current app private state root or the current
 * user's storaged roots are allowed. This keeps app-store Docker installs from mounting another
 * user's files, the whole pool, or arbitrary host paths.
 */
function normalizeStoreHostBindSource(srcRaw, userId, appId) {
    let src = String(srcRaw || '').trim();
    if (!src)
        return src;
    const appRoot = storeAppHostRoot(userId, appId);
    const allowedRoots = [appRoot, ...currentUserDataRoots(userId)];
    if (path_2.default.isAbsolute(src)) {
        const abs = path_2.default.resolve(src);
        if (!allowedRoots.some(root => isPathInside(abs, root))) {
            throw new Error('Docker volume host path must stay within the current user data roots or app private state');
        }
        return abs;
    }
    // Common compose-style relative binds: ./data:/container/path
    let rel = src;
    if (rel.startsWith('./'))
        rel = rel.slice(2);
    if (rel.startsWith('../')) {
        // Still treat as relative; anchor under store-apps to avoid escaping to arbitrary host paths.
        rel = rel.replace(/^(\.\.\/)+/, '');
    }
    rel = rel.replace(/\\/g, '/');
    // Prevent absolute-ish weirdness after cleanup
    rel = rel.replace(/^\/+/, '');
    const abs = path_2.default.resolve(appRoot, rel);
    if (!isPathInside(abs, appRoot)) {
        throw new Error('Docker volume host path must stay within the app private state');
    }
    return abs;
}
function toVolumeMounts(volumes = [], userId, appId) {
    return volumes.map(v => {
        const raw = String(v || '').trim();
        if (!raw)
            return null;
        const parts = raw.split(':');
        if (parts.length >= 2) {
            return {
                source: normalizeStoreHostBindSource(parts[0], userId, appId),
                destination: parts[1],
                read_only: parts[2] === 'ro',
            };
        }
        return {
            source: normalizeStoreHostBindSource(raw, userId, appId),
            destination: raw,
            read_only: false,
        };
    }).filter(Boolean);
}
function toEnvList(envVars = {}) {
    return Object.entries(envVars).map(([k, v]) => `${k}=${v}`);
}
function shellSingleQuote(v) {
    // POSIX-safe single quoting: wrap in '...' and escape any embedded single quotes as '\''.
    return `'${String(v).replace(/'/g, `'\\''`)}'`;
}
exports.storeService = {
    async getApps(filters) {
        const apps = await loadAppDefinitionsWithRemote({
            type: filters.type,
            category: filters.category,
            search: filters.search,
            channel: filters.channel,
            platform: filters.platform,
            clientVersion: filters.clientVersion,
        });
        // 设备级安装：同一个 app 只安装一次，按访问控制决定“谁可用”
        const installedAll = await db_2.storeQueries.getAll();
        const installedMap = new Map();
        for (const row of installedAll) {
            const appId = String(row?.app_id || '');
            if (!appId)
                continue;
            // getAll 已按 installed_at desc 排序，首次命中即最新
            if (!installedMap.has(appId))
                installedMap.set(appId, row);
        }
        const sizeCache = new Map((await db_2.storeSizeQueries.getAll()).map(item => [item.app_id, item.size]));
        const currentUserId = String(filters.userId || '').trim();
        let result = [];
        for (const app of apps) {
            const inst = installedMap.get(app.id);
            const cfg = inst ? safeParseConfig(String(inst.config || '{}')) : {};
            const access = normalizeAccessConfig(cfg?.access);
            const allowed = inst && currentUserId
                ? (String(inst.user_id || '') === currentUserId || (await isUserAllowedByAccess(access, currentUserId)))
                : false;
            result.push({
                ...app,
                size: sizeCache.get(app.id) || app.size,
                webPort: resolveWebPort(app),
                status: inst ? (allowed ? inst.status : 'installed') : 'available',
                containerId: inst && allowed ? inst.container_id || null : null,
                config: inst && allowed ? cfg : {},
                installedAt: inst ? inst.installed_at || null : null,
                accessStatus: inst ? (allowed ? (inst?.access_status || 'ready') : 'forbidden') : 'not_applicable',
                accessError: inst ? (allowed ? (inst?.access_error || null) : 'NO_ACCESS') : null,
                access,
                ownerUserId: inst ? String(inst.user_id || '') : null,
            });
        }
        // 合并“用户自定义 Dockerfile 应用”
        if (filters.userId) {
            const customInstalled = installedAll.filter(item => item.type === 'dockerfile' && String(item.user_id || '') === String(filters.userId || ''));
            const customApps = customInstalled.map(item => {
                const cfg = safeParseConfig(item.config);
                const displayName = String(cfg.appName || item.app_id || 'Custom Docker App');
                const imageName = String(cfg.imageName || '');
                return {
                    id: item.app_id,
                    name: displayName,
                    description: '由自定义 Dockerfile 构建',
                    type: 'docker',
                    category: 'productivity',
                    icon: 'box',
                    version: String(cfg.version || 'custom'),
                    size: '-',
                    isOfficial: false,
                    dockerImage: imageName || undefined,
                    webPort: null,
                    status: item.status || 'available',
                    containerId: item.container_id || null,
                    config: cfg,
                    installedAt: item.installed_at || null,
                    accessStatus: item?.access_status || 'not_applicable',
                    accessError: item?.access_error || null,
                    access: normalizeAccessConfig(cfg?.access),
                    ownerUserId: String(item.user_id || ''),
                };
            });
            result = [...customApps, ...result];
        }
        // 已安装的 Docker 应用查询真实镜像大小
        const installedDockerApps = result.filter(app => app.type === 'docker' && app.dockerImage && app.status !== 'available');
        if (installedDockerApps.length > 0) {
            const realSizes = await this._getDockerImageSizes(installedDockerApps.map(a => a.dockerImage));
            for (const app of installedDockerApps) {
                const realSize = realSizes.get(app.dockerImage);
                if (realSize) {
                    app.size = realSize;
                    await db_2.storeSizeQueries.upsert(app.id, realSize);
                }
            }
        }
        // 未安装的 Docker 应用后台查询真实大小并缓存到数据库
        const availableDockerApps = result.filter(app => app.type === 'docker' && app.dockerImage && app.status === 'available');
        if (availableDockerApps.length > 0) {
            this._refreshDockerImageSizesInBackground(availableDockerApps).catch(() => { });
        }
        if (filters.type) {
            result = result.filter(app => app.type === filters.type);
        }
        if (filters.category) {
            result = result.filter(app => app.category === filters.category);
        }
        if (filters.search) {
            const q = filters.search.toLowerCase();
            result = result.filter(app => app.name.toLowerCase().includes(q) ||
                app.description.toLowerCase().includes(q));
        }
        return result;
    },
    async getApp(appId, userId) {
        const apps = await loadAppDefinitionsWithRemote({});
        const app = apps.find(item => item.id === appId);
        if (!app) {
            const inst = await db_2.storeQueries.getByAppAndUser(appId, userId);
            if (!inst || inst.type !== 'dockerfile')
                return null;
            const cfg = safeParseConfig(inst.config);
            return {
                id: inst.app_id,
                name: String(cfg.appName || inst.app_id || 'Custom Docker App'),
                description: '由自定义 Dockerfile 构建',
                type: 'docker',
                category: 'productivity',
                icon: 'box',
                version: String(cfg.version || 'custom'),
                size: '-',
                isOfficial: false,
                dockerImage: cfg.imageName || undefined,
                webPort: null,
                status: inst.status || 'available',
                containerId: inst.container_id || null,
                config: cfg,
                installedAt: inst.installed_at || null,
                accessStatus: inst?.access_status || 'not_applicable',
                accessError: inst?.access_error || null,
            };
        }
        const inst = await db_2.storeQueries.getByApp(appId);
        const sizeCache = new Map((await db_2.storeSizeQueries.getAll()).map(item => [item.app_id, item.size]));
        const allowed = inst ? await checkUserAllowed(inst, userId) : false;
        const parsedCfg = inst ? safeParseConfig(String(inst.config || '{}')) : {};
        const access = normalizeAccessConfig(parsedCfg?.access);
        const result = {
            ...app,
            size: sizeCache.get(app.id) || app.size,
            webPort: resolveWebPort(app),
            status: inst ? (allowed ? inst.status : 'installed') : 'available',
            containerId: inst && allowed ? inst.container_id || null : null,
            config: inst && allowed ? parsedCfg : {},
            installedAt: inst?.installed_at || null,
            accessStatus: inst ? (allowed ? (inst?.access_status || 'ready') : 'forbidden') : 'not_applicable',
            accessError: inst ? (allowed ? (inst?.access_error || null) : 'NO_ACCESS') : null,
            access,
            ownerUserId: inst ? String(inst.user_id || '') : null,
        };
        // 已安装的 Docker 应用查询真实镜像大小
        if (app.type === 'docker' && app.dockerImage && inst) {
            const realSizes = await this._getDockerImageSizes([app.dockerImage]);
            const realSize = realSizes.get(app.dockerImage);
            if (realSize) {
                result.size = realSize;
                await db_2.storeSizeQueries.upsert(app.id, realSize);
            }
        }
        else if (app.type === 'docker' && app.dockerImage && !sizeCache.has(app.id)) {
            this._refreshDockerImageSizesInBackground([result]).catch(() => { });
        }
        return result;
    },
    async installApp(appId, userId, config = {}) {
        const apps = await loadAppDefinitionsWithRemote({});
        const app = apps.find(item => item.id === appId);
        if (!app)
            throw new Error('应用不存在');
        const existing = await db_2.storeQueries.getByApp(appId);
        if (existing)
            throw new Error('应用已安装');
        const id = `${appId}_${Date.now()}`;
        if (app.type === 'docker' && app.dockerImage) {
            const cfg = { ...(config || {}) };
            cfg.access = normalizeAccessConfig(config?.access);
            await db_2.storeQueries.insert(id, appId, app.type, 'installing', JSON.stringify(cfg), userId);
            this._pullAndStartDocker(id, app, cfg, userId).catch(async (err) => {
                console.error(`Docker 安装失败 [${appId}]:`, err);
                await db_2.storeQueries.updateStatus(id, 'error');
            });
            return { success: true, message: '正在安装...', installId: id };
        }
        if (app.type === 'ai_model') {
            if (app.modelProvider === 'ollama') {
                await db_2.storeQueries.insert(id, appId, app.type, 'installing', JSON.stringify(config), userId);
                this._pullOllamaModel(id, app).catch(async (err) => {
                    console.error(`Ollama 模型拉取失败 [${appId}]:`, err);
                    await db_2.storeQueries.updateStatus(id, 'error');
                });
                return { success: true, message: '正在拉取模型...', installId: id };
            }
            if (app.modelProvider === 'cloud') {
                const cloudConfig = { ...config, apiKey: config.apiKey || '' };
                await db_2.storeQueries.insert(id, appId, app.type, 'running', JSON.stringify(cloudConfig), userId);
                return { success: true, message: '云端模型已配置', installId: id };
            }
        }
        throw new Error('不支持的应用类型');
    },
    async startApp(appId, userId) {
        const inst = await db_2.storeQueries.getByApp(appId);
        if (!inst)
            throw new Error('应用未安装');
        if (!(await checkUserAllowed(inst, userId)))
            throw new Error('FORBIDDEN');
        if (!inst.container_id)
            throw new Error('没有关联的容器');
        try {
            await nasSystemdDocker.startContainer(inst.container_id);
            await db_2.storeQueries.updateStatus(inst.id, 'running');
            return { success: true, message: '应用已启动' };
        }
        catch (error) {
            throw new Error(`启动失败: ${error.message}`);
        }
    },
    async stopApp(appId, userId) {
        const inst = await db_2.storeQueries.getByApp(appId);
        if (!inst)
            throw new Error('应用未安装');
        if (!(await checkUserAllowed(inst, userId)))
            throw new Error('FORBIDDEN');
        if (!inst.container_id)
            throw new Error('没有关联的容器');
        try {
            await nasSystemdDocker.stopContainer(inst.container_id);
            await db_2.storeQueries.updateStatus(inst.id, 'stopped');
            return { success: true, message: '应用已停止' };
        }
        catch (error) {
            throw new Error(`停止失败: ${error.message}`);
        }
    },
    async uninstallApp(appId, userId) {
        const inst = await db_2.storeQueries.getByApp(appId);
        if (!inst)
            throw new Error('应用未安装');
        if (String(inst.user_id || '') !== String(userId || ''))
            throw new Error('FORBIDDEN');
        const app = (await loadAppDefinitionsWithRemote({})).find(item => item.id === appId);
        if (inst.container_id) {
            try {
                await nasSystemdDocker.removeContainer(inst.container_id, true);
            }
            catch (error) {
                console.warn('删除容器失败（可能已不存在）:', error);
            }
        }
        // 删除 Docker 镜像释放磁盘空间
        if (app?.dockerImage) {
            try {
                await nasSystemdDocker.removeImage(app.dockerImage, false);
                console.log(`[Store] Docker 镜像已删除: ${app.dockerImage}`);
            }
            catch (error) {
                console.warn(`[Store] 删除镜像失败（可能被其他容器使用）:`, error);
            }
        }
        if (inst.type === 'ai_model') {
            if (app?.modelProvider === 'ollama' && app.modelId) {
                try {
                    await execAsync(`ollama rm ${app.modelId}`);
                }
                catch (error) {
                    console.warn('删除 Ollama 模型失败:', error);
                }
            }
        }
        await db_2.storeQueries.delete(inst.id);
        return { success: true, message: '应用已卸载' };
    },
    async getAppLogs(appId, userId, lines = 100) {
        const inst = await db_2.storeQueries.getByApp(appId);
        if (!inst)
            return '无可用日志';
        if (!(await checkUserAllowed(inst, userId)))
            return '无可用日志';
        if (!inst.container_id)
            return '无可用日志';
        try {
            const { stdout } = await execAsync(`docker logs --tail ${lines} ${inst.container_id} 2>&1`);
            return stdout;
        }
        catch (error) {
            return `获取日志失败: ${error.message}`;
        }
    },
    async updateAppConfig(appId, userId, config) {
        const inst = await db_2.storeQueries.getByApp(appId);
        if (!inst)
            throw new Error('应用未安装');
        if (String(inst.user_id || '') !== String(userId || ''))
            throw new Error('FORBIDDEN');
        const existingConfig = safeParseConfig(inst.config);
        const newConfig = { ...existingConfig, ...config };
        if (Object.prototype.hasOwnProperty.call(config || {}, 'access')) {
            newConfig.access = normalizeAccessConfig(config?.access);
        }
        await db_2.storeQueries.updateConfig(inst.id, JSON.stringify(newConfig));
        return { success: true, message: '配置已更新', config: newConfig };
    },
    async getServiceStatus() {
        const result = { docker: false, ollama: false };
        try {
            result.docker = await nasSystemdDocker.health();
        }
        catch {
            // Docker 不可用
        }
        try {
            await execAsync('ollama list');
            result.ollama = true;
        }
        catch {
            // Ollama 不可用
        }
        return result;
    },
    async installFromDockerfile(userId, payload) {
        const dockerfile = String(payload?.dockerfile || '').trim();
        if (!dockerfile) {
            throw new Error('dockerfile 不能为空');
        }
        if (dockerfile.length > 200000) {
            throw new Error('dockerfile 过大，超过 200KB 限制');
        }
        const now = Date.now();
        const appName = String(payload?.appName || 'Custom Docker App').trim() || 'Custom Docker App';
        const appId = `custom-dockerfile-${now}`;
        const installId = `${appId}_${now}`;
        const imageName = sanitizeDockerRef(String(payload?.imageName || ''), `nexusgen/custom-${now}:latest`);
        const containerName = sanitizeContainerName(String(payload?.containerName || ''), `nexus_custom_${now}`);
        const autoStart = payload?.autoStart !== false;
        const ports = payload?.ports && typeof payload.ports === 'object' ? payload.ports : {};
        const volumes = Array.isArray(payload?.volumes) ? payload.volumes : [];
        const envVars = payload?.envVars && typeof payload.envVars === 'object' ? payload.envVars : {};
        const config = {
            appName,
            imageName,
            containerName,
            dockerfile,
            autoStart,
            ports,
            volumes,
            envVars,
            source: 'dockerfile',
        };
        await db_2.storeQueries.insert(installId, appId, 'dockerfile', 'installing', JSON.stringify(config), userId);
        let tempDir = '';
        try {
            tempDir = fs_2.default.mkdtempSync(path_2.default.join(os_1.default.tmpdir(), 'nexus-dockerfile-'));
            fs_2.default.writeFileSync(path_2.default.join(tempDir, 'Dockerfile'), dockerfile, 'utf8');
            await execAsync(`docker build -t ${imageName} "${tempDir}"`, { timeout: 1800000 });
            if (!autoStart) {
                await db_2.storeQueries.updateStatus(installId, 'stopped');
                return { success: true, message: 'Dockerfile 构建成功（未启动容器）', installId, appId, imageName };
            }
            let cmd = `docker create --name ${containerName} --restart unless-stopped`;
            for (const [host, container] of Object.entries(ports || {})) {
                cmd += ` -p ${host}:${container}`;
            }
            for (const volume of volumes) {
                const raw = String(volume || '').trim();
                if (!raw)
                    continue;
                const parts = raw.split(':');
                if (parts.length >= 2) {
                    const hostSrc = normalizeStoreHostBindSource(parts[0], userId, appId);
                    const dst = parts[1];
                    const ro = parts[2] === 'ro' ? ':ro' : '';
                    cmd += ` -v ${shellSingleQuote(hostSrc)}:${shellSingleQuote(dst)}${ro}`;
                }
                else {
                    const hostSrc = normalizeStoreHostBindSource(raw, userId, appId);
                    cmd += ` -v ${shellSingleQuote(hostSrc)}:${shellSingleQuote(raw)}`;
                }
            }
            for (const [key, value] of Object.entries(envVars || {})) {
                cmd += ` -e ${key}=${value}`;
            }
            cmd += ` ${imageName}`;
            const { stdout } = await execAsync(cmd);
            const containerId = stdout.trim().substring(0, 12);
            await db_2.storeQueries.updateStatus(installId, 'installing', containerId);
            await execAsync(`docker start ${containerId}`);
            await db_2.storeQueries.updateStatus(installId, 'running', containerId);
            return { success: true, message: 'Dockerfile 构建并启动成功', installId, appId, imageName, containerId };
        }
        catch (error) {
            await db_2.storeQueries.updateStatus(installId, 'error');
            throw new Error(error?.message || 'Dockerfile 构建失败');
        }
        finally {
            if (tempDir && fs_2.default.existsSync(tempDir)) {
                fs_2.default.rmSync(tempDir, { recursive: true, force: true });
            }
        }
    },
    async _pullAndStartDocker(installId, app, config, userId) {
        const image = app.dockerImage;
        console.log(`[Store] 拉取 Docker 镜像: ${image}`);
        await nasSystemdDocker.pullImage(image);
        const volumes = config.volumes || app.volumes || [];
        const envVars = config.envVars || app.envVars || {};
        const webPort = resolveWebPort(app);
        const containerName = `nexus_${userIdSafe(userId)}_${app.id}`;
        const created = await nasSystemdDocker.createContainer({
            name: containerName,
            image,
            restart: 'unless-stopped',
            // 关键：不再做宿主端口映射，靠反向代理/overlay routing 直连容器 IP:port
            ports: [],
            volumes: toVolumeMounts(volumes, userId, app.id),
            env: toEnvList(envVars),
            labels: {
                'com.nexusgen.store.app_id': app.id,
                'com.nexusgen.store.type': app.type,
                'com.nexusgen.store.user_id': String(userId || ''),
                ...(webPort ? { 'com.nexusgen.store.web_port': String(webPort) } : {}),
            },
        });
        const containerId = String(created?.id || '').trim().substring(0, 12);
        await db_2.storeQueries.updateStatus(installId, 'installing', containerId);
        try {
            await nasSystemdDocker.startContainer(containerId);
            await db_2.storeQueries.updateStatus(installId, 'running', containerId);
            console.log(`[Store] 应用 ${app.name} 安装完成，容器 ID: ${containerId}`);
        }
        catch (startErr) {
            console.error(`[Store] 容器启动失败 [${app.id}]:`, startErr.message);
            await db_2.storeQueries.updateStatus(installId, 'error', containerId);
            throw startErr;
        }
        void webPort;
    },
    async _pullOllamaModel(installId, app) {
        const modelId = app.modelId;
        console.log(`[Store] 拉取 Ollama 模型: ${modelId}`);
        await execAsync(`ollama pull ${modelId}`, { timeout: 600000 });
        await db_2.storeQueries.updateStatus(installId, 'running');
        console.log(`[Store] 模型 ${app.name} 拉取完成`);
    },
    async _getDockerImageSizes(images) {
        const sizeMap = new Map();
        try {
            const { stdout } = await execAsync(`docker images --format '{{.Repository}}:{{.Tag}} {{.Size}}'`, { timeout: 5000 });
            for (const line of stdout.trim().split('\n')) {
                if (!line)
                    continue;
                const lastSpace = line.lastIndexOf(' ');
                const imageName = line.substring(0, lastSpace);
                const size = line.substring(lastSpace + 1);
                if (images.includes(imageName)) {
                    sizeMap.set(imageName, size);
                }
            }
        }
        catch {
            // Docker 查询失败，返回空 map，使用 JSON 中的预估值
        }
        return sizeMap;
    },
    async _refreshDockerImageSizesInBackground(apps) {
        for (const app of apps) {
            if (!app.dockerImage)
                continue;
            try {
                const imageRef = app.dockerImage.includes(':') ? app.dockerImage : `${app.dockerImage}:latest`;
                const lastColonIndex = imageRef.lastIndexOf(':');
                const repo = imageRef.substring(0, lastColonIndex);
                const tag = imageRef.substring(lastColonIndex + 1);
                const manifest = await fetch(`https://hub.docker.com/v2/repositories/${repo}/tags/${tag}`);
                if (!manifest.ok)
                    continue;
                const data = await manifest.json();
                const fullSize = Array.isArray(data.images)
                    ? data.images.reduce((sum, item) => sum + (item.size || 0), 0)
                    : 0;
                if (fullSize > 0) {
                    const sizeText = this._formatBytes(fullSize);
                    await db_2.storeSizeQueries.upsert(app.id, sizeText);
                }
            }
            catch {
                // 后台刷新失败忽略
            }
        }
    },
    _formatBytes(bytes) {
        if (bytes >= 1024 * 1024 * 1024) {
            return `${(bytes / 1024 / 1024 / 1024).toFixed(2)}GB`;
        }
        if (bytes >= 1024 * 1024) {
            return `${(bytes / 1024 / 1024).toFixed(0)}MB`;
        }
        return `${(bytes / 1024).toFixed(0)}KB`;
    },
};
//# sourceMappingURL=storeService.js.map