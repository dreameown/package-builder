#!/usr/bin/env bash
# Layout for SeaweedFS under /tank — only AFTER data is mounted.
#
# Does NOT mkdir under /tank when /tank is still empty on rootfs (would block ZFS wizard).
#
# Order:
#   1) If ZFS pool INIT_TANK_ZPOOL exists: zfs create child datasets (mountpoints apply on import/mount).
#   2) Else if /tank is already a mountpoint: mkdir seaweed dirs (e.g. ext4 bind mount).
#   3) Else: skip (admin runs again after storage/ZFS first-boot).
#
# Env:
#   INIT_TANK_ZPOOL   zpool name (default: tank)
#   INIT_TANK_SKIP_ZFS  1 = never zfs create
#   INIT_TANK_ZFS_PROPS  0 = do not tune dataset properties
set -euo pipefail

ZPOOL="${INIT_TANK_ZPOOL:-tank}"
SKIP_ZFS="${INIT_TANK_SKIP_ZFS:-0}"
TUNE_ZFS_PROPS="${INIT_TANK_ZFS_PROPS:-1}"

log() { echo "[init-tank] $*"; }
warn() { echo "[init-tank][warn] $*" >&2; }

mkdir_p() {
  local d
  for d in "$@"; do
    mkdir -p "$d"
    chmod 0755 "$d" 2>/dev/null || true
  done
}

# True when something is mounted exactly at /tank (not "path under /" on rootfs).
tank_root_is_mountpoint() {
  if ! [[ -e /tank ]]; then
    return 1
  fi
  if command -v mountpoint >/dev/null 2>&1; then
    mountpoint -q /tank 2>/dev/null && return 0
    return 1
  fi
  local mp
  mp="$(findmnt -n -o TARGET --target /tank 2>/dev/null | head -n1 || true)"
  [[ "$mp" == /tank ]]
}

zfs_have_pool() {
  command -v zfs >/dev/null 2>&1 && command -v zpool >/dev/null 2>&1 || return 1
  zpool list -H -o name "$ZPOOL" >/dev/null 2>&1
}

zfs_ensure_ds() {
  local name="$1" mountpoint="$2"
  shift 2
  local full="${ZPOOL}/${name}"
  if zfs list -H -o name "$full" >/dev/null 2>&1; then
    log "zfs dataset exists: $full"
  else
    log "zfs create $full -> $mountpoint"
    zfs create -o mountpoint="$mountpoint" "$full"
  fi
  if [[ "$TUNE_ZFS_PROPS" == "1" ]]; then
    zfs_set_props "$full" "$@"
  fi
}

zfs_set_props() {
  local full="$1"
  shift
  local prop
  for prop in "$@"; do
    [[ -n "$prop" ]] || continue
    if zfs set "$prop" "$full" >/dev/null 2>&1; then
      log "zfs set $full $prop"
    else
      warn "zfs set failed: $full $prop"
    fi
  done
}

main() {
  if [[ "$SKIP_ZFS" != "1" ]] && zfs_have_pool; then
    # Parent carries safe defaults. Child datasets are split by IO pattern:
    # - vol: large append/read volume data, prefer large records.
    # - filer/master: metadata DB and raft-like state, prefer smaller records.
    zfs_ensure_ds seaweedfs /tank/seaweedfs \
      compression=lz4 atime=off xattr=sa acltype=posixacl dnodesize=auto
    zfs_ensure_ds seaweedfs/vol /tank/seaweedfs/vol \
      compression=lz4 atime=off xattr=sa acltype=posixacl recordsize=1M logbias=throughput
    zfs_ensure_ds seaweedfs/filer /tank/seaweedfs/filer \
      compression=lz4 atime=off xattr=sa acltype=posixacl recordsize=16K logbias=latency
    zfs_ensure_ds seaweedfs/master /tank/seaweedfs/master \
      compression=lz4 atime=off xattr=sa acltype=posixacl recordsize=128K logbias=latency
    zpool set autotrim=on "$ZPOOL" >/dev/null 2>&1 || warn "zpool autotrim not supported or failed for ${ZPOOL}"
    log "zfs datasets ensured under pool ${ZPOOL}"
    return 0
  fi

  if [[ "$SKIP_ZFS" == "1" ]]; then
    log "INIT_TANK_SKIP_ZFS=1: skip zfs create"
  fi

  if tank_root_is_mountpoint; then
    mkdir_p \
      /tank/seaweedfs/filer \
      /tank/seaweedfs/master \
      /tank/seaweedfs/vol
    log "created dirs under mounted /tank"
    return 0
  fi

  warn "skip /tank layout: /tank is not a mountpoint and pool '${ZPOOL}' not imported (avoid mkdir on rootfs before ZFS wizard). Re-run after: zpool import + mount, or bind-mount /tank."
  return 0
}

main "$@"
