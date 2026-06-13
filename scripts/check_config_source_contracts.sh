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

if scan_regex '/run/nas/' \
  "$ROOT_DIR/server-data-service/nas-mm-gateway/configs/index.module-configs.full.json"; then
  fail "MM module socket contracts must be relative to NAS_RUN_DIR in index.module-configs.full.json"
fi

if scan_regex 'NAS_(NATS|QDRANT)_URL[[:space:]]*:' \
  "$ROOT_DIR/build_package/mm_docker/install-mm-docker.sh"; then
  fail "MM Docker compose generation must not inject NATS/Qdrant URLs through environment"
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
