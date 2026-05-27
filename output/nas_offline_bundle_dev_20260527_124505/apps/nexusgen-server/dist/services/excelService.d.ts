export interface ExcelSheetData {
    name: string;
    data: Array<Array<string | number>>;
}
export interface ExcelGenerateParams {
    title: string;
    sheets: ExcelSheetData[];
    theme?: {
        primaryColor?: string;
        fontFace?: string;
    };
}
export interface ExcelGenerateResult {
    success: boolean;
    filePath?: string;
    downloadUrl?: string;
    filename?: string;
    fileSize?: number;
    message?: string;
}
export declare function generateExcelFile(params: ExcelGenerateParams): Promise<ExcelGenerateResult>;
//# sourceMappingURL=excelService.d.ts.map