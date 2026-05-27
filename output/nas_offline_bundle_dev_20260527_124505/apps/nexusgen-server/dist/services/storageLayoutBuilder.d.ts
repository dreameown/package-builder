/**
 * 当无法访问 nas_all_in_one 时，由本机 storaged 配置推导与 Go ClientView 对齐的 JSON（无挂载点，仅逻辑路径）。
 */
import type { StoragedPool } from './storagedConfigService';
export type PoolLayoutClientJson = {
    pool_id: string;
    filer_url: string;
    user_hidden: boolean;
    album_logical: string;
    file_logical: string;
    users_root_logical: string;
    groups_root_logical: string;
};
export type StorageLayoutClientJson = {
    default_pool_id: string;
    default_filer_url: string;
    default_album_logical: string;
    default_file_logical: string;
    users_root_logical: string;
    groups_root_logical: string;
    single_pool_mode: boolean;
    pools: PoolLayoutClientJson[];
};
export declare function buildLocalStorageLayout(pools: StoragedPool[]): StorageLayoutClientJson;
//# sourceMappingURL=storageLayoutBuilder.d.ts.map