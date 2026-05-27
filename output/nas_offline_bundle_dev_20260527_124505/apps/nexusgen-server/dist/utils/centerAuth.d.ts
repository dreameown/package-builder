export declare function getCenterAuthUrl(): Promise<string>;
export declare function centerAuthJson<T>(method: 'POST' | 'GET', apiPath: string, body?: unknown): Promise<{
    status: number;
    data: T | null;
    rawText: string;
}>;
//# sourceMappingURL=centerAuth.d.ts.map