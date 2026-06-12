#!/usr/bin/env python3
import json
import sys
from pathlib import Path


def fail(message: str) -> None:
    print(f"[db-contract] {message}", file=sys.stderr)
    raise SystemExit(1)


def main() -> None:
    if len(sys.argv) != 2:
        fail("usage: validate-db-update-contract.py <build_package/db-init>")

    root = Path(sys.argv[1]).resolve()
    contract_path = root / "update-contract.json"
    if not contract_path.is_file():
        fail(f"missing contract: {contract_path}")

    data = json.loads(contract_path.read_text(encoding="utf-8"))
    modules = data.get("nas_modules")
    if not isinstance(modules, list) or not modules:
        fail("contract nas_modules must be a non-empty list")

    seen = set()
    for module in modules:
        name = str(module.get("module", "")).strip()
        if not name:
            fail("module entry missing module name")
        if name in seen:
            fail(f"duplicate module entry: {name}")
        seen.add(name)

        for key in ("clean_init", "clean_schema"):
            rel = str(module.get(key, "")).strip()
            if not rel:
                fail(f"{name}: missing {key}")
            p = root / rel
            if not p.is_file():
                fail(f"{name}: missing {key} file: {rel}")

        updates_dir = str(module.get("updates_dir", "")).strip()
        if not updates_dir:
            fail(f"{name}: missing updates_dir")
        if not (root / updates_dir).is_dir():
            fail(f"{name}: missing updates_dir: {updates_dir}")

        if "sqlite" in module.get("datastores", []):
            db_path = str(module.get("clean_db_path", "")).strip()
            if db_path and not db_path.startswith("/"):
                fail(f"{name}: clean_db_path must be absolute when declared")

        if "qdrant" in module.get("datastores", []):
            rel = str(module.get("qdrant_init", "")).strip()
            if not rel:
                fail(f"{name}: qdrant datastore requires qdrant_init")
            if not (root / rel).is_file():
                fail(f"{name}: missing qdrant_init file: {rel}")
            qdrant_updates_dir = str(module.get("qdrant_updates_dir", "")).strip()
            if not qdrant_updates_dir:
                fail(f"{name}: qdrant datastore requires qdrant_updates_dir")
            if not (root / qdrant_updates_dir).is_dir():
                fail(f"{name}: missing qdrant_updates_dir: {qdrant_updates_dir}")
            collections = module.get("qdrant_collections")
            if not isinstance(collections, list) or not collections:
                fail(f"{name}: qdrant datastore requires qdrant_collections")

    print(f"[db-contract] ok: {len(modules)} NAS module entries")


if __name__ == "__main__":
    main()
