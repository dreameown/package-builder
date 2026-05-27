#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SYSTEMD_DIR="${SYSTEMD_DIR:-/etc/systemd/system}"
INSTALL_ROOT="${AI_INSTALL_ROOT:-${ROOT}}"

UNITS=(
  nas-ai-stack.target
  nas-ai-runtime.service
  nas-ai-gateway.service
  nas-ai-worker-cpu.service
  nas-ai-worker-gpu.service
)

if [[ "${1:-}" == "uninstall" ]]; then
  sudo systemctl disable --now nas-ai-runtime-watchdog.timer 2>/dev/null || true
  sudo systemctl disable --now nas-ai-stack.target nas-ai-runtime.service nas-ai-gateway.service nas-ai-worker-cpu.service nas-ai-worker-gpu.service 2>/dev/null || true
  sudo systemctl disable --now nas-ai-worker-npu.service 2>/dev/null || true
  sudo systemctl disable --now nas-ai-module.service 2>/dev/null || true
  for u in "${UNITS[@]}"; do
    sudo rm -f "${SYSTEMD_DIR}/${u}"
  done
  sudo rm -f "${SYSTEMD_DIR}/nas-ai-runtime-watchdog.service" "${SYSTEMD_DIR}/nas-ai-runtime-watchdog.timer"
  sudo rm -f "${SYSTEMD_DIR}/nas-ai-module.service" "${SYSTEMD_DIR}/nas-ai-worker-npu.service"
  sudo systemctl daemon-reload
  echo "[ai-module] systemd services removed"
  exit 0
fi

mkdir -p "${ROOT}/deploy/systemd"
for u in "${UNITS[@]}"; do
  if [[ ! -f "${ROOT}/deploy/systemd/${u}" ]]; then
    echo "[ai-module] missing template: ${ROOT}/deploy/systemd/${u}" >&2
    exit 1
  fi
done

tmp_dir="$(mktemp -d)"
trap 'rm -rf "${tmp_dir}"' EXIT

for u in "${UNITS[@]}"; do
  sed -e "s|/opt/nas-ai-module|${INSTALL_ROOT}|g" "${ROOT}/deploy/systemd/${u}" >"${tmp_dir}/${u}"
  sudo install -m 0644 "${tmp_dir}/${u}" "${SYSTEMD_DIR}/${u}"
done

WATCHDOG_UNITS=(nas-ai-runtime-watchdog.service nas-ai-runtime-watchdog.timer)
if [[ "${AI_ENABLE_DOCKER_RUNTIME:-0}" == "1" ]]; then
  for u in "${WATCHDOG_UNITS[@]}"; do
    if [[ ! -f "${ROOT}/deploy/systemd/${u}" ]]; then
      echo "[ai-module] missing template: ${ROOT}/deploy/systemd/${u}" >&2
      exit 1
    fi
  done
  for u in "${WATCHDOG_UNITS[@]}"; do
    sed -e "s|/opt/nas-ai-module|${INSTALL_ROOT}|g" "${ROOT}/deploy/systemd/${u}" >"${tmp_dir}/${u}"
    sudo install -m 0644 "${tmp_dir}/${u}" "${SYSTEMD_DIR}/${u}"
  done
fi

sudo systemctl disable --now nas-ai-module.service 2>/dev/null || true
sudo rm -f "${SYSTEMD_DIR}/nas-ai-module.service"

if command -v systemctl >/dev/null 2>&1; then
  sudo systemctl enable docker.service 2>/dev/null || true
fi

sudo systemctl daemon-reload
if [[ "${AI_ENABLE_DOCKER_RUNTIME:-0}" == "1" ]]; then
  sudo systemctl enable nas-ai-runtime-watchdog.timer 2>/dev/null || true
else
  sudo systemctl disable --now nas-ai-runtime-watchdog.timer 2>/dev/null || true
fi
sudo systemctl enable nas-ai-stack.target
sudo systemctl disable --now nas-ai-worker-npu.service 2>/dev/null || true
sudo rm -f "${SYSTEMD_DIR}/nas-ai-worker-npu.service"
sudo systemctl restart nas-ai-stack.target || echo "[ai-module][warn] nas-ai-stack restart failed; please check unit logs" >&2
sudo systemctl status nas-ai-runtime.service --no-pager || true
echo "[ai-module] systemd services installed under ${SYSTEMD_DIR}"
