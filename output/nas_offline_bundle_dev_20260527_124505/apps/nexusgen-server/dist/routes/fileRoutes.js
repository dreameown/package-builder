"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = __importDefault(require("express"));
const authMiddleware_1 = require("../middleware/authMiddleware");
const agentService_1 = require("../services/agentService");
const router = express_1.default.Router();
// 注意：旧版 `/api/files/*` 曾经使用 UPLOAD_DIR 进行物理落盘与 SQLite 元数据管理。
// 该实现已下线；文件读写统一走 `/api/fs/*`（直接对接 storaged/FUSE 挂载）。
// 这里仅保留 AI Agent 工具调用相关接口，避免客户端改动过大。
router.use(authMiddleware_1.authMiddleware, (0, authMiddleware_1.requireAnyCapability)(['file_read']));
/**
 * 获取可用的 Agent 工具列表
 * GET /api/files/agents/tools
 */
router.get('/agents/tools', async (_req, res) => {
    try {
        const tools = (0, agentService_1.getAgentTools)();
        res.json({
            tools,
            count: tools.length,
        });
    }
    catch (error) {
        console.error('获取Agent工具列表错误:', error);
        res.status(500).json({ error: error.message || '获取工具列表失败' });
    }
});
/**
 * 执行 Agent 工具调用
 * POST /api/files/agents/execute
 */
router.post('/agents/execute', async (req, res) => {
    console.log('[/agents/execute] 收到请求:', JSON.stringify(req.body));
    try {
        const { toolName, parameters } = req.body;
        const userId = req.user.userId;
        console.log('[/agents/execute] toolName:', toolName, 'parameters:', parameters, 'userId:', userId);
        if (!toolName) {
            console.log('[/agents/execute] 错误: 工具名称为空');
            res.status(400).json({ error: '工具名称不能为空' });
            return;
        }
        if (!parameters || typeof parameters !== 'object') {
            console.log('[/agents/execute] 错误: 参数无效');
            res.status(400).json({ error: '工具参数无效' });
            return;
        }
        console.log('[/agents/execute] 调用 executeAgentTool...');
        const result = await (0, agentService_1.executeAgentTool)(toolName, parameters, userId);
        console.log('[/agents/execute] 结果:', JSON.stringify(result).substring(0, 500));
        res.json(result);
    }
    catch (error) {
        console.error('[/agents/execute] 执行Agent工具错误:', error);
        res.status(500).json({ error: error.message || '执行工具失败' });
    }
});
/**
 * 旧版文件 Agent 对话接口。
 * POST /api/files/agents/chat
 */
router.post('/agents/chat', async (req, res) => {
    void req;
    res.status(410).json({
        error: '旧版文件 Agent 对话接口已下线，请使用 /api/ai/chat/stream 或 /api/ai/runs。',
    });
});
exports.default = router;
//# sourceMappingURL=fileRoutes.js.map