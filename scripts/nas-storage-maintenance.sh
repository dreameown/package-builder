#!/usr/bin/env bash
set -euo pipefail

CONFIG_PATH="${NAS_STORAGED_CONFIG_PATH:-/etc/nas/nas_storaged.json}"
WEED_BIN="${NAS_STORAGE_MAINTENANCE_WEED_BIN:-/usr/local/bin/weed}"
LOG_DIR="${NAS_STORAGE_MAINTENANCE_LOG_DIR:-/var/log/nas/storage-maintenance}"
STATE_DIR="${NAS_STORAGE_MAINTENANCE_STATE_DIR:-/var/lib/nas/storage-maintenance}"
LOCK_FILE="${NAS_STORAGE_MAINTENANCE_LOCK_FILE:-/run/nas-storage-maintenance.lock}"
VACUUM_THRESHOLD="${NAS_SEAWEEDFS_VACUUM_THRESHOLD:-0.30}"
VACUUM_ENABLED="${NAS_SEAWEEDFS_VACUUM_ENABLED:-1}"
ZFS_SCRUB_ENABLED="${NAS_ZFS_SCRUB_ENABLED:-1}"
ZFS_SCRUB_INTERVAL_DAYS="${NAS_ZFS_SCRUB_INTERVAL_DAYS:-30}"
MODE="${1:-run}"

case "$MODE" in
  --help|-h|help)
    echo "usage: nas-storage-maintenance [run|seaweed-vacuum|zfs-scrub]"
    exit 0
    ;;
esac

mkdir -p "$LOG_DIR" "$STATE_DIR"
LOG_FILE="$LOG_DIR/$(date +%F).log"

log() {
  echo "[$(date '+%Y-%m-%dT%H:%M:%S%z')] $*" | tee -a "$LOG_FILE"
}

warn() {
  echo "[$(date '+%Y-%m-%dT%H:%M:%S%z')][warn] $*" | tee -a "$LOG_FILE" >&2
}

if command -v flock >/dev/null 2>&1; then
  exec 9>"$LOCK_FILE"
  flock -n 9 || exit 0
fi

json_pools() {
  if [[ ! -f "$CONFIG_PATH" ]]; then
    return 0
  fi
  python3 - "$CONFIG_PATH" <<'PY'
import json
import sys

path = sys.argv[1]
with open(path, "r", encoding="utf-8") as f:
    cfg = json.load(f)
for p in cfg.get("pools") or []:
    if p.get("enabled") is False:
        continue
    pool_id = str(p.get("id") or "").strip()
    root_dir = str(p.get("root_dir") or "").strip()
    ports = p.get("ports") or {}
    master = int(ports.get("master") or 0)
    filer = int(ports.get("filer") or 0)
    volume_free_warn = int(p.get("volume_free_warn") or 2)
    if pool_id and root_dir and master > 0:
        print("\t".join([pool_id, root_dir, str(master), str(filer), str(volume_free_warn)]))
PY
}

run_seaweed_volume_capacity_check() {
  local any=0
  while IFS=$'\t' read -r pool_id root_dir master_port filer_port volume_free_warn; do
    [[ -n "${pool_id:-}" ]] || continue
    any=1
    local master_url="http://127.0.0.1:${master_port}/dir/status"
    local warn_at="${volume_free_warn:-2}"
    python3 - "$pool_id" "$master_url" "$warn_at" >>"$LOG_FILE" 2>&1 <<'PY' || warn "SeaweedFS capacity check failed pool=${pool_id}"
import json
import sys
import urllib.request

pool_id = sys.argv[1]
master_url = sys.argv[2]
warn_at = int(sys.argv[3])

with urllib.request.urlopen(master_url, timeout=5) as resp:
    doc = json.loads(resp.read().decode("utf-8"))

warnings = []

def walk(node, path):
    if isinstance(node, dict):
        has_capacity = "Max" in node and ("Volumes" in node or "EcShards" in node)
        if has_capacity:
            max_count = int(node.get("Max") or 0)
            volumes = int(node.get("Volumes") or 0)
            ec_shards = int(node.get("EcShards") or 0)
            free = max_count - volumes - ec_shards
            if max_count > 0 and free <= warn_at:
                url = str(node.get("Url") or node.get("PublicUrl") or "/".join(path) or "unknown")
                warnings.append((url, free, max_count, volumes, ec_shards))
        for key, value in node.items():
            walk(value, path + [str(key)])
    elif isinstance(node, list):
        for idx, value in enumerate(node):
            walk(value, path + [str(idx)])

walk(doc, [])
if warnings:
    for url, free, max_count, volumes, ec_shards in warnings:
        print(f"[seaweed-capacity][warn] pool={pool_id} volume_node={url} free={free} max={max_count} volumes={volumes} ec_shards={ec_shards} threshold={warn_at}")
else:
    print(f"[seaweed-capacity] pool={pool_id} ok threshold={warn_at}")
PY
  done < <(json_pools)

  if [[ "$any" == "0" ]]; then
    log "no enabled SeaweedFS pools found in $CONFIG_PATH"
  fi
}

run_seaweed_vacuum() {
  [[ "$VACUUM_ENABLED" == "1" ]] || {
    log "SeaweedFS vacuum disabled"
    return 0
  }
  if [[ ! -x "$WEED_BIN" ]]; then
    warn "weed binary not executable: $WEED_BIN"
    return 0
  fi
  if [[ ! -f "$CONFIG_PATH" ]]; then
    warn "storaged config missing: $CONFIG_PATH"
    return 0
  fi

  local any=0
  while IFS=$'\t' read -r pool_id root_dir master_port filer_port volume_free_warn; do
    [[ -n "${pool_id:-}" ]] || continue
    any=1
    local master="127.0.0.1:${master_port}"
    log "SeaweedFS vacuum start pool=${pool_id} master=${master} threshold=${VACUUM_THRESHOLD}"
    if printf 'volume.vacuum -garbageThreshold=%s\n' "$VACUUM_THRESHOLD" \
      | "$WEED_BIN" shell -master="$master" >>"$LOG_FILE" 2>&1; then
      log "SeaweedFS vacuum finished pool=${pool_id}"
    else
      warn "SeaweedFS vacuum failed pool=${pool_id}; check service and master port"
    fi
  done < <(json_pools)

  if [[ "$any" == "0" ]]; then
    log "no enabled SeaweedFS pools found in $CONFIG_PATH"
  fi
}

zpool_for_root() {
  local root_dir="$1"
  if ! command -v zfs >/dev/null 2>&1; then
    return 1
  fi
  zfs list -H -o name,mountpoint 2>/dev/null \
    | awk -v mp="$root_dir" '$2 == mp { split($1, a, "/"); print a[1]; exit }'
}

scrub_recent_enough() {
  local pool="$1"
  local marker="$STATE_DIR/zpool-${pool}.scrub.last"
  [[ "$ZFS_SCRUB_INTERVAL_DAYS" =~ ^[0-9]+$ ]] || return 1
  (( ZFS_SCRUB_INTERVAL_DAYS > 0 )) || return 1
  [[ -f "$marker" ]] || return 1
  local now last max_age
  now="$(date +%s)"
  last="$(stat -c %Y "$marker" 2>/dev/null || echo 0)"
  max_age=$((ZFS_SCRUB_INTERVAL_DAYS * 86400))
  (( now - last < max_age ))
}

zpool_scan_in_progress() {
  local pool="$1"
  zpool status "$pool" 2>/dev/null | grep -Eq 'scrub in progress|resilver in progress'
}

run_zfs_scrub() {
  [[ "$ZFS_SCRUB_ENABLED" == "1" ]] || {
    log "ZFS scrub disabled"
    return 0
  }
  if ! command -v zpool >/dev/null 2>&1 || ! command -v zfs >/dev/null 2>&1; then
    log "ZFS tools not installed; skip scrub"
    return 0
  fi

  local seen_pools=""
  while IFS=$'\t' read -r pool_id root_dir master_port filer_port volume_free_warn; do
    [[ -n "${root_dir:-}" ]] || continue
    local pool
    pool="$(zpool_for_root "$root_dir" || true)"
    [[ -n "$pool" ]] || continue
    case " $seen_pools " in
      *" $pool "*) continue ;;
    esac
    seen_pools="${seen_pools} ${pool}"

    log "ZFS status pool=${pool}"
    zpool list -o name,size,alloc,free,frag,cap,health "$pool" >>"$LOG_FILE" 2>&1 || true

    if scrub_recent_enough "$pool"; then
      log "ZFS scrub recently started pool=${pool}; interval=${ZFS_SCRUB_INTERVAL_DAYS}d"
      continue
    fi
    if zpool_scan_in_progress "$pool"; then
      log "ZFS scrub/resilver already in progress pool=${pool}"
      continue
    fi
    log "ZFS scrub start pool=${pool}"
    if zpool scrub "$pool" >>"$LOG_FILE" 2>&1; then
      : > "$STATE_DIR/zpool-${pool}.scrub.last"
      log "ZFS scrub queued pool=${pool}"
    else
      warn "ZFS scrub failed to start pool=${pool}"
    fi
  done < <(json_pools)
}

case "$MODE" in
  run|"")
    log "storage maintenance begin"
    run_seaweed_volume_capacity_check
    run_seaweed_vacuum
    run_zfs_scrub
    log "storage maintenance end"
    ;;
  seaweed-vacuum)
    run_seaweed_vacuum
    ;;
  zfs-scrub)
    run_zfs_scrub
    ;;
  *)
    echo "usage: nas-storage-maintenance [run|seaweed-vacuum|zfs-scrub]" >&2
    exit 2
    ;;
esac
