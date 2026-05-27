"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.normalizeSearchQuery = normalizeSearchQuery;
exports.expandSearchQueries = expandSearchQueries;
const DEFAULT_LIMIT = 8;
const COMMAND_PATTERNS = [
    /^(?:(?:帮我|请|麻烦你)\s*)*(?:找一下|找一找|查找|搜索|查询|搜一下|搜一搜)/,
    /(?:相关|有关)$/,
];
const MEDIA_WORDS_BY_SCOPE = {
    file: ['文件', '文档', '资料'],
    image: ['图片', '照片', '图像', '相片', '图库'],
    video: ['视频', '影片', '录像', '片段'],
    media: ['图片', '照片', '图像', '相片', '图库', '视频', '影片', '录像', '片段', '文件', '文档', '资料'],
};
const COMMON_MEDIA_WORDS = ['图片', '照片', '图像', '相片', '图库', '视频', '影片', '录像', '片段', '文件', '文档'];
const SYNONYM_GROUPS = [
    {
        terms: ['猫', '猫咪', '小猫', '幼猫', 'cat', 'kitten'],
        pattern: /猫咪|小猫|幼猫|猫|\bcat\b|\bkitten\b/i,
    },
    {
        terms: ['狗', '狗狗', '小狗', '幼犬', '犬', 'dog', 'puppy'],
        pattern: /狗狗|小狗|幼犬|狗|犬|\bdog\b|\bpuppy\b/i,
    },
    {
        terms: ['鸟', '小鸟', '鸟类', '飞鸟', 'bird'],
        pattern: /小鸟|鸟类|飞鸟|鸟|\bbirds?\b/i,
    },
    {
        terms: ['鱼', '鱼类', '小鱼', '金鱼', 'fish'],
        pattern: /金鱼|小鱼|鱼类|鱼|\bfish\b/i,
    },
    {
        terms: ['花', '鲜花', '花朵', '花卉', 'flower'],
        pattern: /鲜花|花朵|花卉|花|\bflowers?\b/i,
    },
    {
        terms: ['车', '汽车', '车辆', '小车', 'car'],
        pattern: /汽车|车辆|小车|车|\bcars?\b|\bvehicle\b/i,
    },
    {
        terms: ['人物', '人像', '人脸', '人', 'person', 'portrait'],
        pattern: /人物|人像|人脸|人|\bperson\b|\bpeople\b|\bportrait\b/i,
    },
    {
        terms: ['风景', '景色', '山水', '风光', 'landscape'],
        pattern: /风景|景色|山水|风光|\blandscape\b|\bscenery\b/i,
    },
    {
        terms: ['美食', '食物', '饭菜', '菜品', 'food'],
        pattern: /美食|食物|饭菜|菜品|\bfood\b|\bmeal\b/i,
    },
];
function uniqueOrdered(values, limit) {
    const result = [];
    const seen = new Set();
    for (const value of values) {
        const normalized = value.trim();
        if (!normalized || seen.has(normalized))
            continue;
        seen.add(normalized);
        result.push(normalized);
        if (result.length >= limit)
            break;
    }
    return result;
}
function getMediaWords(scope) {
    return uniqueOrdered([...MEDIA_WORDS_BY_SCOPE[scope], ...COMMON_MEDIA_WORDS], Number.MAX_SAFE_INTEGER);
}
function normalizeSearchQuery(query, options = {}) {
    const scope = options.scope ?? 'media';
    let normalized = query
        .normalize('NFKC')
        .replace(/[，。！？、；：,.!?;:"“”‘’()[\]{}<>《》]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    for (const pattern of COMMAND_PATTERNS) {
        normalized = normalized.replace(pattern, ' ');
    }
    // 媒介词只表达搜索类型，不参与实际关键词匹配。
    for (const word of getMediaWords(scope)) {
        normalized = normalized.replace(new RegExp(word, 'g'), ' ');
    }
    return normalized
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/的$/, '')
        .trim()
        .toLowerCase();
}
function expandSearchQueries(query, options = {}) {
    const limit = Math.max(1, Math.floor(options.limit ?? DEFAULT_LIMIT));
    const normalized = normalizeSearchQuery(query, options);
    const candidates = normalized ? [normalized] : [];
    for (const group of SYNONYM_GROUPS) {
        if (!group.pattern.test(normalized))
            continue;
        candidates.push(...group.terms);
    }
    return uniqueOrdered(candidates, limit);
}
//# sourceMappingURL=searchQueryExpansionService.js.map