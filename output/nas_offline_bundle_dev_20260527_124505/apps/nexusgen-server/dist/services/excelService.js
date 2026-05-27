"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.generateExcelFile = generateExcelFile;
const exceljs_1 = __importDefault(require("exceljs"));
const fs_2 = __importDefault(require("fs"));
const path_2 = __importDefault(require("path"));
const GENERATED_DIR = process.env.EXCEL_OUTPUT_DIR || path_2.default.resolve(__dirname, '../../data/generated');
async function ensureDir(dir) {
    if (!fs_2.default.existsSync(dir)) {
        fs_2.default.mkdirSync(dir, { recursive: true });
    }
}
async function generateExcelFile(params) {
    try {
        // 验证参数
        if (!params.title || typeof params.title !== 'string' || params.title.trim() === '') {
            return {
                success: false,
                message: '标题不能为空',
            };
        }
        if (!params.sheets || !Array.isArray(params.sheets) || params.sheets.length === 0) {
            return {
                success: false,
                message: 'sheets 不能为空',
            };
        }
        const workbook = new exceljs_1.default.Workbook();
        const theme = {
            primaryColor: params.theme?.primaryColor ?? '0088CC',
            fontFace: params.theme?.fontFace ?? 'Arial',
        };
        for (const sheetData of params.sheets) {
            const worksheet = workbook.addWorksheet(sheetData.name);
            const data = sheetData.data || [];
            for (let rowIdx = 0; rowIdx < data.length; rowIdx++) {
                const rowData = data[rowIdx];
                const row = worksheet.addRow(rowData);
                // 第一行作为表头，添加样式
                if (rowIdx === 0) {
                    row.eachCell((cell) => {
                        cell.font = {
                            name: theme.fontFace,
                            bold: true,
                            color: { argb: 'FFFFFFFF' },
                        };
                        if (theme.primaryColor) {
                            cell.fill = {
                                type: 'pattern',
                                pattern: 'solid',
                                fgColor: { argb: theme.primaryColor.replace('#', '') },
                            };
                        }
                    });
                }
            }
            // 设置列宽
            if (worksheet.columns) {
                worksheet.columns.forEach((column) => {
                    column.width = 15;
                });
            }
        }
        // 写入文件
        await ensureDir(GENERATED_DIR);
        const safeTitle = params.title.replace(/[^a-zA-Z0-9\u4e00-\u9fff]/g, '_').substring(0, 30);
        const timestamp = Date.now();
        const filename = `${safeTitle}_${timestamp}.xlsx`;
        const filePath = path_2.default.join(GENERATED_DIR, filename);
        await workbook.xlsx.writeFile(filePath);
        const stat = fs_2.default.statSync(filePath);
        const downloadUrl = `/api/xlsx/download/${encodeURIComponent(filename)}`;
        return {
            success: true,
            filePath,
            downloadUrl,
            filename,
            fileSize: stat.size,
            message: `Excel 已生成：${filename}（${(stat.size / 1024).toFixed(1)}KB）`,
        };
    }
    catch (error) {
        console.error('[ExcelService] 生成失败:', error);
        return {
            success: false,
            message: `Excel 生成失败: ${error.message}`,
        };
    }
}
//# sourceMappingURL=excelService.js.map