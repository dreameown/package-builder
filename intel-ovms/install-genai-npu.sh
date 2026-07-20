#!/usr/bin/env bash
# Set up the OpenVINO-GenAI NPU shim runtime (Python venv + runtime deps) that
# backs the gateway's lightweight chat lane (private/llm-lite), then enable the
# service. Idempotent.
#
# Prerequisites:
#   - NPU driver installed (install-intel-ovms.sh does this; /dev/accel/accel0).
#   - A *stateful, symmetric INT4* OpenVINO IR staged at the lite model path
#     (default ${NAS_AI_MODEL_DIR}/private/llm-lite). Export recipe: README.md.
set -euo pipefail

APP_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
if [[ -f "$APP_ROOT/nas-path-defaults.sh" ]]; then
  source "$APP_ROOT/nas-path-defaults.sh"
elif [[ -f "$APP_ROOT/../scripts/nas-path-defaults.sh" ]]; then
  source "$APP_ROOT/../scripts/nas-path-defaults.sh"
fi
# shellcheck source=/dev/null
[[ -f /etc/nas/nas.env ]] && source /etc/nas/nas.env
# shellcheck source=/dev/null
source "$APP_ROOT/ovms.env"

log() { echo "[genai-npu] $*"; }
warn() { echo "[genai-npu][warn] $*" >&2; }
die() { echo "[genai-npu][error] $*" >&2; exit 1; }

[[ "${EUID:-$(id -u)}" -eq 0 ]] || die "run as root"

VENV="${AI_GENAI_NPU_VENV:-/opt/nas-stack/third_party/genai-npu/venv}"
log "creating venv at $VENV"
install -d -m 0755 "$(dirname "$VENV")"
[[ -x "$VENV/bin/python" ]] || python3 -m venv "$VENV"
"$VENV/bin/pip" install --quiet --upgrade pip wheel
# hf_xet routes downloads through the Xet CDN, which HF_HUB_DISABLE_XET does not
# reliably override and which stalls behind hf-mirror. The runtime does no
# downloads, so remove it to keep the venv clean and avoid the landmine.
"$VENV/bin/pip" uninstall -y hf_xet >/dev/null 2>&1 || true
log "installing runtime deps (openvino-genai + transformers)"
"$VENV/bin/pip" install --quiet openvino-genai transformers

# Verify the model IR is present (do not export here — that is a model-payload step).
model_dir="${AI_GENAI_NPU_MODEL_DIR:-}"
if [[ -z "$model_dir" ]]; then
  model_root="${NAS_AI_MODEL_DIR:-${NAS_AI_MODEL_ROOT_HOST:-${NAS_DEFAULT_AI_MODEL_DIR:-}}}"
  [[ -n "$model_root" ]] || die "NAS_AI_MODEL_DIR must be set by nas-config or nas-path-defaults.sh, or provide AI_GENAI_NPU_MODEL_DIR"
  model_dir="$model_root/${AI_GENAI_NPU_SERVED_MODEL:-private/llm-lite}"
fi

systemctl daemon-reload
systemctl enable nas-ai-genai-npu.service nas-ai-worker-npu.service >/dev/null 2>&1 || true
if compgen -G "$model_dir/*.xml" >/dev/null 2>&1; then
  log "IR present at $model_dir; starting shim"
  systemctl restart nas-ai-genai-npu.service
else
  warn "no OpenVINO IR at $model_dir yet — export one (README.md) then:"
  warn "  systemctl start nas-ai-genai-npu.service nas-ai-worker-npu.service"
fi
log "done. Activate the lane in ai-system: set AI_UPSTREAM_CHAT_NPU_BASE_URL,"
log "add chat_lanes to routing.json, enable nas-ai-worker-npu.service."
