export interface ProcessedFileInfo {
    extractedText?: string;
    thumbnailPath?: string;
    previewPath?: string;
    summary?: string;
    metadata?: Record<string, any>;
}
/**
 * 使用 LibreOffice 将 Office 文档转换为 PDF 预览产物
 * 成功返回 pdf 路径，失败返回 undefined（不影响上传）
 */
export declare function convertOfficeToPdf(filePath: string, outputDir: string, fileId: string): Promise<string | undefined>;
/**
 * Legacy upload-parser helper used by /api/parse. It only extracts text/* uploads
 * and basic file metadata. Document parsing and media thumbnailing belong in
 * dedicated modules, not this API server helper.
 */
export declare function processFile(filePath: string, mimeType: string, fileId: string, thumbnailDir: string): Promise<ProcessedFileInfo>;
//# sourceMappingURL=fileProcessor.d.ts.map