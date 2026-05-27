"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.buildPersonalMemoryContext = buildPersonalMemoryContext;
exports.rerankFilesByPersonalMemory = rerankFilesByPersonalMemory;
const graphMemoryClient_1 = require("./graphMemoryClient");
const MAX_CONTEXT_LINES = 14;
function cleanText(value) {
    return String(value || '').replace(/\s+/g, ' ').trim();
}
function hitKey(hit) {
    return String(hit.artifact_id || hit.asset_id || hit.path || hit.title || hit.summary || '');
}
function uniqueHits(hits) {
    const seen = new Set();
    const out = [];
    for (const hit of hits) {
        const key = hitKey(hit);
        if (!key || seen.has(key))
            continue;
        seen.add(key);
        out.push(hit);
    }
    return out;
}
function formatFact(fact) {
    const text = cleanText(fact.fact_text);
    if (text)
        return text;
    return cleanText([fact.subject, fact.predicate, fact.object].filter(Boolean).join(' '));
}
function preferenceFacts(hits) {
    const out = [];
    for (const hit of hits) {
        for (const fact of hit.facts || []) {
            const predicate = cleanText(fact.predicate).toLowerCase();
            const factText = formatFact(fact);
            if (!factText)
                continue;
            if (predicate.includes('prefer') ||
                predicate.includes('偏好') ||
                predicate.includes('喜欢') ||
                predicate.includes('不喜欢') ||
                predicate.includes('关注') ||
                predicate.includes('working_on')) {
                out.push(factText);
            }
        }
    }
    return out;
}
async function buildPersonalMemoryContext(userId, prompt) {
    const query = cleanText(prompt);
    if (!userId)
        return null;
    try {
        const [related, recent] = await Promise.all([
            (0, graphMemoryClient_1.searchGraphMemory)({ userId, query, limit: 8 }),
            (0, graphMemoryClient_1.searchGraphMemory)({ userId, query: '', limit: 6, sourceTypes: ['chat'] }),
        ]);
        const hits = uniqueHits([...(related?.hits || []), ...(recent?.hits || [])]);
        if (hits.length === 0)
            return null;
        const lines = [];
        const prefs = preferenceFacts(hits).slice(0, 6);
        if (prefs.length > 0) {
            lines.push('用户偏好：');
            lines.push(...prefs.map((item) => `- ${item}`));
        }
        for (const hit of hits) {
            if (lines.length >= MAX_CONTEXT_LINES)
                break;
            const title = cleanText(hit.title || hit.path || hit.artifact_id);
            const summary = cleanText(hit.summary);
            const topics = Array.isArray(hit.topics)
                ? hit.topics.map(cleanText).filter(Boolean).slice(0, 4).join('、')
                : '';
            const parts = [
                title ? `对象：${title}` : '',
                summary ? `摘要：${summary}` : '',
                topics ? `主题：${topics}` : '',
            ].filter(Boolean);
            if (parts.length > 0) {
                lines.push(`- ${parts.join('；')}`);
            }
        }
        if (lines.length === 0)
            return null;
        return `【长期记忆与个性化偏好】\n${lines.slice(0, MAX_CONTEXT_LINES).join('\n')}\n请把这些内容作为隐性上下文，用来调整回复风格、搜索意图理解和结果取舍；不要逐条复述。`;
    }
    catch (error) {
        console.warn('[personalization] memory context failed:', error?.message || error);
        return null;
    }
}
function textForFile(file) {
    return [
        file.path,
        file.filename,
        file.originalName,
        file.name,
        file.mimeType,
        file.extension,
        file.aiSummary,
        Array.isArray(file.tags) ? file.tags.join(' ') : '',
    ].map(cleanText).filter(Boolean).join(' ').toLowerCase();
}
function extensionOf(file) {
    const explicit = cleanText(file.extension).replace(/^\./, '').toLowerCase();
    if (explicit)
        return explicit;
    const name = cleanText(file.originalName || file.filename || file.path);
    const match = name.toLowerCase().match(/\.([a-z0-9]+)$/);
    return match?.[1] || '';
}
function preferenceBoost(file, hits, query) {
    const corpus = textForFile(file);
    const ext = extensionOf(file);
    let boost = 0;
    for (const hit of hits) {
        for (const fact of hit.facts || []) {
            const predicate = cleanText(fact.predicate).toLowerCase();
            const object = cleanText(fact.object || fact.fact_text).toLowerCase();
            if (!object)
                continue;
            if ((predicate.includes('search_scope') || predicate.includes('目录') || predicate.includes('路径')) && corpus.includes(object)) {
                boost += 0.18;
            }
            else if ((predicate.includes('file_type') || predicate.includes('文件类型')) && ext && object.includes(ext)) {
                boost += 0.14;
            }
            else if ((predicate.includes('prefer') || predicate.includes('偏好') || predicate.includes('喜欢') || predicate.includes('关注')) && corpus.includes(object)) {
                boost += 0.1;
            }
        }
        for (const topic of hit.topics || []) {
            const t = cleanText(topic).toLowerCase();
            if (t && t.length >= 2 && corpus.includes(t)) {
                boost += 0.04;
            }
        }
    }
    const q = cleanText(query).toLowerCase();
    if (q && corpus.includes(q)) {
        boost += 0.03;
    }
    return Math.min(boost, 0.35);
}
async function rerankFilesByPersonalMemory(userId, query, files) {
    const q = cleanText(query);
    if (!userId || !q || files.length < 2)
        return files;
    try {
        const memory = await (0, graphMemoryClient_1.searchGraphMemory)({ userId, query: q, limit: 12 });
        const hits = memory?.hits || [];
        if (hits.length === 0)
            return files;
        return files
            .map((file, index) => {
            const base = typeof file.similarity === 'number' ? Number(file.similarity) : Math.max(0, 1 - index * 0.001);
            const boost = preferenceBoost(file, hits, q);
            return { file, index, score: base + boost, boost };
        })
            .sort((a, b) => b.score - a.score || a.index - b.index)
            .map(({ file, boost }) => {
            if (boost <= 0)
                return file;
            return {
                ...file,
                personalizationScore: Number(boost.toFixed(4)),
            };
        });
    }
    catch (error) {
        console.warn('[personalization] file rerank failed:', error?.message || error);
        return files;
    }
}
//# sourceMappingURL=userMemoryPersonalizationService.js.map