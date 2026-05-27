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
const express_1 = __importDefault(require("express"));
const authMiddleware_1 = require("../middleware/authMiddleware");
const storeService_1 = require("../services/storeService");
const nasSystemdDocker = __importStar(require("../services/nasSystemdDockerClient"));
const router = express_1.default.Router();
// 所有商店路由都需要认证
router.use(authMiddleware_1.authMiddleware);
const requireAppManage = (0, authMiddleware_1.requireAnyCapability)(['app_manage']);
/**
 * 获取应用列表
 * GET /api/store/apps?type=docker|ai_model&category=xxx&search=xxx&channel=stable&platform=android&clientVersion=1.2.3
 */
router.get('/apps', async (req, res) => {
    try {
        const { type, category, search, channel, platform, clientVersion } = req.query;
        const userId = req.user?.userId;
        const apps = await storeService_1.storeService.getApps({
            type: type,
            category: category,
            search: search,
            channel: channel,
            platform: platform,
            clientVersion: clientVersion,
            userId,
        });
        if (!Array.isArray(apps)) {
            res.status(502).json({ error: 'center-app-store 返回结构异常（期望数组）' });
            return;
        }
        res.json(apps);
    }
    catch (error) {
        console.error('获取应用列表失败:', error);
        res.status(500).json({ error: error.message });
    }
});
/**
 * 获取单个应用详情
 * GET /api/store/apps/:id
 */
router.get('/apps/:id', async (req, res) => {
    try {
        const userId = req.user?.userId;
        const app = await storeService_1.storeService.getApp(req.params.id, userId);
        if (!app) {
            res.status(404).json({ error: '应用不存在' });
            return;
        }
        res.json(app);
    }
    catch (error) {
        console.error('获取应用详情失败:', error);
        res.status(500).json({ error: error.message });
    }
});
/**
 * 安装应用
 * POST /api/store/apps/:id/install
 */
router.post('/apps/:id/install', async (req, res) => {
    try {
        requireAppManage(req, res, () => { });
        if (res.headersSent)
            return;
        const userId = req.user?.userId;
        const config = req.body.config || {};
        const result = await storeService_1.storeService.installApp(req.params.id, userId, config);
        res.json(result);
    }
    catch (error) {
        console.error('安装应用失败:', error);
        const msg = String(error?.message || '');
        if (msg === 'FORBIDDEN') {
            res.status(403).json({ error: '无权限' });
            return;
        }
        res.status(500).json({ error: msg });
    }
});
/**
 * 启动应用
 * POST /api/store/apps/:id/start
 */
router.post('/apps/:id/start', async (req, res) => {
    try {
        const userId = req.user?.userId;
        const result = await storeService_1.storeService.startApp(req.params.id, userId);
        res.json(result);
    }
    catch (error) {
        console.error('启动应用失败:', error);
        const msg = String(error?.message || '');
        if (msg === 'FORBIDDEN') {
            res.status(403).json({ error: '无权限' });
            return;
        }
        res.status(500).json({ error: msg });
    }
});
/**
 * 停止应用
 * POST /api/store/apps/:id/stop
 */
router.post('/apps/:id/stop', async (req, res) => {
    try {
        const userId = req.user?.userId;
        const result = await storeService_1.storeService.stopApp(req.params.id, userId);
        res.json(result);
    }
    catch (error) {
        console.error('停止应用失败:', error);
        const msg = String(error?.message || '');
        if (msg === 'FORBIDDEN') {
            res.status(403).json({ error: '无权限' });
            return;
        }
        res.status(500).json({ error: msg });
    }
});
/**
 * 卸载应用
 * DELETE /api/store/apps/:id
 */
router.delete('/apps/:id', async (req, res) => {
    try {
        requireAppManage(req, res, () => { });
        if (res.headersSent)
            return;
        const userId = req.user?.userId;
        const result = await storeService_1.storeService.uninstallApp(req.params.id, userId);
        res.json(result);
    }
    catch (error) {
        console.error('卸载应用失败:', error);
        const msg = String(error?.message || '');
        if (msg === 'FORBIDDEN') {
            res.status(403).json({ error: '无权限' });
            return;
        }
        res.status(500).json({ error: msg });
    }
});
/**
 * 获取容器日志
 * GET /api/store/apps/:id/logs?lines=100
 */
router.get('/apps/:id/logs', async (req, res) => {
    try {
        const userId = req.user?.userId;
        const lines = parseInt(req.query.lines) || 100;
        const logs = await storeService_1.storeService.getAppLogs(req.params.id, userId, lines);
        res.json({ logs });
    }
    catch (error) {
        console.error('获取日志失败:', error);
        res.status(500).json({ error: error.message });
    }
});
/**
 * 更新应用配置
 * PUT /api/store/apps/:id/config
 */
router.put('/apps/:id/config', async (req, res) => {
    try {
        requireAppManage(req, res, () => { });
        if (res.headersSent)
            return;
        const userId = req.user?.userId;
        const config = req.body;
        const result = await storeService_1.storeService.updateAppConfig(req.params.id, userId, config);
        res.json(result);
    }
    catch (error) {
        console.error('更新配置失败:', error);
        const msg = String(error?.message || '');
        if (msg === 'FORBIDDEN') {
            res.status(403).json({ error: '无权限' });
            return;
        }
        res.status(500).json({ error: msg });
    }
});
/**
 * 获取 Docker/Ollama 服务状态
 * GET /api/store/status
 */
router.get('/status', async (_req, res) => {
    try {
        const status = await storeService_1.storeService.getServiceStatus();
        res.json(status);
    }
    catch (error) {
        console.error('获取服务状态失败:', error);
        res.status(500).json({ error: error.message });
    }
});
/**
 * 通过 Dockerfile 安装自定义应用
 * POST /api/store/dockerfile/install
 */
router.post('/dockerfile/install', async (req, res) => {
    try {
        const userId = req.user?.userId;
        if (!userId) {
            res.status(401).json({ error: '未登录或会话已失效' });
            return;
        }
        const result = await storeService_1.storeService.installFromDockerfile(userId, req.body || {});
        res.json(result);
    }
    catch (error) {
        console.error('Dockerfile 安装失败:', error);
        res.status(500).json({ error: error.message || 'Dockerfile 安装失败' });
    }
});
/**
 * 获取 Docker 应用中心配置（agent 层）
 * GET /api/store/app-center/apps
 */
router.get('/app-center/apps', async (_req, res) => {
    try {
        const result = await nasSystemdDocker.getAppCenterApps();
        res.json(result);
    }
    catch (error) {
        console.error('获取 app-center apps 失败:', error);
        res.status(500).json({ error: error.message || '获取 app-center apps 失败' });
    }
});
/**
 * 更新 Docker 应用中心配置（agent 层）
 * PUT /api/store/app-center/apps
 */
router.put('/app-center/apps', async (req, res) => {
    try {
        requireAppManage(req, res, () => { });
        if (res.headersSent)
            return;
        const apps = Array.isArray(req.body?.apps) ? req.body.apps : [];
        const result = await nasSystemdDocker.putAppCenterApps({ apps });
        res.json(result);
    }
    catch (error) {
        console.error('更新 app-center apps 失败:', error);
        res.status(500).json({ error: error.message || '更新 app-center apps 失败' });
    }
});
exports.default = router;
//# sourceMappingURL=storeRoutes.js.map