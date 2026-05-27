"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.initializeAgentRunSseResponse = initializeAgentRunSseResponse;
exports.formatAgentRunEventsSnapshot = formatAgentRunEventsSnapshot;
const express_1 = __importDefault(require("express"));
const authMiddleware_1 = require("../middleware/authMiddleware");
const db_2 = require("../database/db");
const agentRunService_1 = require("../services/agentRunService");
const runEventStream_1 = require("../services/runEventStream");
const router = express_1.default.Router();
router.use(authMiddleware_1.authMiddleware);
function isAgentRunEngineEnabled() {
    return process.env.AGENT_RUN_ENGINE_ENABLED !== 'false';
}
function writeSseEvent(res, payload) {
    const ts = Date.now();
    res.write(`: ${ts}\n\n`);
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
}
function initializeAgentRunSseResponse(res) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    res.write(': connected\n\n');
}
function formatAgentRunEventsSnapshot(run, events) {
    return {
        runId: run.id,
        status: run.status,
        events,
        ...(run.error_message ? { errorMessage: run.error_message } : {}),
    };
}
router.post('/', async (req, res) => {
    try {
        if (!isAgentRunEngineEnabled()) {
            res.status(503).json({ error: 'Agent Run Engine 当前已关闭，请回退到兼容链路。' });
            return;
        }
        const { prompt, sessionId, history = [], images = [], fileReferences, attachments, agentMessages, } = req.body;
        const userId = req.user.userId;
        if (!prompt && (!Array.isArray(images) || images.length === 0)) {
            res.status(400).json({ error: '消息内容不能为空' });
            return;
        }
        const createdRun = await agentRunService_1.agentRunService.createRun({
            prompt,
            sessionId,
            history,
            images,
            fileReferences: Array.isArray(fileReferences) ? fileReferences : attachments,
            agentMessages,
            userId,
        });
        void agentRunService_1.agentRunService.startRun(createdRun.runId).catch((error) => {
            console.error('[AIRunRoutes] 启动 run 失败:', error);
        });
        res.status(201).json(createdRun);
    }
    catch (error) {
        console.error('[AIRunRoutes] 创建 run 失败:', error);
        res.status(500).json({ error: error.message || '创建 run 失败' });
    }
});
router.get('/:id/events', async (req, res) => {
    try {
        if (!isAgentRunEngineEnabled()) {
            res.status(503).json({ error: 'Agent Run Engine 当前已关闭，请回退到兼容链路。' });
            return;
        }
        const runId = req.params.id;
        const run = await db_2.agentRunQueries.findById(runId);
        if (!run) {
            res.status(404).json({ error: 'Run 不存在' });
            return;
        }
        if (run.user_id !== req.user.userId) {
            res.status(403).json({ error: '无权访问该 run' });
            return;
        }
        const events = await runEventStream_1.runEventStream.getReplayEvents(runId);
        res.json(formatAgentRunEventsSnapshot(run, events));
    }
    catch (error) {
        console.error('[AIRunRoutes] 获取 run 事件快照失败:', error);
        res.status(500).json({ error: error.message || '获取 run 事件快照失败' });
    }
});
router.get('/:id/stream', async (req, res) => {
    try {
        if (!isAgentRunEngineEnabled()) {
            res.status(503).json({ error: 'Agent Run Engine 当前已关闭，请回退到兼容链路。' });
            return;
        }
        const runId = req.params.id;
        const run = await db_2.agentRunQueries.findById(runId);
        if (!run) {
            res.status(404).json({ error: 'Run 不存在' });
            return;
        }
        if (run.user_id !== req.user.userId) {
            res.status(403).json({ error: '无权访问该 run' });
            return;
        }
        initializeAgentRunSseResponse(res);
        const replayEvents = await runEventStream_1.runEventStream.getReplayEvents(runId);
        for (const event of replayEvents) {
            writeSseEvent(res, event);
        }
        let currentHeartbeat = null;
        const startHeartbeat = () => {
            if (currentHeartbeat)
                clearInterval(currentHeartbeat);
            currentHeartbeat = setInterval(() => {
                if (!res.writableEnded) {
                    res.write(': heartbeat\n\n');
                }
                else if (currentHeartbeat) {
                    clearInterval(currentHeartbeat);
                }
            }, 15000);
        };
        startHeartbeat();
        const unsubscribe = runEventStream_1.runEventStream.subscribe(runId, (event) => {
            if (res.writableEnded) {
                return;
            }
            if (currentHeartbeat)
                clearInterval(currentHeartbeat);
            try {
                writeSseEvent(res, event);
            }
            catch (e) {
                console.error('[AIRunRoutes] SSE 写入失败:', e);
            }
            if (event.type === 'run_completed' || event.type === 'run_failed') {
                unsubscribe();
                res.end();
            }
            else {
                startHeartbeat();
            }
        });
        req.on('close', () => {
            if (currentHeartbeat)
                clearInterval(currentHeartbeat);
            unsubscribe();
        });
        if (run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled') {
            if (currentHeartbeat)
                clearInterval(currentHeartbeat);
            res.end();
        }
    }
    catch (error) {
        console.error('[AIRunRoutes] 订阅 run 事件失败:', error);
        if (!res.headersSent) {
            res.status(500).json({ error: error.message || '订阅 run 事件失败' });
        }
    }
});
router.post('/:id/confirm', async (req, res) => {
    try {
        if (!isAgentRunEngineEnabled()) {
            res.status(503).json({ error: 'Agent Run Engine 当前已关闭，请回退到兼容链路。' });
            return;
        }
        const runId = req.params.id;
        const run = await db_2.agentRunQueries.findById(runId);
        if (!run) {
            res.status(404).json({ error: 'Run 不存在' });
            return;
        }
        if (run.user_id !== req.user.userId) {
            res.status(403).json({ error: '无权确认该 run' });
            return;
        }
        const result = await agentRunService_1.agentRunService.confirmRun(runId, req.body);
        res.json(result);
    }
    catch (error) {
        console.error('[AIRunRoutes] 确认 run 失败:', error);
        res.status(500).json({ error: error.message || '确认 run 失败' });
    }
});
router.post('/:id/cancel', async (req, res) => {
    try {
        if (!isAgentRunEngineEnabled()) {
            res.status(503).json({ error: 'Agent Run Engine 当前已关闭，请回退到兼容链路。' });
            return;
        }
        const runId = req.params.id;
        const run = await db_2.agentRunQueries.findById(runId);
        if (!run) {
            res.status(404).json({ error: 'Run 不存在' });
            return;
        }
        if (run.user_id !== req.user.userId) {
            res.status(403).json({ error: '无权取消该 run' });
            return;
        }
        const result = await agentRunService_1.agentRunService.cancelRun(runId, req.body?.reason);
        res.json(result);
    }
    catch (error) {
        console.error('[AIRunRoutes] 取消 run 失败:', error);
        res.status(500).json({ error: error.message || '取消 run 失败' });
    }
});
exports.default = router;
//# sourceMappingURL=aiRunRoutes.js.map