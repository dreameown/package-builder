"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.convertOfficeToPdf = convertOfficeToPdf;
exports.processFile = processFile;
const fs_2 = __importDefault(require("fs"));
const path_2 = __importDefault(require("path"));
const child_process_1 = require("child_process");
const util_1 = require("util");
const execFileAsync = (0, util_1.promisify)(child_process_1.execFile);
const LIBREOFFICE_PATH = process.env.LIBREOFFICE_PATH || 'soffice';
const OFFICE_PREVIEW_TIMEOUT_MS = parseInt(process.env.OFFICE_PREVIEW_TIMEOUT_MS || '60000');
const OFFICE_PREVIEW_ENABLED = process.env.OFFICE_PREVIEW_ENABLED !== 'false';
async function processText(filePath) {
    try {
        return fs_2.default.readFileSync(filePath, 'utf-8');
    }
    catch (error) {
        console.error('文本处理错误:', error);
        return '';
    }
}
/**
 * 使用 LibreOffice 将 Office 文档转换为 PDF 预览产物
 * 成功返回 pdf 路径，失败返回 undefined（不影响上传）
 */
async function convertOfficeToPdf(filePath, outputDir, fileId) {
    if (!OFFICE_PREVIEW_ENABLED) {
        console.log('[OfficePreview] 已禁用（OFFICE_PREVIEW_ENABLED=false）');
        return undefined;
    }
    // LibreOffice 输出文件名 = 原文件名去掉扩展名 + .pdf
    const expectedPdf = path_2.default.join(outputDir, `${path_2.default.basename(filePath, path_2.default.extname(filePath))}.pdf`);
    const finalPdf = path_2.default.join(outputDir, `${fileId}_preview.pdf`);
    try {
        console.log(`[OfficePreview] 开始转换: ${filePath}`);
        await execFileAsync(LIBREOFFICE_PATH, ['--headless', '--convert-to', 'pdf', '--outdir', outputDir, filePath], { timeout: OFFICE_PREVIEW_TIMEOUT_MS });
        if (fs_2.default.existsSync(expectedPdf)) {
            fs_2.default.renameSync(expectedPdf, finalPdf);
            console.log(`[OfficePreview] 转换成功: ${finalPdf}`);
            return finalPdf;
        }
        else {
            console.warn('[OfficePreview] 转换完成但未找到输出文件:', expectedPdf);
            return undefined;
        }
    }
    catch (error) {
        console.warn('[OfficePreview] 转换失败（不影响文件上传）:', error.message);
        return undefined;
    }
}
/**
 * Legacy upload-parser helper used by /api/parse. It only extracts text/* uploads
 * and basic file metadata. Document parsing and media thumbnailing belong in
 * dedicated modules, not this API server helper.
 */
async function processFile(filePath, mimeType, fileId, thumbnailDir) {
    const result = {};
    void fileId;
    void thumbnailDir;
    try {
        if (mimeType.startsWith('text/')) {
            result.extractedText = await processText(filePath);
        }
        const stats = fs_2.default.statSync(filePath);
        result.metadata = {
            size: stats.size,
            created: stats.birthtime,
            modified: stats.mtime,
        };
        return result;
    }
    catch (error) {
        console.error('文件处理错误:', error);
        return result;
    }
}
//# sourceMappingURL=fileProcessor.js.map