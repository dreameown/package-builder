"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.buildGatewayPathContainsFilter = buildGatewayPathContainsFilter;
exports.matchesSearchFileType = matchesSearchFileType;
const path_2 = __importDefault(require("path"));
const storagedConfigService_1 = require("../services/storagedConfigService");
const IMAGE_EXTENSIONS = new Set([
    'jpg',
    'jpeg',
    'png',
    'gif',
    'webp',
    'bmp',
    'tif',
    'tiff',
    'heic',
    'heif',
    'avif',
    'raw',
    'dng',
    'cr2',
    'cr3',
    'nef',
    'arw',
    'orf',
    'rw2',
]);
const VIDEO_EXTENSIONS = new Set([
    'mp4',
    'm4v',
    'mov',
    'webm',
    'mkv',
    'avi',
]);
function normalizeLogicalPath(value) {
    return String(value || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '').trim();
}
function startsWithPoolId(logicalPath, pools) {
    const first = normalizeLogicalPath(logicalPath).split('/').filter(Boolean)[0] || '';
    return (0, storagedConfigService_1.enabledStoragedPools)(pools).some((pool) => pool.id === first);
}
function withoutPoolPrefix(logicalPath, pools) {
    const norm = normalizeLogicalPath(logicalPath);
    if (!startsWithPoolId(norm, pools))
        return norm;
    return norm.split('/').filter(Boolean).slice(1).join('/');
}
function buildGatewayPathContainsFilter(logicalPath, pools, requesterUserId) {
    const norm = normalizeLogicalPath(logicalPath);
    if (!norm)
        return undefined;
    const noPool = withoutPoolPrefix(norm, pools);
    const uid = String(requesterUserId || '').trim();
    if (uid) {
        const ownerRoot = `users/${uid}`;
        const ownerPrefix = `${ownerRoot}/`;
        if (noPool.startsWith(ownerPrefix)) {
            const requesterRelative = normalizeLogicalPath(noPool.slice(ownerPrefix.length));
            if (requesterRelative)
                return requesterRelative;
        }
    }
    return noPool || norm;
}
function matchesSearchFileType(file, fileType) {
    const ft = String(fileType || '').trim().toLowerCase().replace(/^\./, '');
    if (!ft)
        return true;
    const name = String(file.name ||
        file.filename ||
        file.originalName ||
        file.path ||
        file.id ||
        '');
    const ext = String(file.extension || path_2.default.extname(name)).toLowerCase().replace(/^\./, '');
    const mimeType = String(file.mimeType || file.mime_type || file.contentType || '').toLowerCase();
    if (ft === 'image') {
        return mimeType.startsWith('image/') || IMAGE_EXTENSIONS.has(ext);
    }
    if (ft === 'video') {
        return mimeType.startsWith('video/') || VIDEO_EXTENSIONS.has(ext);
    }
    return ext === ft || mimeType.includes(ft);
}
//# sourceMappingURL=fsSearchFilters.js.map