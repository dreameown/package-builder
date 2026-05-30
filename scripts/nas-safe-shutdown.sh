#!/usr/bin/env bash
set -u

# Gracefully quiesce NAS services before systemd tears down storage, Docker,
# NATS, or vector/index state. This script is safe to run manually and is also
# bound to nas-safe-shutdown.service ExecStop during poweroff/reboot/halt.

UNIT_TIMEOUT_S="${NAS_SHUTDOWN_UNIT_TIMEOUT_S:-120}"
SYSTEM_SHUTTING_DOWN=0

log() {
  echo "[nas-safe-shutdown] $*"
}

warn() {
  echo "[nas-safe-shutdown][warn] $*" >&2
}

have_systemd() {
  [[ -d /run/systemd/system ]] && command -v systemctl >/dev/null 2>&1
}

unit_known() {
  local unit="$1"
  systemctl cat "$unit" >/dev/null 2>&1 || systemctl status "$unit" >/dev/null 2>&1
}

system_is_shutting_down() {
  systemctl is-system-running 2>/dev/null | grep -qx 'stopping' && return 0
  systemctl list-jobs --no-legend --no-pager 2>/dev/null \
    | awk '{print $2}' \
    | grep -Eq '^(shutdown|reboot|halt|kexec)\.target$'
}

stop_units() {
  local label="$1"
  shift || true

  local units=()
  local unit
  for unit in "$@"; do
    [[ -n "$unit" ]] || continue
    unit_known "$unit" || continue
    units+=( "$unit" )
  done

  (( ${#units[@]} > 0 )) || return 0

  if (( SYSTEM_SHUTTING_DOWN )); then
    log "queueing ${label} stop during shutdown: ${units[*]}"
    if ! systemctl stop --no-block "${units[@]}"; then
      warn "failed to queue stop for ${label}: ${units[*]}"
    fi
    return 0
  fi

  log "stopping ${label}: ${units[*]}"
  if ! timeout "${UNIT_TIMEOUT_S}" systemctl stop "${units[@]}"; then
    warn "timeout or failure while stopping ${label}: ${units[*]}"
  fi
}

list_units() {
  local pattern="$1"
  {
    systemctl list-units --all --no-legend --no-pager "$pattern" 2>/dev/null | awk '{print $1}'
    systemctl list-unit-files --no-legend --no-pager "$pattern" 2>/dev/null | awk '{print $1}'
  } | awk 'NF && !seen[$1]++ {print $1}'
}

stop_pm2_apps() {
  command -v pm2 >/dev/null 2>&1 || return 0

  local apps=(
    nexusgen-edge-proxy
    nas-backend
  )
  local app
  for app in "${apps[@]}"; do
    pm2 describe "$app" >/dev/null 2>&1 || continue
    log "stopping pm2 app: $app"
    pm2 stop "$app" >/dev/null 2>&1 || warn "pm2 stop failed: $app"
  done
  pm2 save --force >/dev/null 2>&1 || true
}

main() {
  if ! have_systemd; then
    warn "systemd is not available; running sync only"
    sync
    return 0
  fi

  log "starting graceful shutdown sequence"
  if system_is_shutting_down; then
    SYSTEM_SHUTTING_DOWN=1
    log "system shutdown detected; queueing systemctl stop requests without waiting"
  fi

  stop_pm2_apps

  stop_units "front door services" \
    nas-file-gateway.service \
    nas-playback-control.service \
    nas-user.service

  mapfile -t index_units < <(list_units 'nas-index*.service')
  stop_units "legacy nas-index services" "${index_units[@]:-}"

  stop_units "multimodal index stack" \
    nas-mm-docker.service

  stop_units "AI workers/runtime" \
    nas-ai-worker-gpu.service \
    nas-ai-worker-cpu.service \
    nas-ai-gateway.service \
    nas-ai-runtime-watchdog.service \
    nas-ai-runtime.service

  # Keep queue/vector stores alive until index writers have stopped.
  stop_units "queue and vector stores" \
    nas-infra-qdrant.service \
    nas-infra-nats.service

  mapfile -t seaweed_mount_units < <(list_units 'seaweedfs-*-mount.service')
  stop_units "SeaweedFS mounts" "${seaweed_mount_units[@]:-}"

  mapfile -t seaweed_service_units < <(list_units 'seaweedfs-*.service' | grep -v -- '-mount\.service$' || true)
  stop_units "SeaweedFS servers" "${seaweed_service_units[@]:-}"

  mapfile -t seaweed_target_units < <(list_units 'seaweedfs-*.target')
  stop_units "SeaweedFS targets" "${seaweed_target_units[@]:-}"

  stop_units "root control plane" \
    nas-root.service

  log "syncing filesystem buffers"
  sync
  log "graceful shutdown sequence complete"
}

main "$@"
