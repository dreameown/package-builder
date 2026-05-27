const path = require('path');
const fs = require('fs');

const script = fs.existsSync(path.join(__dirname, 'index.js'))
  ? 'index.js'
  : 'dist/index.js';

module.exports = {
  apps: [
    {
      name: 'nexusgen-edge-proxy',
      cwd: __dirname,
      script,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '300M',
      env: {
        NODE_ENV: 'production',
        PORT: '80',
        USER_ID_HEADER: 'x-nas-user-id',
        SERVICE_HEADER: 'x-nas-service',
        DEVICE_ID_HEADER: 'x-nas-device-id',
        SERVICE_PORT_HEADER: 'x-nas-service-port',
        HOST_SPLIT_ENABLED: 'true',
        BASE_DOMAIN: '',
        /** 与 nexusgen server 一致：唯一 bootstrap，其余服务由 registry + nas-config 解析 */
        NAS_SERVICE_REGISTRY_SOCKET: '/var/run/nas/service-registry.sock',
        ROUTE_CACHE_MS: '1500',
        UPSTREAM_TIMEOUT_MS: '60000',
        /** 用户数据区路由片段目录（*.json），升级不丢；可与 NAS_STATE_DIR 对齐 */
        NAS_EDGE_PROXY_CONFIG_D: '/var/lib/nas/edge-proxy.d',
        /** 0=仅启动/SIGHUP/按需刷新；>0 定时合并重载 */
        NAS_EDGE_PROXY_CONFIG_D_SCAN_MS: '10000',
      },
    },
  ],
};
