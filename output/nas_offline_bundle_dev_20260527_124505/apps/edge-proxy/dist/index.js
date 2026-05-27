"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const fastify_1 = __importDefault(require("fastify"));
const env_1 = require("./env");
const routing_1 = require("./routing");
const routeResolver_1 = require("./routeResolver");
const proxy_1 = require("./proxy");
const nasAuthdJwks_1 = require("./nasAuthdJwks");
const serviceRegistryClient_1 = require("./serviceRegistryClient");
const app = (0, fastify_1.default)({
    logger: true,
    // Fastify default bodyLimit is 1MB; uploads larger than that will fail with 413 in proxy layer.
    bodyLimit: env_1.env.bodyLimitBytes,
});
// 允许透传 multipart / 二进制上传。
// IMPORTANT: use stream parser to avoid buffering large uploads in memory.
app.addContentTypeParser('multipart/form-data', { bodyLimit: env_1.env.bodyLimitBytes }, (_req, payload, done) => done(null, payload));
app.addContentTypeParser('application/octet-stream', { bodyLimit: env_1.env.bodyLimitBytes }, (_req, payload, done) => done(null, payload));
// 统一 JSON 解析为 buffer，避免 Fastify 先消费流导致下游收到空 body。
// 这样 proxy 层可以直接转发原始 JSON bytes。
app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
app.get('/health', async () => ({ ok: true }));
app.all('/*', async (req, reply) => {
    try {
        const host = req.headers.host ? String(req.headers.host) : '';
        const key = await (0, routing_1.buildRouteKey)({ headers: req.headers, host, url: req.url });
        req.log.info({ key }, 'route key resolved');
        const upstream = await (0, routeResolver_1.resolveUpstream)(key);
        req.log.info({ upstream }, 'upstream resolved');
        await (0, proxy_1.proxyTo)(req, reply, upstream, { userId: key.userId, deviceId: key.deviceId, service: key.service });
    }
    catch (err) {
        req.log.warn({ err }, 'route/proxy failed');
        if (reply.sent || reply.raw.writableEnded || reply.raw.destroyed) {
            return;
        }
        reply.status(502).send({ error: err?.message || 'bad gateway' });
    }
});
async function main() {
    if (!(0, serviceRegistryClient_1.getRegistrySocketPath)()) {
        app.log.error('缺少 NAS_SERVICE_REGISTRY_SOCKET，无法进行服务发现（nas_all_in_one service-registry）');
        process.exit(1);
    }
    await (0, routeResolver_1.warmRouteCache)();
    await (0, nasAuthdJwks_1.initNasAuthdJwksForEdge)();
    (0, nasAuthdJwks_1.scheduleNasAuthdJwksRefreshEdge)();
    if (env_1.env.edgeProxyConfigScanMs > 0) {
        setInterval(() => {
            (0, routeResolver_1.loadMergedEdgeConfig)().catch(err => {
                app.log.warn({ err }, 'NAS_EDGE_PROXY_CONFIG_D periodic reload failed');
            });
        }, env_1.env.edgeProxyConfigScanMs);
    }
    process.on('SIGHUP', () => {
        (0, routeResolver_1.loadMergedEdgeConfig)().catch(err => {
            app.log.warn({ err }, 'NAS_EDGE_PROXY_CONFIG_D SIGHUP reload failed');
        });
    });
    await app.listen({ port: env_1.env.port, host: '0.0.0.0' });
}
main().catch(err => {
    // eslint-disable-next-line no-console
    console.error(err);
    process.exit(1);
});
