from __future__ import annotations

import json
import os
import sys
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from layout_repair import apply_rule_repair, maybe_llm_repair


def getenv(key: str, default: str) -> str:
    v = os.getenv(key)
    return v if v else default


def getenv_int(key: str, default: int) -> int:
    raw = getenv(key, str(default)).strip()
    try:
        return int(raw)
    except Exception:
        return default


def _now_unix() -> int:
    return int(time.time())


def _read_body(rfile, headers) -> bytes:
    try:
        ln = int(headers.get("Content-Length", "0"))
    except ValueError:
        ln = 0
    return rfile.read(ln) if ln > 0 else b""


def _truncate(s: str, max_chars: int) -> str:
    if max_chars <= 0:
        return s
    if len(s) <= max_chars:
        return s
    return s[:max_chars]


def _meta_index_text(path: str, kind: str, size_bytes: int, note: str = "") -> str:
    max_chars = getenv_int("DOC_POSTPROCESS_INDEX_MAX_CHARS", 20000)
    p = Path(path or "<unknown>")
    parts = [
        f"文件名: {p.name}",
        f"路径: {path}",
        f"类型: {kind}",
        f"扩展名: {(p.suffix or '').lower()}",
        f"大小字节: {size_bytes}",
    ]
    if note:
        parts.append(f"说明: {note}")
    return _truncate("\n".join(parts), max_chars)


def _build_index_text(core_text: str, extras: list[str]) -> str:
    max_chars = getenv_int("DOC_POSTPROCESS_INDEX_MAX_CHARS", 20000)
    parts = []
    if core_text.strip():
        parts.append(core_text.strip())
    for x in extras:
        x = str(x or "").strip()
        if x:
            parts.append(x)
    return _truncate("\n\n".join(parts), max_chars)


def _path_prefix_allowed(abs_path: str) -> bool:
    raw = getenv("DOC_POSTPROCESS_EMBED_ALLOWED_PREFIXES", "").strip()
    if not raw:
        raw = getenv("DOC_OCR_ALLOWED_PATH_PREFIXES", "").strip()
    if not raw:
        return True
    try:
        real = os.path.realpath(abs_path)
    except OSError:
        return False
    for p in [os.path.normpath(x.strip()) for x in raw.split(",") if x.strip()]:
        try:
            root = os.path.realpath(p)
        except OSError:
            continue
        if real == root or real.startswith(root + os.sep):
            return True
    return False


def _collect_exported_image_paths(image_refs: list[Any]) -> list[tuple[str, str]]:
    out: list[tuple[str, str]] = []
    for ref in image_refs:
        if not isinstance(ref, dict):
            continue
        ep = str(ref.get("export_path") or "").strip()
        if not ep or not os.path.isfile(ep):
            continue
        if not os.path.isabs(ep):
            continue
        if not _path_prefix_allowed(ep):
            continue
        rtype = str(ref.get("type") or "embed").strip() or "embed"
        rid = str(ref.get("ref_id") or "")[:12]
        page = ref.get("page")
        label = f"{rtype}:{rid}"
        if page is not None:
            label += f":p{page}"
        out.append((label, ep))
    return out


def _invoke_dococr_raw_text(base_url: str, image_path: str, sub_file_id: str) -> str:
    timeout_s = getenv_int("DOC_POSTPROCESS_EMBED_OCR_HTTP_TIMEOUT_S", 120)
    url = base_url.rstrip("/") + "/invoke"
    body = json.dumps(
        {"action": "dococr.raw_extract", "input": {"path": image_path, "file_id": sub_file_id}},
        ensure_ascii=False,
    ).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        headers={"Content-Type": "application/json; charset=utf-8"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=max(5, timeout_s)) as resp:
            raw = resp.read()
    except (urllib.error.URLError, TimeoutError, OSError):
        return ""
    try:
        obj = json.loads(raw.decode("utf-8", errors="replace")) if raw else {}
    except json.JSONDecodeError:
        return ""
    if not bool(obj.get("ok")):
        return ""
    outp = obj.get("output") if isinstance(obj.get("output"), dict) else {}
    return str(outp.get("text") or "").strip()


def _embed_ocr_sections(file_id: str, image_refs: list[Any]) -> tuple[list[str], dict[str, Any]]:
    if getenv("DOC_POSTPROCESS_EMBED_OCR", "1").strip() == "0":
        return [], {}
    pairs = _collect_exported_image_paths(image_refs)
    max_n = getenv_int("DOC_POSTPROCESS_EMBED_OCR_MAX_IMAGES", 16)
    max_sec_chars = getenv_int("DOC_POSTPROCESS_EMBED_OCR_MAX_SECTION_CHARS", 4000)
    base = getenv("DOC_POSTPROCESS_DOC_OCR_BASE_URL", "http://127.0.0.1:19122").strip()
    meta_embed: dict[str, Any] = {}
    if not pairs or not base:
        return [], {}
    sections: list[str] = []
    ok = 0
    fail = 0
    fid_base = file_id or "asset"
    for label, ep in pairs[: max(0, max_n)]:
        sub_id = f"{fid_base}:embed:{label}"[:240]
        txt = _invoke_dococr_raw_text(base, ep, sub_id)
        if txt:
            ok += 1
            block = f"[图表/图片 OCR {label}]\n{_truncate(txt, max_sec_chars)}"
            sections.append(block)
        else:
            fail += 1
    meta_embed.update(
        {
            "enabled": True,
            "candidates": len(pairs),
            "attempted": min(len(pairs), max(0, max_n)),
            "ocr_sections": len(sections),
            "ocr_ok": ok,
            "ocr_fail": fail,
        }
    )
    return sections, meta_embed


def _cell_text(v: Any, max_cell_chars: int) -> str:
    if v is None:
        return ""
    sv = str(v).strip()
    if not sv:
        return ""
    return sv[:max_cell_chars] if max_cell_chars > 0 else sv


def _append_limited_row_parts(
    parts: list[str],
    label: str,
    rows: list[tuple[int, list[Any]]],
    max_chars: int,
    max_rows: int,
    max_cell_chars: int,
) -> bool:
    rows_added = 0
    for r, raw_vals in rows:
        if max_rows > 0 and rows_added >= max_rows:
            break
        vals = [_cell_text(v, max_cell_chars) for v in raw_vals]
        vals = [v for v in vals if v]
        if not vals:
            continue
        parts.append(f"[{label}] row{r}: " + " | ".join(vals[:64]))
        rows_added += 1
        if max_chars > 0 and len("\n".join(parts)) >= max_chars:
            return True
    return False


def _excel_build_index_text(excel_obj: dict[str, Any]) -> str:
    max_chars = getenv_int("DOC_POSTPROCESS_INDEX_MAX_CHARS", 20000)
    max_rows = getenv_int("DOC_POSTPROCESS_TABLE_INDEX_MAX_ROWS", getenv_int("DOC_POSTPROCESS_EXCEL_INDEX_MAX_ROWS", 1000))
    max_cell_chars = getenv_int("DOC_POSTPROCESS_EXCEL_INDEX_MAX_CELL_CHARS", 80)
    sheets = excel_obj.get("sheets") if isinstance(excel_obj.get("sheets"), list) else []
    sheet_names = [str(s.get("sheet") or "") for s in sheets if isinstance(s, dict)]
    parts = ["Excel 工作簿"]
    if sheet_names:
        parts.append("Sheets: " + ", ".join([n for n in sheet_names if n][:32]))
    for s in sheets[:8]:
        if not isinstance(s, dict):
            continue
        name = str(s.get("sheet") or "").strip()
        cells = s.get("cells") if isinstance(s.get("cells"), list) else []
        if not name or not cells:
            continue
        by_row: dict[int, list[dict[str, Any]]] = {}
        for it in cells:
            if not isinstance(it, dict):
                continue
            r = it.get("r")
            if not isinstance(r, int):
                continue
            by_row.setdefault(r, []).append(it)
        header_row = None
        for r in sorted(by_row.keys())[:20]:
            vals = []
            for rc in by_row.get(r) or []:
                v = rc.get("v")
                if isinstance(v, str):
                    v = v.strip()
                    if v:
                        vals.append(v[:24])
                elif isinstance(v, (int, float)):
                    vals.append(str(v))
            if len(vals) >= 3:
                header_row = (r, vals[:12])
                break
        if header_row:
            parts.append(f"[{name}] header@row{header_row[0]}: " + " | ".join(header_row[1]))

        rows: list[tuple[int, list[Any]]] = []
        for r in sorted(by_row.keys()):
            row_vals = [rc.get("v") for rc in sorted(by_row.get(r) or [], key=lambda x: int(x.get("c") or 0))]
            rows.append((r, row_vals))
        if _append_limited_row_parts(parts, name, rows, max_chars, max_rows, max_cell_chars):
            return _truncate("\n".join(parts).strip(), max_chars)
    return _truncate("\n".join(parts).strip(), max_chars)


def _table_build_index_text(table_obj: dict[str, Any]) -> str:
    max_chars = getenv_int("DOC_POSTPROCESS_INDEX_MAX_CHARS", 20000)
    max_rows = getenv_int("DOC_POSTPROCESS_TABLE_INDEX_MAX_ROWS", getenv_int("DOC_POSTPROCESS_CSV_INDEX_PREVIEW_ROWS", 1000))
    max_cell_chars = getenv_int("DOC_POSTPROCESS_TABLE_INDEX_MAX_CELL_CHARS", 80)
    header = table_obj.get("header") if isinstance(table_obj.get("header"), list) else []
    rows = table_obj.get("rows") if isinstance(table_obj.get("rows"), list) else []
    parts = ["CSV/TSV 表格"]
    if header:
        parts.append("header: " + " | ".join([_cell_text(x, max_cell_chars) for x in header[:64] if _cell_text(x, max_cell_chars)]))
    indexed_rows = [(i + 1, r if isinstance(r, list) else [r]) for i, r in enumerate(rows)]
    if _append_limited_row_parts(parts, "table", indexed_rows, max_chars, max_rows, max_cell_chars):
        return _truncate("\n".join(parts).strip(), max_chars)
    return _truncate("\n".join(parts).strip(), max_chars)


def postprocess(input_obj: dict[str, Any]) -> dict[str, Any]:
    path = str(input_obj.get("path") or "").strip()
    file_id = str(input_obj.get("file_id") or input_obj.get("asset_id") or "").strip()
    kind = str(input_obj.get("kind") or "unknown").strip() or "unknown"
    size_bytes = 0
    try:
        size_bytes = int(input_obj.get("size_bytes") or 0)
    except Exception:
        size_bytes = 0

    artifacts = input_obj.get("artifacts") if isinstance(input_obj.get("artifacts"), dict) else {}
    meta = dict(input_obj.get("meta") if isinstance(input_obj.get("meta"), dict) else {})
    image_refs = input_obj.get("image_refs") if isinstance(input_obj.get("image_refs"), list) else []
    engine = str(meta.get("engine") or input_obj.get("engine") or "")
    meta.setdefault("engine", engine)
    meta.setdefault("ts", _now_unix())

    text = str(input_obj.get("text") or "").strip()
    markdown = str(input_obj.get("markdown") or "").strip()
    spreadsheet = input_obj.get("spreadsheet") if isinstance(input_obj.get("spreadsheet"), dict) else None
    table = input_obj.get("table") if isinstance(input_obj.get("table"), dict) else None
    confidence = input_obj.get("confidence")

    doc_text = text or markdown
    if spreadsheet:
        doc_text = _excel_build_index_text(spreadsheet)
    elif table:
        doc_text = _table_build_index_text(table)

    layout_trace: dict[str, Any] = {}
    doc_text, rules_meta = apply_rule_repair(doc_text)
    layout_trace["rules"] = rules_meta

    min_conf = float(getenv("DOC_POSTPROCESS_MIN_CONFIDENCE_FOR_INDEX", "0.60"))
    if isinstance(confidence, (int, float)) and float(confidence) < min_conf:
        meta["fallback"] = True
        meta["fallback_reason"] = "low_confidence"
        meta["min_confidence_for_index"] = min_conf
        doc_text = _meta_index_text(path, kind, size_bytes, note=f"low confidence parse: {float(confidence):.2f}")
    if not doc_text.strip():
        meta["fallback"] = True
        meta["fallback_reason"] = str(meta.get("fallback_reason") or "empty_parse_result")
        note = "parser returned empty content"
        if meta.get("fallback_reason") == "extract_exception":
            note = str(meta.get("error") or note)[:200]
        doc_text = _meta_index_text(path, kind, size_bytes, note=note)

    doc_text, llm_meta = maybe_llm_repair(doc_text, meta, confidence)
    if llm_meta is not None:
        layout_trace["llm"] = llm_meta
    if layout_trace:
        meta["layout_repair"] = layout_trace

    embed_secs, embed_meta = _embed_ocr_sections(file_id, image_refs)
    if embed_meta:
        meta["embed_ocr"] = embed_meta

    extras = [*embed_secs, _meta_index_text(path, kind, size_bytes)]
    index_text = _build_index_text(doc_text, extras)
    return {
        "file_id": file_id or (f"path:{path}" if path else ""),
        "path": path,
        "kind": kind,
        "index_text": index_text,
        "image_refs": image_refs,
        "artifacts": artifacts,
        "meta": meta,
    }


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def _write_json(self, code: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        up = urlparse(self.path)
        if up.path.startswith("/health"):
            self._write_json(200, {"ok": True, "service": "doc-postprocess-module"})
            return
        if up.path.startswith("/capabilities"):
            self._write_json(200, {"ok": True, "capabilities": ["doc.postprocess"]})
            return
        self.send_error(404)

    def do_POST(self) -> None:
        up = urlparse(self.path)
        if not up.path.startswith("/invoke"):
            self.send_error(404)
            return
        raw = _read_body(self.rfile, self.headers)
        try:
            obj = json.loads(raw.decode("utf-8", errors="replace")) if raw else {}
            action = str(obj.get("action") or "").strip()
            inp = obj.get("input") or {}
            if isinstance(inp, dict) and "input" in inp and isinstance(inp.get("input"), dict):
                inp = inp["input"]
            if action != "doc.postprocess":
                self._write_json(400, {"ok": False, "error": "unsupported action"})
                return
            if not isinstance(inp, dict):
                inp = {}
            self._write_json(200, {"ok": True, "output": postprocess(inp)})
        except Exception as e:
            self._write_json(500, {"ok": False, "error": str(e)[:500]})


def main() -> None:
    # Default 19126: avoid clashing with face-model-service (19123) on host network.
    bind = getenv("DOC_POSTPROCESS_BIND", "0.0.0.0:19126").strip()
    host, _, port_s = bind.partition(":")
    port = int(port_s or "19126")
    httpd = ThreadingHTTPServer((host, port), Handler)
    print(json.dumps({"event": "doc_postprocess_listen", "bind": bind}, ensure_ascii=False), flush=True, file=sys.stderr)
    httpd.serve_forever()


if __name__ == "__main__":
    main()
