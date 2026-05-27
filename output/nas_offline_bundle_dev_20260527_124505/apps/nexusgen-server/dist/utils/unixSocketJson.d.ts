export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
type UnixJsonOptions = {
    socketPath: string;
    method: HttpMethod;
    path: string;
    headers?: Record<string, string>;
    body?: unknown;
    timeoutMs?: number;
};
export declare function unixSocketJson<T = unknown>({ socketPath, method, path, headers, body, timeoutMs, }: UnixJsonOptions): Promise<{
    status: number;
    data: T | null;
    rawText: string;
}>;
export {};
//# sourceMappingURL=unixSocketJson.d.ts.map