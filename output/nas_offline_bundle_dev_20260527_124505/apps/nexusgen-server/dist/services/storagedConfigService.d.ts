export interface StoragedPool {
    id: string;
    rootDir?: string;
    mountDir: string;
    enabled: boolean;
    /** 与 nas_all_in_one 一致：多池时首个池为系统默认，不在「扩展存储」列表展示 */
    userHidden?: boolean;
}
export declare function getStoragedConfigPath(): string;
/**
 * Auto-discover SeaweedFS mount points.
 *
 * This avoids hardcoding upload paths in config; actual writable targets come from current mounts.
 * - On Linux, read `/proc/mounts`
 * - Prefer mount points under `/mnt` (configurable via `NAS_STORAGED_MOUNT_PREFIX`)
 * - Heuristically match seaweed/fuse mount types
 */
export declare function discoverSeaweedMountDirs(): string[];
export declare function loadStoragedPools(): StoragedPool[];
/**
 * 配置顺序中第一个已启用池为默认池；存在多个已启用池时，默认池标记为 userHidden（与 nas_all_in_one ComputeStorageLayout 一致）。
 */
export declare function applyDefaultPoolVisibility(pools: StoragedPool[]): StoragedPool[];
/** 已启用且可解析路径的池（与 fs 路由所用列表一致） */
export declare function enabledStoragedPools(pools: StoragedPool[]): StoragedPool[];
/** 默认按单实例单挂载：仅一个已启用池时为 true，逻辑路径可不带 pool_id 前缀（album/file/…） */
export declare function isSinglePoolMode(pools: StoragedPool[]): boolean;
export declare function resolvePoolPath(pools: StoragedPool[], logicalPath: string): {
    pool: StoragedPool;
    absPath: string;
    relPath: string;
};
/**
 * 单默认 pool 解析：
 * - logicalPath 必须是相对逻辑路径（如 `users/documents/<uid>`）
 * - 不要求逻辑路径携带 poolId 前缀
 * - 只使用 enabled 的第一个 pool 作为默认挂载（与 getEffectiveStoragedPools 顺序一致；默认池顺序由远端 layout 等决定）
 */
export declare function resolveDefaultPoolPath(pools: StoragedPool[], logicalPath: string): {
    pool: StoragedPool;
    absPath: string;
    relPath: string;
};
//# sourceMappingURL=storagedConfigService.d.ts.map