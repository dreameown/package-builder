"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.proxyTo = proxyTo;
const http_1 = __importDefault(require("http"));
const undici_1 = require("undici");
const env_1 = require("./env");
const qos_1 = require("./qos");
const stream_1 = require("stream");
const stream_2 = require("stream");
const promises_1 = require("stream/promises");
const crypto_1 = require("crypto");
const hopByHop = new Set([
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
]);
function toUpstreamHeaders(req) {
    const out = {};
    for (const [k, v] of Object.entries(req.headers)) {
        const key = k.toLowerCase();
        if (hopByHop.has(key))
            continue;
        if (v === undefined)
            continue;
        if (Array.isArray(v))
            out[key] = v.join(',');
        else
            out[key] = String(v);
    }
    out['x-forwarded-proto'] = out['x-forwarded-proto'] || req.protocol;
    out['x-forwarded-host'] = out['x-forwarded-host'] || (req.headers.host ? String(req.headers.host) : '');
    out['x-forwarded-for'] =
        out['x-forwarded-for'] || (req.ip ? String(req.ip) : '');
    return out;
}
const qosStore = new qos_1.QosStore({ path: env_1.env.qosStorePath });
class ThrottleTransform extends stream_1.Transform {
    throttle;
    constructor(throttle) {
        super();
        this.throttle = throttle;
    }
    _transform(chunk, _encoding, callback) {
        const size = Buffer.isBuffer(chunk) ? chunk.byteLength : Buffer.byteLength(String(chunk));
        void this.throttle(size)
            .then(() => callback(null, chunk))
            .catch((err) => callback(err instanceof Error ? err : new Error(String(err))));
    }
}
function upstreamUrlPath(rawUrl, service) {
    const u = String(rawUrl || '');
    if (u.startsWith('/api/v1/files')) {
        return `/v1/files${u.slice('/api/v1/files'.length)}`;
    }
    const svc = String(service || '').trim().toLowerCase();
    if (svc && svc !== 'api' && u.startsWith('/api/')) {
        return u.slice('/api'.length);
    }
    return u;
}
function isStreamingProxyRequest(req, upstreamPath) {
    const accept = String(req.headers.accept || '').toLowerCase();
    if (accept.includes('text/event-stream')) {
        return true;
    }
    return /^\/api\/ai\/runs\/[^/]+\/stream(?:[/?#]|$)/.test(upstreamPath)
        || /^\/ai\/runs\/[^/]+\/stream(?:[/?#]|$)/.test(upstreamPath)
        || upstreamPath.startsWith('/api/ai/chat/stream')
        || upstreamPath.startsWith('/ai/chat/stream')
        || upstreamPath.startsWith('/chat/completions');
}
async function proxyTo(req, reply, upstream, opts) {
    const path = upstreamUrlPath(req.url, opts?.service);
    const url = upstream.kind === 'tcp' ? `http://${upstream.host}:${upstream.port}${path}` : '';
    const headers = toUpstreamHeaders(req);
    headers.host = upstream.kind === 'tcp'
        ? `${upstream.host}:${upstream.port}`
        : String(req.headers.host || headers['x-forwarded-host'] || 'localhost');
    const userId = String(opts?.userId || 'anonymous');
    delete headers['x-nas-user-id'];
    delete headers['x-ng-user-id'];
    delete headers['x_ng_user_id'];
    // Propagate user scope to internal services (e.g. nas-ai-system gateway requires X-NAS-User-Id).
    // Never trust caller-provided user id headers; derive them from a verified JWT in edge.
    if (userId && userId !== 'anonymous') {
        headers['x-nas-user-id'] = userId;
        headers['x-ng-user-id'] = userId;
        const deviceId = String(opts?.deviceId || headers['x-ng-device-id'] || headers['x-nas-device-id'] || 'edge').trim();
        const ts = Date.now();
        const nonce = (0, crypto_1.randomUUID)().replace(/-/g, '');
        const sigBase = `${deviceId}|${ts}|${nonce}|${req.method}|${path}`;
        const sig = (0, crypto_1.createHmac)('sha256', env_1.env.deviceProxySharedSecret).update(sigBase).digest('hex');
        headers['x-ng-device-id'] = deviceId;
        headers['x-ng-gateway-proxy'] = '1';
        headers['x-ng-gateway-ts'] = String(ts);
        headers['x-ng-gateway-nonce'] = nonce;
        headers['x-ng-gateway-sig'] = sig;
    }
    const limit = qosStore.getEffective(userId);
    const limiter = new qos_1.QosLimiter(limit);
    const methodHasBody = !['GET', 'HEAD'].includes(req.method);
    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    const looksLikeMultipartOrBinary = contentType.startsWith('multipart/form-data') || contentType.startsWith('application/octet-stream');
    // Fastify 会解析请求体（application/json 会变成 object，multipart/form-data 在本工程里也会落到 Buffer）。
    // 若继续 pipe `req.raw`，可能因为解析阶段已消费流导致下游拿到空 body。
    let body = undefined;
    if (methodHasBody) {
        const parsedBody = req.body;
        if (parsedBody !== undefined) {
            if (Buffer.isBuffer(parsedBody)) {
                // multipart/form-data / octet-stream 解析结果通常是 Buffer
                body = parsedBody;
            }
            else if (parsedBody && typeof parsedBody.pipe === 'function') {
                // stream parser: keep as stream to avoid buffering large payloads
                body = parsedBody;
            }
            else if (typeof parsedBody === 'string') {
                body = Buffer.from(parsedBody);
            }
            else if (contentType.startsWith('application/json')) {
                body = Buffer.from(JSON.stringify(parsedBody));
            }
            else {
                body = Buffer.from(String(parsedBody));
            }
        }
        else {
            // 没解析到时才退回 raw（极少情况）
            body = req.raw;
        }
    }
    if (body && limit) {
        if (Buffer.isBuffer(body)) {
            body = stream_2.Readable.from(body).pipe(new ThrottleTransform((n) => limiter.throttleUp(n)));
        }
        else if (body && typeof body.pipe === 'function') {
            body = body.pipe(new ThrottleTransform((n) => limiter.throttleUp(n)));
        }
    }
    const resp = upstream.kind === 'tcp'
        ? await (0, undici_1.request)(url, {
            method: req.method,
            headers,
            body,
            headersTimeout: env_1.env.upstreamTimeoutMs,
            bodyTimeout: isStreamingProxyRequest(req, path) ? 0 : env_1.env.upstreamTimeoutMs,
        })
        : await requestViaUnixSocket({
            socketPath: upstream.socketPath,
            path,
            method: req.method,
            headers,
            body,
            timeoutMs: env_1.env.upstreamTimeoutMs,
            bodyTimeoutMs: isStreamingProxyRequest(req, path) ? 0 : env_1.env.upstreamTimeoutMs,
        });
    reply.hijack();
    reply.raw.statusCode = resp.statusCode;
    for (const [k, v] of Object.entries(resp.headers)) {
        const key = k.toLowerCase();
        if (hopByHop.has(key))
            continue;
        if (v === undefined)
            continue;
        reply.raw.setHeader(k, Array.isArray(v) ? v.join(',') : String(v));
    }
    let outBody = resp.body;
    if (outBody && limit) {
        outBody = outBody.pipe(new ThrottleTransform((n) => limiter.throttleDown(n)));
    }
    if (!outBody) {
        reply.raw.end();
        return;
    }
    await (0, promises_1.pipeline)(outBody, reply.raw);
}
async function requestViaUnixSocket(args) {
    return await new Promise((resolve, reject) => {
        const req = http_1.default.request({
            socketPath: args.socketPath,
            path: args.path,
            method: args.method,
            headers: args.headers,
        }, res => {
            req.setTimeout(0);
            if (args.bodyTimeoutMs > 0) {
                res.setTimeout(args.bodyTimeoutMs, () => {
                    req.destroy(new Error(`unix upstream body timeout after ${args.bodyTimeoutMs}ms`));
                });
            }
            resolve({
                statusCode: res.statusCode || 502,
                headers: res.headers,
                body: res,
            });
        });
        req.setTimeout(args.timeoutMs, () => req.destroy(new Error(`unix upstream timeout after ${args.timeoutMs}ms`)));
        req.on('error', reject);
        const body = args.body;
        if (!body) {
            req.end();
            return;
        }
        if (Buffer.isBuffer(body)) {
            req.end(body);
            return;
        }
        if (typeof body.pipe === 'function') {
            void (0, promises_1.pipeline)(body, req).catch(reject);
            return;
        }
        req.end(Buffer.from(String(body)));
    });
}
