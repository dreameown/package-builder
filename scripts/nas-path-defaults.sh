#!/usr/bin/env bash
# Shared bootstrap path defaults for build_package scripts.
# Runtime services should read final values from nas-config; these defaults only
# seed /etc/nas/nas.env and generated install artifacts.

NAS_DEFAULT_WEED_MOUNT_HOST="${NAS_DEFAULT_WEED_MOUNT_HOST:-/data/tank}"
NAS_DEFAULT_AI_MODELS_REL="${NAS_DEFAULT_AI_MODELS_REL:-system/nas-ai/models}"
NAS_DEFAULT_AI_WORKSPACE_REL="${NAS_DEFAULT_AI_WORKSPACE_REL:-system/nas-ai/workspace}"
NAS_DEFAULT_AI_MODEL_DIR="${NAS_DEFAULT_AI_MODEL_DIR:-/opt/nas/system/nas-ai/models}"
NAS_DEFAULT_AI_WORKSPACE_ROOT="${NAS_DEFAULT_AI_WORKSPACE_ROOT:-$NAS_DEFAULT_WEED_MOUNT_HOST/$NAS_DEFAULT_AI_WORKSPACE_REL}"
NAS_DEFAULT_INDEX_PATH_STRIP_PREFIX="${NAS_DEFAULT_INDEX_PATH_STRIP_PREFIX:-$NAS_DEFAULT_WEED_MOUNT_HOST}"
NAS_DEFAULT_DOCKER_WORKSPACE_ROOT="${NAS_DEFAULT_DOCKER_WORKSPACE_ROOT:-$NAS_DEFAULT_WEED_MOUNT_HOST/nas-workspaces}"
NAS_DEFAULT_SEAWEEDFS_ROOT="${NAS_DEFAULT_SEAWEEDFS_ROOT:-$NAS_DEFAULT_WEED_MOUNT_HOST/seaweedfs}"

nas_default_path_under_root() {
  local root="$1"
  local path="$2"
  printf '%s/%s\n' "${root%/}" "${path#/}"
}

nas_default_path_under_data_mount() {
  local mounted_data_root="$1"
  local absolute_path="$2"
  local rel="${absolute_path#"$NAS_DEFAULT_WEED_MOUNT_HOST"}"
  [[ "$rel" != "$absolute_path" ]] || return 1
  nas_default_path_under_root "$mounted_data_root" "$rel"
}

nas_default_write_env_file() {
  local dst="$1"
  mkdir -p "$(dirname "$dst")"
  cat > "$dst" <<EOF
NAS_CONFIG_DIR=/etc/nas
NAS_SECRETS_DIR=/secret
NAS_STATE_DIR=/var/lib/nas
NAS_LOG_DIR=/var/log/nas
NAS_RUN_DIR=/run/nas
NAS_IDENTITY_ROOT=/var/lib/nas/identity
NAS_INIT_ROOT=/var/lib/nas-init
NAS_INSTALL_ROOT=/opt/nas-stack
NAS_WEED_MOUNT_HOST=$NAS_DEFAULT_WEED_MOUNT_HOST
NAS_AI_MODELS_REL=$NAS_DEFAULT_AI_MODELS_REL
NAS_AI_WORKSPACE_REL=$NAS_DEFAULT_AI_WORKSPACE_REL
NAS_AI_MODEL_ROOT_HOST=$NAS_DEFAULT_AI_MODEL_DIR
NAS_AI_WORKSPACE_ROOT_HOST=$NAS_DEFAULT_AI_WORKSPACE_ROOT
NAS_AI_MODEL_DIR=$NAS_DEFAULT_AI_MODEL_DIR
NAS_AI_WORKSPACE_ROOT=$NAS_DEFAULT_AI_WORKSPACE_ROOT
NAS_INDEX_PATH_STRIP_PREFIX=$NAS_DEFAULT_INDEX_PATH_STRIP_PREFIX
NAS_DOCKER_DATA_DISK_SOURCE=$NAS_DEFAULT_WEED_MOUNT_HOST
NAS_DOCKER_DATA_DISK_MOUNT_TARGET=$NAS_DEFAULT_WEED_MOUNT_HOST
NAS_DOCKER_WORKSPACE_ROOT=$NAS_DEFAULT_DOCKER_WORKSPACE_ROOT
EOF
}
