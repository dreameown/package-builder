#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
[[ -f /etc/nas/nas.env ]] && source /etc/nas/nas.env
# shellcheck source=/dev/null
source "$ROOT/ovms.env"

OVMS_ROOT="${AI_OVMS_INSTALL_ROOT:?AI_OVMS_INSTALL_ROOT is required}"
OVMS_BIN="$OVMS_ROOT/bin/ovms"
[[ -x "$OVMS_BIN" ]] || { echo "[intel-ovms] OVMS binary missing: $OVMS_BIN" >&2; exit 1; }

export LD_LIBRARY_PATH="$OVMS_ROOT/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
model_root="${AI_OVMS_MODEL_REPOSITORY_PATH:-${NAS_AI_MODEL_DIR:-${NAS_AI_MODEL_ROOT_HOST:-}}}"
[[ -n "$model_root" ]] || {
  echo "[intel-ovms] NAS_AI_MODEL_DIR must be provided by /etc/nas/nas.env" >&2
  exit 2
}
source_kind="${AI_OVMS_MODEL_SOURCE_KIND:-local}"
source_model="${AI_OVMS_MODEL_SOURCE:?AI_OVMS_MODEL_SOURCE is required}"
model_repository_args=()

case "$source_kind" in
  local)
    # Match OVMS's proven model-repository flow: source_model is relative to
    # NAS_AI_MODEL_DIR and may itself contain path components.
    if [[ "$source_model" = /* ]]; then
      [[ "$source_model" == "$model_root/"* ]] || {
        echo "[intel-ovms] absolute local model must be below $model_root: $source_model" >&2
        exit 2
      }
      source_model="${source_model#"$model_root/"}"
    fi
    [[ -d "$model_root/$source_model" ]] || {
      echo "[intel-ovms] local OpenVINO IR missing: $model_root/$source_model" >&2
      echo "[intel-ovms] package OpenVINO/Qwen3.6-35B-A3B-int4-ov there, or explicitly set AI_OVMS_MODEL_SOURCE_KIND=huggingface for an online host." >&2
      exit 1
    }
    model_repository_args=(--model_repository_path "$model_root")
    ;;
  huggingface)
    export HF_HUB_ENABLE_HF_TRANSFER=0 HF_HUB_DISABLE_XET=1
    if [[ -n "${AI_OVMS_HF_ENDPOINT:-}" ]]; then
      export HF_ENDPOINT="$AI_OVMS_HF_ENDPOINT"
    fi
    # OVMS 2026.2 uses this directory as the destination/cache for pull mode
    # and rejects a Hugging Face source when the argument is omitted.
    mkdir -p "$model_root"
    model_repository_args=(--model_repository_path "$model_root")
    ;;
  *) echo "[intel-ovms] unsupported AI_OVMS_MODEL_SOURCE_KIND=$source_kind" >&2; exit 2 ;;
esac

extra=()
if [[ -n "${AI_OVMS_EXTRA_ARGS:-}" ]]; then
  # Deliberately split operator-controlled CLI options, matching systemd env
  # semantics. Values containing spaces should be supplied through config.json.
  read -r -a extra <<<"${AI_OVMS_EXTRA_ARGS}"
fi

echo "[intel-ovms] starting model=${source_model} device=${AI_OVMS_TARGET_DEVICE:-GPU} port=${AI_OVMS_PORT:-8001}" >&2
exec "$OVMS_BIN" \
  --rest_port "${AI_OVMS_PORT:-8001}" \
  "${model_repository_args[@]}" \
  --source_model "$source_model" \
  --model_name "${AI_OVMS_MODEL_NAME:-qwen3.6-35b-a3b}" \
  --target_device "${AI_OVMS_TARGET_DEVICE:-GPU}" \
  --task text_generation \
  --reasoning_parser "${AI_OVMS_REASONING_PARSER:-qwen3}" \
  --tool_parser "${AI_OVMS_TOOL_PARSER:-qwen3coder}" \
  "${extra[@]}"
