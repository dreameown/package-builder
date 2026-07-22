#!/usr/bin/env bash

NEXUSGEN_PNPM_CMD=()

validate_nexusgen_server_pnpm_contract() {
  local server_dir="$1"
  local required
  for required in \
    package.json \
    pnpm-lock.yaml \
    pnpm-workspace.yaml \
    patches/openclaw@2026.6.10.patch; do
    if [[ ! -f "$server_dir/$required" ]]; then
      echo "[pnpm-contract] required NexusGen server file missing: $server_dir/$required" >&2
      return 1
    fi
  done

  if ! grep -q '"packageManager"[[:space:]]*:[[:space:]]*"pnpm@10\.30\.3"' "$server_dir/package.json"; then
    echo "[pnpm-contract] NexusGen server packageManager must be pnpm@10.30.3" >&2
    return 1
  fi
  if ! awk '
    /^patchedDependencies:[[:space:]]*$/ { in_patches = 1; next }
    in_patches && /^[^[:space:]]/ { in_patches = 0 }
    in_patches && $1 == "openclaw@2026.6.10:" && $2 == "patches/openclaw@2026.6.10.patch" { found = 1 }
    END { exit(found ? 0 : 1) }
  ' "$server_dir/pnpm-workspace.yaml"; then
    echo "[pnpm-contract] NexusGen server workspace does not declare the OpenClaw patch" >&2
    return 1
  fi
  if ! awk '
    /^patchedDependencies:[[:space:]]*$/ { in_patches = 1; next }
    in_patches && /^[^[:space:]]/ { in_patches = 0; in_openclaw = 0 }
    in_patches && /^  [^[:space:]].*:[[:space:]]*$/ {
      in_openclaw = ($1 == "openclaw@2026.6.10:")
      next
    }
    in_openclaw && $1 == "hash:" && length($2) == 64 && $2 !~ /[^0-9a-f]/ { has_hash = 1 }
    in_openclaw && $1 == "path:" && $2 == "patches/openclaw@2026.6.10.patch" { has_path = 1 }
    END { exit(has_hash && has_path ? 0 : 1) }
  ' "$server_dir/pnpm-lock.yaml"; then
    echo "[pnpm-contract] NexusGen server lockfile is missing the OpenClaw patch hash/path" >&2
    return 1
  fi
}

resolve_nexusgen_pnpm_command() {
  local pnpm_version="$1"
  local fallback_root="$2"
  local npm_registry="$3"
  local bundled_pnpm

  if command -v corepack >/dev/null 2>&1 \
    && [[ "$(corepack "pnpm@$pnpm_version" --version 2>/dev/null || true)" == "$pnpm_version" ]]; then
    NEXUSGEN_PNPM_CMD=(corepack "pnpm@$pnpm_version")
    return 0
  fi

  command -v npm >/dev/null 2>&1 || {
    echo "[pnpm-contract] corepack unavailable and npm is not installed" >&2
    return 1
  }
  mkdir -p "$fallback_root"
  npm install \
    --prefix "$fallback_root" \
    "pnpm@$pnpm_version" \
    --registry "$npm_registry" \
    --no-audit \
    --no-fund
  bundled_pnpm="$fallback_root/node_modules/.bin/pnpm"
  if [[ ! -x "$bundled_pnpm" || "$($bundled_pnpm --version 2>/dev/null || true)" != "$pnpm_version" ]]; then
    echo "[pnpm-contract] failed to provision exact pnpm@$pnpm_version" >&2
    return 1
  fi
  NEXUSGEN_PNPM_CMD=("$bundled_pnpm")
}

run_nexusgen_pnpm() {
  if (( ${#NEXUSGEN_PNPM_CMD[@]} == 0 )); then
    echo "[pnpm-contract] NexusGen pnpm command was not resolved" >&2
    return 1
  fi
  "${NEXUSGEN_PNPM_CMD[@]}" "$@"
}
