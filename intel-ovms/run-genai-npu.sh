#!/usr/bin/env bash
# Launch the OpenAI-compatible OpenVINO-GenAI NPU shim that backs the gateway's
# lightweight chat lane (private/llm-lite). Serves /v1 on a loopback port.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
[[ -f /etc/nas/nas.env ]] && source /etc/nas/nas.env
# shellcheck source=/dev/null
source "$ROOT/ovms.env"

VENV="${AI_GENAI_NPU_VENV:-/opt/nas-stack/third_party/genai-npu/venv}"
PY="$VENV/bin/python"
[[ -x "$PY" ]] || { echo "[genai-npu] venv python missing: $PY (run the NPU install step)" >&2; exit 1; }

shim="$ROOT/genai-npu-shim.py"
[[ -f "$shim" ]] || { echo "[genai-npu] shim missing: $shim" >&2; exit 1; }

model_root="${NAS_AI_MODEL_DIR:-${NAS_AI_MODEL_ROOT_HOST:-}}"
model_dir="${AI_GENAI_NPU_MODEL_DIR:-}"
if [[ -z "$model_dir" ]]; then
  [[ -n "$model_root" ]] || { echo "[genai-npu] NAS_AI_MODEL_DIR must be set, or provide AI_GENAI_NPU_MODEL_DIR" >&2; exit 2; }
  model_dir="$model_root/${AI_GENAI_NPU_SERVED_MODEL:-private/llm-lite}"
fi
# Accept either an IR directory or its parent symlink; require an OpenVINO .xml.
if ! compgen -G "$model_dir/*.xml" >/dev/null 2>&1; then
  echo "[genai-npu] no OpenVINO IR (*.xml) under: $model_dir" >&2
  echo "[genai-npu] export a stateful INT4 NPU IR there (see intel-ovms/README.md)." >&2
  exit 1
fi

exec "$PY" "$shim" \
  --model "$model_dir" \
  --listen "127.0.0.1:${AI_GENAI_NPU_PORT:-8002}" \
  --device "${AI_GENAI_NPU_DEVICE:-NPU}" \
  --served-model "${AI_GENAI_NPU_SERVED_MODEL:-private/llm-lite}" \
  --default-max-tokens "${AI_GENAI_NPU_DEFAULT_MAX_TOKENS:-512}"
