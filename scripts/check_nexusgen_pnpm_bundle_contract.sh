#!/usr/bin/env bash
set -euo pipefail

BUILD_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PREPARE_SCRIPT="$BUILD_DIR/prepare_bundle.sh"
INSTALL_SCRIPT="$BUILD_DIR/install.sh"
CONTRACT_HELPER="$BUILD_DIR/scripts/nexusgen-pnpm-contract.sh"
# shellcheck source=scripts/nexusgen-pnpm-contract.sh
source "$BUILD_DIR/scripts/nexusgen-pnpm-contract.sh"

fail() {
  echo "[release-guard] $*" >&2
  exit 1
}

require_literal() {
  local file="$1"
  local value="$2"
  grep -Fq -- "$value" "$file" || fail "missing contract in $(basename "$file"): $value"
}

reject_literal() {
  local file="$1"
  local value="$2"
  if grep -Fq -- "$value" "$file"; then
    fail "forbidden contract in $(basename "$file"): $value"
  fi
}

require_literal "$PREPARE_SCRIPT" 'NEXUSGEN_SERVER_PNPM_VERSION="10.30.3"'
require_literal "$PREPARE_SCRIPT" 'pnpm_install_and_build_nexusgen_server "$NEXUSGEN_DIR/server"'
require_literal "$PREPARE_SCRIPT" 'run_nexusgen_server_pnpm "$dir" install --frozen-lockfile --prefer-offline'
require_literal "$PREPARE_SCRIPT" 'require_copy "$NEXUSGEN_DIR/server/pnpm-lock.yaml"'
require_literal "$PREPARE_SCRIPT" 'require_copy "$NEXUSGEN_DIR/server/pnpm-workspace.yaml"'
require_literal "$PREPARE_SCRIPT" '"$NEXUSGEN_DIR/server/patches/openclaw@2026.6.10.patch"'
reject_literal "$PREPARE_SCRIPT" 'require_copy "$NEXUSGEN_DIR/server/package-lock.json"'

require_literal "$INSTALL_SCRIPT" 'validate_nexusgen_server_pnpm_contract "$APPS_DIR/nexusgen-server"'
require_literal "$INSTALL_SCRIPT" 'run_nexusgen_pnpm install --prod --frozen-lockfile --prefer-offline --registry "$NPM_REGISTRY"'
require_literal "$INSTALL_SCRIPT" 'run_nexusgen_pnpm rebuild better-sqlite3'
require_literal "$INSTALL_SCRIPT" 'package_manager" != "pnpm@10.30.3"'
require_literal "$CONTRACT_HELPER" 'NEXUSGEN_PNPM_CMD=(corepack "pnpm@$pnpm_version")'
reject_literal "$INSTALL_SCRIPT" 'pnpm import'
reject_literal "$INSTALL_SCRIPT" 'corepack prepare'
reject_literal "$INSTALL_SCRIPT" 'corepack enable'
reject_literal "$CONTRACT_HELPER" 'corepack prepare'
reject_literal "$CONTRACT_HELPER" 'corepack enable'

require_literal "$PREPARE_SCRIPT" 'nexusgen_server_package_manager=pnpm@${NEXUSGEN_SERVER_PNPM_VERSION}'
require_literal "$PREPARE_SCRIPT" 'nexusgen_server_lockfile=pnpm-lock.yaml'
require_literal "$PREPARE_SCRIPT" 'nexusgen_server_openclaw_patch=patches/openclaw@2026.6.10.patch'

if [[ -n "${NEXUSGEN_DIR:-}" ]]; then
  fixture_dir="$(mktemp -d "${TMPDIR:-/tmp}/nexusgen-pnpm-contract.XXXXXX")"
  invalid_fixture_dir="${fixture_dir}-invalid"
  invalid_path_fixture_dir="${fixture_dir}-invalid-path"
  trap 'rm -rf "$fixture_dir" "$invalid_fixture_dir" "$invalid_path_fixture_dir"' EXIT
  mkdir -p "$fixture_dir/patches" "$fixture_dir/fake-bin"
  cp "$NEXUSGEN_DIR/server/package.json" "$fixture_dir/"
  cp "$NEXUSGEN_DIR/server/pnpm-lock.yaml" "$fixture_dir/"
  cp "$NEXUSGEN_DIR/server/pnpm-workspace.yaml" "$fixture_dir/"
  cp "$NEXUSGEN_DIR/server/patches/openclaw@2026.6.10.patch" "$fixture_dir/patches/"
  validate_nexusgen_server_pnpm_contract "$fixture_dir"

  cp -R "$fixture_dir" "$invalid_fixture_dir"
  perl -pi -e 's/^    hash: [0-9a-f]+$/    hash: invalid/' "$invalid_fixture_dir/pnpm-lock.yaml"
  if validate_nexusgen_server_pnpm_contract "$invalid_fixture_dir" >/dev/null 2>&1; then
    fail "invalid nested OpenClaw patch hash unexpectedly passed validation"
  fi
  cp -R "$fixture_dir" "$invalid_path_fixture_dir"
  perl -pi -e 's#^    path: patches/openclaw\@2026\.6\.10\.patch$#    path: patches/wrong.patch#' "$invalid_path_fixture_dir/pnpm-lock.yaml"
  if validate_nexusgen_server_pnpm_contract "$invalid_path_fixture_dir" >/dev/null 2>&1; then
    fail "invalid nested OpenClaw patch path unexpectedly passed validation"
  fi

  cat > "$fixture_dir/fake-bin/pnpm" <<'EOF'
#!/usr/bin/env bash
echo 99.0.0
EOF
  chmod +x "$fixture_dir/fake-bin/pnpm"
  PATH="$fixture_dir/fake-bin:$PATH"
  resolve_nexusgen_pnpm_command "10.30.3" "$fixture_dir/tooling" "https://registry.npmjs.org"
  [[ "$(run_nexusgen_pnpm --version)" == "10.30.3" ]] \
    || fail "exact pnpm resolver was shadowed by the wrong PATH pnpm"
fi

echo "[release-guard] NexusGen pnpm/OpenClaw bundle contracts: clean"
