export declare function fetchNasStorageLayoutRemote(): Promise<Record<string, unknown> | null>;
export declare function notifyNasFileIndexed(payload: {
    pool_id: string;
    path: string;
    size_bytes: number;
    mtime_unix: number;
    delete?: boolean;
}): Promise<void>;
/** 逻辑路径对应的、相对 pool 挂载根的相对路径（POSIX）；单池时路径可无 pool_id 前缀 */
export declare function logicalPathToPoolRel(logicalFilePath: string): {
    poolId: string;
    rel: string;
};
export declare function relPathForUploadedFile(dirRel: string, filename: string): string;
export declare function relPathFromAbsFile(poolMountDir: string, absFilePath: string): string;
//# sourceMappingURL=nasStorageClient.d.ts.map