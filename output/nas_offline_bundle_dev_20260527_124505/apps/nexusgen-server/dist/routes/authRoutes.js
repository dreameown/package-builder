"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = __importDefault(require("express"));
const crypto_1 = require("crypto");
const authService_1 = require("../services/authService");
const authMiddleware_1 = require("../middleware/authMiddleware");
const permissionsService_1 = require("../services/permissionsService");
const nasAuthdClient_2 = require("../services/nasAuthdClient");
const storagedConfigService_1 = require("../services/storagedConfigService");
const router = express_1.default.Router();
const lanQrSessions = new Map();
function toBase64Url(value) {
    return value.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function cleanupLanQrSessions() {
    const now = Date.now();
    for (const [id, session] of lanQrSessions.entries()) {
        if (Date.parse(session.expiresAt) < now || now - session.createdAt > 10 * 60 * 1000) {
            lanQrSessions.delete(id);
        }
    }
}
async function finishLanQrSession(session) {
    const clientId = clientIdFromLanPublicKey(session.publicKey);
    const challenge = await (0, nasAuthdClient_2.nasAuthdJson)('POST', '/v2/lan/session/challenge', {
        client_id: clientId,
    });
    const message = Buffer.from(`nas-lan-session-v2:${challenge.nonce}:${clientId}`);
    const signature = toBase64Url((0, crypto_1.sign)(null, message, (0, crypto_1.createPrivateKey)(session.privateKeyPem)));
    const token = await (0, nasAuthdClient_2.nasAuthdJson)('POST', '/v2/lan/session', {
        client_id: clientId,
        nonce: challenge.nonce,
        signature,
    });
    return token;
}
function clientIdFromLanPublicKey(publicKey) {
    return `lan_${(0, crypto_1.createHash)('sha256').update(publicKey.trim()).digest('hex').slice(0, 32)}`;
}
/**
 * 用户登录
 * POST /api/auth/login
 */
router.post('/login', async (req, res) => {
    try {
        const { username, password } = req.body;
        if (!username || !password) {
            res.status(400).json({ error: '用户名和密码不能为空' });
            return;
        }
        const result = await (0, authService_1.login)(username, password);
        res.json(result);
    }
    catch (error) {
        console.error('登录错误:', error);
        res.status(401).json({ error: error.message || '登录失败' });
    }
});
router.post('/lan-qr/start', async (req, res) => {
    try {
        cleanupLanQrSessions();
        const deviceName = String(req.body?.deviceName || 'NexusGen Web').trim();
        const requestedScopes = Array.isArray(req.body?.requestedScopes)
            ? req.body.requestedScopes.map((v) => String(v || '').trim()).filter(Boolean)
            : ['media_read', 'file_read', 'file_write'];
        const keyPair = (0, crypto_1.generateKeyPairSync)('ed25519');
        const publicDer = keyPair.publicKey.export({ format: 'der', type: 'spki' });
        const publicKey = toBase64Url(publicDer.subarray(-32));
        const privateKeyPem = keyPair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
        const pairing = await (0, nasAuthdClient_2.nasAuthdJson)('POST', '/v2/lan/pairing/start', {
            client_public_key: publicKey,
            device_name: deviceName,
            requested_scopes: requestedScopes,
        });
        if (!pairing.pairing_id) {
            throw new Error('nas-authd pairing response missing pairing_id');
        }
        const session = {
            pairingId: pairing.pairing_id,
            publicKey,
            privateKeyPem,
            deviceName,
            expiresAt: pairing.expires_at,
            createdAt: Date.now(),
        };
        lanQrSessions.set(session.pairingId, session);
        res.json({
            status: pairing.status || 'pending',
            pairingId: session.pairingId,
            expiresAt: session.expiresAt,
            qrPayload: {
                type: 'nexusgen_lan_login_approve',
                version: 1,
                pairingId: session.pairingId,
                deviceName,
                requestedScopes,
                apiBaseUrl: `${req.protocol}://${req.get('host')}/api`,
            },
        });
    }
    catch (error) {
        console.error('LAN 扫码登录发起错误:', error);
        res.status(500).json({ error: error.message || '发起本地扫码登录失败' });
    }
});
router.get('/lan-qr/status/:pairingId', async (req, res) => {
    try {
        cleanupLanQrSessions();
        const pairingId = String(req.params.pairingId || '').trim();
        const session = lanQrSessions.get(pairingId);
        if (!session) {
            res.status(404).json({ error: '扫码登录已过期，请重新生成二维码' });
            return;
        }
        const status = await (0, nasAuthdClient_2.nasAuthdJson)('GET', `/v2/lan/pairing/status?pairing_id=${encodeURIComponent(pairingId)}`);
        if (status.status !== 'approved') {
            res.json({ status: status.status || 'pending' });
            return;
        }
        const token = await finishLanQrSession(session);
        lanQrSessions.delete(pairingId);
        const user = {
            id: token.client_id,
            username: session.deviceName || token.client_id,
            role: 'user',
            capabilities: token.scopes || status.scopes || [],
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            isActive: true,
        };
        res.json({
            status: 'approved',
            token: token.access_token,
            expiresIn: token.expires_in,
            user,
        });
    }
    catch (error) {
        console.error('LAN 扫码登录状态错误:', error);
        res.status(500).json({ error: error.message || '检查本地扫码登录失败' });
    }
});
router.post('/lan-qr/approve', async (req, res) => {
    try {
        const pairingId = String(req.body?.pairingId || '').trim();
        if (!pairingId) {
            res.status(400).json({ error: 'pairingId is required' });
            return;
        }
        const scopes = Array.isArray(req.body?.scopes)
            ? req.body.scopes.map((v) => String(v || '').trim()).filter(Boolean)
            : undefined;
        const approvedBy = String(req.body?.approvedBy || 'mobile-app').trim();
        const adminToken = String(req.body?.adminToken || '').trim();
        const out = await (0, nasAuthdClient_2.nasAuthdJson)('POST', '/v2/lan/pairing/approve', {
            pairing_id: pairingId,
            scopes,
            approved_by: approvedBy,
        }, 5000, adminToken ? { 'x-nas-admin-token': adminToken } : undefined);
        res.json({
            status: out.status || 'ok',
            clientId: out.client_id,
            scopes: out.scopes || scopes || [],
        });
    }
    catch (error) {
        console.error('LAN 扫码登录批准错误:', error);
        res.status(500).json({ error: error.message || '批准本地扫码登录失败' });
    }
});
/**
 * 获取当前用户信息
 * GET /api/auth/me
 */
router.get('/me', authMiddleware_1.authMiddleware, async (req, res) => {
    try {
        const authMode = String(req.user?.auth_mode || '').trim();
        if (authMode === 'lan_device_v2' || String(req.user.userId || '').startsWith('lan_')) {
            res.json({
                id: req.user.userId,
                username: req.user.username || req.user.userId,
                role: req.user.role === 'admin' ? 'admin' : 'user',
                capabilities: req.user.capabilities || req.user.scopes || [],
                createdAt: new Date(),
                updatedAt: new Date(),
                isActive: true,
            });
            return;
        }
        if (!(await (0, nasAuthdClient_2.isNasAuthdEnabled)())) {
            res.status(503).json({ error: 'nas-authd socket 未通过 service discovery 解析：无法获取用户信息（已切换为 nas-authd 模式）' });
            return;
        }
        const u = await (0, nasAuthdClient_2.nasAuthdUserInfo)(req.user.userId);
        res.json({
            id: u.user_id,
            username: u.email || req.user.username || u.user_id,
            role: (u.role === 'admin' ? 'admin' : 'user'),
            capabilities: u.capabilities || [],
            createdAt: new Date(),
            updatedAt: new Date(),
            isActive: !u.disabled,
        });
    }
    catch (error) {
        console.error('获取用户信息错误:', error);
        res.status(500).json({ error: error.message || '获取用户信息失败' });
    }
});
/**
 * 修改密码
 * POST /api/auth/change-password
 */
router.post('/change-password', authMiddleware_1.authMiddleware, async (req, res) => {
    try {
        const { oldPassword, newPassword } = req.body;
        if (!oldPassword || !newPassword) {
            res.status(400).json({ error: '原密码和新密码不能为空' });
            return;
        }
        if (newPassword.length < 6) {
            res.status(400).json({ error: '新密码长度不能少于6位' });
            return;
        }
        await (0, authService_1.changePassword)(req.user.userId, oldPassword, newPassword);
        res.json({ message: '密码修改成功' });
    }
    catch (error) {
        console.error('修改密码错误:', error);
        res.status(400).json({ error: error.message || '修改密码失败' });
    }
});
/**
 * 获取当前用户对某目录的权限
 * GET /api/auth/dir-permissions?path=<logicalPath>
 *
 * - path 为空表示根目录
 * - 返回 mask 与 canRead/canWrite/...（admin 用户恒为全权限）
 */
router.get('/dir-permissions', authMiddleware_1.authMiddleware, async (req, res) => {
    try {
        const logicalPath = String(req.query.path || '');
        const userId = String(req.user.userId || '').trim();
        const userIdLower = userId.toLowerCase();
        let isAdmin = req.user.role === 'admin' || userIdLower === 'root';
        // 网关签名链路可能拿不到 role（默认 user），这里再向 nas-authd 查询一次真实角色。
        if (!isAdmin && (await (0, nasAuthdClient_2.isNasAuthdEnabled)()) && userId) {
            try {
                const info = await (0, nasAuthdClient_2.nasAuthdUserInfo)(userId);
                if (String(info.role || '').trim() === 'admin') {
                    isAdmin = true;
                }
            }
            catch {
                // ignore and fallback to ACL lookup
            }
        }
        if (isAdmin) {
            res.json({
                path: logicalPath,
                mask: 1 | 2 | 4 | 8,
                canRead: true,
                canWrite: true,
                canDelete: true,
                canAdmin: true,
                matchedPrefix: '*admin*',
            });
            return;
        }
        const pools = (0, storagedConfigService_1.enabledStoragedPools)((0, storagedConfigService_1.loadStoragedPools)());
        const singlePool = (0, storagedConfigService_1.isSinglePoolMode)(pools);
        const target = String(logicalPath || '').trim().replace(/^\/+/, '');
        const candidates = [target];
        if (singlePool) {
            const poolId = pools[0]?.id;
            if (poolId) {
                if (target && target !== poolId && !target.startsWith(`${poolId}/`)) {
                    candidates.push(`${poolId}/${target}`);
                }
                candidates.push(poolId);
            }
        }
        let best = await (0, permissionsService_1.getEffectiveDirMask)(req.user.userId, candidates[0] || '');
        for (let i = 1; i < candidates.length; i++) {
            const next = await (0, permissionsService_1.getEffectiveDirMask)(req.user.userId, candidates[i]);
            if ((next.mask | best.mask) === next.mask) {
                best = next;
            }
        }
        res.json(best);
    }
    catch (error) {
        console.error('获取目录权限错误:', error);
        res.status(500).json({ error: error.message || '获取目录权限失败' });
    }
});
exports.default = router;
//# sourceMappingURL=authRoutes.js.map