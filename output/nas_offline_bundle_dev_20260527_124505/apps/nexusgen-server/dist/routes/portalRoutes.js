"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = __importDefault(require("express"));
const os_1 = __importDefault(require("os"));
const path_2 = __importDefault(require("path"));
const fs_2 = __importDefault(require("fs"));
const crypto_1 = __importDefault(require("crypto"));
const unixSocketJson_1 = require("../utils/unixSocketJson");
const serviceRegistryClient_1 = require("../services/serviceRegistryClient");
const centerAuth_1 = require("../utils/centerAuth");
const env_1 = require("../utils/env");
const nasConfigClient_1 = require("../services/nasConfigClient");
const router = express_1.default.Router();
// When set, nexusgen/server becomes a thin proxy for NAS-local Go portal APIs.
// Example: NAS_GO_PORTAL_BASE_URL=http://127.0.0.1:8080
const goPortalBaseUrl = String((0, env_1.envOr)('NAS_GO_PORTAL_BASE_URL', '') || '').trim().replace(/\/+$/, '');
if (goPortalBaseUrl) {
    router.use(async (req, res, next) => {
        try {
            const target = `${goPortalBaseUrl}/api/portal${req.url}`;
            const method = req.method.toUpperCase();
            const headers = { 'Content-Type': 'application/json' };
            const body = method === 'GET' || method === 'HEAD'
                ? undefined
                : JSON.stringify(req.body ?? {});
            const out = await fetch(target, { method, headers, body });
            const text = await out.text();
            res.status(out.status);
            const contentType = out.headers.get('content-type') || '';
            const looksLikeJson = contentType.includes('application/json') || contentType.includes('+json');
            // If upstream declares JSON, we parse it for structured responses.
            // If it's JSON but malformed (e.g. FRP truncation), return a proper 502 JSON error.
            if (looksLikeJson) {
                try {
                    res.json(JSON.parse(text));
                }
                catch {
                    res.status(502).json({
                        error: 'invalid_json_from_upstream',
                        upstreamStatus: out.status,
                        upstreamContentType: contentType,
                        upstreamTarget: target,
                        rawPreview: text.slice(0, 4000),
                    });
                }
                return;
            }
            // Non-JSON (or missing content-type): keep it transparent as text.
            if (contentType)
                res.set('Content-Type', contentType);
            res.send(text);
        }
        catch (err) {
            next(err);
        }
    });
}
let runtimePathsCache = null;
const RUNTIME_PATHS_CACHE_MS = 5000;
let centerTokenCache = null;
const CENTER_TOKEN_REFRESH_BEFORE_MS = 24 * 60 * 60 * 1000;
async function resolveRuntimePaths() {
    const now = Date.now();
    if (runtimePathsCache && now - runtimePathsCache.ts < RUNTIME_PATHS_CACHE_MS) {
        return runtimePathsCache.value;
    }
    // 仅从 nas-config 读取统一配置，禁止本地兜底路径，避免多套身份材料并存。
    const secretsDirFromConfig = (await (0, nasConfigClient_1.getNasConfigValue)('NAS_SECRETS_DIR')) || '';
    const identityRootFromConfig = (await (0, nasConfigClient_1.getNasConfigValue)('NAS_IDENTITY_ROOT')) || '';
    const secretsDir = String(secretsDirFromConfig || '').trim();
    const identityRoot = String(identityRootFromConfig || '').trim();
    if (!secretsDir || !identityRoot) {
        throw new Error('nas-config missing required keys: NAS_SECRETS_DIR / NAS_IDENTITY_ROOT (fallback disabled)');
    }
    const value = {
        secretsDir,
        identityRoot,
    };
    runtimePathsCache = { value, ts: now };
    return value;
}
async function getAuthdSocket() {
    return (0, serviceRegistryClient_1.resolveServiceSocket)('nas-authd');
}
async function getZfsSocket() {
    const viaRegistry = await (0, serviceRegistryClient_1.resolveServiceSocket)('zfs-agent');
    return viaRegistry;
}
async function getNetworkdSocket() {
    const viaRegistry = await (0, serviceRegistryClient_1.resolveServiceSocket)('nas-networkd');
    return viaRegistry;
}
async function readId(fileName) {
    const { identityRoot: root } = await resolveRuntimePaths();
    const filePath = path_2.default.join(root, fileName);
    try {
        const existing = fs_2.default.readFileSync(filePath, 'utf8').trim();
        if (existing)
            return existing;
        throw new Error(`empty ${fileName} at ${filePath}`);
    }
    catch (err) {
        throw new Error(`failed to read ${fileName} at ${filePath}: ${err?.message || 'unknown error'}`);
    }
}
async function readOptionalAccountId() {
    const { identityRoot: root } = await resolveRuntimePaths();
    const filePath = path_2.default.join(root, 'account_id');
    try {
        const s = fs_2.default.readFileSync(filePath, 'utf8').trim();
        return s || null;
    }
    catch {
        return null;
    }
}
async function readSyncedAccountUserId(localUserId) {
    const metadataDbPath = String((await (0, nasConfigClient_1.getNasConfigValue)('NAS_METADATA_DB_PATH')) || '').trim();
    const syncPath = metadataDbPath
        ? `${metadataDbPath}.portal-user-cloud-sync.json`
        : path_2.default.join(os_1.default.tmpdir(), 'nas-portal-user-cloud-sync.json');
    try {
        const raw = fs_2.default.readFileSync(syncPath, 'utf8').trim();
        if (!raw)
            return null;
        const parsed = JSON.parse(raw);
        return String(parsed.users?.[localUserId]?.accountUserId || '').trim() || null;
    }
    catch {
        return null;
    }
}
function writeAccountId(identityRoot, id) {
    const trimmed = String(id || '').trim();
    if (!trimmed)
        throw new Error('empty account id');
    fs_2.default.mkdirSync(identityRoot, { recursive: true, mode: 0o700 });
    const filePath = path_2.default.join(identityRoot, 'account_id');
    fs_2.default.writeFileSync(filePath, `${trimmed}\n`, { mode: 0o600 });
}
async function getDeviceKeyPair() {
    const { secretsDir } = await resolveRuntimePaths();
    const keysDir = path_2.default.join(secretsDir, 'keys');
    const privKeyPath = path_2.default.join(keysDir, 'device.key');
    let privateKeyPem = '';
    try {
        privateKeyPem = fs_2.default.readFileSync(privKeyPath, 'utf8').trim();
        if (!privateKeyPem)
            throw new Error('empty key file');
    }
    catch (err) {
        throw new Error(`failed to read device private key at ${privKeyPath}: ${err?.message || 'unknown error'}`);
    }
    const keyObj = crypto_1.default.createPrivateKey(privateKeyPem);
    const pubKeyObj = crypto_1.default.createPublicKey(keyObj);
    const publicKeyPem = pubKeyObj.export({ format: 'pem', type: 'spki' }).toString();
    return { publicKeyPem };
}
async function readDeviceCertificatePem() {
    const { secretsDir } = await resolveRuntimePaths();
    const certPath = path_2.default.join(secretsDir, 'certs', 'device.crt');
    try {
        return fs_2.default.readFileSync(certPath, 'utf8').trim() || null;
    }
    catch {
        return null;
    }
}
async function getCenterDeviceToken(forceRefresh = false) {
    if (!forceRefresh &&
        centerTokenCache?.token &&
        Date.now() + CENTER_TOKEN_REFRESH_BEFORE_MS < centerTokenCache.expiresAt) {
        return centerTokenCache.token;
    }
    const baseUrl = (await (0, centerAuth_1.getCenterAuthUrl)()).replace(/\/+$/, '');
    if (!baseUrl) {
        throw new Error('nas-config socket missing or NAS_CENTER_AUTH_URL not configured');
    }
    const certPem = await readDeviceCertificatePem();
    const body = certPem
        ? { deviceCertificatePem: certPem }
        : { devicePubkey: (await getDeviceKeyPair()).publicKeyPem };
    const resp = await fetch(`${baseUrl}/api/devices/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    const rawText = await resp.text();
    let data = null;
    if (rawText) {
        try {
            data = JSON.parse(rawText);
        }
        catch {
            data = null;
        }
    }
    if (!resp.ok || !data?.token) {
        throw new Error(data?.error || rawText || `center token request failed with ${resp.status}`);
    }
    centerTokenCache = {
        token: String(data.token),
        expiresAt: Number(data.expiresAt) || Date.now() + 14 * 24 * 60 * 60 * 1000,
    };
    return centerTokenCache.token;
}
async function centerAuthDeviceJson(method, apiPath, body) {
    const baseUrl = (await (0, centerAuth_1.getCenterAuthUrl)()).replace(/\/+$/, '');
    if (!baseUrl) {
        return { status: 500, data: null, rawText: 'nas-config socket missing or NAS_CENTER_AUTH_URL not configured' };
    }
    const doFetch = async (forceRefresh) => {
        const token = await getCenterDeviceToken(forceRefresh);
        const deviceId = await readId('device_id');
        return fetch(`${baseUrl}${apiPath}`, {
            method,
            headers: {
                'Content-Type': 'application/json',
                'x-ng-device-id': deviceId,
                Authorization: `Bearer ${token}`,
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
    };
    let resp = await doFetch(false);
    if (resp.status === 401) {
        centerTokenCache = null;
        resp = await doFetch(true);
    }
    const rawText = await resp.text();
    let data = null;
    if (rawText) {
        try {
            data = JSON.parse(rawText);
        }
        catch {
            data = null;
        }
    }
    return { status: resp.status, data, rawText };
}
async function readIrohEndpointId() {
    const { secretsDir } = await resolveRuntimePaths();
    const endpointPath = path_2.default.join(secretsDir, 'iroh', 'endpoint_id');
    try {
        return fs_2.default.readFileSync(endpointPath, 'utf8').trim() || null;
    }
    catch {
        return null;
    }
}
async function readIrohDirectAddrs() {
    const { secretsDir } = await resolveRuntimePaths();
    const addrsPath = path_2.default.join(secretsDir, 'iroh', 'direct_addrs');
    try {
        return normalizeDirectAddrs(fs_2.default.readFileSync(addrsPath, 'utf8').split(/[\s,]+/));
    }
    catch {
        return [];
    }
}
function normalizeDirectAddrs(values) {
    const raw = Array.isArray(values) ? values : typeof values === 'string' ? values.split(/[\s,]+/) : [];
    const out = [];
    const seen = new Set();
    for (const v of raw) {
        const addr = String(v || '').trim();
        if (!addr || seen.has(addr))
            continue;
        seen.add(addr);
        out.push(addr);
    }
    return out;
}
function collectHardwareInfo() {
    return {
        hostname: os_1.default.hostname(),
        os: os_1.default.platform(),
        arch: os_1.default.arch(),
        cpus: String(os_1.default.cpus()?.length ?? 0),
    };
}
async function authdJsonMethod(reqPath, method, body) {
    const socketPath = await getAuthdSocket();
    if (!socketPath) {
        const err = new Error('nas-authd socket not resolved via service discovery');
        err.status = 503;
        throw err;
    }
    const out = await (0, unixSocketJson_1.unixSocketJson)({
        socketPath,
        method,
        path: reqPath,
        body: method === 'GET' ? undefined : body,
        timeoutMs: 10000,
    });
    if (out.status < 200 || out.status >= 300) {
        const err = new Error(out.data?.error || out.rawText || `nas-authd returned ${out.status}`);
        err.status = out.status || 500;
        throw err;
    }
    return out.data ?? {};
}
async function authdJson(reqPath, body) {
    return authdJsonMethod(reqPath, 'POST', body);
}
function centerError(out) {
    return out.data?.error || out.rawText || 'center-auth error';
}
function isEmailNotVerified(out) {
    const data = out.data || {};
    const raw = String(out.rawText || '').toLowerCase();
    return (data?.code === 'EMAIL_NOT_VERIFIED' ||
        String(data?.error || '').includes('EMAIL_NOT_VERIFIED') ||
        raw.includes('email_not_verified') ||
        raw.includes('邮箱尚未完成验证'));
}
async function requestCloudEmailVerification(email) {
    const out = await (0, centerAuth_1.centerAuthJson)('POST', '/api/email-verification/request', { email });
    if (out.status < 200 || out.status >= 300) {
        throw new Error(centerError(out));
    }
}
async function writePortalUserCloudSync(localUserId, info) {
    const metadataDbPath = String((await (0, nasConfigClient_1.getNasConfigValue)('NAS_METADATA_DB_PATH')) || '').trim();
    const syncPath = metadataDbPath
        ? `${metadataDbPath}.portal-user-cloud-sync.json`
        : path_2.default.join(os_1.default.tmpdir(), 'nas-portal-user-cloud-sync.json');
    let parsed = { users: {} };
    try {
        const raw = fs_2.default.readFileSync(syncPath, 'utf8').trim();
        if (raw)
            parsed = JSON.parse(raw);
    }
    catch (err) {
        if (err?.code !== 'ENOENT')
            throw err;
    }
    parsed.users || (parsed.users = {});
    parsed.users[localUserId] = info;
    fs_2.default.mkdirSync(path_2.default.dirname(syncPath), { recursive: true });
    fs_2.default.writeFileSync(syncPath, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 });
}
// ===== identity / device info =====
router.get('/identity', async (_req, res) => {
    try {
        const [authdSocket, zfsSocket, networkdSocket] = await Promise.all([
            getAuthdSocket(),
            getZfsSocket(),
            getNetworkdSocket(),
        ]);
        const deviceId = await readId('device_id');
        const userId = await readId('user_id');
        const accountUserId = await readOptionalAccountId();
        const { publicKeyPem } = await getDeviceKeyPair();
        const hardwareInfo = collectHardwareInfo();
        const irohEndpointId = await readIrohEndpointId();
        res.json({
            deviceId,
            userId,
            accountUserId,
            devicePubkey: publicKeyPem,
            hardwareInfo,
            irohEndpointId,
            env: {
                centerAuthUrl: (await (0, centerAuth_1.getCenterAuthUrl)()) || null,
                sockets: {
                    authd: authdSocket,
                    zfs: zfsSocket,
                    networkd: networkdSocket,
                },
            },
        });
    }
    catch (err) {
        res.status(500).json({ error: err?.message || 'failed to load identity' });
    }
});
// ===== center-auth: email verification =====
router.post('/email-verification/request', async (req, res) => {
    try {
        const email = String(req.body?.email || '').trim();
        if (!email) {
            res.status(400).json({ error: 'email is required' });
            return;
        }
        const out = await (0, centerAuth_1.centerAuthJson)('POST', '/api/email-verification/request', { email });
        if (out.status < 200 || out.status >= 300) {
            res.status(out.status || 500).json({ error: out.data?.error || out.rawText || 'center-auth error' });
            return;
        }
        res.json({ status: 'ok' });
    }
    catch (err) {
        res.status(500).json({ error: err?.message || 'request email verification failed' });
    }
});
router.post('/email-verification/verify', async (req, res) => {
    try {
        const token = String(req.body?.token || '').trim();
        if (!token) {
            res.status(400).json({ error: 'token is required' });
            return;
        }
        const out = await (0, centerAuth_1.centerAuthJson)('POST', '/api/email-verification/verify', { token });
        if (out.status < 200 || out.status >= 300) {
            res.status(out.status || 500).json({ error: out.data?.error || out.rawText || 'center-auth error' });
            return;
        }
        res.json(out.data ?? {});
    }
    catch (err) {
        res.status(500).json({ error: err?.message || 'verify email token failed' });
    }
});
// ===== user register: center-auth + password-auth (unix socket) =====
router.post('/users/register', async (req, res) => {
    try {
        const email = String(req.body?.email || '').trim();
        const password = String(req.body?.password || '');
        const username = String(req.body?.username || '').trim();
        const phone = String(req.body?.phone || '').trim();
        if (!email) {
            res.status(400).json({ error: 'email is required' });
            return;
        }
        if (!password || password.length < 8) {
            res.status(400).json({ error: 'password must be at least 8 chars' });
            return;
        }
        const deviceLocalUserId = await readId('user_id');
        // 1) register in center-auth
        const centerOut = await centerAuthDeviceJson('POST', '/api/users/register', {
            userId: deviceLocalUserId,
            deviceLocalUserId,
            email,
            username: username || undefined,
            phone: phone || undefined,
        });
        if (centerOut.status < 200 || centerOut.status >= 300) {
            if (isEmailNotVerified(centerOut)) {
                try {
                    await requestCloudEmailVerification(email);
                    const sentAt = new Date().toISOString();
                    await writePortalUserCloudSync(deviceLocalUserId, {
                        email: email.toLowerCase(),
                        status: 'pending_email_verification',
                        emailVerificationSentAt: sentAt,
                        lastError: centerOut.data?.message || 'email verification required',
                    });
                    res.status(202).json({
                        status: 'pending_email_verification',
                        message: '验证邮件已发送。完成邮箱验证后再次点击同步账号即可继续。',
                        userId: deviceLocalUserId,
                        email,
                        emailVerificationSentAt: sentAt,
                    });
                }
                catch (verificationErr) {
                    res.status(502).json({ error: verificationErr?.message || '邮箱验证邮件发送失败' });
                }
                return;
            }
            res.status(centerOut.status || 500).json({ error: centerError(centerOut) });
            return;
        }
        const data = centerOut.data ?? {};
        const accountId = String(data.accountUserId || data.userId || '').trim();
        if (!accountId) {
            res.status(500).json({ error: 'center-auth response missing account user id', center: data });
            return;
        }
        const { identityRoot } = await resolveRuntimePaths();
        writeAccountId(identityRoot, accountId);
        await writePortalUserCloudSync(deviceLocalUserId, {
            accountUserId: accountId,
            email: email.toLowerCase(),
            syncedAt: new Date().toISOString(),
            status: 'synced',
        });
        // 2) upsert to local password-auth over unix socket
        const socketPath = await getAuthdSocket();
        if (!socketPath) {
            res.status(500).json({
                error: 'center-auth ok, but nas-authd socket not resolved via service discovery (password-auth agent unreachable)',
                center: centerOut.data,
            });
            return;
        }
        const upsertOut = await (0, unixSocketJson_1.unixSocketJson)({
            socketPath,
            method: 'POST',
            path: '/v1/users',
            // portal 初始化用户默认 admin，和 web_portal 行为保持一致
            body: { user_id: deviceLocalUserId, email, password, role: 'user' },
            timeoutMs: 5000,
        });
        if (upsertOut.status < 200 || upsertOut.status >= 300) {
            res.status(500).json({
                error: `password-auth returned status ${upsertOut.status}`,
                center: centerOut.data,
                passwordAuthRaw: upsertOut.rawText,
            });
            return;
        }
        res.json({ status: 'ok', userId: deviceLocalUserId, accountUserId: accountId, center: centerOut.data });
    }
    catch (err) {
        res.status(500).json({ error: err?.message || 'user register failed' });
    }
});
// ===== device register: center-auth =====
router.post('/devices/register', async (req, res) => {
    try {
        const deviceId = await readId('device_id');
        const deviceLocalUserId = await readId('user_id');
        const accountUserId = await readOptionalAccountId();
        if (!accountUserId) {
            res.status(400).json({
                error: 'cloud account not bound: complete /portal/users/register against center-auth first',
            });
            return;
        }
        const { publicKeyPem } = await getDeviceKeyPair();
        const hardwareInfo = collectHardwareInfo();
        const irohEndpointId = String(req.body?.irohEndpointId || (await readIrohEndpointId()) || '').trim() || undefined;
        const irohDirectAddrs = normalizeDirectAddrs(req.body?.irohDirectAddrs);
        const resolvedIrohDirectAddrs = irohDirectAddrs.length > 0 ? irohDirectAddrs : await readIrohDirectAddrs();
        const centerOut = await (0, centerAuth_1.centerAuthJson)('POST', '/api/devices/register', {
            clientId: deviceId,
            devicePubkey: publicKeyPem,
            userId: accountUserId,
            deviceLocalUserId,
            userSignature: 'nexusgen-placeholder-signature',
            timestamp: Date.now(),
            hardwareInfo,
            irohEndpointId,
            irohDirectAddrs: resolvedIrohDirectAddrs,
        });
        if (centerOut.status < 200 || centerOut.status >= 300) {
            res.status(centerOut.status || 500).json({ error: centerOut.rawText || 'center-auth error' });
            return;
        }
        res.json(centerOut.data ?? {});
    }
    catch (err) {
        res.status(500).json({ error: err?.message || 'device register failed' });
    }
});
// ===== app device authorization: center-auth + local nas-authd =====
router.post('/app-devices/authorize/start', async (req, res) => {
    try {
        const deviceName = String(req.body?.deviceName || '').trim();
        const targetLocalUserId = String(req.body?.targetLocalUserId || '').trim();
        const targetUserLabel = String(req.body?.targetUserLabel || '').trim();
        const out = await (0, centerAuth_1.centerAuthJson)('POST', '/v2/app-devices/authorize/start', {
            deviceName: deviceName || undefined,
            platform: 'web',
            publicKeyJwk: {},
        });
        if (out.status < 200 || out.status >= 300) {
            res.status(out.status || 500).json({ error: centerError(out) });
            return;
        }
        const authorization = out.data ?? {};
        if (authorization.authorizeUrl) {
            try {
                const u = new URL(String(authorization.authorizeUrl));
                if (targetLocalUserId)
                    u.searchParams.set('app_local_user_id', targetLocalUserId);
                if (targetUserLabel)
                    u.searchParams.set('app_user', targetUserLabel);
                authorization.authorizeUrl = u.toString();
            }
            catch {
                // Keep the upstream URL if it is unexpectedly not parseable.
            }
        }
        res.json({ status: 'ok', authorization });
    }
    catch (err) {
        res.status(500).json({ error: err?.message || 'start app device authorization failed' });
    }
});
router.post('/app-devices/authorize/approve', async (req, res) => {
    try {
        const authId = String(req.body?.authId || '').trim();
        const deviceName = String(req.body?.deviceName || '').trim();
        const targetLocalUserId = String(req.body?.targetLocalUserId || '').trim();
        const adminLogin = String(req.body?.adminLogin || '').trim();
        const adminPassword = String(req.body?.adminPassword || '');
        if (!authId) {
            res.status(400).json({ error: 'authId is required' });
            return;
        }
        if (!adminPassword.trim()) {
            res.status(400).json({ error: 'adminPassword is required' });
            return;
        }
        const defaultLocalUserId = await readId('user_id');
        const localUserId = targetLocalUserId || defaultLocalUserId;
        const verifyBody = { password: adminPassword };
        if (adminLogin) {
            if (adminLogin.includes('@')) {
                verifyBody.email = adminLogin;
            }
            else {
                verifyBody.user_id = adminLogin;
            }
        }
        else {
            verifyBody.user_id = defaultLocalUserId;
        }
        let verifyOut;
        try {
            verifyOut = await authdJson('/v1/users/verify', verifyBody);
        }
        catch (err) {
            res.status(401).json({ error: `admin password verification failed: ${err?.message || 'unknown error'}` });
            return;
        }
        if (verifyOut?.ok !== true || String(verifyOut?.role || '') !== 'admin') {
            res.status(403).json({ error: 'admin password is required' });
            return;
        }
        const ownerUserId = (await readSyncedAccountUserId(localUserId)) ||
            (localUserId === defaultLocalUserId ? await readOptionalAccountId() : null) ||
            localUserId;
        const centerOut = await centerAuthDeviceJson('POST', `/v2/device/app-authorizations/${encodeURIComponent(authId)}/approve`, {
            ownerUserId,
            deviceLocalUserId: localUserId,
            deviceName: deviceName || undefined,
        });
        if (centerOut.status < 200 || centerOut.status >= 300) {
            res.status(centerOut.status || 500).json({ error: centerError(centerOut) });
            return;
        }
        const center = centerOut.data ?? {};
        const appDevice = center.appDevice || {};
        if (!appDevice.appDeviceId) {
            res.status(502).json({ error: 'center-auth response missing appDevice.appDeviceId', center });
            return;
        }
        const localOut = await authdJson('/v2/cloud-app-devices/authorize', {
            user_id: localUserId,
            app_device_id: appDevice.appDeviceId,
            device_name: appDevice.deviceName,
            scopes: center.scope,
        });
        res.json({ status: 'ok', center, local: localOut });
    }
    catch (err) {
        res.status(err?.status || 500).json({ error: err?.message || 'approve app device authorization failed' });
    }
});
router.get('/app-devices', async (req, res) => {
    try {
        const userId = String(req.query?.userId || '').trim();
        const out = await authdJsonMethod('/v2/cloud-app-devices', 'GET');
        const devices = Array.isArray(out?.devices) ? out.devices : [];
        const filtered = userId
            ? devices.filter((device) => String(device?.user_id || device?.userId || '').trim() === userId)
            : devices;
        res.json({ status: 'ok', devices: filtered, count: filtered.length });
    }
    catch (err) {
        res.status(err?.status || 500).json({ error: err?.message || 'list app devices failed' });
    }
});
router.post('/app-devices/revoke', async (req, res) => {
    try {
        const userId = String(req.body?.userId || req.body?.user_id || '').trim();
        const appDeviceId = String(req.body?.appDeviceId || req.body?.app_device_id || '').trim();
        if (!userId || !appDeviceId) {
            res.status(400).json({ error: 'userId and appDeviceId are required' });
            return;
        }
        const out = await authdJson('/v2/cloud-app-devices/revoke', {
            user_id: userId,
            app_device_id: appDeviceId,
        });
        res.json({ status: 'ok', ...out });
    }
    catch (err) {
        res.status(err?.status || 500).json({ error: err?.message || 'revoke app device failed' });
    }
});
// ===== zfs-agent over unix socket =====
router.get('/zfs/disks', async (_req, res) => {
    try {
        const socketPath = await getZfsSocket();
        if (!socketPath) {
            res.status(500).json({ error: 'zfs-agent socket not configured via service discovery' });
            return;
        }
        const out = await (0, unixSocketJson_1.unixSocketJson)({
            socketPath,
            method: 'GET',
            path: '/api/v1/disks',
            timeoutMs: 10000,
        });
        if (out.status < 200 || out.status >= 300) {
            res.status(500).json({ error: `zfs-agent returned status ${out.status}`, raw: out.rawText });
            return;
        }
        res.json(out.data ?? []);
    }
    catch (err) {
        res.status(500).json({ error: err?.message || 'zfs list disks failed' });
    }
});
router.get('/zfs/pools', async (_req, res) => {
    try {
        const socketPath = await getZfsSocket();
        if (!socketPath) {
            res.status(500).json({ error: 'zfs-agent socket not configured via service discovery' });
            return;
        }
        const out = await (0, unixSocketJson_1.unixSocketJson)({
            socketPath,
            method: 'GET',
            path: '/api/v1/pools',
            timeoutMs: 10000,
        });
        if (out.status < 200 || out.status >= 300) {
            res.status(500).json({ error: `zfs-agent returned status ${out.status}`, raw: out.rawText });
            return;
        }
        res.json(out.data ?? []);
    }
    catch (err) {
        res.status(500).json({ error: err?.message || 'zfs list pools failed' });
    }
});
router.post('/zfs/pools', async (req, res) => {
    try {
        const socketPath = await getZfsSocket();
        if (!socketPath) {
            res.status(500).json({ error: 'zfs-agent socket not configured via service discovery' });
            return;
        }
        const name = String(req.body?.name || '').trim();
        const vdev_type = String(req.body?.vdev_type || '').trim();
        const devices = Array.isArray(req.body?.devices) ? req.body.devices.map(String) : [];
        const force = Boolean(req.body?.force);
        if (!name) {
            res.status(400).json({ error: 'name is required' });
            return;
        }
        if (!Array.isArray(devices) || devices.length === 0) {
            res.status(400).json({ error: 'devices is required' });
            return;
        }
        const out = await (0, unixSocketJson_1.unixSocketJson)({
            socketPath,
            method: 'POST',
            path: '/api/v1/pools',
            body: { name, vdev_type, devices, force },
            timeoutMs: 30000,
        });
        if (out.status < 200 || out.status >= 300) {
            res.status(500).json({ error: `zfs-agent returned status ${out.status}`, raw: out.rawText });
            return;
        }
        res.json({ status: 'ok' });
    }
    catch (err) {
        res.status(500).json({ error: err?.message || 'zfs create pool failed' });
    }
});
// ===== netcfg-agent over unix socket =====
router.get('/network/ifaces', async (_req, res) => {
    try {
        const socketPath = await getNetworkdSocket();
        if (!socketPath) {
            res.status(500).json({ error: 'nas-networkd socket not configured via service discovery' });
            return;
        }
        const out = await (0, unixSocketJson_1.unixSocketJson)({
            socketPath,
            method: 'GET',
            path: '/api/v1/ifaces',
            timeoutMs: 10000,
        });
        if (out.status < 200 || out.status >= 300) {
            res.status(500).json({ error: `netcfg-agent returned status ${out.status}`, raw: out.rawText });
            return;
        }
        res.json(out.data ?? []);
    }
    catch (err) {
        res.status(500).json({ error: err?.message || 'netcfg list ifaces failed' });
    }
});
router.post('/network/ifaces/configure', async (req, res) => {
    try {
        const socketPath = await getNetworkdSocket();
        if (!socketPath) {
            res.status(500).json({ error: 'nas-networkd socket not configured via service discovery' });
            return;
        }
        const name = String(req.body?.name || '').trim();
        const ipv4_cidr = String(req.body?.ipv4_cidr || '').trim();
        const gateway_v4 = String(req.body?.gateway_v4 || '').trim();
        if (!name || !ipv4_cidr) {
            res.status(400).json({ error: 'name and ipv4_cidr are required' });
            return;
        }
        const out = await (0, unixSocketJson_1.unixSocketJson)({
            socketPath,
            method: 'POST',
            path: '/api/v1/ifaces/configure',
            body: { name, ipv4_cidr, gateway_v4: gateway_v4 || undefined },
            timeoutMs: 20000,
        });
        if (out.status < 200 || out.status >= 300) {
            res.status(500).json({ error: `netcfg-agent returned status ${out.status}`, raw: out.rawText });
            return;
        }
        res.json({ status: 'ok' });
    }
    catch (err) {
        res.status(500).json({ error: err?.message || 'netcfg configure failed' });
    }
});
exports.default = router;
//# sourceMappingURL=portalRoutes.js.map