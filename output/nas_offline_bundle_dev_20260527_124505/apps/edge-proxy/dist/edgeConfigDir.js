"use strict";
/**
 * 用户态持久目录下的 JSON 片段（nginx conf.d 风格），与 nas-config 中的 nas_nexusgen_edge 合并。
 * 路径应在 NAS_STATE_DIR 之下（默认 /var/lib/nas），升级应用目录不丢失。
 *
 * 每个 *.json 可为片段，例如：
 * { "service_upstreams": { "my-app": { "host": "127.0.0.1", "port": 9400 } } }
 * { "header_routes": [ { "header": "x-my-app", "value": "v1", "service": "my-app", "priority": 10 } ] }
 *
 * 合并规则：先 nas-config 基底，再按文件名字母序逐个叠加 service_upstreams（后者覆盖同名 key）；
 * header_routes 串联后按 priority 降序。
 */
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.readEdgeConfigFragments = readEdgeConfigFragments;
exports.mergeNasEdgeWithFragments = mergeNasEdgeWithFragments;
const promises_1 = __importDefault(require("fs/promises"));
const path_1 = __importDefault(require("path"));
async function readEdgeConfigFragments(configDir) {
    const dir = String(configDir || '').trim();
    if (!dir)
        return [];
    try {
        await promises_1.default.mkdir(dir, { recursive: true, mode: 0o755 });
    }
    catch {
        // 目录不可写则忽略片段（仅存于 nas-config）
    }
    let names;
    try {
        names = await promises_1.default.readdir(dir);
    }
    catch {
        return [];
    }
    const jsonFiles = names
        .filter(n => n.endsWith('.json') && !n.startsWith('.') && !n.endsWith('.json~'))
        .sort((a, b) => a.localeCompare(b));
    const out = [];
    for (const name of jsonFiles) {
        const fp = path_1.default.join(dir, name);
        try {
            const st = await promises_1.default.stat(fp);
            if (!st.isFile())
                continue;
            const raw = await promises_1.default.readFile(fp, 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                out.push(parsed);
            }
            else {
                // eslint-disable-next-line no-console
                console.warn(`edge: ${fp} 顶层须为 JSON 对象，已跳过`);
            }
        }
        catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            // eslint-disable-next-line no-console
            console.warn(`edge: 跳过片段 ${fp}: ${msg}`);
        }
    }
    return out;
}
function mergeNasEdgeWithFragments(base, fragments) {
    const su = Object.create(null);
    const b = base.service_upstreams;
    if (b && typeof b === 'object' && !Array.isArray(b)) {
        Object.assign(su, b);
    }
    for (const frag of fragments) {
        const f = frag.service_upstreams;
        if (f && typeof f === 'object' && !Array.isArray(f)) {
            Object.assign(su, f);
        }
    }
    const hr = [];
    if (Array.isArray(base.header_routes)) {
        hr.push(...base.header_routes);
    }
    for (const frag of fragments) {
        if (Array.isArray(frag.header_routes)) {
            hr.push(...frag.header_routes);
        }
    }
    return {
        service_upstreams: su,
        header_routes: hr,
    };
}
