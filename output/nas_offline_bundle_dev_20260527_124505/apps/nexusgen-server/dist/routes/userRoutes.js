"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = __importDefault(require("express"));
const crypto_1 = __importDefault(require("crypto"));
const fs_2 = __importDefault(require("fs"));
const os_1 = __importDefault(require("os"));
const path_2 = __importDefault(require("path"));
const authService_1 = require("../services/authService");
const authMiddleware_1 = require("../middleware/authMiddleware");
const uuid_2 = require("uuid");
const centerAuth_1 = require("../utils/centerAuth");
const nasAuthdClient_2 = require("../services/nasAuthdClient");
const db_2 = require("../database/db");
const photoStore_1 = require("../services/photoStore");
const storagedConfigService_1 = require("../services/storagedConfigService");
const nasLocalAclClient_1 = require("../services/nasLocalAclClient");
const nasConfigClient_1 = require("../services/nasConfigClient");
const router = express_1.default.Router();
let runtimePathsCache = null;
let centerTokenCache = null;
const RUNTIME_PATHS_CACHE_MS = 5000;
const CENTER_TOKEN_REFRESH_BEFORE_MS = 24 * 60 * 60 * 1000;
// 所有路由都需要认证和管理员权限
router.use(authMiddleware_1.authMiddleware, (0, authMiddleware_1.requireAnyCapability)(['user_manage']));
async function requireNasAuthdOr503(res) {
    if (!(await (0, nasAuthdClient_2.isNasAuthdEnabled)())) {
        res.status(503).json({ error: 'nas-authd socket 未通过 service discovery 解析：当前服务已切换为 nas-authd 用户管理模式' });
        return false;
    }
    return true;
}
async function provisionUserDirsAndACL(userId) {
    try {
        if (!(await (0, nasLocalAclClient_1.isNasLocalAclEnabled)()))
            return;
        const pools = (0, storagedConfigService_1.enabledStoragedPools)((0, storagedConfigService_1.loadStoragedPools)());
        const poolId = pools[0]?.id;
        if (!poolId)
            return;
        await (0, nasLocalAclClient_1.nasLocalAclProvisionUser)({ pool_id: poolId, user_name: userId });
    }
    catch {
        // ignore
    }
}
async function portalUserCloudSyncPath() {
    const metadataDbPath = String((await (0, nasConfigClient_1.getNasConfigValue)('NAS_METADATA_DB_PATH')) || '').trim();
    return metadataDbPath
        ? `${metadataDbPath}.portal-user-cloud-sync.json`
        : path_2.default.join(os_1.default.tmpdir(), 'nas-portal-user-cloud-sync.json');
}
async function resolveRuntimePaths() {
    const now = Date.now();
    if (runtimePathsCache && now - runtimePathsCache.ts < RUNTIME_PATHS_CACHE_MS) {
        return runtimePathsCache.value;
    }
    const secretsDir = String((await (0, nasConfigClient_1.getNasConfigValue)('NAS_SECRETS_DIR')) || '').trim();
    const identityRoot = String((await (0, nasConfigClient_1.getNasConfigValue)('NAS_IDENTITY_ROOT')) || '').trim();
    if (!secretsDir || !identityRoot) {
        throw new Error('nas-config missing required keys: NAS_SECRETS_DIR / NAS_IDENTITY_ROOT');
    }
    const value = { secretsDir, identityRoot };
    runtimePathsCache = { value, ts: now };
    return value;
}
async function readIdentityId(fileName) {
    const { identityRoot } = await resolveRuntimePaths();
    const filePath = path_2.default.join(identityRoot, fileName);
    const value = fs_2.default.readFileSync(filePath, 'utf8').trim();
    if (!value)
        throw new Error(`${fileName} is empty`);
    return value;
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
async function getDevicePublicKeyPem() {
    const { secretsDir } = await resolveRuntimePaths();
    const privateKeyPem = fs_2.default.readFileSync(path_2.default.join(secretsDir, 'keys', 'device.key'), 'utf8').trim();
    if (!privateKeyPem)
        throw new Error('device private key is empty');
    const publicKey = crypto_1.default.createPublicKey(crypto_1.default.createPrivateKey(privateKeyPem));
    return publicKey.export({ format: 'pem', type: 'spki' }).toString();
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
        : { devicePubkey: await getDevicePublicKeyPem() };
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
        const deviceId = await readIdentityId('device_id');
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
async function loadPortalUserCloudSync() {
    const filePath = await portalUserCloudSyncPath();
    try {
        const raw = fs_2.default.readFileSync(filePath, 'utf8').trim();
        if (!raw)
            return { users: {} };
        const parsed = JSON.parse(raw);
        return { users: parsed.users && typeof parsed.users === 'object' ? parsed.users : {} };
    }
    catch (err) {
        if (err?.code === 'ENOENT')
            return { users: {} };
        throw err;
    }
}
async function savePortalUserCloudSync(file) {
    const filePath = await portalUserCloudSyncPath();
    fs_2.default.mkdirSync(path_2.default.dirname(filePath), { recursive: true });
    fs_2.default.writeFileSync(filePath, `${JSON.stringify({ users: file.users || {} }, null, 2)}\n`, { mode: 0o600 });
}
function mapNasAuthdUser(u, sync) {
    return {
        id: u.user_id,
        username: u.email || u.user_id,
        role: (u.role === 'admin' ? 'admin' : 'user'),
        capabilities: u.capabilities || [],
        createdAt: new Date(),
        updatedAt: new Date(),
        isActive: !u.disabled,
        cloudSynced: Boolean(sync?.accountUserId),
        cloudAccountId: sync?.accountUserId || null,
        cloudSyncedAt: sync?.syncedAt || null,
        cloudSyncStatus: sync?.status || (sync?.accountUserId ? 'synced' : null),
        cloudEmailVerificationSentAt: sync?.emailVerificationSentAt || null,
        cloudSyncError: sync?.lastError || null,
    };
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
        throw new Error(out.data?.error || out.rawText || 'request email verification failed');
    }
}
async function markCloudEmailVerificationPending(userId, email, lastError) {
    const syncFile = await loadPortalUserCloudSync();
    const pending = {
        ...(syncFile.users[userId] || {}),
        email: email.toLowerCase(),
        status: 'pending_email_verification',
        emailVerificationSentAt: new Date().toISOString(),
        lastError,
    };
    delete pending.accountUserId;
    delete pending.syncedAt;
    syncFile.users[userId] = pending;
    await savePortalUserCloudSync(syncFile);
    return pending;
}
/**
 * 获取用户列表
 * GET /api/users
 */
router.get('/', async (_req, res) => {
    try {
        if (!(await requireNasAuthdOr503(res)))
            return;
        const out = await (0, nasAuthdClient_2.nasAuthdListUsers)();
        const syncFile = await loadPortalUserCloudSync();
        const users = (out.users || []).map(u => mapNasAuthdUser(u, syncFile.users[u.user_id]));
        res.json({ users, total: out.total ?? users.length });
    }
    catch (error) {
        console.error('获取用户列表错误:', error);
        res.status(500).json({ error: error.message || '获取用户列表失败' });
    }
});
/**
 * 创建用户
 * POST /api/users
 */
router.post('/', async (req, res) => {
    try {
        const { username, password, role, capabilities } = req.body;
        if (!username || !password) {
            res.status(400).json({ error: '用户名和密码不能为空' });
            return;
        }
        if (password.length < 6) {
            res.status(400).json({ error: '密码长度不能少于6位' });
            return;
        }
        if (!(await requireNasAuthdOr503(res)))
            return;
        const userId = (0, uuid_2.v4)();
        let cloudSync = null;
        // Best-effort: 向云端 center-auth 注册用户。
        // 允许云端未配置、邮箱未验证、用户名不是邮箱等情况继续创建本地用户。
        const centerBase = await (0, centerAuth_1.getCenterAuthUrl)();
        if (centerBase) {
            try {
                const centerOut = await centerAuthDeviceJson('POST', '/api/users/register', {
                    userId,
                    deviceLocalUserId: userId,
                    email: username,
                    username,
                });
                if (centerOut.status < 200 || centerOut.status >= 300) {
                    if (isEmailNotVerified(centerOut)) {
                        try {
                            await requestCloudEmailVerification(username);
                            cloudSync = await markCloudEmailVerificationPending(userId, username, centerOut.data?.message || 'email verification required');
                        }
                        catch (err) {
                            console.warn('[users] 发送邮箱验证邮件失败:', err?.message || err);
                        }
                    }
                    console.warn('[users] center-auth 用户同步失败，继续创建本地用户:', {
                        status: centerOut.status,
                        error: centerOut.data?.error || centerOut.rawText || 'center-auth error',
                    });
                }
                else {
                    const center = centerOut.data ?? {};
                    const accountUserId = String(center.accountUserId || center.userId || '').trim();
                    if (accountUserId) {
                        cloudSync = {
                            accountUserId,
                            email: String(username).trim().toLowerCase(),
                            syncedAt: new Date().toISOString(),
                            status: 'synced',
                        };
                    }
                }
            }
            catch (err) {
                console.warn('[users] center-auth 用户同步异常，继续创建本地用户:', err?.message || err);
            }
        }
        else {
            console.warn('[users] CENTER_AUTH_URL 未配置：跳过云端注册（仅创建本地用户）');
        }
        await (0, nasAuthdClient_2.nasAuthdUpsertUser)({
            user_id: userId,
            email: username,
            password,
            role: role || 'user',
            capabilities: Array.isArray(capabilities) ? capabilities : undefined,
        });
        if (cloudSync) {
            try {
                const syncFile = await loadPortalUserCloudSync();
                syncFile.users[userId] = cloudSync;
                await savePortalUserCloudSync(syncFile);
            }
            catch (err) {
                console.warn('[users] 保存用户云端同步状态失败:', err?.message || err);
                cloudSync = null;
            }
        }
        // Best-effort: create per-user dirs + default ACL rules in nas_all_in_one.
        void provisionUserDirsAndACL(userId);
        // 保持与旧接口兼容：本地 createUser 不再作为权威来源
        void authService_1.createUser;
        res.status(201).json({
            id: userId,
            username,
            role: role || 'user',
            capabilities: Array.isArray(capabilities) ? capabilities : [],
            createdAt: new Date(),
            updatedAt: new Date(),
            isActive: true,
            cloudSynced: Boolean(cloudSync?.accountUserId),
            cloudAccountId: cloudSync?.accountUserId || null,
            cloudSyncedAt: cloudSync?.syncedAt || null,
            cloudSyncStatus: cloudSync?.status || (cloudSync?.accountUserId ? 'synced' : null),
            cloudEmailVerificationSentAt: cloudSync?.emailVerificationSentAt || null,
        });
    }
    catch (error) {
        console.error('创建用户错误:', error);
        res.status(400).json({ error: error.message || '创建用户失败' });
    }
});
/**
 * 获取用户详情
 * GET /api/users/:id
 */
router.get('/:id', async (req, res) => {
    try {
        if (!(await requireNasAuthdOr503(res)))
            return;
        const u = await (0, nasAuthdClient_2.nasAuthdUserInfo)(req.params.id);
        const syncFile = await loadPortalUserCloudSync();
        res.json(mapNasAuthdUser(u, syncFile.users[u.user_id]));
    }
    catch (error) {
        console.error('获取用户详情错误:', error);
        res.status(500).json({ error: error.message || '获取用户详情失败' });
    }
});
/**
 * 更新用户
 * PATCH /api/users/:id
 */
router.patch('/:id', async (req, res) => {
    try {
        const { username, role, isActive, capabilities } = req.body;
        if (!(await requireNasAuthdOr503(res)))
            return;
        // 不能禁用自己
        if (req.params.id === req.user.userId && isActive === false) {
            res.status(400).json({ error: '不能禁用自己的账户' });
            return;
        }
        await (0, nasAuthdClient_2.nasAuthdPatchUser)({
            user_id: req.params.id,
            email: username,
            role,
            capabilities: Array.isArray(capabilities) ? capabilities : undefined,
            disabled: isActive !== undefined ? !Boolean(isActive) : undefined,
        });
        const u = await (0, nasAuthdClient_2.nasAuthdUserInfo)(req.params.id);
        const syncFile = await loadPortalUserCloudSync();
        res.json(mapNasAuthdUser(u, syncFile.users[u.user_id]));
    }
    catch (error) {
        console.error('更新用户错误:', error);
        res.status(500).json({ error: error.message || '更新用户失败' });
    }
});
/**
 * 同步本地用户到 center-auth 云端
 * POST /api/users/:id/sync-cloud
 */
router.post('/:id/sync-cloud', async (req, res) => {
    try {
        if (!(await requireNasAuthdOr503(res)))
            return;
        const userId = req.params.id;
        const current = await (0, nasAuthdClient_2.nasAuthdUserInfo)(userId);
        const email = String(req.body?.email || current.email || '').trim();
        const username = String(req.body?.username || current.email || userId).trim();
        if (!email) {
            res.status(400).json({ error: '同步云端前需要为该用户设置邮箱' });
            return;
        }
        const centerOut = await centerAuthDeviceJson('POST', '/api/users/register', {
            userId,
            deviceLocalUserId: userId,
            email,
            username,
        });
        if (centerOut.status < 200 || centerOut.status >= 300) {
            if (isEmailNotVerified(centerOut)) {
                try {
                    await requestCloudEmailVerification(email);
                    const pending = await markCloudEmailVerificationPending(userId, email, centerOut.data?.message || 'email verification required');
                    res.status(202).json({
                        ok: false,
                        status: 'pending_email_verification',
                        message: '验证邮件已发送。完成邮箱验证后再次点击同步即可继续。',
                        email,
                        emailVerificationSentAt: pending.emailVerificationSentAt,
                        user: mapNasAuthdUser(current, pending),
                    });
                }
                catch (verificationError) {
                    res.status(502).json({
                        error: verificationError?.message || '邮箱未验证，且验证邮件发送失败',
                    });
                }
                return;
            }
            res.status(centerOut.status || 500).json({
                error: centerOut.data?.error || centerOut.rawText || 'center-auth 用户同步失败',
            });
            return;
        }
        const center = centerOut.data ?? {};
        const accountUserId = String(center.accountUserId || center.userId || '').trim();
        if (!accountUserId) {
            res.status(502).json({ error: 'center-auth response missing account user id', center });
            return;
        }
        const syncFile = await loadPortalUserCloudSync();
        const syncedAt = new Date().toISOString();
        syncFile.users[userId] = {
            accountUserId,
            email: email.toLowerCase(),
            syncedAt,
            status: 'synced',
        };
        await savePortalUserCloudSync(syncFile);
        res.json({
            ok: true,
            message: '用户已同步到云端',
            accountUserId,
            cloudSyncedAt: syncedAt,
            user: mapNasAuthdUser(current, syncFile.users[userId]),
            center,
        });
    }
    catch (error) {
        console.error('同步用户到云端错误:', error);
        res.status(500).json({ error: error.message || '同步用户到云端失败' });
    }
});
/**
 * 重置用户密码
 * POST /api/users/:id/reset-password
 */
router.post('/:id/reset-password', async (req, res) => {
    try {
        const { newPassword } = req.body;
        if (!newPassword || newPassword.length < 6) {
            res.status(400).json({ error: '新密码长度不能少于6位' });
            return;
        }
        if (!(await requireNasAuthdOr503(res)))
            return;
        const current = await (0, nasAuthdClient_2.nasAuthdUserInfo)(req.params.id);
        await (0, nasAuthdClient_2.nasAuthdUpsertUser)({
            user_id: current.user_id,
            email: current.email,
            password: newPassword,
            role: current.role,
            capabilities: current.capabilities,
            disabled: current.disabled,
        });
        void authService_1.resetPassword;
        res.json({ message: '密码重置成功' });
    }
    catch (error) {
        console.error('重置密码错误:', error);
        res.status(400).json({ error: error.message || '重置密码失败' });
    }
});
/**
 * 删除用户
 * DELETE /api/users/:id
 */
router.delete('/:id', async (req, res) => {
    try {
        // 不能删除自己
        if (req.params.id === req.user.userId) {
            res.status(400).json({ error: '不能删除自己的账户' });
            return;
        }
        const deleteFilesRaw = String(req.query.deleteFiles ?? '').trim().toLowerCase();
        const deleteFiles = deleteFilesRaw === '1' ||
            deleteFilesRaw === 'true' ||
            deleteFilesRaw === 'yes' ||
            deleteFilesRaw === 'y';
        if (!(await requireNasAuthdOr503(res)))
            return;
        // 可选：同时删除该用户的数据（文件/目录树、ACL、聊天/待办/日记等）。
        // 注意：该操作可能耗时较长，且不可逆。
        if (deleteFiles) {
            // 清理业务表（尽量按 user_id 过滤）
            await (0, db_2.dbRun)(`DELETE FROM dir_acls WHERE user_id = ?`, [req.params.id]);
            await (0, db_2.dbRun)(`DELETE FROM chat_sessions WHERE user_id = ?`, [req.params.id]);
            await (0, db_2.dbRun)(`DELETE FROM todos WHERE user_id = ?`, [req.params.id]);
            await (0, db_2.dbRun)(`DELETE FROM diary_entries WHERE user_id = ?`, [req.params.id]);
            await (0, db_2.dbRun)(`DELETE FROM store_installed WHERE user_id = ?`, [req.params.id]);
            await photoStore_1.photoQueries.deleteAllForUser(req.params.id);
            // 兜底：清理本服务残留的文件元数据记录（不再负责物理文件删除）。
            await (0, db_2.dbRun)(`DELETE FROM files WHERE user_id = ?`, [req.params.id]);
        }
        await (0, nasAuthdClient_2.nasAuthdDeleteUser)(req.params.id);
        res.json({ message: '用户删除成功' });
    }
    catch (error) {
        console.error('删除用户错误:', error);
        res.status(500).json({ error: error.message || '删除用户失败' });
    }
});
exports.default = router;
//# sourceMappingURL=userRoutes.js.map