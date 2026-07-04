#!/usr/bin/env python3
import argparse
import json
import sys
from pathlib import Path
from typing import Any


def fail(message: str) -> None:
    print(f"[mm-config-resolver] {message}", file=sys.stderr)
    raise SystemExit(1)


def load_json(path: Path) -> dict[str, Any]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:
        fail(f"failed to read JSON {path}: {exc}")
    if not isinstance(data, dict):
        fail(f"JSON root must be an object: {path}")
    return data


def read_path(data: Any, dotted_path: str) -> Any:
    current = data
    for part in dotted_path.split("."):
        if not part:
            fail(f"invalid empty path segment in {dotted_path!r}")
        if not isinstance(current, dict) or part not in current:
            fail(f"path not found: {dotted_path}")
        current = current[part]
    return current


def config_candidates(explicit_config: str, module_dir: str, repo_root: str) -> list[Path]:
    candidates: list[Path] = []
    if explicit_config.strip():
        candidates.append(Path(explicit_config).expanduser())
    if module_dir.strip():
        candidates.append(Path(module_dir).expanduser() / "configs/config.json")
    if repo_root.strip() and module_dir.strip():
        candidates.append(Path(repo_root).expanduser() / "server-data-service/nas-mm-modules" / module_dir / "configs/config.json")
    return candidates


def center_candidates(explicit_center: str, stack_root: str, repo_root: str) -> list[Path]:
    candidates: list[Path] = []
    if explicit_center.strip():
        candidates.append(Path(explicit_center).expanduser())
    if stack_root.strip():
        candidates.append(Path(stack_root).expanduser() / "nas-mm-gateway/configs/index.module-configs.full.json")
    if repo_root.strip():
        candidates.append(Path(repo_root).expanduser() / "server-data-service/nas-mm-gateway/configs/index.module-configs.full.json")
    return candidates


def first_existing(paths: list[Path], label: str) -> Path:
    for path in paths:
        if path.exists():
            return path
    fail(f"{label} not found; searched: {', '.join(str(p) for p in paths)}")


def resolve_effective_config(config_path: Path, centers: list[Path], expected_module: str) -> dict[str, Any]:
    data = load_json(config_path)
    module_key = data.get("config_module")
    if not isinstance(module_key, str) or not module_key.strip():
        if expected_module and expected_module != "":
            fail(f"bootstrap config missing config_module: {config_path}")
        return data
    module_key = module_key.strip()
    if expected_module and module_key != expected_module:
        fail(f"config_module mismatch: got {module_key!r}, want {expected_module!r}")

    center_path = first_existing(centers, "MM module config center")
    center = load_json(center_path)
    resolved = center.get(module_key)
    if not isinstance(resolved, dict):
        fail(f"config center missing object key {module_key!r}: {center_path}")
    return resolved


def main() -> None:
    parser = argparse.ArgumentParser(description="Resolve effective MM module config from bootstrap config and config-center seed.")
    parser.add_argument("--config", default="", help="module bootstrap/full config path")
    parser.add_argument("--center", default="", help="index.module-configs.full.json path")
    parser.add_argument("--stack-root", default="", help="NAS MM stack root containing nas-mm-gateway and nas-mm-modules")
    parser.add_argument("--repo-root", default="", help="source repository root")
    parser.add_argument("--module-dir", required=True, help="module directory name under nas-mm-modules")
    parser.add_argument("--module-key", required=True, help="expected config_module key")
    parser.add_argument("--get", default="", help="optional dotted path to print from the resolved config")
    args = parser.parse_args()

    config_path = first_existing(
        config_candidates(args.config, args.module_dir, args.repo_root),
        "MM module config",
    )
    resolved = resolve_effective_config(
        config_path,
        center_candidates(args.center, args.stack_root, args.repo_root),
        args.module_key,
    )
    output: Any = read_path(resolved, args.get) if args.get else resolved
    if isinstance(output, (dict, list)):
        json.dump(output, sys.stdout, ensure_ascii=False, separators=(",", ":"))
        sys.stdout.write("\n")
    else:
        sys.stdout.write(str(output))
        sys.stdout.write("\n")


if __name__ == "__main__":
    main()
