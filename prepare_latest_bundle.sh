#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILD_DIR="$ROOT_DIR/build_package"
DEFAULT_NEXUSGEN_DIR="$ROOT_DIR/nexusgen1-rescue-clean"
if [[ ! -d "$DEFAULT_NEXUSGEN_DIR/server" || ! -d "$DEFAULT_NEXUSGEN_DIR/client" ]]; then
  DEFAULT_NEXUSGEN_DIR="$ROOT_DIR/nexusgen1"
fi
NEXUSGEN_DIR="${NEXUSGEN_DIR:-$DEFAULT_NEXUSGEN_DIR}"

usage() {
  cat <<USAGE
usage: $0 [options] [-- prepare_bundle_args...]

Update source repositories used by prepare_bundle.sh, then run the package build.

Options:
  --nexusgen-dir <path>  override nexusgen source dir before updating/building
                         (default: $NEXUSGEN_DIR)
  -h, --help             show this help

All other options are passed through to prepare_bundle.sh.

Examples:
  bash prepare_latest_bundle.sh --profile full
  bash prepare_latest_bundle.sh --nexusgen-dir ../nexusgen1-rescue-clean --profile dev
  bash prepare_latest_bundle.sh -- --profile full --source-profile global
USAGE
}

log() { echo "[prepare-latest] $*"; }

abs_path() {
  local path="$1"
  if [[ -d "$path" ]]; then
    (cd "$path" && pwd -P)
    return 0
  fi
  echo "[prepare-latest] missing directory: $path" >&2
  exit 1
}

require_option_value() {
  local option_name="$1"
  local option_value="${2:-}"
  if [[ -z "$option_value" ]]; then
    echo "[prepare-latest] missing value for $option_name" >&2
    exit 2
  fi
}

prepare_args=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --nexusgen-dir)
      require_option_value "$1" "${2:-}"
      NEXUSGEN_DIR="$(abs_path "$2")"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      prepare_args+=("$@")
      break
      ;;
    *)
      prepare_args+=("$1")
      shift
      ;;
  esac
done

ensure_clean_git_worktree() {
  local repo_dir="$1"

  if ! git -C "$repo_dir" diff --quiet --ignore-submodules --; then
    echo "[prepare-latest] repository has unstaged changes: $repo_dir" >&2
    exit 1
  fi
  if ! git -C "$repo_dir" diff --cached --quiet --ignore-submodules --; then
    echo "[prepare-latest] repository has staged changes: $repo_dir" >&2
    exit 1
  fi
  if [[ -n "$(git -C "$repo_dir" ls-files --others --exclude-standard)" ]]; then
    echo "[prepare-latest] repository has untracked files: $repo_dir" >&2
    exit 1
  fi
}

pull_git_repo() {
  local repo_dir="$1"
  local branch upstream

  [[ -d "$repo_dir" ]] || {
    echo "[prepare-latest] required repository missing: $repo_dir" >&2
    exit 1
  }
  git -C "$repo_dir" rev-parse --is-inside-work-tree >/dev/null 2>&1 || {
    echo "[prepare-latest] not a git repository: $repo_dir" >&2
    exit 1
  }

  branch="$(git -C "$repo_dir" branch --show-current)"
  [[ -n "$branch" ]] || {
    echo "[prepare-latest] detached HEAD is not supported: $repo_dir" >&2
    exit 1
  }
  upstream="$(git -C "$repo_dir" rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null || true)"
  [[ -n "$upstream" ]] || {
    echo "[prepare-latest] branch has no upstream: $repo_dir ($branch)" >&2
    exit 1
  }

  ensure_clean_git_worktree "$repo_dir"
  log "pull $repo_dir ($branch <- $upstream)"
  git -C "$repo_dir" pull --ff-only
}

pull_required_sources() {
  local repo_dir
  local required_repos=(
    "$NEXUSGEN_DIR"
    "$ROOT_DIR/nas_all_in_one"
    "$ROOT_DIR/server-data-service"
  )

  for repo_dir in "${required_repos[@]}"; do
    pull_git_repo "$repo_dir"
  done
}

pull_required_sources
log "run prepare_bundle.sh ${prepare_args[*]}"
NEXUSGEN_DIR="$NEXUSGEN_DIR" bash "$BUILD_DIR/prepare_bundle.sh" "${prepare_args[@]}"
