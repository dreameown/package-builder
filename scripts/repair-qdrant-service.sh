#!/usr/bin/env bash
set -euo pipefail

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "please run as root: sudo bash repair-qdrant-service.sh" >&2
  exit 1
fi

cat > /usr/local/sbin/nas-start-qdrant <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

http="${NAS_QDRANT_HTTP_ADDR:-127.0.0.1:6333}"
host="${http%:*}"
port="${http##*:}"

if [[ "$http" == "$port" ]]; then
  host="127.0.0.1"
fi
if [[ -z "$port" || "$port" == "$http" ]]; then
  port="6333"
fi

export QDRANT__STORAGE__STORAGE_PATH="${QDRANT__STORAGE__STORAGE_PATH:-/var/lib/nas/qdrant}"
export QDRANT__SERVICE__HOST="$host"
export QDRANT__SERVICE__HTTP_PORT="$port"

mkdir -p "$QDRANT__STORAGE__STORAGE_PATH"
exec /usr/local/bin/qdrant
EOF
chmod +x /usr/local/sbin/nas-start-qdrant

cat > /etc/systemd/system/qdrant.service <<'EOF'
[Unit]
Description=Qdrant Vector DB
After=network.target

[Service]
Type=simple
EnvironmentFile=-/etc/nas/nas.env
Environment=QDRANT__STORAGE__STORAGE_PATH=/var/lib/nas/qdrant
ExecStart=/usr/local/sbin/nas-start-qdrant
StandardOutput=journal
StandardError=journal
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now qdrant.service
systemctl restart qdrant.service

echo "qdrant.service repaired. Check with: systemctl status qdrant.service --no-pager"
