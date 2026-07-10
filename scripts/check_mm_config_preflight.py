#!/usr/bin/env python3
import json
import re
import sys
from pathlib import Path


def load_json(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:
        raise RuntimeError(f"failed to read JSON {path}: {exc}") from exc


def normalize_mm_index_dims(value):
    if not isinstance(value, dict):
        return None
    out = {}
    for name, dim in value.items():
        if isinstance(dim, (int, float)):
            out[str(name)] = int(dim)
        else:
            return None
    return out


def main() -> int:
    root = Path(__file__).resolve().parents[2]
    errors: list[str] = []

    project_default = root / "server-data-service/nas-mm-gateway/configs/project.default.json"
    index_full_cfg = root / "server-data-service/nas-mm-gateway/configs/index.module-configs.full.json"
    module_root = root / "server-data-service/nas-mm-modules"
    root_defaults = root / "nas_all_in_one/pkg/config/defaults.go"
    socket_defaults = root / "nas_all_in_one/pkg/config/mm_nas_socket_defaults.go"
    mm_installer = root / "build_package/mm_docker/install-mm-docker.sh"
    root_installer = root / "build_package/install.sh"
    bundle_preparer = root / "build_package/prepare_bundle.sh"

    try:
        pd = load_json(project_default)
    except RuntimeError as exc:
        print(f"[mm-config-check] {exc}", file=sys.stderr)
        return 1

    try:
        full_cfg = load_json(index_full_cfg)
    except RuntimeError as exc:
        errors.append(str(exc))
        full_cfg = {}

    if not isinstance(full_cfg, dict):
        errors.append(f"{index_full_cfg}: must be a JSON object map")
        full_cfg = {}

    modules = pd.get("modules")
    if not isinstance(modules, list):
        print("[mm-config-check] project.default.json: modules must be a list", file=sys.stderr)
        return 1
    modules_by_id = {m.get("id"): m for m in modules if isinstance(m, dict)}

    # Upper-layer must provide module socket and timeout for gatewaycfg-derived runtime fields.
    required_gateway_modules = [
        "core-meta-module",
        "thumbnail-module",
        "context-gate-module",
        "face-pipeline-module",
        "animal-pipeline-module",
        "video-pipeline-module",
        "mm-index-module",
        "text-index-module",
        "content-search-module",
        "memory-index-module",
        "file-gateway-module",
    ]
    for module_id in required_gateway_modules:
        m = modules_by_id.get(module_id)
        if not isinstance(m, dict):
            errors.append(f"project.default.json missing modules[].id={module_id}")
            continue
        socket_path = str(m.get("socket_path", "")).strip()
        timeout_ms = m.get("timeout_ms")
        if not socket_path:
            errors.append(f"project.default.json modules[{module_id}].socket_path is empty")
        if not isinstance(timeout_ms, (int, float)) or int(timeout_ms) <= 0:
            errors.append(f"project.default.json modules[{module_id}].timeout_ms must be > 0")

    # Index "full config" must include all module keys (big-and-complete defaults).
    required_full_keys = [
        "nas_mm_common",
        "nas_mm_core_meta",
        "nas_mm_thumbnail",
        "nas_mm_context_gate",
        "nas_mm_face_pipe",
        "nas_mm_animal_pipe",
        "nas_mm_video_pipe",
        "nas_mm_index",
        "nas_mm_text_index",
        "nas_mm_content_search",
        "nas_mm_memory_index",
    ]
    for k in required_full_keys:
        if k not in full_cfg:
            errors.append(f"{index_full_cfg}: missing top-level key {k!r}")

    # Global infra must not be configured inside index branch configs.
    common_cfg = full_cfg.get("nas_mm_common")
    if isinstance(common_cfg, dict):
        if "nats_url" in common_cfg and str(common_cfg.get("nats_url", "")).strip():
            errors.append(f"{index_full_cfg}: nas_mm_common.nats_url must be empty/absent (global infra belongs to root)")
        if "qdrant_url" in common_cfg and str(common_cfg.get("qdrant_url", "")).strip():
            errors.append(f"{index_full_cfg}: nas_mm_common.qdrant_url must be empty/absent (global infra belongs to root)")

    # Ensure root provides required global infra defaults.
    try:
        defaults_text = root_defaults.read_text(encoding="utf-8")
    except Exception as exc:
        errors.append(f"failed to read root defaults {root_defaults}: {exc}")
        defaults_text = ""
    if "NAS_NATS_URL" not in defaults_text:
        errors.append(f"root defaults missing NAS_NATS_URL: {root_defaults}")
    if "NAS_QDRANT_URL" not in defaults_text:
        errors.append(f"root defaults missing NAS_QDRANT_URL: {root_defaults}")
    if "NAS_SEAWEEDFS_FILER_URL" not in defaults_text:
        errors.append(f"root defaults missing NAS_SEAWEEDFS_FILER_URL: {root_defaults}")
    if "NAS_AI_GATEWAY_URL" not in defaults_text:
        errors.append(f"root defaults missing NAS_AI_GATEWAY_URL: {root_defaults}")

    # Index gateway project.default.json must not hardcode global infra endpoints.
    ingest = pd.get("ingest") if isinstance(pd, dict) else None
    if isinstance(ingest, dict):
        nats = ingest.get("nats")
        completion = ingest.get("completion")
        if isinstance(nats, dict) and str(nats.get("url", "")).strip():
            errors.append(f"{project_default}: ingest.nats.url must be empty (injected from root NAS_NATS_URL)")
        if isinstance(completion, dict) and str(completion.get("url", "")).strip():
            errors.append(f"{project_default}: ingest.completion.url must be empty (injected from root NAS_NATS_URL)")
        if "seaweed_sub" in ingest:
            errors.append(f"{project_default}: ingest.seaweed_sub is forbidden; file-gateway publishes file events to NATS")
        if str(ingest.get("file_event_source", "")).strip() != "nats":
            errors.append(f"{project_default}: ingest.file_event_source must be nats")

    mm_index_cfg = full_cfg.get("nas_mm_index") if isinstance(full_cfg, dict) else None
    want_dims = {}
    if isinstance(mm_index_cfg, dict):
        if "embedding_dim" in mm_index_cfg:
            errors.append(f"{index_full_cfg}: nas_mm_index.embedding_dim is forbidden; use collection_embedding_dims only")
        dims = mm_index_cfg.get("collection_embedding_dims")
        normalized_dims = normalize_mm_index_dims(dims)
        if normalized_dims is None:
            errors.append(f"{index_full_cfg}: nas_mm_index.collection_embedding_dims is required")
        else:
            want_dims = normalized_dims
            if set(want_dims) != {"face", "object", "image_global"}:
                errors.append(f"{index_full_cfg}: nas_mm_index.collection_embedding_dims keys must be exactly face, object, image_global")
            for name in ("face", "object", "image_global"):
                if int(want_dims.get(name, 0) or 0) <= 0:
                    errors.append(f"{index_full_cfg}: nas_mm_index.collection_embedding_dims.{name} must be > 0")

    # Go index modules must receive release-safe bootstrap configs only. Business
    # dependency values live in index.module-configs.full.json / config center,
    # not in module-local config.json where they can mask config-center drift.
    # Source-local config.json is optional because the installer materializes the
    # bootstrap files in the release stack.
    module_config_keys = {
        "core-meta-module": "nas_mm_core_meta",
        "thumbnail-module": "nas_mm_thumbnail",
        "context-gate-module": "nas_mm_context_gate",
        "face-pipeline-module": "nas_mm_face_pipe",
        "animal-pipeline-module": "nas_mm_animal_pipe",
        "video-pipeline-module": "nas_mm_video_pipe",
        "mm-index-module": "nas_mm_index",
        "text-index-module": "nas_mm_text_index",
        "content-search-module": "nas_mm_content_search",
        "memory-index-module": "nas_mm_memory_index",
    }
    allowed_bootstrap_keys = {"config_module", "gateway_config_url", "request_timeout_ms"}

    try:
        installer_text = mm_installer.read_text(encoding="utf-8")
    except Exception as exc:
        errors.append(f"failed to read MM installer {mm_installer}: {exc}")
        installer_text = ""
    try:
        root_installer_text = root_installer.read_text(encoding="utf-8")
    except Exception as exc:
        errors.append(f"failed to read root installer {root_installer}: {exc}")
        root_installer_text = ""
    try:
        bundle_preparer_text = bundle_preparer.read_text(encoding="utf-8")
    except Exception as exc:
        errors.append(f"failed to read bundle preparer {bundle_preparer}: {exc}")
        bundle_preparer_text = ""
    mm_qdrant_init = module_root / "mm-index-module/db-init/init-qdrant.sh"
    try:
        mm_qdrant_init_text = mm_qdrant_init.read_text(encoding="utf-8")
    except Exception as exc:
        errors.append(f"failed to read MM index Qdrant init {mm_qdrant_init}: {exc}")
        mm_qdrant_init_text = ""

    if root_installer_text and "MM_MODULE_CONFIG_CENTER_FILE=" not in root_installer_text:
        errors.append(f"{root_installer}: mm-index Qdrant init must receive MM_MODULE_CONFIG_CENTER_FILE")
    if root_installer_text and "MM_MODULE_CONFIG_RESOLVER=" not in root_installer_text:
        errors.append(f"{root_installer}: mm-index Qdrant init must receive MM_MODULE_CONFIG_RESOLVER")
    if mm_qdrant_init_text and "resolve-mm-module-config.py" not in mm_qdrant_init_text:
        errors.append(f"{mm_qdrant_init}: must use the shared MM module config resolver")

    for mod_name, expected_module_key in module_config_keys.items():
        mod_dir = module_root / mod_name
        if not mod_dir.is_dir():
            errors.append(f"missing module directory: {mod_dir}")
            continue
        configs_dir = mod_dir / "configs"
        if not configs_dir.is_dir():
            errors.append(f"missing module config directory: {configs_dir}")

        materialize_call = f'write_mm_bootstrap_config {expected_module_key} "$STACK_ROOT/nas-mm-modules/{mod_name}/configs/config.json"'
        if installer_text and materialize_call not in installer_text:
            errors.append(f"{mm_installer}: missing bootstrap materialization for {mod_name} ({expected_module_key})")
        copy_call = f'require_copy "$ROOT_DIR/server-data-service/nas-mm-modules/{mod_name}" "$BUNDLE_DIR/apps/nas-mm-docker/nas-mm-modules/"'
        if bundle_preparer_text and copy_call not in bundle_preparer_text:
            errors.append(f"{bundle_preparer}: missing bundle copy for {mod_name}")
        dockerfile_path = mod_dir / "Dockerfile"
        if dockerfile_path.exists():
            try:
                dockerfile_text = dockerfile_path.read_text(encoding="utf-8")
            except Exception as exc:
                errors.append(f"failed to read Dockerfile {dockerfile_path}: {exc}")
                dockerfile_text = ""
            binary_match = re.search(r"COPY\s+bin/([A-Za-z0-9_.-]+)\s+", dockerfile_text)
            if binary_match:
                binary_name = binary_match.group(1)
                build_output = f'-o "bin/{binary_name}"'
                if bundle_preparer_text and build_output not in bundle_preparer_text:
                    errors.append(f"{bundle_preparer}: missing runtime binary build for {mod_name} ({binary_name})")

        cfg_path = module_root / mod_name / "configs/config.json"
        if not cfg_path.exists():
            continue
        try:
            cfg = load_json(cfg_path)
        except RuntimeError as exc:
            errors.append(str(exc))
            continue
        if not isinstance(cfg, dict):
            errors.append(f"{cfg_path}: must be a JSON object")
            continue
        module_value = cfg.get("config_module")
        if not isinstance(module_value, str) or module_value.strip() != expected_module_key:
            errors.append(f"{cfg_path}: config_module must equal {expected_module_key!r}")
        extra_keys = sorted(set(cfg) - allowed_bootstrap_keys)
        if extra_keys:
            errors.append(f"{cfg_path}: release config must be bootstrap-only; remove keys {extra_keys}")
        if "request_timeout_ms" in cfg:
            timeout_ms = cfg.get("request_timeout_ms")
            if not isinstance(timeout_ms, (int, float)) or int(timeout_ms) <= 0:
                errors.append(f"{cfg_path}: request_timeout_ms must be > 0 when present")

    try:
        socket_text = socket_defaults.read_text(encoding="utf-8")
    except Exception as exc:
        errors.append(f"failed to read socket defaults {socket_defaults}: {exc}")
        socket_text = ""
    match = re.search(r"const\s+nasMMIndexSocketJSON\s*=\s*`([^`]*)`", socket_text, re.S)
    if not match:
        errors.append(f"{socket_defaults}: nasMMIndexSocketJSON not found")
    else:
        try:
            socket_cfg = json.loads(match.group(1))
            if "embedding_dim" in socket_cfg:
                errors.append(f"{socket_defaults}: nasMMIndexSocketJSON.embedding_dim is forbidden; use collection_embedding_dims only")
            dims = socket_cfg.get("collection_embedding_dims")
            normalized_dims = normalize_mm_index_dims(dims)
            if normalized_dims is None:
                errors.append(f"{socket_defaults}: nasMMIndexSocketJSON.collection_embedding_dims is required")
            elif want_dims and normalized_dims != want_dims:
                errors.append(f"{socket_defaults}: nasMMIndexSocketJSON.collection_embedding_dims must equal nas_mm_index config-center seed {want_dims}")
        except Exception as exc:
            errors.append(f"{socket_defaults}: nasMMIndexSocketJSON is not valid JSON: {exc}")

    if errors:
        print("[mm-config-check] FAILED:", file=sys.stderr)
        for item in errors:
            print(f"  - {item}", file=sys.stderr)
        return 1

    print("[mm-config-check] OK: mm config preflight passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
