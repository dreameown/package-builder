"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = __importDefault(require("express"));
const authMiddleware_1 = require("../middleware/authMiddleware");
const storagedConfigService_1 = require("../services/storagedConfigService");
const nasStorageClient_1 = require("../services/nasStorageClient");
const storageLayoutBuilder_1 = require("../services/storageLayoutBuilder");
const userFsDefaults_1 = require("../services/userFsDefaults");
const router = express_1.default.Router();
router.use(authMiddleware_1.authMiddleware, (0, authMiddleware_1.requireAnyCapability)(['file_read', 'media_read']));
/**
 * GET /api/storage/layout
 * 优先代理 nas_all_in_one 的布局；失败时用本机 storaged 配置推导。
 */
router.get('/layout', async (req, res) => {
    try {
        let layout = await (0, nasStorageClient_1.fetchNasStorageLayoutRemote)();
        if (!layout || typeof layout !== 'object' || layout.error !== undefined) {
            const pools = (0, storagedConfigService_1.loadStoragedPools)();
            layout = (0, storageLayoutBuilder_1.buildLocalStorageLayout)(pools);
        }
        const userId = String(req.user?.userId || '').trim();
        if (userId) {
            const userRoot = await (0, userFsDefaults_1.getDefaultUserRootLogicalPath)(userId);
            const userAlbum = await (0, userFsDefaults_1.getDefaultUserAlbumLogicalPath)(userId);
            const userFile = await (0, userFsDefaults_1.getDefaultUserDocumentLogicalPath)(userId);
            const userVideo = await (0, userFsDefaults_1.getDefaultUserVideoLogicalPath)(userId);
            res.json({
                ...layout,
                default_user_root_logical: userRoot,
                default_album_logical: userAlbum,
                default_file_logical: userFile,
                default_video_logical: userVideo,
            });
            return;
        }
        res.json(layout);
    }
    catch (e) {
        res.status(500).json({ error: e?.message || 'storage layout failed' });
    }
});
exports.default = router;
//# sourceMappingURL=storageRoutes.js.map