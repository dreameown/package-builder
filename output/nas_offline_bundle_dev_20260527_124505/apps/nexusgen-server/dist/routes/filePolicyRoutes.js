"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = __importDefault(require("express"));
const authMiddleware_1 = require("../middleware/authMiddleware");
const filePolicyEventBus_1 = require("../services/filePolicyEventBus");
const router = express_1.default.Router();
router.use(authMiddleware_1.authMiddleware, (0, authMiddleware_1.requireAnyCapability)(['file_write', 'file_delete']));
router.post('/visibility', async (req, res) => {
    try {
        const fileId = String(req.body?.file_id || req.body?.asset_id || '').trim();
        const ownerUserId = String(req.body?.owner_user_id || '').trim();
        const isPublic = Boolean(req.body?.is_public);
        if (!fileId) {
            res.status(400).json({ error: 'file_id (or asset_id) is required' });
            return;
        }
        if (!ownerUserId) {
            res.status(400).json({ error: 'owner_user_id is required' });
            return;
        }
        const evt = {
            event_type: 'file_policy_visibility_changed',
            file_id: fileId,
            owner_user_id: ownerUserId,
            is_public: isPublic,
            updated_at: Date.now(),
        };
        await (0, filePolicyEventBus_1.publishFilePolicyVisibilityChanged)(evt);
        res.json({ ok: true, event: evt });
    }
    catch (err) {
        res.status(500).json({ error: err?.message || 'publish policy event failed' });
    }
});
exports.default = router;
//# sourceMappingURL=filePolicyRoutes.js.map