"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.memoryService = exports.MemoryService = void 0;
const promises_1 = __importDefault(require("fs/promises"));
const path_2 = __importDefault(require("path"));
class JsonFileMemoryStore {
    constructor(baseDir) {
        this.cache = null;
        this.filePath = path_2.default.join(baseDir, 'memory-store.json');
    }
    async load() {
        if (this.cache)
            return this.cache;
        try {
            const raw = await promises_1.default.readFile(this.filePath, 'utf8');
            this.cache = JSON.parse(raw);
        }
        catch {
            this.cache = {};
        }
        return this.cache;
    }
    async save(data) {
        await promises_1.default.mkdir(path_2.default.dirname(this.filePath), { recursive: true });
        await promises_1.default.writeFile(this.filePath, JSON.stringify(data), 'utf8');
    }
    async get(key) {
        const db = await this.load();
        return Object.prototype.hasOwnProperty.call(db, key) ? db[key] : null;
    }
    async put(key, value) {
        const db = await this.load();
        db[key] = value;
        await this.save(db);
    }
    async getKeysByPrefix(prefix) {
        const db = await this.load();
        return Object.keys(db).filter((k) => k.startsWith(prefix));
    }
}
class LmdbMemoryStore {
    constructor(baseDir) {
        this.syncTimer = null;
        // Lazy require to avoid hard dependency during bootstrap.
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const lmdb = require('lmdb');
        this.db = lmdb.open({
            path: path_2.default.join(baseDir, 'lmdb'),
            compression: true,
        });
        this.startPeriodicSync();
    }
    startPeriodicSync() {
        const intervalMs = Number(process.env.AI_MEMORY_LMDB_SYNC_INTERVAL_MS || 10000);
        if (!Number.isFinite(intervalMs) || intervalMs <= 0)
            return;
        this.syncTimer = setInterval(() => {
            void this.syncNow();
        }, intervalMs);
        // Do not keep Node process alive only for background flush.
        this.syncTimer.unref?.();
    }
    async syncNow() {
        try {
            // lmdb package provides sync() on environment in common builds.
            if (typeof this.db?.sync === 'function') {
                await this.db.sync();
                return;
            }
            // Compatibility fallback for implementations exposing env object.
            if (typeof this.db?.env?.sync === 'function') {
                await this.db.env.sync();
            }
        }
        catch {
            // best-effort flush
        }
    }
    async get(key) {
        const v = this.db.get(key);
        if (v == null)
            return null;
        return typeof v === 'string' ? v : JSON.stringify(v);
    }
    async put(key, value) {
        await this.db.put(key, value);
    }
    async getKeysByPrefix(prefix) {
        const out = [];
        for (const { key } of this.db.getRange({ start: prefix, end: `${prefix}\uffff` })) {
            out.push(String(key));
        }
        return out;
    }
}
function pickStore(baseDir) {
    const preferLmdb = String(process.env.AI_MEMORY_BACKEND || 'lmdb').toLowerCase() !== 'json';
    if (!preferLmdb)
        return new JsonFileMemoryStore(baseDir);
    try {
        return new LmdbMemoryStore(baseDir);
    }
    catch {
        return new JsonFileMemoryStore(baseDir);
    }
}
const DEFAULT_MAX_FACTS = 12;
const DEFAULT_MAX_SUMMARIES = 6;
function resolveMemoryBaseDir() {
    // Keep consistency with nas_all_in_one path conventions:
    // persistent app state should be rooted under NAS_STATE_DIR.
    const stateDir = String(process.env.NAS_STATE_DIR || '').trim() || '/var/lib/nas';
    const defaultDir = path_2.default.join(stateDir, 'ai-memory');
    return String(process.env.AI_MEMORY_DIR || '').trim() || defaultDir;
}
const MEMORY_BASE_DIR = resolveMemoryBaseDir();
class MemoryService {
    constructor() {
        this.store = pickStore(MEMORY_BASE_DIR);
    }
    buildKey(userId, kind, sessionId, id) {
        return `mem:${userId}:${kind}:${sessionId}:${id}`;
    }
    async listByKind(userId, kind) {
        const prefix = `mem:${userId}:${kind}:`;
        const keys = await this.store.getKeysByPrefix(prefix);
        const list = [];
        for (const key of keys) {
            const raw = await this.store.get(key);
            if (!raw)
                continue;
            try {
                list.push(JSON.parse(raw));
            }
            catch {
                // ignore malformed entries
            }
        }
        return list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    }
    async appendSummary(userId, sessionId, content) {
        const clean = String(content || '').trim();
        if (!clean)
            return;
        const now = new Date().toISOString();
        const id = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
        const record = {
            id,
            userId,
            sessionId,
            kind: 'summary',
            content: clean,
            score: 1,
            createdAt: now,
            updatedAt: now,
        };
        await this.store.put(this.buildKey(userId, 'summary', sessionId, id), JSON.stringify(record));
    }
    async upsertFact(userId, sessionId, content, score = 1) {
        const clean = String(content || '').trim();
        if (!clean)
            return;
        const existing = await this.listByKind(userId, 'fact');
        const matched = existing.find((item) => item.content === clean);
        const now = new Date().toISOString();
        if (matched) {
            const updated = {
                ...matched,
                score: Math.max(matched.score, score),
                updatedAt: now,
            };
            await this.store.put(this.buildKey(userId, 'fact', matched.sessionId, matched.id), JSON.stringify(updated));
            return;
        }
        const id = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
        const record = {
            id,
            userId,
            sessionId,
            kind: 'fact',
            content: clean,
            score,
            createdAt: now,
            updatedAt: now,
        };
        await this.store.put(this.buildKey(userId, 'fact', sessionId, id), JSON.stringify(record));
    }
    async getMemoryContext(userId, policy = {}) {
        const maxFacts = Number(policy.maxFacts || DEFAULT_MAX_FACTS);
        const maxSummaries = Number(policy.maxSummaries || DEFAULT_MAX_SUMMARIES);
        const facts = (await this.listByKind(userId, 'fact')).slice(0, maxFacts);
        const summaries = (await this.listByKind(userId, 'summary')).slice(0, maxSummaries);
        return [
            ...facts.map((f) => `FACT: ${f.content}`),
            ...summaries.map((s) => `SUMMARY: ${s.content}`),
        ];
    }
}
exports.MemoryService = MemoryService;
exports.memoryService = new MemoryService();
//# sourceMappingURL=memoryService.js.map