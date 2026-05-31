#!/usr/bin/env bash
# Shared bootstrap path defaults for build_package scripts.
# Runtime services should read final values from nas-config; these defaults only
# seed /etc/nas/nas.env and generated install artifacts.

NAS_DEFAULT_WEED_MOUNT_HOST="${NAS_DEFAULT_WEED_MOUNT_HOST:-/data/tank}"
NAS_DEFAULT_AI_MODEL_DIR="${NAS_DEFAULT_AI_MODEL_DIR:-/opt/nas/system/nas-ai/models}"
NAS_DEFAULT_AI_WORKSPACE_ROOT="${NAS_DEFAULT_AI_WORKSPACE_ROOT:-/opt/nas/system/nas-ai/workspace}"
NAS_DEFAULT_AI_MODELS_REL="${NAS_DEFAULT_AI_MODELS_REL:-system/nas-ai/models}"
NAS_DEFAULT_AI_WORKSPACE_REL="${NAS_DEFAULT_AI_WORKSPACE_REL:-system/nas-ai/workspace}"
NAS_DEFAULT_INDEX_PATH_STRIP_PREFIX="${NAS_DEFAULT_INDEX_PATH_STRIP_PREFIX:-$NAS_DEFAULT_WEED_MOUNT_HOST}"
NAS_DEFAULT_DOCKER_WORKSPACE_ROOT="${NAS_DEFAULT_DOCKER_WORKSPACE_ROOT:-$NAS_DEFAULT_WEED_MOUNT_HOST/nas-workspaces}"
