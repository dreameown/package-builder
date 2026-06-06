#!/usr/bin/env bash
set -euo pipefail

# Target-machine incremental updater for nexusgen server + client.
# It pulls the latest repo code, builds locally, deploys server dist to the
# test runtime path, deploys the local web client to nginx, then restarts PM2.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKSPACE_DIR="${WORKSPACE_DIR:-$(pwd)}"
SOURCE_PROFILE="${SOURCE_PROFILE:-cn}"
NPM_REGISTRY_EXPLICIT=0
if [[ -n "${NPM_REGISTRY:-}" ]]; then
  NPM_REGISTRY_EXPLICIT=1
fi

if [[ -f "$SCRIPT_DIR/scripts/source-profile.sh" ]]; then
  # shellcheck source=scripts/source-profile.sh
  source "$SCRIPT_DIR/scripts/source-profile.sh"
elif [[ -f "$SCRIPT_DIR/source-profile.sh" ]]; then
  # shellcheck source=source-profile.sh
  source "$SCRIPT_DIR/source-profile.sh"
fi
if declare -F apply_source_profile_defaults >/dev/null 2>&1; then
  apply_source_profile_defaults
fi

if [[ -n "${REPO_ROOT:-}" ]]; then
  REPO_ROOT_EXPLICIT=1
  REPO_ROOT="$REPO_ROOT"
elif [[ -d "$SCRIPT_DIR/../.git" ]]; then
  REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
elif [[ -d "$SCRIPT_DIR/.git" ]]; then
  REPO_ROOT="$SCRIPT_DIR"
else
  REPO_ROOT="$WORKSPACE_DIR/source"
fi

default_nexusgen_dir() {
  if [[ -f "$REPO_ROOT/nexusgen1-rescue-clean/server/package.json" && -f "$REPO_ROOT/nexusgen1-rescue-clean/client/package.json" ]]; then
    echo "$REPO_ROOT/nexusgen1-rescue-clean"
  elif [[ -f "$REPO_ROOT/nexusgen1/server/package.json" && -f "$REPO_ROOT/nexusgen1/client/package.json" ]]; then
    echo "$REPO_ROOT/nexusgen1"
  else
    echo "$REPO_ROOT/nexusgen1-rescue-clean"
  fi
}

NEXUSGEN_DIR="${NEXUSGEN_DIR:-$(default_nexusgen_dir)}"
SERVER_DIR="${SERVER_DIR:-$NEXUSGEN_DIR/server}"
CLIENT_DIR="${CLIENT_DIR:-$NEXUSGEN_DIR/client}"

INSTALL_ROOT="${INSTALL_ROOT:-/opt/nas-stack}"
APP_ROOT="${APP_ROOT:-$INSTALL_ROOT/apps}"
SERVER_APP_ROOT="${SERVER_APP_ROOT:-$APP_ROOT/nexusgen-server}"
SERVER_DIST_TARGET="${SERVER_DIST_TARGET:-$SERVER_APP_ROOT/dist}"
WEB_ROOT="${WEB_ROOT:-/var/www/html}"

PM2_APP_NAME="${PM2_APP_NAME:-nas-backend}"
NPM_REGISTRY="${NPM_REGISTRY:-https://registry.npmjs.org}"
GIT_PULL_ARGS="${GIT_PULL_ARGS:---ff-only}"
GIT_REMOTE="${GIT_REMOTE:-origin}"
GIT_URL="${GIT_URL:-}"
GIT_REF="${GIT_REF:-codex/rescue-clean}"
SKIP_GIT_PULL="${SKIP_GIT_PULL:-0}"
SKIP_NGINX_RELOAD="${SKIP_NGINX_RELOAD:-0}"

log() { echo "[update-nexusgen] $*"; }
warn() { echo "[update-nexusgen][warn] $*" >&2; }
die() { echo "[update-nexusgen][error] $*" >&2; exit 1; }

usage() {
  cat <<USAGE
usage: sudo bash build_package/update_nexusgen_target.sh [options]

Options:
  --workspace-dir <path>          working directory used when cloning (default: current directory)
  --repo-root <path>              local git repo root (default: existing script repo, otherwise <workspace-dir>/source)
  --nexusgen-dir <path>           nexusgen source dir (default: nexusgen1-rescue-clean, fallback: nexusgen1)
  --install-root <path>           install root (default: /opt/nas-stack)
  --server-dist-target <path>     server runtime dist path (default: /opt/nas-stack/apps/nexusgen-server/dist)
  --web-root <path>               nginx static web root (default: /var/www/html)
  --pm2-app-name <name>           PM2 app name (default: nas-backend)
  --npm-registry <url>            npm registry (default comes from source profile)
  --source-profile <cn|global>    source mirror profile (default: cn)
  --git-remote <name>             git remote name (default: origin)
  --git-url <url>                 remote git URL used for this pull
  --git-ref <ref>                 remote branch/ref to pull (default: codex/rescue-clean)
  --git-pull-args <args>          git pull args (default: --ff-only)
  --skip-git-pull                 skip git pull
  --skip-nginx-reload             skip nginx reload/restart
  -h, --help                      show this help

Environment overrides use the same upper-case names as the options, for example:
  WEB_ROOT=/srv/www/nexusgen PM2_APP_NAME=backend sudo -E bash build_package/update_nexusgen_target.sh
  NEXUSGEN_DIR=/opt/source/nexusgen1-rescue-clean sudo -E bash build_package/update_nexusgen_target.sh
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --workspace-dir)
      [[ -n "${2:-}" ]] || die "--workspace-dir requires a non-empty path"
      WORKSPACE_DIR="${2:-}"
      if [[ -z "${REPO_ROOT_EXPLICIT:-}" ]]; then
        REPO_ROOT="$WORKSPACE_DIR/source"
        NEXUSGEN_DIR="$(default_nexusgen_dir)"
        SERVER_DIR="$NEXUSGEN_DIR/server"
        CLIENT_DIR="$NEXUSGEN_DIR/client"
      fi
      shift 2 ;;
    --repo-root)
      [[ -n "${2:-}" ]] || die "--repo-root requires a non-empty path"
      REPO_ROOT_EXPLICIT=1
      REPO_ROOT="${2:-}"
      NEXUSGEN_DIR="$(default_nexusgen_dir)"
      SERVER_DIR="$NEXUSGEN_DIR/server"
      CLIENT_DIR="$NEXUSGEN_DIR/client"
      shift 2 ;;
    --nexusgen-dir)
      [[ -n "${2:-}" ]] || die "--nexusgen-dir requires a non-empty path"
      NEXUSGEN_DIR="${2:-}"
      SERVER_DIR="$NEXUSGEN_DIR/server"
      CLIENT_DIR="$NEXUSGEN_DIR/client"
      shift 2 ;;
    --install-root)
      [[ -n "${2:-}" ]] || die "--install-root requires a non-empty path"
      INSTALL_ROOT="${2:-}"; APP_ROOT="$INSTALL_ROOT/apps"; SERVER_APP_ROOT="$APP_ROOT/nexusgen-server"; SERVER_DIST_TARGET="$SERVER_APP_ROOT/dist"; shift 2 ;;
    --server-dist-target)
      [[ -n "${2:-}" ]] || die "--server-dist-target requires a non-empty path"
      SERVER_DIST_TARGET="${2:-}"; shift 2 ;;
    --web-root)
      [[ -n "${2:-}" ]] || die "--web-root requires a non-empty path"
      WEB_ROOT="${2:-}"; shift 2 ;;
    --pm2-app-name)
      [[ -n "${2:-}" ]] || die "--pm2-app-name requires a non-empty name"
      PM2_APP_NAME="${2:-}"; shift 2 ;;
    --npm-registry)
      [[ -n "${2:-}" ]] || die "--npm-registry requires a non-empty URL"
      NPM_REGISTRY="${2:-}"; NPM_REGISTRY_EXPLICIT=1; shift 2 ;;
    --source-profile)
      [[ -n "${2:-}" ]] || die "--source-profile requires cn or global"
      SOURCE_PROFILE="${2:-}"
      if [[ "$NPM_REGISTRY_EXPLICIT" != "1" ]]; then
        unset NPM_REGISTRY
      fi
      if declare -F apply_source_profile_defaults >/dev/null 2>&1; then
        apply_source_profile_defaults
      fi
      shift 2 ;;
    --git-remote)
      [[ -n "${2:-}" ]] || die "--git-remote requires a non-empty name"
      GIT_REMOTE="${2:-}"; shift 2 ;;
    --git-url)
      [[ -n "${2:-}" ]] || die "--git-url requires a non-empty URL"
      GIT_URL="${2:-}"; shift 2 ;;
    --git-ref)
      [[ -n "${2:-}" ]] || die "--git-ref requires a non-empty ref"
      GIT_REF="${2:-}"; shift 2 ;;
    --git-pull-args)
      [[ -n "${2:-}" ]] || die "--git-pull-args requires non-empty args"
      GIT_PULL_ARGS="${2:-}"; shift 2 ;;
    --skip-git-pull)
      SKIP_GIT_PULL=1; shift ;;
    --skip-nginx-reload)
      SKIP_NGINX_RELOAD=1; shift ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      die "unknown arg: $1"
      ;;
  esac
done

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "missing command: $1"
}

sanitize_git_url() {
  local url="$1"
  case "$url" in
    https://*@*) echo "https://${url#https://*@}" ;;
    http://*@*) echo "http://${url#http://*@}" ;;
    *) echo "$url" ;;
  esac
}

detect_nexusgen_layout() {
  if [[ -f "$NEXUSGEN_DIR/server/package.json" && -f "$NEXUSGEN_DIR/client/package.json" ]]; then
    :
  elif [[ -f "$REPO_ROOT/nexusgen1-rescue-clean/server/package.json" && -f "$REPO_ROOT/nexusgen1-rescue-clean/client/package.json" ]]; then
    NEXUSGEN_DIR="$REPO_ROOT/nexusgen1-rescue-clean"
  elif [[ -f "$REPO_ROOT/nexusgen1/server/package.json" && -f "$REPO_ROOT/nexusgen1/client/package.json" ]]; then
    NEXUSGEN_DIR="$REPO_ROOT/nexusgen1"
  elif [[ -f "$REPO_ROOT/server/package.json" && -f "$REPO_ROOT/client/package.json" ]]; then
    # Also support repos whose root is the nexusgen directory itself.
    NEXUSGEN_DIR="$REPO_ROOT"
  else
    die "cannot find nexusgen server/client under repo root: $REPO_ROOT"
  fi

  SERVER_DIR="$NEXUSGEN_DIR/server"
  CLIENT_DIR="$NEXUSGEN_DIR/client"
}

ensure_repo() {
  if [[ -d "$REPO_ROOT/.git" ]]; then
    return 0
  fi

  [[ -n "$GIT_URL" ]] || die "local repo not found at $REPO_ROOT; pass --git-url <remote-url> for first clone"

  if [[ -e "$REPO_ROOT" ]] && [[ -n "$(find "$REPO_ROOT" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null || true)" ]]; then
    die "repo target exists but is not an empty git repo: $REPO_ROOT"
  fi

  log "cloning $GIT_URL into $REPO_ROOT (branch: $GIT_REF)"
  mkdir -p "$(dirname "$REPO_ROOT")"
  git clone --branch "$GIT_REF" "$GIT_URL" "$REPO_ROOT"
  git -C "$REPO_ROOT" remote set-url "$GIT_REMOTE" "$(sanitize_git_url "$GIT_URL")" 2>/dev/null || true
}

sync_dir() {
  local src="$1"
  local dst="$2"
  [[ -d "$src" ]] || die "source dir not found: $src"
  mkdir -p "$dst"
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --delete "$src/" "$dst/"
  else
    rm -rf "$dst"/* 2>/dev/null || true
    cp -R "$src/." "$dst/"
  fi
}

sync_web_client_dir() {
  local src="$1"
  local dst="$2"
  [[ -d "$src" ]] || die "source dir not found: $src"
  mkdir -p "$dst"
  if command -v rsync >/dev/null 2>&1; then
    rsync -a "$src/" "$dst/"
  else
    cp -R "$src/." "$dst/"
  fi
  find "$dst/assets" -type f -mtime +14 -delete 2>/dev/null || true
}

npm_install_if_needed() {
  local dir="$1"
  (
    cd "$dir"
    if [[ -f package-lock.json ]]; then
      npm ci --registry "$NPM_REGISTRY" --no-audit --no-fund || npm install --registry "$NPM_REGISTRY" --no-audit --no-fund
    else
      npm install --registry "$NPM_REGISTRY" --no-audit --no-fund
    fi
  )
}

build_server() {
  log "building server: $SERVER_DIR"
  rm -rf "$SERVER_DIR/dist"
  npm_install_if_needed "$SERVER_DIR"
  (cd "$SERVER_DIR" && npm run build)
  [[ -d "$SERVER_DIR/dist" ]] || die "server build did not produce dist: $SERVER_DIR/dist"
  [[ -f "$SERVER_DIR/dist/pm2.config.cjs" ]] || die "server dist missing pm2 config: $SERVER_DIR/dist/pm2.config.cjs"
}

build_client_local() {
  log "building client local package: $CLIENT_DIR"
  rm -rf "$CLIENT_DIR/dist-local"
  npm_install_if_needed "$CLIENT_DIR"
  (cd "$CLIENT_DIR" && npm run build:local)
  [[ -d "$CLIENT_DIR/dist-local" ]] || die "client local build did not produce dist-local: $CLIENT_DIR/dist-local"
}

install_server_runtime_deps() {
  if [[ -f "$SERVER_DIR/package-lock.json" ]]; then
    cp "$SERVER_DIR/package-lock.json" "$SERVER_DIST_TARGET/package-lock.json"
    (cd "$SERVER_DIST_TARGET" && npm ci --omit=dev --registry "$NPM_REGISTRY" --no-audit --no-fund)
  else
    (cd "$SERVER_DIST_TARGET" && npm install --omit=dev --registry "$NPM_REGISTRY" --no-audit --no-fund)
  fi
}

restart_pm2_server() {
  require_cmd pm2

  mkdir -p /var/tmp
  export TMPDIR=/var/tmp
  export TMP=/var/tmp
  export TEMP=/var/tmp
  if [[ -f /etc/nas/nas.env ]]; then
    set -a
    # shellcheck source=/dev/null
    . /etc/nas/nas.env
    set +a
  fi

  if pm2 describe "$PM2_APP_NAME" >/dev/null 2>&1; then
    log "restarting PM2 app: $PM2_APP_NAME"
    pm2 restart "$PM2_APP_NAME" --update-env
  else
    log "PM2 app not found, starting from config: $SERVER_DIST_TARGET/pm2.config.cjs"
    pm2 start "$SERVER_DIST_TARGET/pm2.config.cjs" --env production --update-env
  fi

  pm2 save --force >/dev/null 2>&1 || warn "pm2 save failed"
}

ensure_nginx_static_cache_policy() {
  local avail="/etc/nginx/sites-available/nas-static-81.conf"
  local en="/etc/nginx/sites-enabled/nas-static-81.conf"
  [[ -f "$avail" ]] || return 0

  cat > "$avail" <<EOF
server {
    listen 81 default_server;
    listen [::]:81 default_server;
    root $WEB_ROOT;
    index index.html index.htm;
    server_name _;

    location /api/ {
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_pass http://127.0.0.1:8080;
    }

    location = /index.html {
        add_header Cache-Control "no-store, no-cache, must-revalidate, proxy-revalidate" always;
        add_header Pragma "no-cache" always;
        add_header Expires "0" always;
    }

    location = /sw.js {
        add_header Cache-Control "no-store, no-cache, must-revalidate, proxy-revalidate" always;
        add_header Pragma "no-cache" always;
        add_header Expires "0" always;
    }

    location = /manifest.webmanifest {
        add_header Cache-Control "no-cache" always;
    }

    location /assets/ {
        add_header Cache-Control "public, max-age=31536000, immutable" always;
        try_files \$uri =404;
    }

    location / {
        add_header Cache-Control "no-store, no-cache, must-revalidate, proxy-revalidate" always;
        try_files \$uri \$uri/ /index.html;
    }
}
EOF
  ln -sf "$avail" "$en"
}

reload_nginx() {
  [[ "$SKIP_NGINX_RELOAD" == "1" ]] && return 0
  if ! command -v nginx >/dev/null 2>&1; then
    warn "nginx not found; static files copied but nginx was not reloaded"
    return 0
  fi

  ensure_nginx_static_cache_policy
  nginx -t
  if command -v systemctl >/dev/null 2>&1; then
    systemctl reload nginx.service 2>/dev/null || systemctl restart nginx.service
  else
    nginx -s reload
  fi
}

main() {
  require_cmd git
  require_cmd npm

  ensure_repo
  detect_nexusgen_layout

  [[ -f "$SERVER_DIR/package.json" ]] || die "missing server package.json: $SERVER_DIR/package.json"
  [[ -f "$CLIENT_DIR/package.json" ]] || die "missing client package.json: $CLIENT_DIR/package.json"

  if [[ "$SKIP_GIT_PULL" != "1" ]]; then
    if [[ -n "$GIT_URL" ]]; then
      local old_git_url=""
      old_git_url="$(git -C "$REPO_ROOT" remote get-url "$GIT_REMOTE" 2>/dev/null || true)"
      log "using git remote URL for this pull: $GIT_REMOTE"
      git -C "$REPO_ROOT" remote remove "$GIT_REMOTE" 2>/dev/null || true
      git -C "$REPO_ROOT" remote add "$GIT_REMOTE" "$GIT_URL"
      trap 'if [[ -n "${old_git_url:-}" ]]; then git -C "$REPO_ROOT" remote set-url "$GIT_REMOTE" "$old_git_url" 2>/dev/null || true; else git -C "$REPO_ROOT" remote remove "$GIT_REMOTE" 2>/dev/null || true; fi' EXIT
    fi

    log "pulling latest code in $REPO_ROOT: git pull $GIT_PULL_ARGS $GIT_REMOTE $GIT_REF"
    # shellcheck disable=SC2086
    git -C "$REPO_ROOT" pull $GIT_PULL_ARGS "$GIT_REMOTE" "$GIT_REF"

    if [[ -n "$GIT_URL" ]]; then
      if [[ -n "${old_git_url:-}" ]]; then
        git -C "$REPO_ROOT" remote set-url "$GIT_REMOTE" "$old_git_url"
      else
        git -C "$REPO_ROOT" remote remove "$GIT_REMOTE" 2>/dev/null || true
      fi
      trap - EXIT
    fi
  fi

  build_server
  build_client_local

  log "deploying server dist to $SERVER_DIST_TARGET"
  sync_dir "$SERVER_DIR/dist" "$SERVER_DIST_TARGET"
  install_server_runtime_deps

  log "deploying client dist-local to $WEB_ROOT"
  sync_web_client_dir "$CLIENT_DIR/dist-local" "$WEB_ROOT"
  chmod -R a+rX "$WEB_ROOT" 2>/dev/null || true

  restart_pm2_server
  reload_nginx

  log "done"
}

main "$@"
