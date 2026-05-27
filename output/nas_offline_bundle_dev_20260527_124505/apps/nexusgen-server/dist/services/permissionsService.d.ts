export declare const Perm: {
    readonly Read: number;
    readonly Write: number;
    readonly Delete: number;
    readonly Admin: number;
};
export type PermMask = number;
export interface DirPermResult {
    path: string;
    mask: PermMask;
    canRead: boolean;
    canWrite: boolean;
    canDelete: boolean;
    canAdmin: boolean;
    matchedPrefix?: string;
}
export declare function getEffectiveDirMask(userId: string, logicalPath: string): Promise<DirPermResult>;
export declare function userHasAnyDirAcl(userId: string): Promise<boolean>;
export declare function requireDirPermissionOrThrow(user: {
    userId: string;
    role: string;
}, logicalPath: string, required: number): Promise<DirPermResult>;
export declare function logicalPathForParentId(parentId?: string | null): Promise<string>;
export declare function joinLogicalPath(parentPath: string, name: string): string;
//# sourceMappingURL=permissionsService.d.ts.map