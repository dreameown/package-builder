#!/usr/bin/env python3
import json
import shutil
import sys
from pathlib import Path


def fail(message: str) -> None:
    print(f"[db-stage] {message}", file=sys.stderr)
    raise SystemExit(1)


def copytree_contents(src: Path, dst: Path) -> None:
    if not src.is_dir():
        fail(f"schema source missing: {src}")
    if dst.exists():
        shutil.rmtree(dst)
    dst.mkdir(parents=True, exist_ok=True)
    for item in sorted(src.iterdir()):
        target = dst / item.name
        if item.is_dir():
            shutil.copytree(item, target)
        else:
            shutil.copy2(item, target)


def main() -> None:
    if len(sys.argv) < 4:
        fail("usage: stage-db-init-from-sources.py <contract.json> <repo-root> <dest-db-init> [--module-source <module>=<path>]...")
    contract_path = Path(sys.argv[1]).resolve()
    repo_root = Path(sys.argv[2]).resolve()
    dest_root = Path(sys.argv[3]).resolve()
    source_overrides: dict[str, Path] = {}
    i = 4
    while i < len(sys.argv):
        if sys.argv[i] != "--module-source" or i + 1 >= len(sys.argv):
            fail("usage: stage-db-init-from-sources.py <contract.json> <repo-root> <dest-db-init> [--module-source <module>=<path>]...")
        value = sys.argv[i + 1]
        if "=" not in value:
            fail(f"invalid --module-source value: {value} (expected <module>=<path>)")
        module_name, source_path = value.split("=", 1)
        module_name = module_name.strip()
        source_path = source_path.strip()
        if not module_name or not source_path:
            fail(f"invalid --module-source value: {value} (expected <module>=<path>)")
        source_overrides[module_name] = Path(source_path).resolve()
        i += 2
    if not contract_path.is_file():
        fail(f"contract missing: {contract_path}")

    data = json.loads(contract_path.read_text(encoding="utf-8"))
    modules = data.get("nas_modules")
    if not isinstance(modules, list) or not modules:
        fail("contract nas_modules must be a non-empty list")

    if dest_root.exists():
        shutil.rmtree(dest_root)
    dest_root.mkdir(parents=True, exist_ok=True)
    shutil.copy2(contract_path, dest_root / "update-contract.json")

    for module in modules:
        name = str(module.get("module", "")).strip()
        source_dir = str(module.get("schema_source_dir", "")).strip()
        clean_init = str(module.get("clean_init", "")).strip()
        if not name:
            fail("module entry missing module name")
        if not source_dir:
            fail(f"{name}: missing schema_source_dir")
        if "/" not in clean_init:
            fail(f"{name}: clean_init must include module directory")
        module_dir = clean_init.split("/", 1)[0]
        source_path = source_overrides.get(name, repo_root / source_dir)
        copytree_contents(source_path, dest_root / module_dir)

    print(f"[db-stage] staged {len(modules)} NAS module schemas into {dest_root}")


if __name__ == "__main__":
    main()
