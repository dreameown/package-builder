export declare function getCenterAppStoreUrl(): Promise<string>;
export declare function centerAppStoreJson<T>(method: 'POST' | 'GET', apiPath: string, body?: unknown): Promise<{
    status: number;
    data: T | null;
    rawText: string;
}>;
//# sourceMappingURL=centerAppStore.d.ts.map