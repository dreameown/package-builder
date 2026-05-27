"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = __importDefault(require("express"));
const multer_1 = __importDefault(require("multer"));
const path_2 = __importDefault(require("path"));
const fs_2 = __importDefault(require("fs"));
const fileProcessor_1 = require("../services/fileProcessor");
const router = express_1.default.Router();
// WARNING/TODO:
// This endpoint is legacy and should not be used as the long-term document parsing API.
// It accepts raw uploaded bytes, writes a temp file, and calls fileProcessor. Current
// fileProcessor now only extracts text/* uploads, so non-text uploads return empty text.
// For NAS-stored files, add a logical-path endpoint
// such as POST /api/fs/parse { path } that performs ACL checks and reads via file-gateway
// or a dedicated document parser module. Do not keep client download -> server re-upload
// flows around this endpoint.
const upload = (0, multer_1.default)({
    storage: multer_1.default.diskStorage({
        destination: (_req, _file, cb) => {
            const tempDir = path_2.default.join(__dirname, '../../temp');
            if (!fs_2.default.existsSync(tempDir)) {
                fs_2.default.mkdirSync(tempDir, { recursive: true });
            }
            cb(null, tempDir);
        },
        filename: (_req, file, cb) => {
            cb(null, `${Date.now()}-${file.originalname}`);
        }
    })
});
router.post('/parse', upload.single('file'), async (req, res) => {
    try {
        if (!req.file) {
            res.status(400).json({ error: '没有上传文件' });
            return;
        }
        const result = await (0, fileProcessor_1.processFile)(req.file.path, req.file.mimetype, req.file.filename, path_2.default.join(__dirname, '../../temp'));
        // 删除临时文件
        fs_2.default.unlinkSync(req.file.path);
        res.json({ text: result.extractedText || '' });
    }
    catch (error) {
        console.error('解析文件失败:', error);
        res.status(500).json({ error: '解析文件失败' });
    }
});
exports.default = router;
//# sourceMappingURL=parseRoutes.js.map