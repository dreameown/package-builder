#!/usr/bin/env bash
set -euo pipefail

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "please run as root: sudo bash repair-nats-service.sh" >&2
  exit 1
fi

cat > /usr/local/sbin/nas-start-nats <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

listen="${NAS_NATS_LISTEN_ADDR:-127.0.0.1:4222}"
mon="${NAS_NATS_MONITOR_ADDR:-127.0.0.1:8222}"

host="${listen%:*}"
port="${listen##*:}"
mhost="${mon%:*}"
mport="${mon##*:}"

if [[ "$listen" == "$port" ]]; then
  host="127.0.0.1"
fi
if [[ "$mon" == "$mport" ]]; then
  mhost="127.0.0.1"
fi

if [[ -z "$port" || "$port" == "$listen" ]]; then
  port="4222"
fi
if [[ -z "$mport" || "$mport" == "$mon" ]]; then
  mport="8222"
fi

mkdir -p /var/lib/nats
exec /usr/local/bin/nats-server -js -sd /var/lib/nats -a "$host" -p "$port" -m "$mport"
EOF
chmod +x /usr/local/sbin/nas-start-nats

cat > /etc/systemd/system/nats.service <<'EOF'
[Unit]
Description=NATS Server
After=network.target

[Service]
Type=simple
EnvironmentFile=-/etc/nas/nas.env
ExecStart=/usr/local/sbin/nas-start-nats
StandardOutput=journal
StandardError=journal
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now nats.service
systemctl restart nats.service

echo "nats.service repaired. Check with: systemctl status nats.service --no-pager"
