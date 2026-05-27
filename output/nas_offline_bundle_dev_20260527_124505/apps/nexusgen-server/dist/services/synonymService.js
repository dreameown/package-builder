"use strict";
/**
 * 同义词扩展服务。
 *
 * 本地 AMD 部署不默认访问公网模型；在本地同义词服务接入前，只返回原始查询词，
 * 保证搜索能力可用且不会破坏 master 的本地模型主链路。
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.generateSynonyms = generateSynonyms;
const synonymCache = new Map();
const CACHE_TTL = 5 * 60 * 1000;
async function generateSynonyms(query) {
    const trimmed = query.trim();
    if (!trimmed) {
        return [];
    }
    const cached = synonymCache.get(trimmed);
    if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
        return cached.terms;
    }
    const terms = [trimmed];
    synonymCache.set(trimmed, { terms, timestamp: Date.now() });
    return terms;
}
//# sourceMappingURL=synonymService.js.map