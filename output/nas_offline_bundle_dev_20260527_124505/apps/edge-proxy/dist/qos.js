"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.QosLimiter = exports.QosStore = void 0;
const fs_1 = __importDefault(require("fs"));
function safeParseJson(raw) {
    try {
        return JSON.parse(raw);
    }
    catch {
        return null;
    }
}
function clampRate(v) {
    if (v === undefined)
        return undefined;
    if (!Number.isFinite(v) || v <= 0)
        return undefined;
    return Math.floor(v);
}
class QosStore {
    opts;
    cache = null;
    cacheAtMs = 0;
    lastMtimeMs = 0;
    constructor(opts) {
        this.opts = opts;
    }
    readNow() {
        const p = String(this.opts.path || '').trim();
        const empty = { version: 1, updatedAtMs: 0, default: {}, users: {} };
        if (!p)
            return empty;
        try {
            const st = fs_1.default.statSync(p);
            const mtimeMs = Number(st.mtimeMs || 0);
            const now = Date.now();
            if (this.cache && now - this.cacheAtMs < 1000 && mtimeMs === this.lastMtimeMs)
                return this.cache;
            const raw = fs_1.default.readFileSync(p, 'utf8');
            const parsed = safeParseJson(raw);
            if (!parsed || parsed.version !== 1) {
                this.cache = empty;
            }
            else {
                if (!parsed.users)
                    parsed.users = {};
                if (!parsed.default)
                    parsed.default = {};
                this.cache = parsed;
            }
            this.cacheAtMs = now;
            this.lastMtimeMs = mtimeMs;
            return this.cache;
        }
        catch {
            this.cache = empty;
            this.cacheAtMs = Date.now();
            return this.cache;
        }
    }
    getEffective(userId) {
        const cfg = this.readNow();
        const base = (cfg.default || {});
        const user = (cfg.users && cfg.users[String(userId || 'anonymous')]) || {};
        const merged = { ...base, ...user };
        const upBps = clampRate(merged.upBps);
        const downBps = clampRate(merged.downBps);
        if (!upBps && !downBps)
            return null;
        const burstBytes = clampRate(merged.burstBytes) ||
            Math.max(64 * 1024, Math.floor(Math.max(upBps || 0, downBps || 0) * 1));
        return { upBps, downBps, burstBytes };
    }
}
exports.QosStore = QosStore;
class TokenBucket {
    rateBps;
    burstBytes;
    tokens;
    lastRefillMs;
    constructor(rateBps, burstBytes) {
        this.rateBps = rateBps;
        this.burstBytes = burstBytes;
        this.tokens = burstBytes;
        this.lastRefillMs = Date.now();
    }
    refill(nowMs) {
        const dtMs = Math.max(0, nowMs - this.lastRefillMs);
        if (dtMs <= 0)
            return;
        this.tokens = Math.min(this.burstBytes, this.tokens + (this.rateBps * dtMs) / 1000);
        this.lastRefillMs = nowMs;
    }
    async take(bytes) {
        if (!Number.isFinite(bytes) || bytes <= 0)
            return;
        const n = Math.min(Math.floor(bytes), this.burstBytes);
        while (true) {
            const now = Date.now();
            this.refill(now);
            if (this.tokens >= n) {
                this.tokens -= n;
                return;
            }
            const deficit = n - this.tokens;
            const waitMs = Math.ceil((deficit * 1000) / Math.max(1, this.rateBps));
            await new Promise((r) => setTimeout(r, Math.min(250, Math.max(1, waitMs))));
        }
    }
}
class QosLimiter {
    up;
    down;
    constructor(limit) {
        if (!limit)
            return;
        const burst = Math.max(64 * 1024, Math.floor(limit.burstBytes || 0));
        if (limit.upBps && limit.upBps > 0)
            this.up = new TokenBucket(limit.upBps, burst);
        if (limit.downBps && limit.downBps > 0)
            this.down = new TokenBucket(limit.downBps, burst);
    }
    async throttleUp(bytes) {
        if (!this.up)
            return;
        await this.up.take(bytes);
    }
    async throttleDown(bytes) {
        if (!this.down)
            return;
        await this.down.take(bytes);
    }
}
exports.QosLimiter = QosLimiter;
