#!/usr/bin/env bash
set -euo pipefail

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "please run as root: sudo bash repair-nats-service.sh" >&2
  exit 1
fi

if [[ -x /usr/local/sbin/nas-disable-host-infra-autostart ]]; then
  /usr/local/sbin/nas-disable-host-infra-autostart || true
else
  systemctl disable --now nats.service >/dev/null 2>&1 || true
fi

systemctl daemon-reload
systemctl enable --now nas-infra-nats.service
systemctl restart nas-infra-nats.service

echo "nas-infra-nats.service repaired. Check with: systemctl status nas-infra-nats.service --no-pager"
