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
  local -a excludes=()
  local roots_count=0
  local excludes_count=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --glob)
        [[ $# -ge 2 ]] || fail "missing value for --glob"
        if [[ "$2" == !* ]]; then
          excludes+=( "${2#!}" )
          excludes_count=$((excludes_count + 1))
        fi
        shift 2
        ;;
      --*)
        fail "grep fallback does not support guard option: $1"
        ;;
      *)
        roots+=( "$1" )
        roots_count=$((roots_count + 1))
        shift
        ;;
    esac
  done

  (( roots_count > 0 )) || fail "release guard scan has no roots"

  local found=1
  local file rel ex prefix out
  while IFS= read -r -d '' file; do
    rel="${file#$ROOT_DIR/}"
    [[ "$rel" == .git/* || "$rel" == */.git/* ]] && continue
    [[ "$rel" == */build/* || "$rel" == */dist/* || "$rel" == */node_modules/* ]] && continue
    perl -e 'exit((-T shift) ? 0 : 1)' "$file" 2>/dev/null || continue
    if (( excludes_count > 0 )); then
      for ex in "${excludes[@]}"; do
        if [[ "$ex" == */** ]]; then
          prefix="${ex%/**}"
          [[ "$rel" == "$prefix"/* ]] && continue 2
        elif [[ "$rel" == $ex ]]; then
          continue 2
        fi
      done
    fi
    out="$(PATTERN="$pattern" perl -ne 'BEGIN { $p = $ENV{"PATTERN"} } print "$ARGV:$.:$_" if /$p/' "$file")"
    if [[ -n "$out" ]]; then
      printf '%s\n' "$out"
      found=0
    fi
  done < <(find "${roots[@]}" -type f -print0)

  return "$found"
}

for file in \
  "$ROOT_DIR/build_package/mm_docker/docker-compose.yml" \
  "$ROOT_DIR/build_package/mm_docker/docker-compose.dev-macos.yml" \
  "$ROOT_DIR/build_package/mm_docker/docker-compose.dev-macos-source.yml" \
  "$ROOT_DIR/build_package/package_mm_index_bundle.sh" \
  "$ROOT_DIR/build_package/mm_docker/rebuild-mm-images.sh" \
  "$ROOT_DIR/build_package/mm_docker/update-one-index-service.sh" \
  "$ROOT_DIR/build_package/mm_docker/install-mm-index.sh"; do
  [[ ! -e "$file" ]] || fail "forbidden MM Docker/compose artifact exists: ${file#$ROOT_DIR/}"
done

if scan_regex '^\s*EXPOSE\b' \
  "$ROOT_DIR/server-data-service" \
  "$ROOT_DIR/build_package" \
  "$ROOT_DIR/nas_all_in_one" \
  --glob '!build_package/output/**'; then
  fail "Dockerfile EXPOSE is forbidden in the release tree"
fi

if scan_regex '^\s*(ports|network_mode)\s*:|172\.17\.0\.1|host-gateway' \
  "$ROOT_DIR/build_package/agent-tools-system" \
  "$ROOT_DIR/build_package/mm_docker" \
  "$ROOT_DIR/server-data-service/nas-mm-gateway" \
  "$ROOT_DIR/server-data-service/nas-mm-modules" \
  --glob '!build_package/mm_docker/install-mm-docker.sh' \
  --glob '!build_package/output/**'; then
  fail "Docker published ports, host networking, or Docker host gateway aliases are forbidden"
fi

if scan_regex 'host-gateway' "$ROOT_DIR/build_package/mm_docker/install-mm-docker.sh" | grep -v 'nas-host:host-gateway'; then
  fail "Docker host gateway alias is only allowed as nas-host for SeaweedFS host-service access"
fi

if scan_regex '^\s*network_mode\s*:|host-gateway|172\.17\.0\.1|0\.0\.0\.0:|"\s*[0-9]+:[0-9]+' \
  "$ROOT_DIR/server-data-service/ai-system" \
  --glob '!server-data-service/ai-system/docker-compose.yml'; then
  fail "AI runtime may only publish model ports through explicit 127.0.0.1 bindings in docker-compose.yml"
fi

if scan_regex 'AI_UPSTREAM_CHAT_BASE_URL=http://llm-runtime|AI_UPSTREAM_EMBED_(CPU_|GPU_)?BASE_URL=http://embed-runtime' \
  "$ROOT_DIR/server-data-service/ai-system/config" \
  "$ROOT_DIR/server-data-service/ai-system/deploy/systemd" \
  "$ROOT_DIR/server-data-service/ai-system/scripts"; then
  fail "host systemd AI services must use host-loopback model runtime URLs, not Docker service DNS names"
fi

if scan_regex 'AI_GATEWAY_LISTEN|NAS_MM_GATEWAY_HTTP_BASE|127\.0\.0\.1:82/v1|:82/v1|127\.0\.0\.1:8100|localhost:8100|:8100|0\.0\.0\.0:191[0-9]+|DOC_OCR_BIND|DOC_POSTPROCESS_BIND|FACE_MODEL_BIND|ANIMAL_MODEL_BIND|DOC_POSTPROCESS_DOC_OCR_BASE_URL|module\.base_url' \
  "$ROOT_DIR/server-data-service" \
	  "$ROOT_DIR/build_package" \
	  "$ROOT_DIR/nexusgen1-rescue-clean" \
	  "$ROOT_DIR/nas_all_in_one" \
	  --glob '!build_package/output/**' \
	  --glob '!scripts/check_no_docker_tcp_contracts.sh' \
	  --glob '!check_no_docker_tcp_contracts.sh' \
	  --glob '!build_package/scripts/check_no_docker_tcp_contracts.sh'; then
  fail "forbidden Docker/MM TCP contract or fallback remains"
fi

echo "[release-guard] Docker/MM TCP contracts: clean"
