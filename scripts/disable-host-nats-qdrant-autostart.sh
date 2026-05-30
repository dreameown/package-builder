#!/usr/bin/env bash
set -euo pipefail

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "please run as root: sudo $0" >&2
  exit 1
fi

systemctl disable --now nats.service qdrant.service >/dev/null 2>&1 || true
systemctl kill nats.service qdrant.service >/dev/null 2>&1 || true
systemctl reset-failed nats.service qdrant.service >/dev/null 2>&1 || true

echo "disabled host nats.service/qdrant.service autostart"
