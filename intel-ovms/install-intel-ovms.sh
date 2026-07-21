#!/usr/bin/env bash
set -euo pipefail

# Install bare-metal OVMS on Debian 13 for Intel Panther Lake.  This script is
# invoked only by bundle install.sh when --ai-runtime intel-ovms is selected.

APP_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUNDLE_DOWNLOADS="${OVMS_BUNDLE_DOWNLOADS:-$APP_ROOT/artifacts}"
# shellcheck source=/dev/null
[[ -f "$APP_ROOT/ovms.env" ]] && source "$APP_ROOT/ovms.env"
OVMS_ROOT="${AI_OVMS_INSTALL_ROOT:-/opt/nas-stack/third_party/ovms}"

log() { echo "[intel-ovms] $*"; }
die() { echo "[intel-ovms][error] $*" >&2; exit 1; }
warn() { echo "[intel-ovms][warn] $*" >&2; }

[[ "${EUID:-$(id -u)}" -eq 0 ]] || die "run as root"
[[ "$(dpkg --print-architecture)" == "amd64" ]] || die "Intel Panther Lake OVMS is supported only on amd64"
[[ -r /etc/os-release ]] || die "/etc/os-release is required"
# shellcheck source=/dev/null
source /etc/os-release
[[ "${ID:-}" == "debian" && "${VERSION_CODENAME:-}" == "trixie" ]] || \
  warn "validated target is Debian trixie; continuing on ${PRETTY_NAME:-unknown} only because the caller selected intel-ovms"

install_intel_gpu_repo() {
  local keyring=/usr/share/keyrings/intel-graphics.gpg
  local source=/etc/apt/sources.list.d/intel-gpu-noble.list
  local preferences=/etc/apt/preferences.d/intel-gpu-noble
  install -d -m 0755 /usr/share/keyrings /etc/apt/sources.list.d /etc/apt/preferences.d
  curl -fsSL https://repositories.intel.com/gpu/intel-graphics.key | gpg --batch --yes --dearmor -o "$keyring"
  chmod 0644 "$keyring"
  cat > "$source" <<EOF
deb [arch=amd64 signed-by=$keyring] https://repositories.intel.com/gpu/ubuntu noble client unified
EOF
  # Do not let an Ubuntu repository upgrade Debian packages.  Only the GPU
  # userland whitelist is eligible, and it wins over trixie's libze1.
  cat > "$preferences" <<'EOF'
Package: *
Pin: origin repositories.intel.com
Pin-Priority: 1

Package: intel-opencl-icd libze1 libze-intel-gpu1 libigc2 libigdfcl2 libigdgmm12
Pin: origin repositories.intel.com
Pin-Priority: 600
EOF
}

install_gpu_userland() {
  log "installing Panther Lake GPU userland from Intel noble unified channel"
  install_intel_gpu_repo
  apt-get update
  apt-get install -y --no-install-recommends \
    ca-certificates curl gpg libxml2 ocl-icd-libopencl1 clinfo \
    intel-opencl-icd libze1 libze-intel-gpu1
  if ! OCL_ICD_VENDORS=/etc/OpenCL/vendors/intel.icd clinfo -l 2>/dev/null | grep -qi 'Intel.*Graphics'; then
    die "Intel OpenCL GPU is not visible. Confirm the unified NEO driver (>=25.18 for device 0xb0a0), kernel/firmware, and /dev/dri access."
  fi
}

install_ovms_archive() {
  local archive="$BUNDLE_DOWNLOADS/ovms_ubuntu24_2026.2.1_python_off.tar.gz"
  [[ -s "$archive" ]] || die "missing bundled OVMS archive: $archive"
  rm -rf "$OVMS_ROOT"
  install -d -m 0755 "$OVMS_ROOT"
  tar -xzf "$archive" -C "$OVMS_ROOT" --strip-components=1
  [[ -x "$OVMS_ROOT/bin/ovms" ]] || die "OVMS archive does not contain bin/ovms after extraction"
}

install_npu_driver() {
  [[ "${AI_OVMS_ENABLE_NPU:-1}" =~ ^(1|true|yes|on|True|TRUE)$ ]] || return 0
  local archive="$BUNDLE_DOWNLOADS/linux-npu-driver-v1.33.0-ubuntu2404.tar.gz"
  [[ -s "$archive" ]] || die "NPU enabled but bundled driver archive is missing: $archive"
  local tmp
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' RETURN
  tar -xzf "$archive" -C "$tmp"
  mapfile -t packages < <(find "$tmp" -type f -name '*.deb' -print | sort)
  (( ${#packages[@]} > 0 )) || die "NPU driver archive contains no .deb files"
  local needed
  for needed in intel-fw-npu intel-driver-compiler-npu intel-level-zero-npu; do
    find "$tmp" -type f -name "${needed}_*.deb" -print -quit | grep -q . || die "NPU archive missing $needed package"
  done
  apt-get install -y --no-install-recommends libtbb12
  local package name version installed_status installed_version
  local -a packages_to_install=()
  for package in "${packages[@]}"; do
    name="$(dpkg-deb -f "$package" Package)"
    version="$(dpkg-deb -f "$package" Version)"
    installed_status="$(dpkg-query -W -f='${db:Status-Abbrev}' "$name" 2>/dev/null || true)"
    installed_version="$(dpkg-query -W -f='${Version}' "$name" 2>/dev/null || true)"
    if [[ "$installed_status" == 'ii '* && "$installed_version" == "$version" ]]; then
      log "NPU package already at bundled version: $name=$version"
    else
      packages_to_install+=("$package")
    fi
  done
  if (( ${#packages_to_install[@]} > 0 )); then
    # Firmware package upgrades unload intel_vpu in postinst. Stop OVMS first so
    # probing the NPU does not keep the module busy during an idempotent upgrade.
    systemctl stop nas-ai-ovms-proxy.service nas-ai-ovms.service >/dev/null 2>&1 || true
    dpkg -i "${packages_to_install[@]}" || {
      apt-get -f install -y
      dpkg -i "${packages_to_install[@]}"
    }
  fi
  if [[ -e /dev/accel/accel0 ]]; then
    log "NPU device detected: /dev/accel/accel0"
  else
    warn "NPU driver installed but /dev/accel/accel0 is absent; reboot the device before enabling an NPU model."
  fi
  trap - RETURN
  rm -rf "$tmp"
}

install_units() {
  chmod 0755 "$APP_ROOT/run-ovms.sh" "$APP_ROOT/wait-ovms.sh" \
    "$APP_ROOT/warmup-ovms.sh" "$APP_ROOT/ovms-openai-proxy.py"
  install -m 0644 "$APP_ROOT/systemd/nas-ai-ovms.service" /etc/systemd/system/nas-ai-ovms.service
  install -m 0644 "$APP_ROOT/systemd/nas-ai-ovms-proxy.service" /etc/systemd/system/nas-ai-ovms-proxy.service
  # NPU lightweight-chat shim (started separately once its venv + IR exist).
  if [[ -f "$APP_ROOT/systemd/nas-ai-genai-npu.service" ]]; then
    chmod 0755 "$APP_ROOT/run-genai-npu.sh" "$APP_ROOT/genai-npu-shim.py" 2>/dev/null || true
    install -m 0644 "$APP_ROOT/systemd/nas-ai-genai-npu.service" /etc/systemd/system/nas-ai-genai-npu.service
  fi
  systemctl daemon-reload
  systemctl enable nas-ai-ovms.service nas-ai-ovms-proxy.service
}

# Best-effort: set up the OpenVINO-GenAI NPU shim runtime (venv + deps). Needs
# internet for pip; a failure here must not break the core OVMS install.
install_genai_npu_runtime() {
  [[ "${AI_OVMS_ENABLE_NPU:-1}" =~ ^(1|true|yes|on|True|TRUE)$ ]] || return 0
  [[ -x "$APP_ROOT/install-genai-npu.sh" || -f "$APP_ROOT/install-genai-npu.sh" ]] || return 0
  if ! bash "$APP_ROOT/install-genai-npu.sh"; then
    warn "NPU GenAI shim runtime setup failed (offline?). Run install-genai-npu.sh later to enable the lite lane."
  fi
}

install_gpu_userland
install_ovms_archive
install_npu_driver
install_units
install_genai_npu_runtime
log "OVMS runtime installed. GPU validation passed; NPU driver capability is ${AI_OVMS_ENABLE_NPU:-1}."
