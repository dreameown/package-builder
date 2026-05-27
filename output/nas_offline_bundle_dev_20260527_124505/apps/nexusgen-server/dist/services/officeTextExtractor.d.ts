export interface OfficeTextExtractionResult {
    isOffice: boolean;
    supported: boolean;
    text: string;
}
export declare function isOfficeDocumentFileName(fileName: string): boolean;
export declare function isSupportedOfficeDocumentFileName(fileName: string): boolean;
export declare function extractOfficeTextFromFile(filePath: string): Promise<OfficeTextExtractionResult>;
//# sourceMappingURL=officeTextExtractor.d.ts.map