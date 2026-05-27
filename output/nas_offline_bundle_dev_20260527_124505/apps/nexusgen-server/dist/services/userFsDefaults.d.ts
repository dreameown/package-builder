/**
 * 统一用户根目录：users/<userId>
 * 与 JWT / nas-authd 中的 userId 字符串一致（不做字符替换），与 fsRoutes 默认目录一致。
 */
export declare function getDefaultUserRootLogicalPath(userId: string): Promise<string>;
export declare function getDefaultUserRootLogicalPathSync(userId: string): string;
/**
 * 统一用户文件目录：users/<userId>/documents
 * 与 JWT / nas-authd 中的 userId 字符串一致（不做字符替换），与 fsRoutes 默认目录一致。
 */
export declare function getDefaultUserDocumentLogicalPath(userId: string): Promise<string>;
/**
 * 与 getDefaultUserDocumentLogicalPath 相同逻辑，供 agent 工具等非 async 场景使用。
 */
export declare function getDefaultUserDocumentLogicalPathSync(userId: string): string;
export declare function getDefaultUserAlbumLogicalPath(userId: string): Promise<string>;
export declare function getDefaultUserAlbumLogicalPathSync(userId: string): string;
export declare function getDefaultUserVideoLogicalPath(userId: string): Promise<string>;
export declare function getDefaultUserVideoLogicalPathSync(userId: string): string;
//# sourceMappingURL=userFsDefaults.d.ts.map