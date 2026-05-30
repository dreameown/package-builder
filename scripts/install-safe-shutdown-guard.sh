#!/usr/bin/env bash
set -euo pipefail

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "please run as root: sudo bash install-safe-shutdown-guard.sh" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GUARD_SRC="$SCRIPT_DIR/nas-safe-shutdown.sh"

if [[ ! -f "$GUARD_SRC" ]]; then
  echo "missing guard script: $GUARD_SRC" >&2
  exit 1
fi

install -m 0755 "$GUARD_SRC" /usr/local/sbin/nas-safe-shutdown

cat > /etc/systemd/system/nas-safe-shutdown.service <<'EOF'
[Unit]
Description=NAS Safe Shutdown Guard
Documentation=man:systemd.special(7)
DefaultDependencies=no
After=nas-file-gateway.service nas-playback-control.service nas-user.service nas-mm-docker.service nas-index-system.service nas-ai-worker-gpu.service nas-ai-worker-cpu.service nas-ai-gateway.service nas-ai-runtime.service nas-infra-qdrant.service nas-infra-nats.service nas-root.service docker.service
Before=shutdown.target reboot.target halt.target kexec.target
Conflicts=shutdown.target reboot.target halt.target kexec.target

[Service]
Type=oneshot
RemainAfterExit=yes
EnvironmentFile=-/etc/nas/nas.env
ExecStart=/bin/true
ExecStop=/usr/local/sbin/nas-safe-shutdown
TimeoutStopSec=600

[Install]
WantedBy=multi-user.target
EOF

install -d -m 0755 /etc/systemd/system/nas-safe-shutdown.service.d
cat > /etc/systemd/system/nas-safe-shutdown.service.d/10-fast-stop.conf <<'EOF'
[Service]
Environment=NAS_SHUTDOWN_UNIT_TIMEOUT_S=15
TimeoutStopSec=90
EOF

systemctl daemon-reload
systemctl enable --now nas-safe-shutdown.service

echo "nas-safe-shutdown.service installed and enabled"
