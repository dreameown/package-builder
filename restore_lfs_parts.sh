#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

while read -r sha mode size path; do
  [[ -z "${sha:-}" || "${sha:0:1}" == "#" ]] && continue

  if [[ -f "$path" ]]; then
    current_sha="$(shasum -a 256 "$path" | awk '{print $1}')"
    if [[ "$current_sha" == "$sha" ]]; then
      continue
    fi
  fi

  shopt -s nullglob
  parts=("$path".part-*)
  shopt -u nullglob
  if (( ${#parts[@]} == 0 )); then
    echo "missing split parts for $path" >&2
    exit 1
  fi

  mkdir -p "$(dirname "$path")"
  tmp="$path.tmp.$$"
  cat "${parts[@]}" > "$tmp"

  actual_size="$(wc -c < "$tmp" | tr -d ' ')"
  actual_sha="$(shasum -a 256 "$tmp" | awk '{print $1}')"
  if [[ "$actual_size" != "$size" || "$actual_sha" != "$sha" ]]; then
    rm -f "$tmp"
    echo "verification failed for $path" >&2
    exit 1
  fi

  chmod "$mode" "$tmp"
  mv "$tmp" "$path"
done < lfs-parts.manifest

echo "Restored split LFS files."
