#!/usr/bin/env bash
set -euo pipefail

env_file="${NAS_ENV_FILE:-/etc/nas/nas.env}"
if [[ -f "$env_file" ]]; then
  # shellcheck source=/dev/null
  source "$env_file"
fi

mode="${NAS_WORKSPACE_CLEANUP_MODE:-1}"
ttl_seconds="${NAS_WORKSPACE_CLEANUP_TTL_SECONDS:-86400}"
workspace_root="${NAS_DOCKER_WORKSPACE_ROOT:-/var/lib/nas/workspaces}"

if [[ "$mode" == "0" ]]; then
  echo "[nas-workspace-cleanup] disabled: mode=0"
  exit 0
fi
if [[ "$mode" != "1" ]]; then
  echo "[nas-workspace-cleanup] unsupported mode: $mode" >&2
  exit 2
fi
if ! [[ "$ttl_seconds" =~ ^[0-9]+$ ]] || (( ttl_seconds < 3600 )); then
  echo "[nas-workspace-cleanup] invalid ttl seconds: $ttl_seconds" >&2
  exit 2
fi

ttl_minutes=$((ttl_seconds / 60))
if (( ttl_minutes < 60 )); then
  ttl_minutes=60
fi

canonical_path() {
  python3 - "$1" <<'PY'
import os
import sys

print(os.path.abspath(os.path.normpath(sys.argv[1])))
PY
}

root="$(canonical_path "$workspace_root")"
if [[ -z "$root" || "$root" == "/" ]]; then
  echo "[nas-workspace-cleanup] unsafe workspace root: $workspace_root" >&2
  exit 2
fi

path_is_inside_root() {
  local target="$1"
  [[ "$target" != "$root" && "$target"/ == "$root"/* ]]
}

default_agent_home="$root/intelligent-agent"
candidates=(
  "${NEXUSGEN_AGENT_WORKSPACE_DIR:-$default_agent_home/workspaces}"
  "${NEXUSGEN_AGENT_ATTACHMENT_DIR:-$default_agent_home/attachments}"
  "${NEXUSGEN_GENERATED_DIR:-$default_agent_home/generated}"
  "${NAS_WEB_GENERATED_DIR:-$default_agent_home/generated}"
  "${PPTX_OUTPUT_DIR:-$default_agent_home/generated}"
  "${DOCX_OUTPUT_DIR:-$default_agent_home/generated}"
  "${EXCEL_OUTPUT_DIR:-$default_agent_home/generated}"
  "$root/system"
)

seen_dirs="
"

for raw_dir in "${candidates[@]}"; do
  [[ -n "$raw_dir" ]] || continue
  dir="$(canonical_path "$raw_dir")"
  case "$seen_dirs" in
    *"
$dir
"*) continue ;;
  esac
  seen_dirs="${seen_dirs}${dir}
"

  if ! path_is_inside_root "$dir"; then
    echo "[nas-workspace-cleanup] skip outside workspace root: $dir"
    continue
  fi
  if [[ ! -d "$dir" ]]; then
    echo "[nas-workspace-cleanup] skip missing dir: $dir"
    continue
  fi

  echo "[nas-workspace-cleanup] clean dir=$dir ttl_seconds=$ttl_seconds"
  find "$dir" -xdev -mindepth 1 \( -type f -o -type l \) -mmin +"$ttl_minutes" -print -delete
  find "$dir" -xdev -depth -mindepth 1 -type d -mmin +"$ttl_minutes" -empty -print -delete
done

echo "[nas-workspace-cleanup] done"
