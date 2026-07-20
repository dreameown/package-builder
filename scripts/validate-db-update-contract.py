#!/usr/bin/env python3
import json
import re
import subprocess
import sqlite3
import sys
import tempfile
from pathlib import Path

RUNTIME_SCHEMA_MODE_MIRROR_DDL = 1
RUNTIME_SCHEMA_MODE_FORBID_DDL = 2
SQLITE_DDL_PATTERN = re.compile(
    r"\b(?:CREATE\s+(?:VIRTUAL\s+)?TABLE|ALTER\s+TABLE|DROP\s+TABLE|CREATE\s+(?:UNIQUE\s+)?INDEX|CREATE\s+TRIGGER|CREATE\s+VIEW)\b",
    re.IGNORECASE,
)


def fail(message: str) -> None:
    print(f"[db-contract] {message}", file=sys.stderr)
    raise SystemExit(1)


def resolve_module_path(root: Path, repo_root: Path | None, module: dict, key: str) -> Path:
    rel = str(module.get(key, "")).strip()
    if not rel:
        fail(f"{module.get('module', '<unknown>')}: missing {key}")
    direct = root / rel
    if direct.exists():
        return direct
    source_dir = str(module.get("schema_source_dir", "")).strip()
    if source_dir and repo_root is not None and "/" in rel:
        source_path = repo_root / source_dir / rel.split("/", 1)[1]
        if source_path.exists():
            return source_path
    return direct


def validate_sqlite_schema(schema_path: Path, module_name: str, assertions: object) -> None:
    with tempfile.NamedTemporaryFile(prefix=f"{module_name}-", suffix=".sqlite3") as tmp:
        conn = sqlite3.connect(tmp.name)
        try:
            conn.executescript(schema_path.read_text(encoding="utf-8"))
            if assertions is None:
                return
            if not isinstance(assertions, dict):
                fail(f"{module_name}: sqlite_schema_assertions must be an object")
            required_columns = assertions.get("required_columns", {})
            if required_columns is None:
                required_columns = {}
            if not isinstance(required_columns, dict):
                fail(f"{module_name}: sqlite_schema_assertions.required_columns must be an object")
            for table_name, columns in required_columns.items():
                table = str(table_name).strip()
                if not table:
                    fail(f"{module_name}: required_columns contains empty table name")
                if not isinstance(columns, list) or not columns:
                    fail(f"{module_name}: required_columns.{table} must be a non-empty list")
                rows = conn.execute(f"PRAGMA table_info({quote_sqlite_identifier(table)})").fetchall()
                actual = {str(row[1]) for row in rows}
                if not actual:
                    fail(f"{module_name}: schema assertion table missing: {table}")
                for column in columns:
                    col = str(column).strip()
                    if not col:
                        fail(f"{module_name}: required_columns.{table} contains empty column")
                    if col not in actual:
                        fail(f"{module_name}: schema assertion missing column: {table}.{col}")
        except sqlite3.Error as exc:
            fail(f"{module_name}: invalid sqlite clean schema {schema_path}: {exc}")
        finally:
            conn.close()


def quote_sqlite_identifier(identifier: str) -> str:
    return '"' + identifier.replace('"', '""') + '"'


def extract_runtime_sqlite_tables(source_root: Path, module_name: str) -> dict[str, set[str]]:
    tables: dict[str, set[str]] = {}
    if not source_root.is_dir():
        fail(f"source root missing: {source_root}")
    for path in iter_runtime_source_files(source_root):
        text = path.read_text(encoding="utf-8", errors="ignore")
        for match in re.finditer(r"CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(", text, re.IGNORECASE):
            table = match.group(1)
            start = match.end() - 1
            body, _ = read_balanced_parenthesized(text, start)
            if body is None:
                fail(f"{module_name}: could not parse runtime DDL table {table} in {path}")
            columns = sqlite_column_names_from_body(body)
            if columns:
                tables.setdefault(table, set()).update(columns)
    return tables


def iter_runtime_source_files(source_root: Path):
    if not source_root.is_dir():
        fail(f"source root missing: {source_root}")
    for path in source_root.rglob("*"):
        if not path.is_file():
            continue
        if path.suffix not in {".go", ".ts", ".js"}:
            continue
        if path.name.endswith("_test.go") or path.name.endswith(".test.ts") or path.name.endswith(".test.js"):
            continue
        if "node_modules" in path.parts or "dist" in path.parts or "vendor" in path.parts:
            continue
        yield path


def validate_runtime_has_no_sqlite_ddl(module_name: str, source_roots: list[Path]) -> None:
    violations: list[str] = []
    for source_root in source_roots:
        for path in iter_runtime_source_files(source_root):
            text = path.read_text(encoding="utf-8", errors="ignore")
            for line_number, line in enumerate(text.splitlines(), 1):
                if SQLITE_DDL_PATTERN.search(line):
                    violations.append(f"{path}:{line_number}")
    if violations:
        shown = ", ".join(violations[:8])
        more = "" if len(violations) <= 8 else f", ... {len(violations) - 8} more"
        fail(f"{module_name}: runtime_schema_mode=2 forbids SQLite DDL in runtime sources: {shown}{more}")


def validate_update_files(module_name: str, updates_path: Path) -> None:
    for path in sorted(updates_path.iterdir()):
        if not path.is_file() or path.name == "README.md":
            continue
        if path.suffix not in {".sql", ".sh"}:
            fail(f"{module_name}: unsupported update file extension: {path}")
        if path.suffix == ".sh":
            mode = path.stat().st_mode
            if mode & 0o111 == 0:
                fail(f"{module_name}: update shell script must be executable: {path}")


def run_sqlite_contract_file(module_name: str, db_path: Path, file_path: Path) -> None:
    if file_path.suffix == ".sql":
        try:
            conn = sqlite3.connect(db_path)
            try:
                conn.executescript(file_path.read_text(encoding="utf-8"))
            finally:
                conn.close()
        except sqlite3.Error as exc:
            fail(f"{module_name}: SQLite update failed {file_path}: {exc}")
        return
    if file_path.suffix == ".sh":
        try:
            subprocess.run(
                [str(file_path), str(db_path)],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                text=True,
            )
        except subprocess.CalledProcessError as exc:
            detail = (exc.stderr or "").strip()
            suffix = f": {detail}" if detail else ""
            fail(f"{module_name}: SQLite script failed {file_path}{suffix}")
        return
    fail(f"{module_name}: unsupported SQLite contract file: {file_path}")


def sqlite_user_tables(conn: sqlite3.Connection) -> list[str]:
    rows = conn.execute(
        """
        SELECT name
        FROM sqlite_master
        WHERE type IN ('table', 'view')
          AND name NOT LIKE 'sqlite_%'
        ORDER BY name
        """
    ).fetchall()
    return [str(row[0]) for row in rows]


def sqlite_table_columns(conn: sqlite3.Connection, table: str) -> set[str]:
    rows = conn.execute(f"PRAGMA table_info({quote_sqlite_identifier(table)})").fetchall()
    return {str(row[1]) for row in rows}


def validate_sqlite_partial_upgrade(
    module_name: str,
    clean_init_path: Path,
    clean_schema_path: Path,
    updates_path: Path,
) -> None:
    with tempfile.TemporaryDirectory(prefix=f"{module_name}-partial-upgrade-") as tmp_dir:
        tmp = Path(tmp_dir)
        clean_db = tmp / "clean.sqlite3"
        actual_db = tmp / "actual.sqlite3"

        run_sqlite_contract_file(module_name, clean_db, clean_init_path)

        try:
            conn = sqlite3.connect(actual_db)
            try:
                conn.execute("CREATE TABLE install_partial_marker(id INTEGER PRIMARY KEY)")
                conn.commit()
            finally:
                conn.close()
        except sqlite3.Error as exc:
            fail(f"{module_name}: could not create partial-upgrade fixture: {exc}")

        run_sqlite_contract_file(module_name, actual_db, clean_init_path)
        for update_path in sorted(updates_path.iterdir()):
            if update_path.is_file() and update_path.suffix in {".sql", ".sh"}:
                run_sqlite_contract_file(module_name, actual_db, update_path)

        clean = sqlite3.connect(clean_db)
        actual = sqlite3.connect(actual_db)
        try:
            clean_tables = sqlite_user_tables(clean)
            actual_tables = set(sqlite_user_tables(actual))
            missing_tables = [table for table in clean_tables if table not in actual_tables]
            if missing_tables:
                fail(f"{module_name}: partial upgrade missing SQLite tables: {', '.join(missing_tables[:20])}")
            for table in clean_tables:
                missing_columns = sorted(sqlite_table_columns(clean, table) - sqlite_table_columns(actual, table))
                if missing_columns:
                    fail(
                        f"{module_name}: partial upgrade missing SQLite columns "
                        f"{table}.{', '.join(missing_columns)}"
                    )
        except sqlite3.Error as exc:
            fail(f"{module_name}: partial upgrade schema assertion failed: {exc}")
        finally:
            actual.close()
            clean.close()


def validate_sqlite_clean_init_idempotent(module_name: str, clean_init_path: Path) -> None:
    with tempfile.TemporaryDirectory(prefix=f"{module_name}-clean-idempotent-") as tmp_dir:
        db_path = Path(tmp_dir) / "clean.sqlite3"
        run_sqlite_contract_file(module_name, db_path, clean_init_path)
        run_sqlite_contract_file(module_name, db_path, clean_init_path)


def validate_sqlite_updates_idempotent(module_name: str, clean_init_path: Path, updates_path: Path) -> None:
    with tempfile.TemporaryDirectory(prefix=f"{module_name}-updates-idempotent-") as tmp_dir:
        db_path = Path(tmp_dir) / "clean.sqlite3"
        run_sqlite_contract_file(module_name, db_path, clean_init_path)
        update_files = [
            path
            for path in sorted(updates_path.iterdir())
            if path.is_file() and path.suffix in {".sql", ".sh"}
        ]
        for _ in range(2):
            for update_path in update_files:
                run_sqlite_contract_file(module_name, db_path, update_path)


def validate_module_db_path_contract(module_name: str, module: dict) -> None:
    db_path = str(module.get("clean_db_path", "")).strip()
    if "sqlite" in module.get("datastores", []) and not db_path:
        fail(f"{module_name}: sqlite module must declare clean_db_path")
    if db_path and not db_path.startswith("/"):
        fail(f"{module_name}: clean_db_path must be absolute when declared")
    required_paths = {
        "mm-gateway-index-state": "/var/lib/nas/mm-gateway/index_state.sqlite",
        "mm-gateway-file-catalog": "/var/lib/nas/mm-gateway/file_catalog.sqlite",
        "mm-gateway-dead-letters": "/var/lib/nas/mm-gateway/dead-letter-tasks.sqlite",
    }
    expected = required_paths.get(module_name)
    if expected is not None and db_path != expected:
        fail(f"{module_name}: clean_db_path must be {expected}")


def read_balanced_parenthesized(text: str, start: int) -> tuple[str | None, int]:
    if start >= len(text) or text[start] != "(":
        return None, start
    depth = 0
    quote = ""
    out = []
    i = start
    while i < len(text):
        ch = text[i]
        if quote:
            out.append(ch)
            if ch == quote:
                quote = ""
            elif ch == "\\":
                i += 1
                if i < len(text):
                    out.append(text[i])
            i += 1
            continue
        if ch in ("'", '"', "`"):
            quote = ch
            out.append(ch)
            i += 1
            continue
        if ch == "(":
            depth += 1
            if depth > 1:
                out.append(ch)
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return "".join(out), i + 1
            out.append(ch)
        else:
            out.append(ch)
        i += 1
    return None, start


def sqlite_column_names_from_body(body: str) -> set[str]:
    columns: set[str] = set()
    for item in split_sqlite_columns(body):
        stripped = item.strip()
        if not stripped:
            continue
        first = stripped.split(None, 1)[0].strip().strip('"`[]')
        if first.upper() in {"PRIMARY", "FOREIGN", "UNIQUE", "CHECK", "CONSTRAINT"}:
            continue
        if re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", first):
            columns.add(first)
    return columns


def split_sqlite_columns(body: str) -> list[str]:
    parts: list[str] = []
    quote = ""
    depth = 0
    current: list[str] = []
    i = 0
    while i < len(body):
        ch = body[i]
        if quote:
            current.append(ch)
            if ch == quote:
                quote = ""
            elif ch == "\\":
                i += 1
                if i < len(body):
                    current.append(body[i])
            i += 1
            continue
        if ch in ("'", '"', "`"):
            quote = ch
            current.append(ch)
        elif ch == "(":
            depth += 1
            current.append(ch)
        elif ch == ")":
            depth -= 1
            current.append(ch)
        elif ch == "," and depth == 0:
            parts.append("".join(current))
            current = []
        else:
            current.append(ch)
        i += 1
    if current:
        parts.append("".join(current))
    return parts


def validate_runtime_schema(schema_path: Path, module_name: str, source_roots: list[Path]) -> None:
    runtime_tables: dict[str, set[str]] = {}
    for source_root in source_roots:
        for table, columns in extract_runtime_sqlite_tables(source_root, module_name).items():
            runtime_tables.setdefault(table, set()).update(columns)
    if not runtime_tables:
        fail(f"{module_name}: no runtime SQLite schema declarations found in declared sources")
    with tempfile.NamedTemporaryFile(prefix=f"{module_name}-clean-", suffix=".sqlite3") as tmp:
        conn = sqlite3.connect(tmp.name)
        try:
            conn.executescript(schema_path.read_text(encoding="utf-8"))
            for table, runtime_columns in sorted(runtime_tables.items()):
                rows = conn.execute(f"PRAGMA table_info({quote_sqlite_identifier(table)})").fetchall()
                clean_columns = {str(row[1]) for row in rows}
                if not clean_columns:
                    fail(f"{module_name}: clean schema missing runtime table {table}")
                missing = sorted(runtime_columns - clean_columns)
                if missing:
                    fail(f"{module_name}: clean schema missing runtime columns {table}: {', '.join(missing)}")
        finally:
            conn.close()


def main() -> None:
    if len(sys.argv) < 2:
        fail("usage: validate-db-update-contract.py <build_package/db-init> [--repo-root <repo-root>] [--nexusgen-server-src <server/src>]")

    root = Path(sys.argv[1]).resolve()
    repo_root: Path | None = None
    nexusgen_server_src: Path | None = None
    i = 2
    while i < len(sys.argv):
        flag = sys.argv[i]
        if i + 1 >= len(sys.argv):
            fail("usage: validate-db-update-contract.py <build_package/db-init> [--repo-root <repo-root>] [--nexusgen-server-src <server/src>]")
        value = Path(sys.argv[i + 1]).resolve()
        if flag == "--repo-root":
            repo_root = value
        elif flag == "--nexusgen-server-src":
            nexusgen_server_src = value
        else:
            fail("usage: validate-db-update-contract.py <build_package/db-init> [--repo-root <repo-root>] [--nexusgen-server-src <server/src>]")
        i += 2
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

        clean_init_path = resolve_module_path(root, repo_root, module, "clean_init")
        if not clean_init_path.is_file():
            fail(f"{name}: missing clean_init file: {clean_init_path}")
        clean_schema_path = resolve_module_path(root, repo_root, module, "clean_schema")
        if not clean_schema_path.is_file():
            fail(f"{name}: missing clean_schema file: {clean_schema_path}")

        updates_dir = str(module.get("updates_dir", "")).strip()
        if not updates_dir:
            fail(f"{name}: missing updates_dir")
        updates_path = resolve_module_path(root, repo_root, module, "updates_dir")
        if not updates_path.is_dir():
            fail(f"{name}: missing updates_dir: {updates_path}")
        validate_update_files(name, updates_path)

        if "sqlite" in module.get("datastores", []):
            validate_module_db_path_contract(name, module)
            validate_sqlite_schema(clean_schema_path, name, module.get("sqlite_schema_assertions"))
            validate_sqlite_clean_init_idempotent(name, clean_init_path)
            validate_sqlite_updates_idempotent(name, clean_init_path, updates_path)
            validate_sqlite_partial_upgrade(name, clean_init_path, clean_schema_path, updates_path)
            runtime_schema_mode = module.get("runtime_schema_mode", RUNTIME_SCHEMA_MODE_MIRROR_DDL)
            if (
                name == "nexusgen-server"
                and nexusgen_server_src is not None
                and runtime_schema_mode == RUNTIME_SCHEMA_MODE_MIRROR_DDL
            ):
                validate_runtime_schema(clean_schema_path, name, [nexusgen_server_src])
            runtime_sources = module.get("runtime_schema_sources", [])
            if runtime_sources:
                if name == "nexusgen-server" and nexusgen_server_src is not None:
                    resolved_sources = [nexusgen_server_src]
                elif repo_root is None:
                    fail(f"{name}: runtime_schema_sources requires --repo-root")
                else:
                    if not isinstance(runtime_sources, list):
                        fail(f"{name}: runtime_schema_sources must be a list")
                    resolved_sources = []
                    for rel in runtime_sources:
                        rel_path = str(rel).strip()
                        if not rel_path:
                            fail(f"{name}: runtime_schema_sources contains empty path")
                        resolved_sources.append(repo_root / rel_path)
                if runtime_schema_mode == RUNTIME_SCHEMA_MODE_FORBID_DDL:
                    validate_runtime_has_no_sqlite_ddl(name, resolved_sources)
                elif runtime_schema_mode == RUNTIME_SCHEMA_MODE_MIRROR_DDL:
                    validate_runtime_schema(
                        clean_schema_path,
                        name,
                        resolved_sources,
                    )
                else:
                    fail(f"{name}: unsupported runtime_schema_mode: {runtime_schema_mode}")

        if "qdrant" in module.get("datastores", []):
            rel = str(module.get("qdrant_init", "")).strip()
            if not rel:
                fail(f"{name}: qdrant datastore requires qdrant_init")
            qdrant_init_path = resolve_module_path(root, repo_root, module, "qdrant_init")
            if not qdrant_init_path.is_file():
                fail(f"{name}: missing qdrant_init file: {qdrant_init_path}")
            qdrant_updates_dir = str(module.get("qdrant_updates_dir", "")).strip()
            if not qdrant_updates_dir:
                fail(f"{name}: qdrant datastore requires qdrant_updates_dir")
            qdrant_updates_path = resolve_module_path(root, repo_root, module, "qdrant_updates_dir")
            if not qdrant_updates_path.is_dir():
                fail(f"{name}: missing qdrant_updates_dir: {qdrant_updates_path}")
            collections = module.get("qdrant_collections")
            if not isinstance(collections, list) or not collections:
                fail(f"{name}: qdrant datastore requires qdrant_collections")

    print(f"[db-contract] ok: {len(modules)} NAS module entries")


if __name__ == "__main__":
    main()
