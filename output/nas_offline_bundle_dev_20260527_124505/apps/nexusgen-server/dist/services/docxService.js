"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.generateDocxFile = generateDocxFile;
const docx_1 = require("docx");
const fs_2 = __importDefault(require("fs"));
const path_2 = __importDefault(require("path"));
const GENERATED_DIR = process.env.DOCX_OUTPUT_DIR || path_2.default.resolve(__dirname, '../../data/generated');
async function ensureDir(dir) {
    if (!fs_2.default.existsSync(dir)) {
        fs_2.default.mkdirSync(dir, { recursive: true });
    }
}
async function generateDocxFile(params) {
    try {
        // 验证 title
        if (!params.title || typeof params.title !== 'string' || params.title.trim() === '') {
            return {
                success: false,
                message: '标题不能为空',
            };
        }
        const theme = {
            primaryColor: params.theme?.primaryColor ?? '0088CC',
            fontFace: params.theme?.fontFace ?? 'Arial',
        };
        const children = [];
        children.push(new docx_1.Paragraph({
            heading: docx_1.HeadingLevel.HEADING_1,
            children: [
                new docx_1.TextRun({
                    text: params.title,
                    color: theme.primaryColor,
                    font: theme.fontFace,
                    size: 48,
                    bold: true,
                }),
            ],
        }));
        if (params.subtitle) {
            children.push(new docx_1.Paragraph({
                children: [
                    new docx_1.TextRun({
                        text: params.subtitle,
                        font: theme.fontFace,
                        size: 24,
                        color: '666666',
                    }),
                ],
            }));
        }
        if (params.sections && params.sections.length > 0) {
            for (const section of params.sections) {
                if (section.heading) {
                    children.push(new docx_1.Paragraph({
                        heading: docx_1.HeadingLevel.HEADING_2,
                        children: [
                            new docx_1.TextRun({
                                text: section.heading,
                                color: theme.primaryColor,
                                font: theme.fontFace,
                            }),
                        ],
                    }));
                }
                const sectionContent = section.content;
                if (typeof sectionContent === 'string') {
                    const lines = sectionContent.split('\n').filter((line) => line.trim() !== '');
                    for (const line of lines) {
                        children.push(new docx_1.Paragraph({
                            children: [new docx_1.TextRun({ text: line, font: theme.fontFace })],
                        }));
                    }
                }
                else if (Array.isArray(sectionContent)) {
                    for (const item of sectionContent) {
                        children.push(new docx_1.Paragraph({
                            children: [
                                new docx_1.TextRun({
                                    text: item.text,
                                    font: theme.fontFace,
                                    bold: (item.level ?? 0) > 0,
                                }),
                            ],
                        }));
                    }
                }
            }
        }
        if (params.content) {
            if (typeof params.content === 'string') {
                const lines = params.content.split('\n').filter((line) => line.trim() !== '');
                for (const line of lines) {
                    children.push(new docx_1.Paragraph({
                        children: [new docx_1.TextRun({ text: line, font: theme.fontFace })],
                    }));
                }
            }
            else if (Array.isArray(params.content)) {
                for (const item of params.content) {
                    children.push(new docx_1.Paragraph({
                        children: [
                            new docx_1.TextRun({
                                text: item.text,
                                font: theme.fontFace,
                                bold: (item.level ?? 0) > 0,
                            }),
                        ],
                    }));
                }
            }
        }
        const doc = new docx_1.Document({
            sections: [
                {
                    properties: {},
                    children,
                },
            ],
        });
        await ensureDir(GENERATED_DIR);
        const safeTitle = params.title.replace(/[^a-zA-Z0-9\u4e00-\u9fff]/g, '_').substring(0, 30);
        const timestamp = Date.now();
        const filename = `${safeTitle}_${timestamp}.docx`;
        const filePath = path_2.default.join(GENERATED_DIR, filename);
        const buffer = await docx_1.Packer.toBuffer(doc);
        fs_2.default.writeFileSync(filePath, buffer);
        const stat = fs_2.default.statSync(filePath);
        const downloadUrl = `/api/docx/download/${encodeURIComponent(filename)}`;
        return {
            success: true,
            filePath,
            downloadUrl,
            filename,
            fileSize: stat.size,
            message: `Word 文档已生成：${filename}（${(stat.size / 1024).toFixed(1)}KB）`,
        };
    }
    catch (error) {
        console.error('[DocxService] 生成失败:', error);
        return {
            success: false,
            message: `Word 文档生成失败: ${error.message}`,
        };
    }
}
//# sourceMappingURL=docxService.js.map