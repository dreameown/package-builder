#!/usr/bin/env bash
set -euo pipefail

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "please run as root: sudo bash repair-qdrant-service.sh" >&2
  exit 1
fi

if [[ -x /usr/local/sbin/nas-disable-host-infra-autostart ]]; then
  /usr/local/sbin/nas-disable-host-infra-autostart || true
else
  systemctl disable --now qdrant.service >/dev/null 2>&1 || true
fi

systemctl daemon-reload
systemctl enable --now nas-infra-qdrant.service
systemctl restart nas-infra-qdrant.service

echo "nas-infra-qdrant.service repaired. Check with: systemctl status nas-infra-qdrant.service --no-pager"
