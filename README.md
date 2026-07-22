# build_package 使用说明

## 目标
- 在开发机统一打包第三方依赖 + 业务产物
- 在目标机一键安装、部署、开机自启

## 重要架构约束

修改 MM/索引 Docker、NATS/Qdrant、配置生成、安装启动顺序之前，必须先阅读：

```text
../server-data-service/nas-mm-modules/INDEX_DOCKER_GUARDRAILS.md
```

这里记录了索引运行时必须 Docker 化、UDS 通信、配置中心单一来源、禁止环境变量兜底、`doc-ocr`/`doc-postprocess` 成对启用、Qdrant/NATS 挂载路径稳定等硬性要求。

## 文件
- `urls.example.env`：第三方软件下载地址模板（可手填）
- `prepare_bundle.sh`：开发机执行，生成离线包
- `install.sh`：目标机执行，完成安装和启动
- `intel-ovms/`：Panther Lake 的 OVMS GPU/NPU 部署资产

## 1) 开发机准备
```bash
cd build_package
cp urls.example.env urls.env
```

NexusGen Server 的构建和目标机生产依赖安装统一使用
`package.json` 声明的 `pnpm@10.30.3`。离线包会原样携带
`pnpm-lock.yaml`、`pnpm-workspace.yaml` 和 `patches/openclaw@2026.6.10.patch`，
目标机只允许执行 `pnpm install --prod --frozen-lockfile`，不会从
`package-lock.json` 重新生成 pnpm 锁文件。这样 OpenClaw 补丁和
`allowBuilds` 生命周期策略与构建源码保持一致。

按需填 `urls.env`（不填时使用 `urls.pinned.env` 里的固定版本；`USE_GITHUB_LATEST=1` 才会尝试 GitHub latest）：
- `SEAWEEDFS_URL`
- `QDRANT_ARCHIVE_URL`
- `NATS_URL`
- `FRPC_URL`
- `TRANSMISSION_SOURCE_URL`
- `MM_YOLO_WEIGHTS_URL`
- `MM_FACE_CASCADE_URL`
- `INSIGHTFACE_BUFFALO_L_URL`
- `IROH_BIN_PATH`

也可以提前把文件放入 `build_package/downloads/`，打包时会优先复用本地缓存，不再联网下载：
- `seaweedfs.tar.gz`
- `qdrant.tar.gz`
- `nats.tar.gz`
- `frpc.tar.gz`
- `transmission-4.1.2.tar.xz`
- `mm-yolo11n.pt`
- `mm-face-cascade.xml`
- `insightface-buffalo_l.zip`

`INSIGHTFACE_BUFFALO_L_URL` 默认指向 GitHub release；如果目标环境访问 GitHub 慢，可以在 `urls.env` 改成内网地址或大陆镜像地址。目标机安装时会把 `insightface-buffalo_l.zip` 展开到统一模型目录：

```text
/opt/nas/system/nas-ai/models/private/face-main/insightface/models/buffalo_l/
```

模型根目录以 `nas-config` / `/etc/nas/nas.env` 中的 `NAS_AI_MODEL_DIR` 为准，打包侧默认只在 `scripts/nas-path-defaults.sh` 中维护：

```bash
NAS_DEFAULT_AI_MODEL_DIR=/opt/nas/system/nas-ai/models
```

`NAS_WEED_MOUNT_HOST` 和 `NAS_AI_MODELS_REL` 仅保留兼容旧脚本的派生参数，新增代码不要再手动拼历史默认模型路径。

动物/宠物识别默认使用轻量 fallback；如需启用 DINOv2/SigLIP/CLIP 等 Hugging Face 视觉 embedding，请把模型预置到统一模型目录，例如：

```text
/opt/nas/system/nas-ai/models/private/animal-main/dinov2-small/
```

然后在 `nas_mm_animal_pipe` 模块配置中设置：

```json
{
  "embedding_backend": "dinov2",
  "embedding_model": "/models/animal/dinov2-small",
  "embedding_device": "cpu",
  "embedding_local_files_only": true
}
```

## 2) 生成离线包
```bash
cd build_package
bash prepare_bundle.sh
```

如果需要先拉取当前打包依赖源码仓库的最新提交，再执行同一套打包流程：

```bash
cd build_package
bash prepare_latest_bundle.sh --profile full
```

默认 `--source-profile cn`，会把 apt/docker/npm/pip/go 以及 Docker build args 切到国内源。需要海外官方源版本时：

```bash
bash prepare_bundle.sh --source-profile global
```

### Intel Panther Lake（OVMS + NPU driver）

默认包仍使用 llama.cpp Vulkan。Panther Lake 主机请明确选择 Intel
runtime；这会打包 OVMS `python_off`、配置 Intel `noble unified` GPU
userland 的严格 APT pin，并把 NPU driver 包一起带入离线包：

```bash
# urls.env must set INTEL_NPU_DRIVER_ARCHIVE_URL, or pre-stage the archive.
bash prepare_bundle.sh --profile full --ai-runtime intel-ovms --source-profile global
```

先把下列文件放到 `downloads/` 可完全避免打包机联网：

```text
ovms_ubuntu24_2026.2.1_python_off.tar.gz
linux-npu-driver-v1.33.0-ubuntu2404.tar.gz
```

`INTEL_NPU_DRIVER_ARCHIVE_URL` 必须是 Intel Linux NPU Driver **v1.33.0**
的 Ubuntu 24.04 tarball 完整地址（release 资产名称带 CI build id，因此
不在仓库中伪造一个不稳定的默认 URL）。目标设备安装时会安装其中的
`intel-fw-npu`、`intel-driver-compiler-npu` 和 `intel-level-zero-npu`。

把官方 GPU continuous-batching IR
`OpenVINO/Qwen3.6-35B-A3B-int4-ov` 放到 ISO/模型 payload 的：

```text
private/llm-main/ovms-qwen36/
```

该路径相对 `NAS_AI_MODEL_DIR`。安装后，`nas-ai-ovms.service` 在 8001
提供 OVMS `/v3`，而 `nas-ai-ovms-proxy.service` 保持原有 8000 `/v1`
OpenAI 接口，故 gateway/worker 不需要改协议。

升级安装会保留旧版 `ovms.env` 中仍然存在且有效的本地模型路径，因此已
验证设备不会因为新的默认目录约定而丢失其 OVMS 模型定位。

NPU driver 会被启用并校验 `/dev/accel/accel0`；35B Qwen 继续由 iGPU
服务。若要为 NPU 增加小型常驻模型，应使用 OpenVINO GenAI shim 和
**stateful、symmetric INT4** 的独立 IR，不能复用 Qwen GPU 的
continuous-batching IR。OVMS 2026.2.1 的 NPU LLM HTTP 路径没有被用于
该部署。

`global` 包会生成 `nas_offline_bundle_global_*`，并在包内写入 `configs/source-profile.env`，目标机直接运行 `scripts/install.sh` 也会沿用官方源；安装时仍可用 `sudo bash install.sh --source-profile cn|global` 覆盖。

开发/排障时如需记录 NexusGen 发给 LLM 的完整请求与响应，可在打包时打开：

```bash
bash prepare_bundle.sh --profile dev --llm-interaction-log 1
```

安装后会写入 `NAS_LLM_INTERACTION_LOG_MODE=1`，运行时日志位置为：

```text
/var/log/nas/llm-history.jsonl
```

默认值为 `0`，生产包不会记录 prompt/response。

产物在 `build_package/output/`，包含：
- `downloads/`：第三方安装包
- `bin/`：`iroh` 和 `nas_all_in_one` 编译二进制
- `apps/`：`nexusgen-server`、`edge-proxy`、`ai-system` 构建产物
- `scripts/install.sh`：安装脚本

## 3) 目标机安装
```bash
tar -xzf nas_offline_bundle_*.tar.gz
cd nas_offline_bundle_*/scripts
sudo bash install.sh
```

安装脚本会做：
- 按 `source-profile` 统一设置 `apt`、`docker`、`npm`、`pip`、`go` 和 Docker 镜像构建源
- 安装 `zfs`、`mdns(avahi)`、`node`、`pm2`
- 安装/部署 `iroh`、`nas-root`、`nas-user`、`nats`、`qdrant`、`seaweedfs`、`frpc`
- 部署 `nexusgen-server` 和 `edge-proxy` 并交给 pm2
- 部署 `ai-system`（llama.cpp Vulkan runtime compose + gateway/worker systemd 单元）并开机自启
- 部署 MM UDS 模块集（`nas-mm-gateway` + `context-gate` + `core-meta` + `animal-pipeline` + `animal-model-service` + `face-pipeline` + `face-model-service` + `thumbnail` + `mm-index` + `text-index` + `doc-ocr`）并写入宿主机服务
- 写入 systemd 开机自启，并启用维护 timer：
  - `nas-storage-maintenance.timer`：每周低峰期执行 SeaweedFS `volume.vacuum`，并按 `NAS_ZFS_SCRUB_INTERVAL_DAYS` 对关联 ZFS pool 发起 scrub。
  - `nas-index-maintenance.timer`：每天低峰期触发统一维护入口，执行系统 SQLite 维护（主库、metadata、download-manager）、文本/mm/memory/人脸/动物/缩略图维护、全局索引对账，以及 `nas-mm-gateway` 的 SQLite 维护（`index_state`、`file_catalog`、`dead_letters`）。
  - `nas-system-snapshot.timer`：系统诊断快照采样。
  - `nas-workspace-cleanup.timer`：每天清理 `NAS_DOCKER_WORKSPACE_ROOT` 下超过 `NAS_WORKSPACE_CLEANUP_TTL_SECONDS` 的 Agent workspace、附件、生成文件和应用市场 runtime workspace；`NAS_WORKSPACE_CLEANUP_MODE=0` 可关闭，`1` 为过期清理。

### SeaweedFS + ZFS 生产默认

`scripts/init-tank-zfs-layout.sh` 会在 ZFS pool 已存在时创建/修正以下 dataset：

```text
tank/seaweedfs         -> /tank/seaweedfs
tank/seaweedfs/vol     -> /tank/seaweedfs/vol      # SeaweedFS volume 数据，recordsize=1M
tank/seaweedfs/filer   -> /tank/seaweedfs/filer    # filer 元数据，recordsize=16K
tank/seaweedfs/master  -> /tank/seaweedfs/master   # master 状态，recordsize=128K
```

默认会设置 `compression=lz4`、`atime=off`、`xattr=sa`，并尽量开启 `zpool autotrim=on`。如果目标机 ZFS 版本不支持某个属性，脚本会告警但继续安装。

旧版本如果曾把 filer 元数据写到 `/tank/filer`，升级新包后可用下面命令统一到 `nas-storaged` 的默认池 `data_dir/filer`。命令会先停止 SeaweedFS，再复制旧元数据、让 `nas-storaged` 重生成 `/etc/seaweedfs/filer.toml` 和 systemd unit，最后重新启动服务：

```bash
sudo bash -euxo pipefail <<'EOF'
POOL_ID="${POOL_ID:-tank}"
OLD_FILER_DIR="${OLD_FILER_DIR:-/tank/filer}"
NEW_FILER_DIR="${NEW_FILER_DIR:-/tank/seaweedfs/filer}"
STORAGED_SOCK="${STORAGED_SOCK:-/run/nas/nas-storaged.sock}"

systemctl stop "seaweedfs-${POOL_ID}-mount.service" "seaweedfs-${POOL_ID}-server.service" || true

install -d -m 0755 "$NEW_FILER_DIR"
if [[ -d "$OLD_FILER_DIR" ]] && find "$OLD_FILER_DIR" -mindepth 1 -print -quit | grep -q .; then
  if find "$NEW_FILER_DIR" -mindepth 1 -print -quit | grep -q .; then
    echo "[repair] skip copy: $NEW_FILER_DIR is not empty"
  elif command -v rsync >/dev/null 2>&1; then
    rsync -aHAX "$OLD_FILER_DIR"/ "$NEW_FILER_DIR"/
  else
    cp -a "$OLD_FILER_DIR"/. "$NEW_FILER_DIR"/
  fi
fi

rm -f "/etc/systemd/system/seaweedfs-${POOL_ID}-server.service.d/override.conf"
rmdir "/etc/systemd/system/seaweedfs-${POOL_ID}-server.service.d" 2>/dev/null || true

if [[ ! -S "$STORAGED_SOCK" ]]; then
  systemctl restart nas-root.service
  for i in $(seq 1 30); do [[ -S "$STORAGED_SOCK" ]] && break; sleep 1; done
fi
curl --fail --silent --show-error --unix-socket "$STORAGED_SOCK" \
  -X POST 'http://unix/v1/storaged/reconcile?install_systemd=true'

systemctl daemon-reload
systemctl start "seaweedfs-${POOL_ID}-server.service" "seaweedfs-${POOL_ID}-mount.service"
systemctl --no-pager --full status "seaweedfs-${POOL_ID}-server.service" "seaweedfs-${POOL_ID}-mount.service"
grep -n 'dir = ' /etc/seaweedfs/filer.toml
EOF
```

维护参数可在 `/etc/nas/nas.env` 覆盖：

```bash
NAS_SEAWEEDFS_VACUUM_THRESHOLD=0.30
NAS_SEAWEEDFS_VACUUM_ENABLED=1
NAS_ZFS_SCRUB_ENABLED=1
NAS_ZFS_SCRUB_INTERVAL_DAYS=30
```

### Cloud Auth V2 WebAuthn RP 打包覆盖

`prepare_bundle.sh` 会把 `deploy/systemd/nas.env` 生成进 bundle 的
`etc_config/nas/nas.env`。打包时可用环境变量覆盖 WebAuthn RP；未提供时默认使用当前生产值。
这组配置只用于固定公网网页 App 发起的云端二次鉴权，不用于 LAN 直连 IP/mDNS：

```bash
NAS_AUTHD_V2_WEBAUTHN_RP_ID=nas-fe.nexusgen.net
NAS_AUTHD_V2_WEBAUTHN_RP_NAME="NexusGen NAS"
NAS_AUTHD_V2_WEBAUTHN_ORIGIN=https://nas-fe.nexusgen.net
```

示例：

```bash
NAS_AUTHD_V2_WEBAUTHN_RP_ID=app.example.com \
NAS_AUTHD_V2_WEBAUTHN_RP_NAME="Example NAS" \
NAS_AUTHD_V2_WEBAUTHN_ORIGIN=https://app.example.com \
bash prepare_bundle.sh --profile full
```

## 4) 独立重装 mm-index 模块（在线）

1.0 release 起，MM 网关和 MM 模块只按宿主机 systemd + UDS 发布，不再提供 MM Docker 栈、MM compose 或单独 MM Docker 更新包。
