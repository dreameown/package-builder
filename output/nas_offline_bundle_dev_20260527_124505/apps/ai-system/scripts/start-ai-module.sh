#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RUN_DIR="${AI_RUN_DIR:-${ROOT}/run}"
BIN_DIR="${AI_BIN_DIR:-${ROOT}/bin}"
LOCK_FILE="${AI_START_LOCK_FILE:-/tmp/nas-ai-module.start.lock}"

mkdir -p "${RUN_DIR}" "${BIN_DIR}"

exec 9>"${LOCK_FILE}"
if ! flock -w "${AI_START_LOCK_WAIT_S:-900}" 9; then
  echo "[ai-module] another start process is still running after ${AI_START_LOCK_WAIT_S:-900}s, abort" >&2
  exit 1
fi

# shellcheck source=/dev/null
source "${ROOT}/scripts/ai-module-common.sh"
set +e
ai_module_docker_up
docker_rv=$?
set -e
if [[ "${docker_rv}" -ne 0 ]]; then
  echo "[ai-module] warning: runtime containers failed to start (exit ${docker_rv}); starting gateway/workers anyway" >&2
fi

if [[ -d /run/systemd/system ]] && command -v systemctl >/dev/null 2>&1; then
  # Logs go to journald via each unit (StandardOutput default).
  systemctl start nas-ai-gateway.service nas-ai-worker-cpu.service nas-ai-worker-gpu.service
else
  echo "[ai-module] error: systemd not available; install units and run:" >&2
  echo "  systemctl start nas-ai-gateway nas-ai-worker-cpu nas-ai-worker-gpu" >&2
  exit 1
fi

echo "[ai-module] done"
