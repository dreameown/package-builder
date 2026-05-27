#!/usr/bin/env bash
set -euo pipefail

LOG_DIR="${NAS_SYSTEM_SNAPSHOT_LOG_DIR:-/var/log/nas/system-snapshot}"
RETENTION_DAYS="${NAS_SYSTEM_SNAPSHOT_RETENTION_DAYS:-14}"
CMD_TIMEOUT_S="${NAS_SYSTEM_SNAPSHOT_CMD_TIMEOUT_S:-20}"
TOP_N="${NAS_SYSTEM_SNAPSHOT_TOP_N:-30}"
JOURNAL_SINCE="${NAS_SYSTEM_SNAPSHOT_JOURNAL_SINCE:-10 minutes ago}"
DOCKER_LOG_SINCE="${NAS_SYSTEM_SNAPSHOT_DOCKER_LOG_SINCE:-10m}"
LOCK_FILE="${NAS_SYSTEM_SNAPSHOT_LOCK_FILE:-/run/nas-system-snapshot.lock}"
MODE="${1:-sample}"

mkdir -p "$LOG_DIR"
out="$LOG_DIR/$(date +%F).log"

if command -v flock >/dev/null 2>&1; then
  exec 9>"$LOCK_FILE"
  flock -n 9 || exit 0
fi

timeout_cmd() {
  local timeout_s="$1"
  shift
  if command -v timeout >/dev/null 2>&1; then
    timeout "$timeout_s" "$@"
  else
    "$@"
  fi
}

date_iso() {
  date '+%Y-%m-%dT%H:%M:%S%z'
}

section() {
  local title="$1"
  shift
  {
    echo
    echo "----- ${title} -----"
    timeout_cmd "$CMD_TIMEOUT_S" "$@" 2>&1 || echo "[snapshot][warn] command failed: $*"
  } >> "$out"
}

shell_section() {
  local title="$1"
  local script="$2"
  section "$title" bash -lc "$script"
}

append_header() {
  {
    echo
    echo "================================================================================"
    echo "snapshot_ts=$(date_iso)"
    echo "hostname=$(hostname 2>/dev/null || true)"
    echo "kernel=$(uname -a 2>/dev/null || true)"
    echo "uptime=$(uptime 2>/dev/null || true)"
    echo "================================================================================"
  } >> "$out"
}

cleanup_old_logs() {
  if [[ "$RETENTION_DAYS" =~ ^[0-9]+$ ]] && (( RETENTION_DAYS > 0 )); then
    find "$LOG_DIR" -type f -name '*.log' -mtime +"$RETENTION_DAYS" -delete 2>/dev/null || true
  fi
}

create_bundle() {
  local ts bundle_tmp bundle
  ts="$(date '+%Y%m%d-%H%M%S')"
  bundle_tmp="/tmp/nas-diagnostics-${ts}.tar.gz"
  bundle="$LOG_DIR/nas-diagnostics-${ts}.tar.gz"
  tar -czf "$bundle_tmp" -C "$LOG_DIR" . 2>/dev/null \
    || {
      echo "[snapshot][warn] failed to create diagnostics bundle" >&2
      rm -f "$bundle_tmp"
      return 1
    }
  mv "$bundle_tmp" "$bundle"
  echo "$bundle"
}

append_header

shell_section "quick health summary" '
echo "[load]"; cat /proc/loadavg 2>/dev/null || true
echo "[memory]"; free -h 2>/dev/null || true
echo "[swap]"; swapon --show 2>/dev/null || true
echo "[failed systemd units]"; systemctl --failed --no-pager 2>/dev/null || true
echo "[oom/kernel errors]"; journalctl -k -p warning..alert --since "'"$JOURNAL_SINCE"'" --no-pager -n 80 2>/dev/null || true
'

shell_section "cpu memory pressure" '
echo "[vmstat]"; vmstat 1 2 2>/dev/null || true
echo "[pressure]"; grep -H . /proc/pressure/{cpu,io,memory} 2>/dev/null || true
echo "[top rss processes]"; ps -eo pid,ppid,user,stat,pcpu,pmem,rss,vsz,etime,comm,args --sort=-rss 2>/dev/null | head -n '"$((TOP_N + 1))"'
echo "[top cpu processes]"; ps -eo pid,ppid,user,stat,pcpu,pmem,rss,vsz,etime,comm,args --sort=-pcpu 2>/dev/null | head -n '"$((TOP_N + 1))"'
'

shell_section "disk filesystem io" '
echo "[df blocks]"; df -hT 2>/dev/null || true
echo "[df inodes]"; df -ih 2>/dev/null || true
echo "[lsblk]"; lsblk -o NAME,TYPE,SIZE,FSTYPE,FSUSE%,MOUNTPOINTS,MODEL 2>/dev/null || true
echo "[findmnt]"; findmnt -rno TARGET,SOURCE,FSTYPE,OPTIONS 2>/dev/null | head -n 200 || true
if command -v iostat >/dev/null 2>&1; then echo "[iostat]"; iostat -xz 1 2; fi
if command -v zpool >/dev/null 2>&1; then echo "[zpool list]"; zpool list; echo "[zpool status]"; zpool status; fi
'

shell_section "network sockets" '
echo "[ip addr]"; ip -brief addr 2>/dev/null || true
echo "[ip route]"; ip route 2>/dev/null || true
echo "[socket summary]"; ss -s 2>/dev/null || true
echo "[listening tcp/udp]"; ss -lntup 2>/dev/null | head -n 240 || true
'

shell_section "systemd nas services" '
echo "[nas service states]"
systemctl list-units --type=service --all --no-pager 2>/dev/null | grep -Ei "nas|qdrant|nats|docker|containerd|seaweed|weed|nginx|pm2|frp|avahi" || true
echo
echo "[nas service resource counters]"
for s in $(systemctl list-units --type=service --all --no-legend --no-pager 2>/dev/null | awk "{print \$1}" | grep -Ei "^(nas|qdrant|nats|docker|containerd|seaweed|weed|nginx|pm2|frp|avahi)"); do
  echo "===$s==="
  systemctl show "$s" -p Id -p ActiveState -p SubState -p MainPID -p NRestarts -p MemoryCurrent -p CPUUsageNSec -p ExecMainStatus --no-pager 2>/dev/null || true
done
'

if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  shell_section "docker inventory and resources" '
echo "[docker ps]"
docker ps -a --format "table {{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}" 2>/dev/null || true
echo
echo "[docker stats]"
docker stats --no-stream --format "table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}\t{{.NetIO}}\t{{.BlockIO}}\t{{.PIDs}}" 2>/dev/null || true
echo
echo "[docker system df]"
docker system df 2>/dev/null || true
echo
echo "[container restart/oom state]"
for c in $(docker ps -a --format "{{.Names}}" 2>/dev/null); do
  docker inspect "$c" --format "{{.Name}} status={{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}} restart={{.RestartCount}} started={{.State.StartedAt}} finished={{.State.FinishedAt}}" 2>/dev/null || true
done
'

  shell_section "docker recent warnings" '
pattern="error|warn|panic|fatal|oom|killed|exception|traceback|failed|timeout"
for c in $(docker ps --format "{{.Names}}" 2>/dev/null); do
  echo "===$c==="
  docker logs --since "'"$DOCKER_LOG_SINCE"'" --tail 300 "$c" 2>&1 | grep -Eia "$pattern" | tail -n 80 || true
done
'
fi

shell_section "recent system journal warnings" '
journalctl -p warning..alert --since "'"$JOURNAL_SINCE"'" --no-pager -n 300 2>/dev/null || true
'

cleanup_old_logs

case "$MODE" in
  --bundle)
    create_bundle
    ;;
  --print-path)
    echo "$out"
    ;;
  sample|"")
    ;;
  *)
  echo "$out"
    ;;
esac
