export declare function buildPersonalMemoryContext(userId: string, prompt: string): Promise<string | null>;
export declare function rerankFilesByPersonalMemory<T extends Record<string, unknown>>(userId: string | undefined, query: string | undefined, files: T[]): Promise<T[]>;
//# sourceMappingURL=userMemoryPersonalizationService.d.ts.map