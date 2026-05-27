#!/usr/bin/env bash
set -euo pipefail

sock="${NAS_CONFIG_SOCKET:-/run/nas/nas-config.sock}"
id="${APP_COMPONENT_ID:-app.hello-docker}"
ver="${APP_COMPONENT_VERSION:-1.0.0}"
listen="${APP_LISTEN_ADDR:-127.0.0.1:19199}"
unix_sock="${APP_UNIX_SOCKET:-}"
ttl="${APP_TTL_SECONDS:-30}"
timeout_ms="${APP_TIMEOUT_MS:-2000}"

if [[ ! -S "$sock" ]]; then
  echo "[hello-app] nas-config socket not found: $sock" >&2
  exit 1
fi

register() {
  echo "[hello-app] register component id=$id ver=$ver"
  curl -fsS --unix-socket "$sock" -X POST "http://unix/v1/components/register" \
    -H 'content-type: application/json' \
    -d "$(python3 - <<PY
import json, os
print(json.dumps({
  "id": os.environ.get("APP_COMPONENT_ID","app.hello-docker"),
  "version": os.environ.get("APP_COMPONENT_VERSION","1.0.0"),
  "publisher": "example",
  "default": {"message": "hello from docker app", "listen_addr": os.environ.get("APP_LISTEN_ADDR","127.0.0.1:19199")}
}))
PY
)"
}

heartbeat() {
  local items_json
  items_json="$(python3 - <<PY
import json, os
items=[]
listen=os.environ.get("APP_LISTEN_ADDR","127.0.0.1:19199").strip()
unix=os.environ.get("APP_UNIX_SOCKET","").strip()
ttl=int(os.environ.get("APP_TTL_SECONDS","30") or "30")
to=int(os.environ.get("APP_TIMEOUT_MS","2000") or "2000")
if listen:
  items.append({"name":"http","base_url":"http://"+listen,"timeout_ms":to,"ttl_seconds":ttl})
if unix:
  items.append({"name":"unix","socket_path":unix,"timeout_ms":to,"ttl_seconds":ttl})
print(json.dumps({"items":items}))
PY
)"
  curl -fsS --unix-socket "$sock" -X POST "http://unix/v1/components/${id}/endpoints" \
    -H 'content-type: application/json' \
    -d "$items_json" >/dev/null
}

register
heartbeat || true

# Maintain heartbeat in background.
(
  while true; do
    sleep 10
    heartbeat || true
  done
) &

echo "[hello-app] starting http server on $listen"
python3 - <<PY
import http.server, socketserver, os, threading, time, json

listen=os.environ.get("APP_LISTEN_ADDR","127.0.0.1:19199")
host, port = listen.split(":")
port=int(port)

class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/health":
            self.send_response(200)
            self.send_header("content-type","application/json")
            self.end_headers()
            self.wfile.write(b'{"ok":true,"service":"app.hello-docker"}')
            return
        if self.path == "/config":
            self.send_response(200)
            self.send_header("content-type","application/json")
            self.end_headers()
            msg={"message":"hello", "component_id": os.environ.get("APP_COMPONENT_ID","app.hello-docker")}
            self.wfile.write(json.dumps(msg).encode("utf-8"))
            return
        self.send_response(404)
        self.end_headers()

    def log_message(self, format, *args):
        return

with socketserver.TCPServer((host, port), Handler) as httpd:
    httpd.serve_forever()
PY

