"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = __importDefault(require("express"));
const authMiddleware_1 = require("../middleware/authMiddleware");
const orchestratorService_1 = require("../services/orchestratorService");
const router = express_1.default.Router();
router.use(authMiddleware_1.authMiddleware);
router.post('/orchestrate', async (req, res) => {
    try {
        const userId = req.user?.userId;
        if (!userId) {
            res.status(401).json({ error: 'UNAUTHORIZED' });
            return;
        }
        const result = await (0, orchestratorService_1.buildOrchestratedPrompt)(userId, {
            sessionId: req.body?.sessionId,
            userInput: req.body?.userInput,
            history: req.body?.history,
            contextPolicy: req.body?.contextPolicy,
            memoryPolicy: req.body?.memoryPolicy,
        });
        res.json({ ok: true, ...result });
    }
    catch (err) {
        res.status(400).json({ ok: false, error: err?.message || 'orchestrate failed' });
    }
});
router.post('/memory/commit', async (req, res) => {
    try {
        const userId = req.user?.userId;
        if (!userId) {
            res.status(401).json({ error: 'UNAUTHORIZED' });
            return;
        }
        const sessionId = String(req.body?.sessionId || '').trim();
        const userInput = String(req.body?.userInput || '').trim();
        if (!sessionId || !userInput) {
            res.status(400).json({ ok: false, error: 'sessionId and userInput are required' });
            return;
        }
        await (0, orchestratorService_1.persistConversationMemory)({
            userId,
            sessionId,
            userInput,
            assistantOutput: req.body?.assistantOutput,
        });
        res.json({ ok: true });
    }
    catch (err) {
        res.status(500).json({ ok: false, error: err?.message || 'memory commit failed' });
    }
});
exports.default = router;
//# sourceMappingURL=aiOrchestratorRoutes.js.map