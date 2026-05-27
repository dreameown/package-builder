/**
 * PM2 config for NexusGen server (nas-backend).
 *
 * 仅保留进程引导变量；其余由 nas-config 下发（见 src/config/runtimeConfig.ts 文件头）。
 *
 * Usage:
 * - pm2 start pm2.config.cjs --env production
 * - pm2 logs nas-backend
 */
module.exports = {
  apps: [
    {
      name: 'nas-backend',
      cwd: __dirname,
      script: 'index.js',
      instances: 1,
      exec_mode: 'fork',
      max_restarts: 10,
      time: true,
      env: {
        NODE_ENV: 'development',
        PORT: '3000',
        TMPDIR: '/var/tmp',
        TMP: '/var/tmp',
        TEMP: '/var/tmp',
        NAS_SERVICE_REGISTRY_SOCKET: '/var/run/nas/service-registry.sock',
        GRAPH_MEMORY_SUMMARIZE_EVERY_TURNS: '10',
      },
      env_production: {
        NODE_ENV: 'production',
        PORT: '3000',
        TMPDIR: '/var/tmp',
        TMP: '/var/tmp',
        TEMP: '/var/tmp',
        NAS_SERVICE_REGISTRY_SOCKET: '/var/run/nas/service-registry.sock',
        GRAPH_MEMORY_SUMMARIZE_EVERY_TURNS: '10',
      },
    },
  ],
};
