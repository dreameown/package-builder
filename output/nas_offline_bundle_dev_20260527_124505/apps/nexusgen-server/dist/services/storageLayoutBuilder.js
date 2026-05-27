"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.buildLocalStorageLayout = buildLocalStorageLayout;
const storagedConfigService_1 = require("./storagedConfigService");
const USERS_ROOT = 'users';
const GROUPS_ROOT = 'groups';
const DEFAULT_USER = 'default';
const USER_DOCUMENTS = `${USERS_ROOT}/${DEFAULT_USER}/documents`;
const USER_PHOTOS = `${USERS_ROOT}/${DEFAULT_USER}/photos`;
function poolScoped(poolId, single, logical) {
    if (single) {
        return logical;
    }
    return `${poolId}/${logical}`;
}
function buildLocalStorageLayout(pools) {
    const enabled = (0, storagedConfigService_1.enabledStoragedPools)(pools);
    const def = enabled[0];
    const filerBase = process.env.NAS_SEAWEEDFS_FILER_URL?.trim() || 'http://127.0.0.1:8888';
    const single = (0, storagedConfigService_1.isSinglePoolMode)(pools);
    let defaultAlbum = '';
    let defaultFile = '';
    if (single) {
        defaultAlbum = USER_PHOTOS;
        defaultFile = USER_DOCUMENTS;
    }
    else if (def?.id) {
        defaultAlbum = poolScoped(def.id, false, USER_PHOTOS);
        defaultFile = poolScoped(def.id, false, USER_DOCUMENTS);
    }
    const poolsOut = enabled.map(p => {
        return {
            pool_id: p.id,
            filer_url: filerBase,
            user_hidden: p.userHidden === true,
            album_logical: poolScoped(p.id, single, USER_PHOTOS),
            file_logical: poolScoped(p.id, single, USER_DOCUMENTS),
            users_root_logical: poolScoped(p.id, single, USERS_ROOT),
            groups_root_logical: poolScoped(p.id, single, GROUPS_ROOT),
        };
    });
    return {
        default_pool_id: def?.id || '',
        default_filer_url: filerBase,
        default_album_logical: defaultAlbum,
        default_file_logical: defaultFile,
        users_root_logical: def?.id ? poolScoped(def.id, single, USERS_ROOT) : '',
        groups_root_logical: def?.id ? poolScoped(def.id, single, GROUPS_ROOT) : '',
        single_pool_mode: single,
        pools: poolsOut,
    };
}
//# sourceMappingURL=storageLayoutBuilder.js.map