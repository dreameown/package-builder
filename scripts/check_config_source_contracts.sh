#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

fail() {
  echo "[release-guard] $*" >&2
  exit 1
}

scan_regex() {
  local pattern="$1"
  shift

  if command -v rg >/dev/null 2>&1; then
    rg -n "$pattern" "$@"
    return $?
  fi

  local -a roots=()
  local -a excludes=( "__NAS_RELEASE_GUARD_NO_EXCLUDE__" )
  local root_count=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --glob)
        [[ $# -ge 2 ]] || fail "missing value for --glob"
        if [[ "$2" == !* ]]; then
          excludes+=( "${2#!}" )
        fi
        shift 2
        ;;
      --*)
        fail "grep fallback does not support guard option: $1"
        ;;
      *)
        roots+=( "$1" )
        root_count=$((root_count + 1))
        shift
        ;;
    esac
  done

  (( root_count > 0 )) || fail "release guard scan has no roots"

  local found=1
  local file rel ex prefix out
  while IFS= read -r -d '' file; do
    rel="${file#$ROOT_DIR/}"
    [[ "$rel" == .git/* || "$rel" == */.git/* ]] && continue
    [[ "$rel" == */build/* || "$rel" == */dist/* || "$rel" == */node_modules/* ]] && continue
    perl -e 'exit((-T shift) ? 0 : 1)' "$file" 2>/dev/null || continue
    for ex in "${excludes[@]}"; do
      [[ "$ex" == "__NAS_RELEASE_GUARD_NO_EXCLUDE__" ]] && continue
      if [[ "$ex" == *"/**/"* ]]; then
        prefix="${ex%%/**}"
        suffix="${ex#${prefix}/**/}"
        [[ "$rel" == "$prefix"/* && "${rel#$prefix/}" == $suffix ]] && continue 2
      elif [[ "$ex" == *"/**" ]]; then
        prefix="${ex%/**}"
        [[ "$rel" == "$prefix"/* ]] && continue 2
      elif [[ "$rel" == $ex || "$file" == "$ROOT_DIR/$ex" ]]; then
        continue 2
      fi
    done
    out="$(PATTERN="$pattern" perl -ne 'BEGIN { $p = $ENV{"PATTERN"} } print "$ARGV:$.:$_" if /$p/' "$file")"
    if [[ -n "$out" ]]; then
      printf '%s\n' "$out"
      found=0
    fi
  done < <(find "${roots[@]}" -type f -print0)

  return "$found"
}

file_has_regex() {
  local pattern="$1"
  local file="$2"

  [[ -f "$file" ]] || return 1
  if command -v rg >/dev/null 2>&1; then
    rg -q "$pattern" "$file"
    return $?
  fi

  perl -e 'exit((-T shift) ? 0 : 1)' "$file" 2>/dev/null || return 1
  PATTERN="$pattern" perl -ne 'BEGIN { $p = $ENV{"PATTERN"}; $found = 0 } if (/$p/) { $found = 1; last } END { exit($found ? 0 : 1) }' "$file"
}

# The AI model root is owned by nas-config at runtime and seeded by
# build_package/scripts/nas-path-defaults.sh during install packaging. Keep it
# out of runtime env files, compose files, and ad-hoc installers.
if scan_regex '/opt/nas/system/nas-ai/models|/opt/nas/system/nas-ai/workspace|/data/tank/system/nas-ai/models|/data/tank/system/nas-ai/workspace' \
  "$ROOT_DIR/build_package" \
  "$ROOT_DIR/server-data-service/ai-system" \
  "$ROOT_DIR/server-data-service/nas-mm-gateway/configs" \
  "$ROOT_DIR/server-data-service/nas-mm-modules" \
  --glob '!build_package/output/**' \
  --glob '!build_package/scripts/nas-path-defaults.sh' \
  --glob '!build_package/scripts/check_config_source_contracts.sh' \
  --glob '!build_package/README.md' \
  --glob '!output/**' \
  --glob '!scripts/nas-path-defaults.sh' \
  --glob '!scripts/check_config_source_contracts.sh' \
  --glob '!README.md' \
  --glob '!**/build_package/output/**' \
  --glob '!**/build_package/scripts/nas-path-defaults.sh' \
  --glob '!**/build_package/scripts/check_config_source_contracts.sh' \
  --glob '!**/build_package/README.md' \
  --glob '!server-data-service/ai-system/MODEL_RUNTIME.md' \
  --glob '!server-data-service/nas-mm-modules/face-model-service/README.md' \
  --glob '!**/server-data-service/ai-system/MODEL_RUNTIME.md' \
  --glob '!**/server-data-service/nas-mm-modules/face-model-service/README.md'; then
  fail "AI model/workspace host paths must come from nas-path-defaults.sh or nas-config"
fi

if scan_regex 'nats://127\.0\.0\.1:4222|http://127\.0\.0\.1:6333|^\s*NATS_URL=' \
  "$ROOT_DIR/server-data-service/ai-system" \
  --glob '!server-data-service/ai-system/MODEL_RUNTIME.md'; then
  fail "AI runtime must read NATS/Qdrant from /etc/nas/nas.env or nas-config, not localhost fallbacks"
fi

if scan_regex '^\s*QDRANT_URL=' \
  "$ROOT_DIR/build_package/urls.env" \
  "$ROOT_DIR/build_package/urls.example.env" \
  "$ROOT_DIR/build_package/urls.pinned.env" \
  "$ROOT_DIR/build_package/prepare_bundle.sh"; then
  fail "build-package Qdrant archive source must use QDRANT_ARCHIVE_URL; QDRANT_URL is reserved for the running Qdrant HTTP endpoint"
fi

if scan_regex '/run/nas/' \
  "$ROOT_DIR/server-data-service/nas-mm-gateway/configs/index.module-configs.full.json"; then
  fail "MM module socket contracts must be relative to NAS_RUN_DIR in index.module-configs.full.json"
fi

if scan_regex 'NAS_(NATS|QDRANT)_URL[[:space:]]*:' \
  "$ROOT_DIR/build_package/mm_docker/install-mm-docker.sh"; then
  fail "MM Docker compose generation must not inject NATS/Qdrant URLs through environment"
fi

if ! file_has_regex 'AI_INSTALL_SYSTEMD_START_MODE=defer' "$ROOT_DIR/build_package/install.sh"; then
  fail "offline installer must defer AI systemd service start until start_services"
fi

if ! file_has_regex 'START_MODE=.*AI_INSTALL_SYSTEMD_START_MODE' "$ROOT_DIR/server-data-service/ai-system/scripts/install-systemd.sh"; then
  fail "AI systemd installer must support deferred service start"
fi

if ! file_has_regex '^AI_LLM_BUILD_LOCAL=1$' "$ROOT_DIR/server-data-service/ai-system/config/runtime.env"; then
  fail "full AI runtime must default to local LLM image build"
fi

for timeout_contract in \
  '^AI_OVMS_UPSTREAM_CHAT_TIMEOUT_S=420$' \
  '^AI_OVMS_WORKER_TASK_TIMEOUT_S=450$' \
  '^AI_OVMS_GATEWAY_REQUEST_TIMEOUT_S=480$' \
  '^AI_OVMS_LOCAL_CHAT_TIMEOUT_MS=510000$' \
  '^AI_OVMS_AGENT_RUN_TIMEOUT_MS=900000$' \
  '^AI_OVMS_AGENT_FINALIZATION_RESERVE_MS=120000$'; do
  if ! file_has_regex "$timeout_contract" "$ROOT_DIR/build_package/intel-ovms/ovms.env"; then
    fail "Intel OVMS timeout contract is incomplete: $timeout_contract"
  fi
done

if ! file_has_regex 'AI_AGENT_RUN_TIMEOUT_MS' "$ROOT_DIR/build_package/install.sh"; then
  fail "offline installer must persist the agent run timeout"
fi

if scan_regex 'NAS_DOCKER_REGISTRY_ORIGIN_IP|managed docker registry origin|configure_docker_registry_origin_host' \
  "$ROOT_DIR/build_package" \
  --glob '!build_package/output/**' \
  --glob '!build_package/scripts/check_config_source_contracts.sh' \
  --glob '!**/check_config_source_contracts.sh' \
  --glob '!scripts/check_config_source_contracts.sh'; then
  fail "installer must not rewrite host resolution for Docker registry access"
fi

if ! file_has_regex 'verify_docker_registry_pull_contract' "$ROOT_DIR/build_package/install.sh"; then
  fail "installer must verify Docker registry pull contract through the normal registry hostname"
fi

if ! SOURCE_PROFILE=cn bash -c '
  source "$1"
  apply_source_profile_defaults
  [[ "$NAS_DOCKERHUB_IMAGE_PREFIX" == "" ]] &&
  [[ "$NAS_DOCKERHUB_FALLBACK_IMAGE_PREFIX" == "docker1.nexusgen.one/dockerhub" ]] &&
  [[ "$MM_DOCKER_DEBIAN_IMAGE" == "debian:bookworm-slim" ]] &&
  [[ "$MM_DOCKER_PYTHON_IMAGE" == "python:3.11-slim" ]] &&
  [[ "$AI_LLM_BUILD_BASE_IMAGE" == "ubuntu:24.04" ]] &&
  [[ "$AI_EMBED_IMAGE" == "michaelf34/infinity:latest-cpu" ]] &&
  [[ "$AGENT_TOOLS_SYSTEM_BASE_IMAGE" == "node:20-bookworm-slim" ]]
' _ "$ROOT_DIR/build_package/scripts/source-profile.sh"; then
  fail "cn source profile must keep Docker Hub image names primary and use Harbor only as fallback"
fi

if ! file_has_regex 'MM_DOCKER_SERVICE_START_MODE=defer' "$ROOT_DIR/build_package/install.sh"; then
  fail "offline installer must defer MM Docker service start until start_services"
fi

if ! file_has_regex 'MM_DOCKER_SERVICE_START_MODE=.*defer' "$ROOT_DIR/build_package/mm_docker/install-mm-docker.sh"; then
  fail "MM Docker installer must support deferred service start"
fi

if file_has_regex 'systemctl restart nas-agent-tools-system\\.service' "$ROOT_DIR/build_package/install.sh"; then
  fail "agent-tools service must not restart during deploy; start it from start_services"
fi

if file_has_regex 'systemctl mask zfs-' "$ROOT_DIR/build_package/install.sh"; then
  fail "installer must not mask distribution-owned optional ZFS units"
fi

if scan_regex '"(listen_unix_socket|socket_path|mm_index_socket|file_gateway_socket|model_service_socket|doc_ocr_socket|face_pipeline_socket|animal_pipeline_socket)"[[:space:]]*:[[:space:]]*"/run/nas' \
  "$ROOT_DIR/server-data-service/nas-mm-modules" \
  --glob '!server-data-service/nas-mm-modules/**/*.go' \
  --glob '!server-data-service/nas-mm-modules/**/*.py' \
  --glob '!server-data-service/nas-mm-modules/**/vendor/**' \
  --glob '!**/*.go' \
  --glob '!**/*.py' \
  --glob '!**/vendor/**'; then
  fail "MM module local config socket fields must be relative to NAS_RUN_DIR"
fi

echo "[release-guard] config source contracts: clean"
