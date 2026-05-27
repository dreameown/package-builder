"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = __importDefault(require("express"));
const cors_1 = __importDefault(require("cors"));
const path_2 = __importDefault(require("path"));
const os_1 = __importDefault(require("os"));
const fs_2 = __importDefault(require("fs"));
const child_process_1 = require("child_process");
const fileRoutes_1 = __importDefault(require("./routes/fileRoutes"));
const todoRoutes_1 = __importDefault(require("./routes/todoRoutes"));
const diaryRoutes_1 = __importDefault(require("./routes/diaryRoutes"));
const parseRoutes_1 = __importDefault(require("./routes/parseRoutes"));
const authRoutes_1 = __importDefault(require("./routes/authRoutes"));
const userRoutes_1 = __importDefault(require("./routes/userRoutes"));
const chatRoutes_1 = __importDefault(require("./routes/chatRoutes"));
const aiChatRoutes_1 = __importDefault(require("./routes/aiChatRoutes"));
const aiRunRoutes_1 = __importDefault(require("./routes/aiRunRoutes"));
const aiOrchestratorRoutes_1 = __importDefault(require("./routes/aiOrchestratorRoutes"));
const dirAclRoutes_1 = __importDefault(require("./routes/dirAclRoutes"));
const groupRoutes_1 = __importDefault(require("./routes/groupRoutes"));
const pathAclRoutes_1 = __importDefault(require("./routes/pathAclRoutes"));
const shareRoutes_1 = __importDefault(require("./routes/shareRoutes"));
const fsRoutes_1 = __importDefault(require("./routes/fsRoutes"));
const photoRoutes_1 = __importDefault(require("./routes/photoRoutes"));
const storageRoutes_1 = __importDefault(require("./routes/storageRoutes"));
const storeRoutes_1 = __importDefault(require("./routes/storeRoutes"));
const portalRoutes_1 = __importDefault(require("./routes/portalRoutes"));
const filePolicyRoutes_1 = __importDefault(require("./routes/filePolicyRoutes"));
const authService_1 = require("./services/authService");
const nasAuthdJwt_1 = require("./services/nasAuthdJwt");
const serviceRegistryClient_1 = require("./services/serviceRegistryClient");
const db_2 = require("./database/db");
const nasConfigClient_1 = require("./services/nasConfigClient");
const runtimeConfig_1 = require("./config/runtimeConfig");
// 加载环境变量 - 从项目根目录加载.env文件
// 支持多种路径：当前工作目录、nas-backend目录
// const envPaths = [
//   path.resolve(process.cwd(), '.env'),                    // 当前工作目录
//   path.resolve(process.cwd(), 'nas-backend', '.env'),     // nas-backend子目录
//   path.resolve(__dirname, '..', '.env'),                  // src的上级目录
//   path.resolve(__dirname, '../..', '.env'),                // 项目根目录
// ];
//
// let envLoaded = false;
// for (const envPath of envPaths) {
//   try {
//     const result = dotenv.config({ path: envPath });
//     if (!result.error) {
//       envLoaded = true;
//       console.log(`✅ 已加载环境变量文件: ${envPath}`);
//       break;
//     }
//   } catch (error) {
//     // 继续尝试下一个路径
//     continue;
//   }
// }
//
// if (!envLoaded) {
//   console.warn('⚠️  未找到.env文件，使用默认配置');
//   console.warn('   请确保在项目根目录或nas-backend目录下创建.env文件');
// }
const app = (0, express_1.default)();
// 中间件：放行跨域。credentials=true 时 cors 会反射请求的 Origin（含 https://nas-fe.nexusgen.net），不可用 *
app.use((0, cors_1.default)({
    origin: function (_origin, callback) {
        callback(null, true);
    },
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: [
        'Content-Type',
        'Authorization',
        'X-Requested-With',
        'Accept',
        'Origin',
        'x-nas-service',
        'x-nas-device-id',
        'x-nas-service-port',
        'x-nas-upload-token',
        'x-nas-storage-bucket',
    ],
    exposedHeaders: ['Content-Length', 'Content-Type'],
    credentials: true,
    maxAge: 86400 // 24小时
}));
// 增加请求体大小限制（用于 JSON 和 URL 编码数据）
// 注意：文件上传由 multer 单独处理，不受此限制
app.use(express_1.default.json({ limit: '50mb' }));
app.use(express_1.default.urlencoded({ extended: true, limit: '50mb' }));
// 处理multipart/form-data的编码（用于文件上传）
// 注意：multer会处理文件上传，这里只是确保其他表单字段使用UTF-8
// 设置响应头，确保UTF-8编码（仅对JSON响应）
app.use((_req, res, next) => {
    // 只在没有设置Content-Type时设置默认值
    if (!res.getHeader('Content-Type')) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
    }
    next();
});
// ===== 磁盘IO缓存（后台定时采样，避免阻塞API） =====
let diskIOCache = null;
let lastDiskStats = null;
function parseDiskStatsLinux() {
    try {
        const content = fs_2.default.readFileSync('/proc/diskstats', 'utf8');
        let totalRead = 0, totalWrite = 0;
        for (const line of content.split('\n')) {
            const parts = line.trim().split(/\s+/);
            if (parts.length < 14)
                continue;
            const devName = parts[2];
            if (/^(sd[a-z]|vd[a-z]|nvme\d+n\d+)$/.test(devName)) {
                totalRead += parseInt(parts[5], 10) || 0;
                totalWrite += parseInt(parts[9], 10) || 0;
            }
        }
        return { readSectors: totalRead, writeSectors: totalWrite };
    }
    catch {
        return null;
    }
}
function sampleDiskIOMac() {
    (0, child_process_1.exec)('iostat -d -c 2 -w 1', { encoding: 'utf8', timeout: 5000 }, (err, stdout) => {
        if (err) {
            diskIOCache = null;
            return;
        }
        try {
            const lines = stdout.trim().split('\n').filter(l => l.trim() && !/^\s*(KB|MB)/.test(l) && !/disk/.test(l));
            const lastLine = lines[lines.length - 1];
            if (lastLine) {
                const parts = lastLine.trim().split(/\s+/);
                // iostat -d 输出: KB/t tps MB/s（每个磁盘3列）
                let totalMBs = 0;
                for (let i = 2; i < parts.length; i += 3) {
                    totalMBs += parseFloat(parts[i]) || 0;
                }
                diskIOCache = {
                    readMBs: Number(totalMBs.toFixed(2)),
                    writeMBs: null,
                };
            }
        }
        catch {
            diskIOCache = null;
        }
    });
}
function sampleDiskIO() {
    const platform = os_1.default.platform();
    if (platform === 'linux') {
        const current = parseDiskStatsLinux();
        if (!current) {
            diskIOCache = null;
            return;
        }
        const now = Date.now();
        if (lastDiskStats) {
            const dt = (now - lastDiskStats.time) / 1000;
            if (dt > 0) {
                const readMB = ((current.readSectors - lastDiskStats.readSectors) * 512) / (1024 * 1024);
                const writeMB = ((current.writeSectors - lastDiskStats.writeSectors) * 512) / (1024 * 1024);
                diskIOCache = {
                    readMBs: Number((readMB / dt).toFixed(2)),
                    writeMBs: Number((writeMB / dt).toFixed(2)),
                };
            }
        }
        lastDiskStats = { ...current, time: now };
    }
    else if (platform === 'darwin') {
        sampleDiskIOMac();
    }
}
// 每2秒采样一次磁盘IO
setInterval(sampleDiskIO, 2000);
// 启动时立即采样一次（第二次采样才会有差值）
sampleDiskIO();
// ===== 辅助函数：获取CPU温度 =====
function getCpuTemp() {
    try {
        if (os_1.default.platform() === 'linux') {
            const temp = fs_2.default.readFileSync('/sys/class/thermal/thermal_zone0/temp', 'utf8').trim();
            return Math.round(parseInt(temp, 10) / 1000);
        }
        if (os_1.default.platform() === 'darwin') {
            // macOS 无标准接口，返回 null
            return null;
        }
        return null;
    }
    catch {
        return null;
    }
}
// ===== 辅助函数：获取GPU信息 =====
function getGpuInfo() {
    try {
        const output = (0, child_process_1.execSync)('nvidia-smi --query-gpu=utilization.gpu,temperature.gpu --format=csv,noheader,nounits', { encoding: 'utf8', timeout: 3000 }).trim();
        const parts = output.split(',').map(s => s.trim());
        if (parts.length >= 2) {
            return {
                percent: parseInt(parts[0], 10) || 0,
                temp: parseInt(parts[1], 10) || 0,
            };
        }
        return null;
    }
    catch {
        return null;
    }
}
// 系统状态（磁盘/内存/CPU/GPU/温度/IO）
app.get('/api/system/stats', (_req, res) => {
    try {
        // 旧版使用 UPLOAD_DIR（本地 uploads）作为磁盘占用参考已下线；
        // 现在以 storaged 的配置/挂载目录作为主要存储参考（没有时回退到 /data）。
        const storagedCfgPath = (0, runtimeConfig_1.configStringSafe)('NAS_STORAGED_CONFIG_PATH', '/etc/nas/nas_storaged.json');
        const diskRefDir = (() => {
            try {
                // df 需要一个实际存在的路径；优先取 storaged 配置文件所在目录
                const dir = path_2.default.dirname(storagedCfgPath);
                return dir || '/data';
            }
            catch {
                return '/data';
            }
        })();
        let disk = { usedGB: 0, totalGB: 0, percent: 0 };
        try {
            const platform = os_1.default.platform();
            if (platform === 'win32') {
                try {
                    const driveLetter = path_2.default.resolve(diskRefDir).substring(0, 2);
                    const output = (0, child_process_1.execSync)(`powershell "Get-PSDrive ${driveLetter.charAt(0)} | Select-Object Used,Free | ConvertTo-Json"`, { encoding: 'utf8', timeout: 5000 });
                    const driveInfo = JSON.parse(output);
                    const usedBytes = driveInfo.Used || 0;
                    const freeBytes = driveInfo.Free || 0;
                    const totalBytes = usedBytes + freeBytes;
                    disk = {
                        usedGB: Number((usedBytes / 1024 / 1024 / 1024).toFixed(2)),
                        totalGB: Number((totalBytes / 1024 / 1024 / 1024).toFixed(2)),
                        percent: totalBytes ? Math.round((usedBytes / totalBytes) * 100) : 0,
                    };
                }
                catch {
                    disk = { usedGB: 0, totalGB: 0, percent: 0 };
                }
            }
            else {
                const df = (0, child_process_1.execSync)(`df -k ${diskRefDir}`, { encoding: 'utf8', timeout: 5000 }).toString().split('\n')[1];
                if (df) {
                    const parts = df.split(/\s+/).filter(Boolean);
                    const totalKb = parseInt(parts[1], 10);
                    const usedKb = parseInt(parts[2], 10);
                    const percent = totalKb ? Math.round((usedKb / totalKb) * 100) : 0;
                    disk = {
                        usedGB: Number((usedKb / 1024 / 1024).toFixed(2)),
                        totalGB: Number((totalKb / 1024 / 1024).toFixed(2)),
                        percent,
                    };
                }
            }
        }
        catch (err) {
            console.warn('获取磁盘信息失败:', err.message);
        }
        // 内存详情
        const totalMem = os_1.default.totalmem();
        const freeMem = os_1.default.freemem();
        const usedMem = totalMem - freeMem;
        const memPercent = totalMem ? Math.round((usedMem / totalMem) * 100) : 0;
        // CPU 负载
        let cpuLoad = 10;
        if (os_1.default.platform() !== 'win32' && os_1.default.loadavg) {
            const load = os_1.default.loadavg()[0] || 0;
            cpuLoad = Math.min(100, Math.max(1, Math.round((load / (os_1.default.cpus()?.length || 1)) * 100)));
        }
        else {
            cpuLoad = Math.floor(Math.random() * 20) + 5;
        }
        // CPU 温度
        const cpuTemp = getCpuTemp();
        // GPU 信息
        const gpu = getGpuInfo();
        res.json({
            cpu: cpuLoad,
            cpuTemp,
            gpu,
            memory: {
                percent: memPercent,
                usedGB: Number((usedMem / 1024 / 1024 / 1024).toFixed(1)),
                totalGB: Number((totalMem / 1024 / 1024 / 1024).toFixed(1)),
            },
            disk,
            diskIO: diskIOCache,
        });
    }
    catch (error) {
        console.error('系统状态获取失败', error);
        res.status(500).json({ error: '无法获取系统状态' });
    }
});
// 健康检查
app.get('/health', (_req, res) => {
    res.json({ status: 'ok', message: 'NAS后端服务运行正常' });
});
// 经 edge（service=web）访问 http://<host>.local/ 时会落到本进程；此前未注册 GET / 会误以为是路由故障。
app.get('/', (_req, res) => {
    res.status(200).json({
        ok: true,
        service: 'nexusgen-server',
        health: '/health',
        apiPrefix: '/api',
        hint: '根路径仅作探活说明；Web 客户端请使用官方 App / 已部署的前端入口，而非本 API 的 /。',
    });
});
// API路由
app.use('/api/portal', portalRoutes_1.default);
app.use('/api/auth', authRoutes_1.default);
app.use('/api/users', userRoutes_1.default);
app.use('/api/admin/dir-acls', dirAclRoutes_1.default);
app.use('/api/groups', groupRoutes_1.default);
app.use('/api/admin/path-acls', pathAclRoutes_1.default);
app.use('/api/share', shareRoutes_1.default);
app.use('/api/files', fileRoutes_1.default);
app.use('/api/fs', fsRoutes_1.default);
app.use('/api/photos', photoRoutes_1.default);
app.use('/api/storage', storageRoutes_1.default);
app.use('/api/todos', todoRoutes_1.default);
app.use('/api/diary', diaryRoutes_1.default);
app.use('/api/chat', chatRoutes_1.default);
app.use('/api/ai/chat', aiChatRoutes_1.default);
app.use('/api/ai/runs', aiRunRoutes_1.default);
app.use('/api/ai/chat', aiOrchestratorRoutes_1.default);
app.use('/api', parseRoutes_1.default);
app.use('/api/store', storeRoutes_1.default);
app.use('/api/file-policy', filePolicyRoutes_1.default);
function registerGeneratedDownloadRoute(routePath, envName, contentType) {
    const generatedDir = process.env[envName] || path_2.default.resolve(__dirname, '../data/generated');
    app.get(routePath, (req, res) => {
        const filename = path_2.default.basename(decodeURIComponent(req.params.filename || ''));
        const filePath = path_2.default.join(generatedDir, filename);
        if (!filename || !fs_2.default.existsSync(filePath)) {
            res.status(404).json({ error: '文件不存在' });
            return;
        }
        res.setHeader('Content-Type', contentType);
        res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
        res.sendFile(filePath);
    });
}
registerGeneratedDownloadRoute('/api/pptx/download/:filename', 'PPTX_OUTPUT_DIR', 'application/vnd.openxmlformats-officedocument.presentationml.presentation');
registerGeneratedDownloadRoute('/api/docx/download/:filename', 'DOCX_OUTPUT_DIR', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
registerGeneratedDownloadRoute('/api/xlsx/download/:filename', 'EXCEL_OUTPUT_DIR', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
// WebDAV（旧 uploads 物理落盘）已下线：文件访问统一走 /api/fs（storaged/FUSE）。
function applyCorsHeaders(req, res) {
    const origin = req.headers.origin;
    if (origin) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
    }
    else {
        res.setHeader('Access-Control-Allow-Origin', '*');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', [
        'Content-Type',
        'Authorization',
        'X-Requested-With',
        'Accept',
        'Origin',
        'x-nas-service',
        'x-nas-device-id',
        'x-nas-service-port',
        'x-nas-upload-token',
        'x-nas-storage-bucket',
    ].join(', '));
}
// 错误处理中间件
app.use((err, req, res, _next) => {
    console.error('服务器错误:', err);
    // 处理请求体过大错误
    if (err.type === 'entity.too.large') {
        res.status(413).json({
            error: '请求体过大',
            message: '上传的文件或数据超过了服务器允许的最大大小',
        });
        return;
    }
    // 处理 multer 文件大小错误
    if (err.code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({
            error: '文件过大',
            message: `文件大小超过了限制（最大 ${(() => {
                const m = parseInt((0, runtimeConfig_1.configStringSafe)('MAX_FILE_SIZE', '10737418240'), 10);
                return Number.isFinite(m) ? m / 1024 / 1024 + 'MB' : '10GB';
            })()}）`,
        });
        return;
    }
    // 设置 CORS 头（即使出错也要设置；带 Cookie 时不能使用 *）
    applyCorsHeaders(req, res);
    res.status(err.status || 500).json({
        error: '服务器内部错误',
        message: ((0, runtimeConfig_1.getRuntimeConfigOptional)()?.derived.nodeEnv === 'development' || process.env.NODE_ENV === 'development')
            ? err.message
            : undefined,
    });
});
// 404处理
app.use((_req, res) => {
    res.status(404).json({ error: '接口不存在' });
});
async function bootstrap() {
    const reg = (0, serviceRegistryClient_1.getRegistrySocketPath)();
    if (!reg) {
        throw new Error('必须设置 NAS_SERVICE_REGISTRY_SOCKET（bootstrap：定位 nas-config 前的唯一 socket）');
    }
    await (0, runtimeConfig_1.loadRuntimeConfig)({ registrySocket: reg });
    const rt = (0, runtimeConfig_1.getRuntimeConfig)();
    await (0, nasAuthdJwt_1.initNasAuthdJwtVerification)();
    (0, nasAuthdJwt_1.scheduleNasAuthdJwksRefresh)();
    const listenPort = rt.derived.listenPort;
    app.listen(listenPort, async () => {
        console.log(`🚀 NAS后端服务已启动`);
        console.log(`📡 服务地址: http://localhost:${listenPort}`);
        console.log(`📁 存储: /api/fs（storaged/FUSE）；配置: ${rt.derived.storagedConfigPath}`);
        console.log(`🔍 AI检索: ${(0, runtimeConfig_1.configString)('CHAT_API_BASE_URL') || 'http://127.0.0.1:82/v1'}（本地大模型）`);
        const gwSearchSock = rt.derived.nasMmGatewaySocket;
        const gwSearch = rt.derived.nasMmGatewayHttpBase;
        console.log(`🔎 文件聚合搜索: ${gwSearchSock
            ? `uds=${gwSearchSock}`
            : gwSearch
                ? `http=${gwSearch}`
                : '未配置 nas_mm_gateway（/api/fs/search 将返回 501）'}`);
        const fgMod = rt.modules.nas_file_gateway;
        const fgUsersBase = fgMod && typeof fgMod === 'object' && typeof fgMod.users_base_path === 'string'
            ? String(fgMod.users_base_path || '').trim()
            : '';
        console.log(`📎 file-gateway: uds=${rt.derived.nasFileGatewaySocket || '(未配置)'} users_base_path=${fgUsersBase || '(模块未下发，检查 nas-config / storaged)'}`);
        // 初始化数据库和管理员账户
        try {
            await (0, nasConfigClient_1.warmupNasConfig)(['NAS_SECRETS_DIR', 'NAS_IDENTITY_ROOT']);
            await (0, db_2.initDatabase)();
            await (0, authService_1.initAdminUser)();
        }
        catch (err) {
            console.error('初始化失败:', err);
        }
        // 文件监听（WatcherService）已关闭：不再自动扫描/同步 uploads 目录变化
    });
}
bootstrap().catch(err => {
    console.error('启动失败:', err);
    process.exit(1);
});
exports.default = app;
//# sourceMappingURL=index.js.map