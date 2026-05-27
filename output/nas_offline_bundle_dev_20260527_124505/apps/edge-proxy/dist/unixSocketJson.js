"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.unixSocketJson = unixSocketJson;
const http_1 = __importDefault(require("http"));
async function unixSocketJson(args) {
    const payload = args.body === undefined ? undefined : Buffer.from(JSON.stringify(args.body), 'utf8');
    return await new Promise((resolve, reject) => {
        const req = http_1.default.request({
            socketPath: args.socketPath,
            path: args.path,
            method: args.method,
            headers: payload
                ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) }
                : undefined,
            timeout: args.timeoutMs,
        }, res => {
            const chunks = [];
            res.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
            res.on('end', () => {
                const rawText = Buffer.concat(chunks).toString('utf8');
                let data = null;
                try {
                    data = rawText ? JSON.parse(rawText) : null;
                }
                catch {
                    data = null;
                }
                resolve({ status: res.statusCode || 0, rawText, data });
            });
        });
        req.on('timeout', () => req.destroy(new Error(`timeout after ${args.timeoutMs}ms`)));
        req.on('error', err => reject(err));
        if (payload)
            req.write(payload);
        req.end();
    });
}
