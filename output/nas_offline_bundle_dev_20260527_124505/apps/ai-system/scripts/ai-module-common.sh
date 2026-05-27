#!/usr/bin/env bash
# shellcheck shell=bash
# Shared setup for start-ai-runtime.sh / start-ai-module.sh (sourced after ROOT is set).

# Wait for Docker daemon to be responsive.
# Returns 0 on success, 1 on timeout.
wait_for_docker() {
  local timeout_s="${1:-60}"
  local interval_s=2
  local max_attempts=$(( timeout_s / interval_s ))
  echo "[wait-for-docker] waiting up to ${timeout_s}s for Docker daemon..." >&2
  local i=0
  while (( i < max_attempts )); do
    if docker info >/dev/null 2>&1; then
      echo "[wait-for-docker] Docker daemon ready after ~$(( i * interval_s ))s" >&2
      return 0
    fi
    sleep "${interval_s}"
    ((i++))
  done
  echo "[wait-for-docker] Docker daemon not ready after ${timeout_s}s" >&2
  return 1
}

# Wait for GPU device nodes used by llm-runtime. Returns 0 on success, 1 on timeout.
# Vulkan only requires /dev/dri; ROCm requires /dev/kfd plus /dev/dri.
# Set AI_SKIP_GPU_DEVICE_WAIT=1 to skip.
wait_for_gpu_devices() {
  local timeout_s="${1:-180}"
  local backend="${AI_LLM_RUNTIME_BACKEND:-vulkan}"
  case "${AI_SKIP_GPU_DEVICE_WAIT:-0}" in
    1|true|yes|on|True|TRUE) return 0 ;;
  esac
  local interval_s=3
  local max_attempts=$(( (timeout_s + interval_s - 1) / interval_s ))
  echo "[wait-for-gpu] waiting up to ${timeout_s}s for ${backend} GPU device nodes ..." >&2
  local i=0
  while (( i < max_attempts )); do
    if [[ "${backend}" == "rocm" ]]; then
      if [[ -c /dev/kfd ]] && compgen -G '/dev/dri/card*' >/dev/null; then
        echo "[wait-for-gpu] ROCm device nodes ready after ~$(( i * interval_s ))s" >&2
        return 0
      fi
    elif compgen -G '/dev/dri/renderD*' >/dev/null || compgen -G '/dev/dri/card*' >/dev/null; then
      echo "[wait-for-gpu] GPU device nodes ready after ~$(( i * interval_s ))s" >&2
      return 0
    fi
    sleep "${interval_s}"
    ((i++))
  done
  echo "[wait-for-gpu] ${backend} GPU device nodes not ready after ${timeout_s}s" >&2
  return 1
}

# Printed when docker compose fails (often: "failed programming external connectivity on endpoint ...").
ai_module_compose_failure_hints() {
  local llm_port="${1:-8000}"
  local embed_port="${2:-7997}"
  local proj="${3:-nas-ai-system}"
  local env_file="${4:-}"
  local compose_file="${5:-}"
  local compose_build_file="${6:-}"
  echo "[ai-module] docker compose failed. Typical causes:" >&2
  echo "  1) Host port already bound — publish maps host (AI_LLM_HOST_PORT default ${llm_port}, AI_EMBED_HOST_PORT default ${embed_port}):" >&2
  if command -v ss >/dev/null 2>&1; then
    ss -tlnp 2>/dev/null | grep -E ":${llm_port}\\s|:${embed_port}\\s" >&2 || true
    echo "     Inspect: sudo ss -tlnp | grep -E ':${llm_port}\\s|:${embed_port}\\s'" >&2
  fi
  echo "     Fix: change AI_LLM_HOST_PORT / AI_EMBED_HOST_PORT in ${env_file}, or stop the other service." >&2
  echo "  2) Stale container/network — run from install root:" >&2
  if [[ -n "${compose_build_file}" ]]; then
    echo "     sudo docker compose -p '${proj}' --profile runtime --env-file '${env_file}' -f '${compose_file}' -f '${compose_build_file}' down --remove-orphans" >&2
  else
    echo "     sudo docker compose -p '${proj}' --profile runtime --env-file '${env_file}' -f '${compose_file}' down --remove-orphans" >&2
  fi
  echo "  3) Docker iptables/NAT — try: sudo systemctl restart docker" >&2
  echo "[ai-module] related containers:" >&2
  docker ps -a \
    --filter "label=com.docker.compose.project=${proj}" \
    --filter "name=llm-runtime" \
    --filter "name=embed-runtime" \
    --format '  {{.Names}}\t{{.Image}}\t{{.Status}}' >&2 2>/dev/null || true
}

ai_module_ensure_embed_model_registered() {
  # Infinity serves the mounted HF/SentenceTransformers model directly; no registry step.
  return 0
}

ai_module_detect_dri_gid() {
  local var_name="$1"
  local node_glob="$2"
  local fallback_gid="$3"
  local label="$4"
  local current_value="${!var_name:-}"

  if [[ -n "${current_value}" ]]; then
    if [[ "${current_value}" =~ ^[0-9]+$ ]]; then
      export "${var_name}=${current_value}"
      echo "[ai-module] using configured DRI ${label} gid: ${current_value}"
      return 0
    fi
    echo "[ai-module][warn] ignoring invalid ${var_name}=${current_value}; expected numeric gid" >&2
    unset "${var_name}"
  fi

  local node=""
  node="$(find /dev/dri -maxdepth 1 -type c -name "${node_glob}" 2>/dev/null | sort | head -n 1 || true)"
  if [[ -n "${node}" ]]; then
    local detected_gid=""
    detected_gid="$(stat -c '%g' "${node}" 2>/dev/null || true)"
    if [[ "${detected_gid}" =~ ^[0-9]+$ ]]; then
      export "${var_name}=${detected_gid}"
      echo "[ai-module] detected DRI ${label} gid: ${detected_gid} (${node})"
      return 0
    fi
  fi

  export "${var_name}=${fallback_gid}"
  echo "[ai-module][warn] could not detect DRI ${label} gid; using fallback ${fallback_gid}" >&2
}

ai_module_ensure_image_available() {
  local image="$1"
  local service="$2"
  local dockerfile="${3:-}"
  local build_archive="${4:-}"
  local build_local="${AI_LLM_BUILD_LOCAL:-0}"

  if [[ -z "$image" ]]; then
    return 0
  fi

  if docker image inspect "$image" >/dev/null 2>&1; then
    echo "[ai-module] ${service} image already present: ${image}"
    return 0
  fi

  if [[ "${service}" == "llm-runtime" && "${build_local}" =~ ^(1|true|yes|on|True|TRUE)$ && -n "$dockerfile" && -f "$dockerfile" ]]; then
    echo "[ai-module] ${service} image missing locally; local build enabled, docker compose will build once: ${image}" >&2
    return 0
  fi

  echo "[ai-module] ${service} image missing locally, try docker pull: ${image}"
  if docker pull "$image"; then
    return 0
  fi

  if [[ -n "$dockerfile" && -f "$dockerfile" && -z "$build_archive" ]]; then
    echo "[ai-module] ${service} pull failed; local Dockerfile exists, let docker compose build it" >&2
    return 0
  fi
  if [[ -n "$dockerfile" && -f "$dockerfile" && -n "$build_archive" && -f "$build_archive" ]]; then
    echo "[ai-module] ${service} pull failed; local build inputs exist, let docker compose build it" >&2
    return 0
  fi

  echo "[ai-module] ${service} image is unavailable: ${image}" >&2
  echo "[ai-module] fix: pre-load/pull ${image}, or bundle local build inputs under ${ROOT}" >&2
  return 1
}

ai_module_docker_up() {
  local env_file="${AI_ENV_FILE:-${ROOT}/config/runtime.env}"
  local compose_file="${AI_COMPOSE_FILE:-${ROOT}/docker-compose.yml}"
  local compose_project_name="${AI_COMPOSE_PROJECT_NAME:-nas-ai-system}"
  local runtime_restart_delay_s="${AI_RUNTIME_RESTART_DELAY_S:-15}"
  # Only used when AI_RUNTIME_COMPOSE_WAIT=1 (docker compose up --wait).
  local startup_timeout_s="${1:-3600}"
  local use_compose_wait=0
  case "${AI_RUNTIME_COMPOSE_WAIT:-0}" in
    1|true|yes|on|True|TRUE) use_compose_wait=1 ;;
  esac

  if [[ -f "${env_file}" ]]; then
    # shellcheck source=/dev/null
    set -a
    source "${env_file}"
    set +a
  fi

  apply_remote_config_overrides() {
    local remote_url="${AI_REMOTE_CONFIG_URL:-}"
    local remote_token="${AI_REMOTE_CONFIG_TOKEN:-}"
    if [[ -z "${remote_url}" ]]; then
      return 0
    fi

    local tmp_json
    tmp_json="$(mktemp)"
    if [[ -n "${remote_token}" ]]; then
      if ! curl -fsSL -H "Authorization: Bearer ${remote_token}" "${remote_url}" -o "${tmp_json}"; then
        echo "[ai-module] warning: fetch remote config failed, keep local env"
        rm -f "${tmp_json}"
        return 0
      fi
    else
      if ! curl -fsSL "${remote_url}" -o "${tmp_json}"; then
        echo "[ai-module] warning: fetch remote config failed, keep local env"
        rm -f "${tmp_json}"
        return 0
      fi
    fi

    local exports
    exports="$(python3 - "${tmp_json}" <<'PY'
import json
import shlex
import sys

path = sys.argv[1]
try:
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
except Exception:
    data = {}

if not isinstance(data, dict):
    data = {}

for k, v in data.items():
    if not isinstance(k, str):
        continue
    if not (k.startswith("AI_") or k.startswith("NAS_")):
        continue
    if isinstance(v, bool):
        s = "true" if v else "false"
    elif isinstance(v, (int, float)):
        s = str(v)
    elif isinstance(v, str):
        s = v
    else:
        continue
    print(f"export {k}={shlex.quote(s)}")
PY
)"
    rm -f "${tmp_json}"
    if [[ -n "${exports}" ]]; then
      eval "${exports}"
      echo "[ai-module] applied remote config overrides"
    fi
  }

  map_nas_ai_to_runtime_env() {
    local key_ai="$1"
    local key_nas="$2"
    if [[ -z "${!key_ai:-}" && -n "${!key_nas:-}" ]]; then
      export "${key_ai}=${!key_nas}"
    fi
  }

  apply_remote_config_overrides
  map_nas_ai_to_runtime_env AI_LLM_RUNTIME_BACKEND NAS_AI_LLM_RUNTIME_BACKEND
  map_nas_ai_to_runtime_env AI_LLM_IMAGE NAS_AI_LLM_IMAGE
  map_nas_ai_to_runtime_env AI_LLM_BUILD_LOCAL NAS_AI_LLM_BUILD_LOCAL
  map_nas_ai_to_runtime_env AI_LLM_BUILD_BASE_IMAGE NAS_AI_LLM_BUILD_BASE_IMAGE
  map_nas_ai_to_runtime_env AI_LLM_BUILD_APT_MIRROR NAS_AI_LLM_BUILD_APT_MIRROR
  map_nas_ai_to_runtime_env AI_EMBED_IMAGE NAS_AI_EMBED_IMAGE
  map_nas_ai_to_runtime_env AI_LLM_CONTAINER_MODEL_ROOT NAS_AI_LLM_CONTAINER_MODEL_ROOT
  map_nas_ai_to_runtime_env AI_LLM_MODEL_DIR NAS_AI_LLM_MODEL_DIR
  map_nas_ai_to_runtime_env AI_LLM_GGUF_PATH NAS_AI_LLM_GGUF_PATH
  map_nas_ai_to_runtime_env AI_LLM_MMPROJ_PATH NAS_AI_LLM_MMPROJ_PATH
  map_nas_ai_to_runtime_env AI_LLM_MMPROJ_DIR NAS_AI_LLM_MMPROJ_DIR
  map_nas_ai_to_runtime_env AI_LLM_MODEL_PATH NAS_AI_LLM_MODEL_PATH
  map_nas_ai_to_runtime_env AI_LLM_SERVED_MODEL_NAME NAS_AI_LLM_SERVED_MODEL_NAME
  map_nas_ai_to_runtime_env AI_LLM_SERVER_BIN NAS_AI_LLM_SERVER_BIN
  map_nas_ai_to_runtime_env AI_LLM_LLAMA_CPP_CTX_SIZE NAS_AI_LLM_LLAMA_CPP_CTX_SIZE
  map_nas_ai_to_runtime_env AI_LLM_LLAMA_CPP_N_GPU_LAYERS NAS_AI_LLM_LLAMA_CPP_N_GPU_LAYERS
  map_nas_ai_to_runtime_env AI_LLM_LLAMA_CPP_PARALLEL NAS_AI_LLM_LLAMA_CPP_PARALLEL
  map_nas_ai_to_runtime_env AI_LLM_LLAMA_CPP_THREADS NAS_AI_LLM_LLAMA_CPP_THREADS
  map_nas_ai_to_runtime_env AI_LLM_LLAMA_CPP_THREADS_BATCH NAS_AI_LLM_LLAMA_CPP_THREADS_BATCH
  map_nas_ai_to_runtime_env AI_LLM_LLAMA_CPP_BATCH_SIZE NAS_AI_LLM_LLAMA_CPP_BATCH_SIZE
  map_nas_ai_to_runtime_env AI_LLM_LLAMA_CPP_UBATCH_SIZE NAS_AI_LLM_LLAMA_CPP_UBATCH_SIZE
  map_nas_ai_to_runtime_env AI_LLM_LLAMA_CPP_CACHE_TYPE_K NAS_AI_LLM_LLAMA_CPP_CACHE_TYPE_K
  map_nas_ai_to_runtime_env AI_LLM_LLAMA_CPP_CACHE_TYPE_V NAS_AI_LLM_LLAMA_CPP_CACHE_TYPE_V
  map_nas_ai_to_runtime_env AI_LLM_LLAMA_CPP_EXTRA_ARGS NAS_AI_LLM_LLAMA_CPP_EXTRA_ARGS
  map_nas_ai_to_runtime_env AI_LLM_VULKAN_VISIBLE_DEVICES NAS_AI_LLM_VULKAN_VISIBLE_DEVICES
  map_nas_ai_to_runtime_env AI_LLM_DRI_CARD_GID NAS_AI_LLM_DRI_CARD_GID
  map_nas_ai_to_runtime_env AI_LLM_DRI_RENDER_GID NAS_AI_LLM_DRI_RENDER_GID
  map_nas_ai_to_runtime_env AI_LLM_VLLM_GPU_MEMORY_UTILIZATION NAS_AI_LLM_VLLM_GPU_MEMORY_UTILIZATION
  map_nas_ai_to_runtime_env AI_LLM_VLLM_MAX_NUM_SEQS NAS_AI_LLM_VLLM_MAX_NUM_SEQS
  map_nas_ai_to_runtime_env AI_LLM_VLLM_MAX_MODEL_LEN NAS_AI_LLM_VLLM_MAX_MODEL_LEN
  map_nas_ai_to_runtime_env AI_LLM_VLLM_TOOL_CALL_PARSER NAS_AI_LLM_VLLM_TOOL_CALL_PARSER
  map_nas_ai_to_runtime_env AI_LLM_VLLM_MAX_NUM_BATCHED_TOKENS NAS_AI_LLM_VLLM_MAX_NUM_BATCHED_TOKENS
  map_nas_ai_to_runtime_env AI_LLM_HSA_OVERRIDE_GFX_VERSION NAS_AI_LLM_HSA_OVERRIDE_GFX_VERSION
  map_nas_ai_to_runtime_env AI_GPU_SHM_SIZE NAS_AI_GPU_SHM_SIZE
  map_nas_ai_to_runtime_env AI_EMBED_RUNTIME_BACKEND NAS_AI_EMBED_RUNTIME_BACKEND
  map_nas_ai_to_runtime_env AI_EMBED_MODEL_PATH NAS_AI_EMBED_MODEL_PATH
  map_nas_ai_to_runtime_env AI_EMBED_MODEL_NAME NAS_AI_EMBED_MODEL_NAME
  map_nas_ai_to_runtime_env AI_EMBED_ENGINE NAS_AI_EMBED_ENGINE
  map_nas_ai_to_runtime_env AI_EMBED_DEVICE NAS_AI_EMBED_DEVICE
  map_nas_ai_to_runtime_env AI_EMBED_BATCH_SIZE NAS_AI_EMBED_BATCH_SIZE
  map_nas_ai_to_runtime_env AI_EMBED_INFINITY_EXTRA_ARGS NAS_AI_EMBED_INFINITY_EXTRA_ARGS
  map_nas_ai_to_runtime_env AI_LLM_HOST_PORT NAS_AI_LLM_HOST_PORT
  map_nas_ai_to_runtime_env AI_EMBED_HOST_PORT NAS_AI_EMBED_HOST_PORT
  map_nas_ai_to_runtime_env AI_LLM_RUNTIME_PORT NAS_AI_LLM_RUNTIME_PORT
  map_nas_ai_to_runtime_env AI_EMBED_RUNTIME_PORT NAS_AI_EMBED_RUNTIME_PORT

  local host_mount_root="${NAS_WEED_MOUNT_HOST:-/opt/nas}"
  local models_rel="${NAS_AI_MODELS_REL:-system/nas-ai/models}"
  local workspace_rel="${NAS_AI_WORKSPACE_REL:-system/nas-ai/workspace}"
  local models_host_dir="${NAS_AI_MODEL_ROOT_HOST:-${host_mount_root}/${models_rel}}"
  local workspace_host_dir="${NAS_AI_WORKSPACE_ROOT_HOST:-${host_mount_root}/${workspace_rel}}"
  export NAS_AI_MODEL_ROOT_HOST="${models_host_dir}"
  export NAS_AI_WORKSPACE_ROOT_HOST="${workspace_host_dir}"
  ai_module_detect_dri_gid AI_LLM_DRI_CARD_GID 'card*' 44 'card node'
  ai_module_detect_dri_gid AI_LLM_DRI_RENDER_GID 'renderD*' 992 'render node'

  echo "[ai-module] ensure model/workspace directories"
  mkdir -p \
    "${models_host_dir}" \
    "${models_host_dir}/private/llm-main" \
    "${models_host_dir}/private/gemma4" \
    "${models_host_dir}/private/embed-main" \
    "${workspace_host_dir}/cpu" \
    "${workspace_host_dir}/gpu"

  if [[ -z "${AI_UPSTREAM_CHAT_GPU_BASE_URL:-}" ]]; then
    export AI_UPSTREAM_CHAT_GPU_BASE_URL="http://0.0.0.0:${AI_LLM_HOST_PORT:-8000}"
  fi
  local embed_base="http://0.0.0.0:${AI_EMBED_HOST_PORT:-7997}"
  if [[ -z "${AI_UPSTREAM_EMBED_CPU_BASE_URL:-}" ]]; then
    export AI_UPSTREAM_EMBED_CPU_BASE_URL="$embed_base"
  fi
  if [[ -z "${AI_UPSTREAM_EMBED_GPU_BASE_URL:-}" ]]; then
    export AI_UPSTREAM_EMBED_GPU_BASE_URL="$embed_base"
  fi

  ai_module_ensure_image_available \
    "${AI_LLM_IMAGE:-nas-ai-llm-vulkan:qwen-gfx1151}" \
    "llm-runtime" \
    "${ROOT}/Dockerfile.llm-vulkan" \
    ""
  ai_module_ensure_image_available \
    "${AI_EMBED_IMAGE:-michaelf34/infinity:latest-cpu}" \
    "embed-runtime"

  # GPU runtime may need a short cooldown window after stop/restart.
  # If runtime containers already exist under the same compose project, wait before up.
  if docker ps -a \
    --filter "label=com.docker.compose.project=${compose_project_name}" \
    --filter "label=com.docker.compose.service=llm-runtime" \
    --format '{{.ID}}' | grep -q '.'; then
    if [[ "${runtime_restart_delay_s}" =~ ^[0-9]+$ ]] && [[ "${runtime_restart_delay_s}" -gt 0 ]]; then
      echo "[ai-module] detected existing llm-runtime container, wait ${runtime_restart_delay_s}s before restart"
      sleep "${runtime_restart_delay_s}"
    fi
  fi

  if [[ "${use_compose_wait}" -eq 1 ]]; then
    echo "[ai-module] starting runtime containers (compose --wait timeout: ${startup_timeout_s}s)"
  else
    echo "[ai-module] starting runtime containers (fire-and-forget: docker compose up -d only; see ai-runtime-watchdog)"
  fi
  local -a dc=( -p "${compose_project_name}" --env-file "${env_file}" -f "${compose_file}" )
  local compose_build_file=""
  local -a compose_up_build_args=()
  if [[ "${AI_LLM_BUILD_LOCAL:-0}" =~ ^(1|true|yes|on|True|TRUE)$ && -f "${ROOT}/docker-compose.build.yml" && -f "${ROOT}/Dockerfile.llm-vulkan" ]]; then
    echo "[ai-module] local LLM build enabled; enabling docker-compose.build.yml"
    dc+=( -f "${ROOT}/docker-compose.build.yml" )
    compose_build_file="${ROOT}/docker-compose.build.yml"
    compose_up_build_args+=( --build )
  fi
  dc+=( --profile runtime )
  local compose_rv=0
  local max_retries=3
  local retry_count=0
  local compose_log
  local persistent_log="${AI_RUNTIME_COMPOSE_LOG:-${ROOT}/run/compose-runtime.log}"
  mkdir -p "$(dirname "${persistent_log}")"
  : >"${persistent_log}"
  compose_log="${persistent_log}"
  echo "[ai-module] compose log: ${compose_log}" >&2
  export BUILDKIT_PROGRESS="${BUILDKIT_PROGRESS:-plain}"
  export COMPOSE_PROGRESS="${COMPOSE_PROGRESS:-plain}"

  # Retry loop: compose up may fail if a stale network endpoint blocks the port.
  while (( retry_count < max_retries )); do
    compose_rv=0
    : >"${compose_log}"
    set +e
    if [[ "${use_compose_wait}" -eq 0 ]]; then
      docker compose --progress plain "${dc[@]}" up -d "${compose_up_build_args[@]}" llm-runtime embed-runtime >"${compose_log}" 2>&1
      compose_rv=$?
    elif docker compose "${dc[@]}" up --help 2>/dev/null | grep -q -- '--wait'; then
      docker compose --progress plain "${dc[@]}" up -d "${compose_up_build_args[@]}" --wait --wait-timeout "${startup_timeout_s}" llm-runtime embed-runtime >"${compose_log}" 2>&1
      compose_rv=$?
    else
      docker compose --progress plain "${dc[@]}" up -d "${compose_up_build_args[@]}" llm-runtime embed-runtime >"${compose_log}" 2>&1
      compose_rv=$?
    fi
    set -e

    if [[ "${compose_rv}" -eq 0 ]]; then
      # Even with exit 0, verify both containers are actually running.
      if [[ -s "${compose_log}" ]]; then
        sed -n '1,120p' "${compose_log}" >&2 || true
      fi
      break
    fi

    ((retry_count++))
    echo "[ai-module] docker compose up failed with exit ${compose_rv}; output:" >&2
    tail -n 260 "${compose_log}" >&2 || true
    echo "[ai-module] full compose log saved at: ${compose_log}" >&2
    if (( retry_count < max_retries )); then
      echo "[ai-module] compose up failed (attempt ${retry_count}/${max_retries}), retrying in 5s..." >&2
      sleep 5
    fi
  done
  if [[ "${compose_rv}" -ne 0 ]]; then
    ai_module_compose_failure_hints "${AI_LLM_HOST_PORT:-8000}" "${AI_EMBED_HOST_PORT:-7997}" \
      "${compose_project_name}" "${env_file}" "${compose_file}" "${compose_build_file}"
    echo "[ai-module] compose log tail:" >&2
    tail -n 260 "${compose_log}" >&2 || true
    return "${compose_rv}"
  fi

  # Compose may return success even when one service failed to create.
  # Always require both runtime service containers to exist; when compose wait is
  # disabled we accept "running"/"restarting" but reject missing/exited/dead.
  local llm_state embed_state
  llm_state="$(docker compose "${dc[@]}" ps --format json llm-runtime 2>/dev/null | python3 -c 'import json,sys; data=[json.loads(l) for l in sys.stdin if l.strip()]; print(data[0].get("State","") if data else "")' || true)"
  embed_state="$(docker compose "${dc[@]}" ps --format json embed-runtime 2>/dev/null | python3 -c 'import json,sys; data=[json.loads(l) for l in sys.stdin if l.strip()]; print(data[0].get("State","") if data else "")' || true)"
  local runtime_ok=0
  if [[ "${use_compose_wait}" -eq 1 ]]; then
    [[ "${llm_state}" == "running" && "${embed_state}" == "running" ]] && runtime_ok=1
  else
    case "${llm_state}:${embed_state}" in
      running:running|running:restarting|restarting:running|restarting:restarting) runtime_ok=1 ;;
    esac
  fi
  if [[ "${runtime_ok}" -ne 1 ]]; then
    echo "[ai-module] runtime not healthy after compose up: llm-runtime=${llm_state:-missing}, embed-runtime=${embed_state:-missing}" >&2
    if [[ "${embed_state}" == "running" && "${llm_state}" != "running" ]]; then
      local llm_cname
      llm_cname="$(docker compose "${dc[@]}" ps -a --format '{{.Name}}' llm-runtime 2>/dev/null | head -n1 || true)"
      echo "[ai-module] embed-runtime is healthy but llm-runtime is not — usually llama.cpp/Vulkan failed to start (missing GGUF, Vulkan device/driver mismatch, VRAM/OOM), not a host port bind on 8000." >&2
      echo "  Inspect: sudo docker logs --tail 300 ${llm_cname:-nas-ai-system-llm-runtime-1}" >&2
      echo "  Expected LLM GGUF (host): ${host_mount_root}/${models_rel}/private/llm-main/*.gguf (or set AI_LLM_GGUF_PATH in ${env_file})" >&2
    fi
    ai_module_compose_failure_hints "${AI_LLM_HOST_PORT:-8000}" "${AI_EMBED_HOST_PORT:-7997}" \
      "${compose_project_name}" "${env_file}" "${compose_file}" "${compose_build_file}"
    return 1
  fi

  if [[ "${use_compose_wait}" -eq 0 ]]; then
    echo "[ai-module] runtime containers created: llm-runtime=${llm_state}, embed-runtime=${embed_state}"
  fi
  ai_module_ensure_embed_model_registered || true
}
