"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.thumbnailCacheKeyForAbs = thumbnailCacheKeyForAbs;
exports.thumbnailCacheFilePath = thumbnailCacheFilePath;
const crypto_1 = __importDefault(require("crypto"));
const path_2 = __importDefault(require("path"));
/** Must match thumbnail-module: sha256(hex) of normalized absolute path, UTF-8. */
function thumbnailCacheKeyForAbs(absPath) {
    const norm = path_2.default.resolve(String(absPath || '')).replace(/\\/g, '/');
    return crypto_1.default.createHash('sha256').update(norm, 'utf8').digest('hex');
}
function thumbnailCacheFilePath(absPath, root) {
    const r = String(root ||
        process.env.NAS_THUMBNAIL_CACHE_DIR ||
        process.env.NAS_FS_THUMBNAIL_CACHE_DIR ||
        '/var/lib/nas/mm-index/thumbnails').trim();
    const key = thumbnailCacheKeyForAbs(absPath);
    if (key.length < 2)
        return path_2.default.join(r, 'invalid.jpg');
    return path_2.default.join(r, key.slice(0, 2), `${key}.jpg`);
}
//# sourceMappingURL=thumbnailCache.js.map