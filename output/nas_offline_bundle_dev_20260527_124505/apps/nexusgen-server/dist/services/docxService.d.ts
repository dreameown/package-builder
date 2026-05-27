export interface DocxSectionContent {
    text: string;
    level?: number;
}
export interface DocxSection {
    heading?: string;
    content: string | DocxSectionContent[];
}
export interface DocxGenerateParams {
    title: string;
    subtitle?: string;
    content?: string | DocxSectionContent[];
    sections?: DocxSection[];
    author?: string;
    theme?: {
        primaryColor?: string;
        fontFace?: string;
    };
}
export interface DocxGenerateResult {
    success: boolean;
    filePath?: string;
    downloadUrl?: string;
    filename?: string;
    fileSize?: number;
    message?: string;
}
export declare function generateDocxFile(params: DocxGenerateParams): Promise<DocxGenerateResult>;
//# sourceMappingURL=docxService.d.ts.map