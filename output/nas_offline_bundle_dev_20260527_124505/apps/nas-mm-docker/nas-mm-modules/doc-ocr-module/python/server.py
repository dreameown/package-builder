from __future__ import annotations

import hashlib
import http.client
import json
import multiprocessing as mp
import os
import queue
import re
import shutil
import shlex
import socket
import subprocess
import sys
import tempfile
import time
import traceback
import urllib.error
import urllib.request
import zipfile
from dataclasses import dataclass
from datetime import date, datetime, time as datetime_time
from decimal import Decimal
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlencode, urlparse
import xml.etree.ElementTree as ET


def getenv(key: str, default: str) -> str:
    v = os.getenv(key)
    return v if v else default


def getenv_int(key: str, default: int) -> int:
    raw = getenv(key, str(default)).strip()
    try:
        return int(raw)
    except Exception:
        return default


def _log_event(event: str, payload: dict[str, Any]) -> None:
    if getenv("DOC_OCR_LOG", "1").strip() == "0":
        return
    obj = {"event": event, **payload}
    print(json.dumps(obj, ensure_ascii=False), flush=True, file=sys.stderr)


def _now_unix() -> int:
    return int(time.time())


def _sha256_text(s: str) -> str:
    return hashlib.sha256((s or "").encode("utf-8", errors="replace")).hexdigest()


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


def _allowed_prefixes() -> list[str]:
    raw = getenv("DOC_OCR_ALLOWED_PATH_PREFIXES", "").strip()
    if raw:
        return [os.path.normpath(x.strip()) for x in raw.split(",") if x.strip()]
    return []


def _path_is_allowed(abs_path: str) -> bool:
    try:
        art = Path(getenv("DOC_OCR_ARTIFACT_ROOT", "./.dococr-artifacts")).resolve()
        real = os.path.realpath(abs_path)
        art_s = str(art)
        if real == art_s or real.startswith(art_s + os.sep):
            return True
    except OSError:
        pass
    prefixes = _allowed_prefixes()
    if not prefixes:
        return False
    try:
        real = os.path.realpath(abs_path)
    except OSError:
        return False
    for p in prefixes:
        try:
            root = os.path.realpath(p)
        except OSError:
            continue
        if real == root or real.startswith(root + os.sep):
            return True
    return False


def _artifact_root() -> Path:
    # Default to workspace-local path so it works without root privileges.
    return Path(getenv("DOC_OCR_ARTIFACT_ROOT", "./.dococr-artifacts")).resolve()


def _file_gateway_socket() -> str:
    return getenv("FILE_GATEWAY_SOCKET", getenv("NAS_FILE_GATEWAY_SOCKET", "")).strip()


def _file_gateway_base_url() -> str:
    return getenv("FILE_GATEWAY_BASE_URL", "").strip()


def _file_gateway_configured() -> bool:
    return bool(_file_gateway_socket() or _file_gateway_base_url())


def _is_logical_storage_path(path: str) -> bool:
    """User-relative logical path (file.path), not host absolute — read via file-gateway."""
    p = (path or "").strip().replace("\\", "/")
    if not p:
        return False
    if p.startswith("/"):
        return False
    if len(p) >= 2 and p[1] == ":":
        return False
    return True


class _UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, uds: str, timeout: float | None):
        super().__init__("localhost", timeout=timeout)
        self._uds = uds

    def connect(self) -> None:
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        if self.timeout is not None:
            self.sock.settimeout(self.timeout)
        self.sock.connect(self._uds)


def _download_via_file_gateway(rel_path: str, owner_user_id: str, storage_bucket: str, dest_abs: str) -> int:
    rel_path = rel_path.strip().lstrip("/")
    if not rel_path:
        raise RuntimeError("empty logical path for file gateway")
    uid = owner_user_id.strip()
    if not uid:
        raise RuntimeError("owner_user_id is required for file gateway read")
    qs = urlencode({"path": rel_path})
    req_path = f"/v1/files/download?{qs}"
    headers = {"X-NAS-User-Id": uid}
    sb = (storage_bucket or "").strip()
    if sb:
        headers["X-NAS-Storage-Bucket"] = sb
    ms = getenv_int("FILE_GATEWAY_TIMEOUT_MS", 120000)
    timeout = float(max(5, ms // 1000))
    max_bytes = getenv_int("DOC_OCR_MAX_FILE_BYTES", 256 * 1024 * 1024)
    sock_path = _file_gateway_socket()
    if sock_path:
        conn = _UnixHTTPConnection(sock_path, timeout=timeout)
        try:
            conn.request("GET", req_path, headers=headers)
            resp = conn.getresponse()
            status = resp.status
            if status < 200 or status >= 300:
                err_b = resp.read(2048).decode("utf-8", errors="replace")
                raise RuntimeError(f"file gateway status={status} body={err_b[:800]}")
            total = 0
            with open(dest_abs, "wb") as outf:
                while True:
                    chunk = resp.read(1024 * 1024)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > max_bytes:
                        raise RuntimeError(f"gateway file exceeds DOC_OCR_MAX_FILE_BYTES ({max_bytes})")
                    outf.write(chunk)
            return total
        finally:
            conn.close()
    base = _file_gateway_base_url().rstrip("/")
    if not base:
        raise RuntimeError("FILE_GATEWAY_SOCKET or FILE_GATEWAY_BASE_URL required for logical path")
    url = f"{base}/v1/files/download?{urlencode({'path': rel_path})}"
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            code = resp.getcode()
            if code is None or code < 200 or code >= 300:
                raise RuntimeError(f"file gateway HTTP status={code}")
            total = 0
            with open(dest_abs, "wb") as outf:
                while True:
                    chunk = resp.read(1024 * 1024)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > max_bytes:
                        raise RuntimeError(f"gateway file exceeds DOC_OCR_MAX_FILE_BYTES ({max_bytes})")
                    outf.write(chunk)
            return total
    except urllib.error.HTTPError as e:
        body = (e.read() or b"").decode("utf-8", errors="replace")[:800]
        raise RuntimeError(f"file gateway HTTPError {e.code}: {body}") from e


def _materialize_local_file(path: str, file_id: str, owner_user_id: str, storage_bucket: str) -> tuple[str, str | None]:
    """Return (absolute path for extract_raw, temp_download_path_or_none to unlink)."""
    path = (path or "").strip()
    if os.path.isabs(path) and os.path.isfile(path):
        if not _path_is_allowed(path):
            raise RuntimeError("path not allowed by DOC_OCR_ALLOWED_PATH_PREFIXES")
        return path, None
    if _is_logical_storage_path(path):
        if not _file_gateway_configured():
            raise RuntimeError(
                "logical path requires FILE_GATEWAY_SOCKET or FILE_GATEWAY_BASE_URL; "
                "set these on doc-ocr (same as text-index file gateway)."
            )
        fid = file_id or f"path:{path}"
        shard = hashlib.sha256(fid.encode("utf-8", errors="replace")).hexdigest()[:8]
        ext = Path(path).suffix or ""
        out_dir = _artifact_root() / "fg_download" / shard / _sha256_text(fid)[:16]
        out_dir.mkdir(parents=True, exist_ok=True)
        dest = str((out_dir / f"src{ext}").resolve())
        _download_via_file_gateway(path, owner_user_id, storage_bucket, dest)
        if not os.path.isfile(dest):
            raise RuntimeError("file gateway download produced no file")
        if not _path_is_allowed(dest):
            raise RuntimeError("downloaded file not under DOC_OCR_ARTIFACT_ROOT or allowed prefixes")
        return dest, dest
    if os.path.isabs(path):
        if not os.path.isfile(path):
            raise RuntimeError("path not a file")
        if not _path_is_allowed(path):
            raise RuntimeError("path not allowed by DOC_OCR_ALLOWED_PATH_PREFIXES")
        return path, None
    raise RuntimeError("path must be absolute or logical (user-relative for file-gateway)")


def _artifact_write(rel: str, content: str | bytes) -> str:
    root = _artifact_root()
    rel_norm = rel.replace("\\", "/").lstrip("/")
    if rel_norm.startswith("../") or "/../" in rel_norm:
        raise RuntimeError("invalid artifact path")
    out = root / rel_norm
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_suffix(out.suffix + ".tmp")
    if isinstance(content, bytes):
        tmp.write_bytes(content)
    else:
        tmp.write_text(content, encoding="utf-8")
    os.replace(str(tmp), str(out))
    return rel_norm


def _meta_index_text(path: str, kind: str, size_bytes: int, note: str = "") -> str:
    max_chars = getenv_int("DOC_OCR_INDEX_MAX_CHARS", 20000)
    p = Path(path)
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


def _safe_read_file(path: str, max_bytes: int) -> bytes:
    with open(path, "rb") as f:
        return f.read(max(0, max_bytes))


def _is_image_path(p: str) -> bool:
    x = (p or "").lower()
    return x.endswith((".png", ".jpg", ".jpeg", ".bmp", ".tif", ".tiff", ".webp", ".gif", ".heic", ".heif"))


def _is_doc_path(p: str) -> bool:
    x = (p or "").lower()
    return x.endswith((".pdf", ".doc", ".docx", ".ppt", ".pptx", ".xls", ".xlsx", ".pages", ".key", ".rtf"))

def _is_excel_path(p: str) -> bool:
    x = (p or "").lower()
    return x.endswith((".xlsx", ".xls"))


def _is_csv_path(p: str) -> bool:
    x = (p or "").lower()
    return x.endswith((".csv", ".tsv"))


def _is_pdf_path(p: str) -> bool:
    return (p or "").lower().endswith(".pdf")


def _is_docx_path(p: str) -> bool:
    return (p or "").lower().endswith(".docx")


def _is_pptx_path(p: str) -> bool:
    return (p or "").lower().endswith(".pptx")


def _is_plain_text_path(p: str) -> bool:
    x = (p or "").lower()
    return x.endswith((".txt", ".md", ".markdown", ".log", ".json", ".jsonl", ".xml", ".html", ".htm"))


def _is_office_text_convert_path(p: str) -> bool:
    x = (p or "").lower()
    return x.endswith((".doc", ".ppt", ".pages", ".key", ".rtf"))


def _is_numbers_path(p: str) -> bool:
    return (p or "").lower().endswith(".numbers")


def _json_safe(v: Any) -> Any:
    if v is None or isinstance(v, (str, int, float, bool)):
        return v
    if isinstance(v, (datetime, date, datetime_time)):
        return v.isoformat()
    if isinstance(v, Decimal):
        return float(v)
    if isinstance(v, (list, tuple)):
        return [_json_safe(x) for x in v]
    if isinstance(v, dict):
        return {str(k): _json_safe(val) for k, val in v.items()}
    return str(v)


def _run_cmd(cmd: list[str], timeout_s: int) -> tuple[int, str, str]:
    proc = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        timeout=max(1, int(timeout_s)),
        check=False,
    )
    return int(proc.returncode), (proc.stdout or ""), (proc.stderr or "")


def _pdf_extract_text_layer(pdf_path: str) -> str:
    """
    Extract embedded text from PDF pages (selectable text).
    Does not replace OCR for scanned pages (those stay empty here).
    """
    if getenv("DOC_OCR_PDF_TEXT_LAYER", "1").strip() == "0":
        return ""
    try:
        import fitz  # type: ignore  # pymupdf
    except ImportError:
        return ""
    max_pages = getenv_int("DOC_OCR_PDF_TEXT_LAYER_MAX_PAGES", 500)
    max_chars = getenv_int("DOC_OCR_PDF_TEXT_LAYER_MAX_CHARS", getenv_int("DOC_OCR_INDEX_MAX_CHARS", 20000))
    try:
        doc = fitz.open(pdf_path)
    except Exception as ex:
        _log_event("pdf_text_layer_open_fail", {"path": pdf_path, "error": str(ex)[:300]})
        return ""
    parts: list[str] = []
    chars = 0
    try:
        n_pages = int(doc.page_count)
        limit = n_pages if max_pages <= 0 else min(n_pages, max_pages)
        for i in range(limit):
            try:
                page = doc.load_page(i)
                t = str(page.get_text("text") or "").strip()
            except Exception:
                t = ""
            if t:
                parts.append(t)
                chars += len(t) + 2
            if max_chars > 0:
                if chars >= max_chars:
                    break
    finally:
        try:
            doc.close()
        except Exception:
            pass
    out = "\n\n".join(parts).strip()
    if max_chars > 0 and len(out) > max_chars:
        out = out[:max_chars]
    return out


def _pdf_text_layer_fast_enabled() -> bool:
    return getenv("DOC_OCR_PDF_TEXT_LAYER_FAST_PATH", "1").strip() != "0"


def _pdf_text_layer_fast_min_chars() -> int:
    return getenv_int("DOC_OCR_PDF_TEXT_LAYER_FAST_MIN_CHARS", 512)


def _pdf_text_layer_rich_enough(text: str) -> bool:
    return len((text or "").strip()) >= max(1, _pdf_text_layer_fast_min_chars())


def _merge_pdf_text_layer(primary: str, layer_text: str) -> str:
    primary = (primary or "").strip()
    layer_text = (layer_text or "").strip()
    if not layer_text:
        return primary
    if not primary:
        return layer_text
    if layer_text in primary:
        return primary
    if primary in layer_text:
        return layer_text
    return (primary + "\n\n[PDF text layer]\n" + layer_text).strip()


def _pdf_export_embedded_rasters(
    pdf_path: str,
    shard: str,
    file_id: str,
    artifacts: dict[str, str],
) -> list[dict[str, Any]]:
    """
    Export embedded PDF images (xref rasters) for downstream OCR + index_text merge.
    Writes bytes under artifact_root and returns refs with absolute export_path.
    """
    if getenv("DOC_OCR_PDF_EMBED_EXPORT", "1").strip() == "0":
        return []
    try:
        import fitz  # type: ignore  # pymupdf
    except ImportError:
        _log_event("pdf_embed_export_skip", {"reason": "pymupdf_missing", "path": pdf_path})
        return []

    max_n = getenv_int("DOC_OCR_PDF_EMBED_EXPORT_MAX_IMAGES", 32)
    max_bytes = getenv_int("DOC_OCR_PDF_EMBED_EXPORT_MAX_BYTES", 8 * 1024 * 1024)
    min_edge = getenv_int("DOC_OCR_PDF_EMBED_MIN_EDGE", 24)
    if max_n <= 0:
        return []

    out_refs: list[dict[str, Any]] = []
    seen_xref: set[int] = set()
    try:
        doc = fitz.open(pdf_path)
    except Exception as ex:
        _log_event("pdf_embed_export_open_fail", {"path": pdf_path, "error": str(ex)[:300]})
        return []

    try:
        for pno in range(int(doc.page_count)):
            if len(out_refs) >= max_n:
                break
            try:
                page = doc.load_page(pno)
                image_list = page.get_images(full=True) or []
            except Exception:
                continue
            for info in image_list:
                if len(out_refs) >= max_n:
                    break
                try:
                    xref = int(info[0])
                except Exception:
                    continue
                if xref in seen_xref:
                    continue
                seen_xref.add(xref)
                pix = None
                try:
                    try:
                        pix = fitz.Pixmap(doc, xref)
                    except Exception:
                        continue
                    if int(getattr(pix, "n") or 0) >= 5:
                        pix2 = fitz.Pixmap(fitz.csRGB, pix)
                        try:
                            pix.close()
                        except Exception:
                            pass
                        pix = pix2
                    w = int(getattr(pix, "width") or 0)
                    h = int(getattr(pix, "height") or 0)
                    if min(w, h) < min_edge:
                        continue
                    try:
                        png_bytes = pix.tobytes("png")
                    except Exception:
                        continue
                    if max_bytes > 0 and len(png_bytes) > max_bytes:
                        continue
                    idx = len(out_refs)
                    rel_norm = f"dococr/{shard}/{file_id}/embed/img_{idx:03d}_p{pno}_x{xref}.png"
                    rel_norm = rel_norm.replace("\\", "/").lstrip("/")
                    if rel_norm.startswith("../") or "/../" in rel_norm:
                        continue
                    _artifact_write(rel_norm, png_bytes)
                    abs_p = str((_artifact_root() / rel_norm).resolve())
                    if not _path_is_allowed(abs_p):
                        _log_event("pdf_embed_export_path_not_allowed", {"export_path": abs_p})
                        continue
                    ref_id = hashlib.sha256(
                        f"{pdf_path}|{xref}|{pno}".encode("utf-8", errors="replace")
                    ).hexdigest()[:16]
                    out_refs.append(
                        {
                            "type": "exported_pdf_image",
                            "ref_id": ref_id,
                            "export_path": abs_p,
                            "page": pno + 1,
                            "xref": xref,
                            "width": w,
                            "height": h,
                            "position": {"kind": "pdf_image", "page": pno + 1, "xref": xref},
                        }
                    )
                finally:
                    if pix is not None:
                        try:
                            pix.close()
                        except Exception:
                            pass
    finally:
        try:
            doc.close()
        except Exception:
            pass

    if out_refs:
        artifacts["embedded_pdf_exports_json"] = _artifact_write(
            f"dococr/{shard}/{file_id}/embedded_pdf_exports.json",
            json.dumps({"path": pdf_path, "file_id": file_id, "exports": out_refs}, ensure_ascii=False),
        )
        _log_event("pdf_embed_export_done", {"path": pdf_path, "file_id": file_id, "n": len(out_refs)})
    return out_refs


def _soffice_convert(input_path: str, out_dir: str, target: str, timeout_s: int) -> str | None:
    soffice_bin = getenv("DOC_OCR_SOFFICE_BIN", "soffice").strip() or "soffice"
    cmd = [
        soffice_bin,
        "--headless",
        "--convert-to",
        target,
        "--outdir",
        out_dir,
        input_path,
    ]
    rc, _out, _err = _run_cmd(cmd, timeout_s)
    if rc != 0:
        return None
    base = Path(input_path).stem
    if ":" in target:
        ext = target.split(":")[0]
    else:
        ext = target
    cand = Path(out_dir) / f"{base}.{ext}"
    return str(cand) if cand.exists() else None


def _normalize_for_extraction(path: str, shard: str, file_id: str, artifacts: dict[str, str], meta: dict[str, Any]) -> str:
    """
    Normalize diverse office formats into a smaller canonical set before extraction.
    - doc/docx/ppt/pptx/pages/key -> pdf
    - numbers -> xlsx (fallback csv)
    """
    ext = (Path(path).suffix or "").lower()
    if ext in {".pdf", ".txt", ".md", ".csv", ".tsv", ".xlsx", ".xls"}:
        meta["normalized"] = False
        return path

    timeout_s = getenv_int("DOC_OCR_NORMALIZE_TIMEOUT_S", 120)
    work = Path(tempfile.mkdtemp(prefix=f"dococr-{shard}-"))
    meta["normalize_workdir"] = str(work)

    if _is_numbers_path(path):
        xlsx = _soffice_convert(path, str(work), "xlsx", timeout_s)
        if xlsx:
            meta["normalized"] = True
            meta["normalized_from"] = path
            meta["normalized_to"] = xlsx
            artifacts["normalized_ref"] = _artifact_write(
                f"dococr/{shard}/{file_id}/normalized_path.txt",
                xlsx,
            )
            return xlsx
        csvp = _soffice_convert(path, str(work), "csv", timeout_s)
        if csvp:
            meta["normalized"] = True
            meta["normalized_from"] = path
            meta["normalized_to"] = csvp
            artifacts["normalized_ref"] = _artifact_write(
                f"dococr/{shard}/{file_id}/normalized_path.txt",
                csvp,
            )
            return csvp
        return path

    if ext in {".doc", ".docx", ".ppt", ".pptx", ".pages", ".key"}:
        pdf = _soffice_convert(path, str(work), "pdf", timeout_s)
        if pdf:
            meta["normalized"] = True
            meta["normalized_from"] = path
            meta["normalized_to"] = pdf
            artifacts["normalized_ref"] = _artifact_write(
                f"dococr/{shard}/{file_id}/normalized_path.txt",
                pdf,
            )
            return pdf
    return path


def _canonical_kind(path: str, kind: str) -> str:
    if kind in {"oversized"}:
        return "meta"
    if _is_excel_path(path) or _is_csv_path(path):
        return "spreadsheet"
    if _is_doc_path(path):
        return "document"
    if _is_image_path(path):
        return "image"
    return "text"


def _docx_collect_text_from_xml(xml_bytes: bytes) -> list[str]:
    ns = {"w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main"}
    try:
        root = ET.fromstring(xml_bytes)
    except ET.ParseError:
        return []

    def paragraph_text(p: ET.Element) -> str:
        parts: list[str] = []
        for node in p.iter():
            tag = node.tag.rsplit("}", 1)[-1]
            if tag == "t" and node.text:
                parts.append(node.text)
            elif tag == "tab":
                parts.append("\t")
            elif tag in {"br", "cr"}:
                parts.append("\n")
        return "".join(parts).strip()

    out: list[str] = []
    for p in root.findall(".//w:p", ns):
        text = paragraph_text(p)
        if text:
            out.append(text)
    return out


def _docx_fast_extract(path: str, shard: str, file_id: str, artifacts: dict[str, str]) -> dict[str, Any]:
    max_chars = getenv_int("DOC_OCR_DOCX_FAST_MAX_CHARS", 400000)
    text_parts: list[str] = []
    image_refs: list[dict[str, Any]] = []
    xml_names: list[str] = []

    with zipfile.ZipFile(path) as zf:
        names = set(zf.namelist())
        wanted = ["word/document.xml"]
        wanted.extend(sorted(n for n in names if n.startswith("word/header") and n.endswith(".xml")))
        wanted.extend(sorted(n for n in names if n.startswith("word/footer") and n.endswith(".xml")))
        wanted.extend(sorted(n for n in names if n in {"word/footnotes.xml", "word/endnotes.xml", "word/comments.xml"}))

        for name in wanted:
            if name not in names:
                continue
            chunks = _docx_collect_text_from_xml(zf.read(name))
            if chunks:
                xml_names.append(name)
                text_parts.extend(chunks)
            if max_chars > 0 and len("\n".join(text_parts)) >= max_chars:
                break

        for idx, name in enumerate(sorted(n for n in names if n.startswith("word/media/"))):
            ref_id = hashlib.sha256(f"{path}|{name}".encode("utf-8", errors="replace")).hexdigest()[:16]
            image_refs.append(
                {
                    "type": "embedded_docx_image",
                    "ref_id": ref_id,
                    "locator": name,
                    "position": {"kind": "docx_media", "locator": name},
                    "index": idx,
                }
            )

    text = "\n".join(text_parts).strip()
    if max_chars > 0 and len(text) > max_chars:
        text = text[:max_chars]

    artifacts["content_txt"] = _artifact_write(f"dococr/{shard}/{file_id}/docx_fast_content.txt", text)
    artifacts["docx_fast_manifest_json"] = _artifact_write(
        f"dococr/{shard}/{file_id}/docx_fast_manifest.json",
        json.dumps(
            {
                "path": path,
                "file_id": file_id,
                "xml_parts": xml_names,
                "text_chars": len(text),
                "embedded_image_count": len(image_refs),
            },
            ensure_ascii=False,
        ),
    )
    return {
        "text": text,
        "image_refs": image_refs,
        "xml_parts": xml_names,
        "embedded_image_count": len(image_refs),
    }


def _pptx_collect_text_from_xml(xml_bytes: bytes) -> list[str]:
    try:
        root = ET.fromstring(xml_bytes)
    except ET.ParseError:
        return []
    out: list[str] = []
    for node in root.iter():
        if node.tag.rsplit("}", 1)[-1] == "t" and node.text:
            text = node.text.strip()
            if text:
                out.append(text)
    return out


def _pptx_fast_extract(path: str, shard: str, file_id: str, artifacts: dict[str, str]) -> dict[str, Any]:
    max_chars = getenv_int("DOC_OCR_PPTX_FAST_MAX_CHARS", 400000)
    text_parts: list[str] = []
    image_refs: list[dict[str, Any]] = []
    xml_names: list[str] = []

    with zipfile.ZipFile(path) as zf:
        names = set(zf.namelist())
        wanted = sorted(
            (n for n in names if n.startswith("ppt/slides/slide") and n.endswith(".xml")),
            key=lambda n: int(re.sub(r"\D+", "", Path(n).stem) or "0"),
        )
        wanted.extend(sorted(n for n in names if n.startswith("ppt/notesSlides/notesSlide") and n.endswith(".xml")))

        for name in wanted:
            if name not in names:
                continue
            chunks = _pptx_collect_text_from_xml(zf.read(name))
            if chunks:
                xml_names.append(name)
                text_parts.extend(chunks)
            if max_chars > 0 and len("\n".join(text_parts)) >= max_chars:
                break

        for idx, name in enumerate(sorted(n for n in names if n.startswith("ppt/media/"))):
            ref_id = hashlib.sha256(f"{path}|{name}".encode("utf-8", errors="replace")).hexdigest()[:16]
            image_refs.append(
                {
                    "type": "embedded_pptx_image",
                    "ref_id": ref_id,
                    "locator": name,
                    "position": {"kind": "pptx_media", "locator": name},
                    "index": idx,
                }
            )

    text = "\n".join(text_parts).strip()
    if max_chars > 0 and len(text) > max_chars:
        text = text[:max_chars]

    artifacts["content_txt"] = _artifact_write(f"dococr/{shard}/{file_id}/pptx_fast_content.txt", text)
    artifacts["pptx_fast_manifest_json"] = _artifact_write(
        f"dococr/{shard}/{file_id}/pptx_fast_manifest.json",
        json.dumps(
            {
                "path": path,
                "file_id": file_id,
                "xml_parts": xml_names,
                "text_chars": len(text),
                "embedded_image_count": len(image_refs),
            },
            ensure_ascii=False,
        ),
    )
    return {
        "text": text,
        "image_refs": image_refs,
        "xml_parts": xml_names,
        "embedded_image_count": len(image_refs),
    }


def _decode_text_bytes(raw: bytes) -> str:
    for enc in ("utf-8-sig", "utf-16", "utf-16-le", "utf-16-be", "gb18030", "big5"):
        try:
            text = raw.decode(enc)
            if text:
                return text
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def _plain_text_extract(path: str, shard: str, file_id: str, artifacts: dict[str, str]) -> str:
    max_bytes = getenv_int("DOC_OCR_TEXT_MAX_BYTES", 8 * 1024 * 1024)
    max_chars = getenv_int("DOC_OCR_TEXT_MAX_CHARS", getenv_int("DOC_OCR_INDEX_MAX_CHARS", 20000))
    raw = _safe_read_file(path, max_bytes)
    text = _decode_text_bytes(raw).replace("\x00", "").strip()
    if max_chars > 0 and len(text) > max_chars:
        text = text[:max_chars]
    artifacts["content_txt"] = _artifact_write(f"dococr/{shard}/{file_id}/content.txt", text)
    return text


def _office_text_convert_extract(path: str, shard: str, file_id: str, artifacts: dict[str, str], meta: dict[str, Any]) -> str:
    timeout_s = getenv_int("DOC_OCR_OFFICE_TEXT_CONVERT_TIMEOUT_S", 120)
    work = Path(tempfile.mkdtemp(prefix=f"dococr-text-{shard}-"))
    txt = _soffice_convert(path, str(work), "txt:Text", timeout_s)
    if not txt:
        txt = _soffice_convert(path, str(work), "txt", timeout_s)
    if not txt or not os.path.isfile(txt):
        return ""
    meta["text_converted"] = True
    meta["text_converted_to"] = txt
    artifacts["text_normalized_ref"] = _artifact_write(f"dococr/{shard}/{file_id}/text_normalized_path.txt", txt)
    return _plain_text_extract(txt, shard, file_id, artifacts)


def _csv_extract(path: str) -> dict[str, Any]:
    """
    Structured-first extraction for delimited text.
    Produces a light table model + preserves raw head sample as evidence.
    """
    import csv

    max_bytes = getenv_int("DOC_OCR_CSV_MAX_BYTES", 8 * 1024 * 1024)
    max_rows = getenv_int("DOC_OCR_CSV_MAX_ROWS", 20000)
    max_cols = getenv_int("DOC_OCR_CSV_MAX_COLS", 256)
    sample_bytes = getenv_int("DOC_OCR_CSV_SNIFF_BYTES", 4096)

    raw = _safe_read_file(path, max_bytes)
    head = raw[: max(0, sample_bytes)]
    # delimiter sniff (best-effort)
    try:
        dialect = csv.Sniffer().sniff(head.decode("utf-8", errors="replace"))
        delim = dialect.delimiter
    except Exception:
        # heuristic: tsv first, else comma
        delim = "\t" if path.lower().endswith(".tsv") else ","

    text = raw.decode("utf-8", errors="replace")
    reader = csv.reader(text.splitlines(), delimiter=delim)
    rows: list[list[Any]] = []
    truncated = False
    for i, row in enumerate(reader):
        if max_rows > 0 and i >= max_rows:
            truncated = True
            break
        if max_cols > 0 and len(row) > max_cols:
            row = row[:max_cols]
            truncated = True
        rows.append([c.strip() for c in row])

    header: list[str] = []
    body = rows
    if rows:
        # treat first row as header if it looks like header (best-effort)
        first = rows[0]
        # header if most cells are non-numeric short strings
        nonnum = 0
        for c in first[: min(len(first), 24)]:
            s = str(c)
            if not s:
                continue
            try:
                float(s)
            except Exception:
                nonnum += 1
        if nonnum >= max(2, len(first) // 2):
            header = [str(x) for x in first]
            body = rows[1:]

    return {
        "engine": "csv_struct",
        "delimiter": delim,
        "header": header,
        "rows": body,
        "row_count": len(rows),
        "col_count": max((len(r) for r in rows), default=0),
        "truncated": truncated,
        "evidence_head": head.decode("utf-8", errors="replace"),
    }


def _excel_a1(col: int, row: int) -> str:
    # col,row are 1-based
    n = int(col)
    out = ""
    while n > 0:
        n, r = divmod(n - 1, 26)
        out = chr(ord("A") + r) + out
    return f"{out}{int(row)}"


def _excel_extract_xlsx(path: str) -> dict[str, Any]:
    """
    Structured-first extraction for .xlsx:
    - sparse non-empty cells with value/type/formula/number_format
    - merged cells
    - embedded image anchors (position only; not exporting bytes)
    """
    from openpyxl import load_workbook  # type: ignore

    max_cells = getenv_int("DOC_OCR_EXCEL_MAX_CELLS", 200000)
    wb = load_workbook(path, data_only=False, read_only=False)
    sheets: list[dict[str, Any]] = []
    image_refs: list[dict[str, Any]] = []
    total_cells = 0
    truncated = False

    for ws in wb.worksheets:
        sheet_name = str(ws.title)
        # merged ranges
        merged = [str(rng) for rng in getattr(ws, "merged_cells", []).ranges] if hasattr(ws, "merged_cells") else []

        used_min_row = ws.min_row or 1
        used_min_col = ws.min_column or 1
        used_max_row = ws.max_row or used_min_row
        used_max_col = ws.max_column or used_min_col

        cells: list[dict[str, Any]] = []
        # Iterate over used range; for very large sheets this can be heavy.
        # We keep sparse: only non-empty value/formula cells.
        for r in range(int(used_min_row), int(used_max_row) + 1):
            for c in range(int(used_min_col), int(used_max_col) + 1):
                cell = ws.cell(row=r, column=c)
                v = cell.value
                f = cell.value if isinstance(v, str) and v.startswith("=") else (cell.data_type == "f" and cell.value)
                # openpyxl uses cell.data_type; keep it for typing.
                if v is None and not f:
                    continue
                total_cells += 1
                if max_cells > 0 and total_cells > max_cells:
                    truncated = True
                    break
                item = {
                    "r": r,
                    "c": c,
                    "a1": _excel_a1(c, r),
                    "t": str(getattr(cell, "data_type", "") or ""),
                    "v": _json_safe(v),
                }
                if getattr(cell, "data_type", "") == "f" or (isinstance(v, str) and v.startswith("=")):
                    item["f"] = str(v)
                nf = getattr(cell, "number_format", None)
                if nf:
                    item["nf"] = str(nf)
                cells.append(item)
            if truncated:
                break
        if truncated:
            break

        # Embedded images: ws._images is a private attribute but widely used.
        imgs = getattr(ws, "_images", None)
        if isinstance(imgs, list) and imgs:
            for idx, img in enumerate(imgs):
                anchor = getattr(img, "anchor", None)
                ref = {
                    "ref_id": hashlib.sha256(f"{sheet_name}|img|{idx}".encode("utf-8")).hexdigest()[:16],
                    "sheet": sheet_name,
                    "type": "embedded_image",
                    "locator": f"excel/{sheet_name}/image/{idx}",
                    "position": {
                        "kind": "excel_anchor",
                        "sheet": sheet_name,
                        "locator": f"excel/{sheet_name}/image/{idx}",
                    },
                }
                # anchor may include from/to cell positions
                try:
                    fr = getattr(anchor, "_from", None) or getattr(anchor, "from", None)
                    if fr is not None:
                        ref["anchor_from"] = {
                            "row": int(getattr(fr, "row", 0)) + 1,
                            "col": int(getattr(fr, "col", 0)) + 1,
                        }
                        ref["anchor_from"]["a1"] = _excel_a1(ref["anchor_from"]["col"], ref["anchor_from"]["row"])
                        ref["position"]["anchor_from"] = dict(ref["anchor_from"])
                    to = getattr(anchor, "to", None)
                    if to is not None:
                        ref["anchor_to"] = {
                            "row": int(getattr(to, "row", 0)) + 1,
                            "col": int(getattr(to, "col", 0)) + 1,
                        }
                        ref["anchor_to"]["a1"] = _excel_a1(ref["anchor_to"]["col"], ref["anchor_to"]["row"])
                        ref["position"]["anchor_to"] = dict(ref["anchor_to"])
                except Exception:
                    pass
                image_refs.append(ref)

        sheets.append(
            {
                "sheet": sheet_name,
                "used_range": {
                    "min_row": int(used_min_row),
                    "min_col": int(used_min_col),
                    "max_row": int(used_max_row),
                    "max_col": int(used_max_col),
                },
                "merged_cells": merged,
                "cells": cells,
            }
        )

    return {
        "engine": "excel_struct",
        "format": "xlsx",
        "sheets": sheets,
        "image_refs": image_refs,
        "truncated": truncated,
        "total_cells": total_cells,
        "max_cells": max_cells,
    }


def _excel_extract_xls(path: str) -> dict[str, Any]:
    """
    Structured-first extraction for legacy .xls via xlrd.
    Note: image anchors are generally not accessible; we emit no image_refs.
    """
    import xlrd  # type: ignore

    max_cells = getenv_int("DOC_OCR_EXCEL_MAX_CELLS", 200000)
    book = xlrd.open_workbook(path, on_demand=True)
    sheets: list[dict[str, Any]] = []
    total_cells = 0
    truncated = False
    for sh in book.sheets():
        sheet_name = str(sh.name)
        cells: list[dict[str, Any]] = []
        for r in range(sh.nrows):
            for c in range(sh.ncols):
                v = sh.cell_value(r, c)
                if v in ("", None):
                    continue
                total_cells += 1
                if max_cells > 0 and total_cells > max_cells:
                    truncated = True
                    break
                cells.append(
                    {
                        "r": r + 1,
                        "c": c + 1,
                        "a1": _excel_a1(c + 1, r + 1),
                        "v": v,
                    }
                )
            if truncated:
                break
        sheets.append(
            {
                "sheet": sheet_name,
                "used_range": {"min_row": 1, "min_col": 1, "max_row": int(sh.nrows), "max_col": int(sh.ncols)},
                "cells": cells,
            }
        )
        if truncated:
            break
    return {
        "engine": "excel_struct",
        "format": "xls",
        "sheets": sheets,
        "image_refs": [],
        "truncated": truncated,
        "total_cells": total_cells,
        "max_cells": max_cells,
    }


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
    """
    Generate compact index text for spreadsheet-like structures.
    It is intentionally parser-neutral: sheet names/header hints plus bounded row snippets.
    """
    max_chars = getenv_int("DOC_OCR_INDEX_MAX_CHARS", 20000)
    max_rows = getenv_int("DOC_OCR_TABLE_INDEX_MAX_ROWS", getenv_int("DOC_OCR_EXCEL_INDEX_MAX_ROWS", 1000))
    max_cell_chars = getenv_int("DOC_OCR_EXCEL_INDEX_MAX_CELL_CHARS", 80)
    sheets = excel_obj.get("sheets") if isinstance(excel_obj.get("sheets"), list) else []
    sheet_names = [str(s.get("sheet") or "") for s in sheets if isinstance(s, dict)]
    parts = []
    parts.append("Excel 工作簿")
    if sheet_names:
        parts.append("Sheets: " + ", ".join([n for n in sheet_names if n][:32]))
    # Try to infer headers: first non-empty row for each sheet (best-effort)
    for s in sheets[:8]:
        if not isinstance(s, dict):
            continue
        name = str(s.get("sheet") or "").strip()
        cells = s.get("cells") if isinstance(s.get("cells"), list) else []
        if not name or not cells:
            continue
        # group by row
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
            row_cells = by_row.get(r) or []
            # choose a row with multiple short strings/numbers
            vals = []
            for rc in row_cells:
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
    max_chars = getenv_int("DOC_OCR_INDEX_MAX_CHARS", 20000)
    max_rows = getenv_int("DOC_OCR_TABLE_INDEX_MAX_ROWS", getenv_int("DOC_OCR_CSV_INDEX_PREVIEW_ROWS", 1000))
    max_cell_chars = getenv_int("DOC_OCR_TABLE_INDEX_MAX_CELL_CHARS", 80)
    header = table_obj.get("header") if isinstance(table_obj.get("header"), list) else []
    rows = table_obj.get("rows") if isinstance(table_obj.get("rows"), list) else []
    parts = ["CSV/TSV 表格"]
    if header:
        parts.append("header: " + " | ".join([_cell_text(x, max_cell_chars) for x in header[:64] if _cell_text(x, max_cell_chars)]))
    indexed_rows = [(i + 1, r if isinstance(r, list) else [r]) for i, r in enumerate(rows)]
    if _append_limited_row_parts(parts, "table", indexed_rows, max_chars, max_rows, max_cell_chars):
        return _truncate("\n".join(parts).strip(), max_chars)
    return _truncate("\n".join(parts).strip(), max_chars)

def _paddleocr_image(path: str) -> dict[str, Any]:
    # PaddleOCR is heavy; import lazily.
    from paddleocr import PaddleOCR  # type: ignore

    lang = getenv("PADDLEOCR_LANG", "ch").strip() or "ch"
    use_angle_cls = getenv("PADDLEOCR_ANGLE_CLS", "1").strip() != "0"
    ocr = PaddleOCR(use_angle_cls=use_angle_cls, lang=lang)

    res = ocr.ocr(path, cls=use_angle_cls)
    blocks: list[dict[str, Any]] = []
    lines: list[str] = []
    for page in res or []:
        for item in page or []:
            box, (txt, score) = item
            t = str(txt or "").strip()
            if not t:
                continue
            lines.append(t)
            blocks.append({"text": t, "score": float(score or 0.0), "box": box})
    return {
        "engine": "paddleocr",
        "text": "\n".join(lines).strip(),
        "blocks": blocks,
    }


def _tesseract_image(path: str) -> dict[str, Any]:
    tesseract_bin = getenv("TESSERACT_BIN", "tesseract").strip() or "tesseract"
    if not shutil.which(tesseract_bin):
        raise RuntimeError(f"tesseract binary not found: {tesseract_bin}")
    lang = getenv("TESSERACT_LANG", "chi_sim+eng").strip() or "chi_sim+eng"
    psm = getenv("TESSERACT_PSM", "6").strip()
    timeout_s = getenv_int("TESSERACT_TIMEOUT_S", 60)
    cmd = [tesseract_bin, path, "stdout", "-l", lang]
    if psm:
        cmd.extend(["--psm", psm])
    rc, stdout, stderr = _run_cmd(cmd, timeout_s)
    if rc != 0:
        raise RuntimeError(f"tesseract rc={rc}: {stderr[:500]}")
    text = (stdout or "").strip()
    return {
        "engine": "tesseract",
        "text": text,
        "blocks": [],
        "stderr": stderr[:500],
    }


def _docling_parse(path: str) -> dict[str, Any]:
    # Docling API may change; keep best-effort and avoid hard failures by catching.
    # We return structured placeholders; text extraction is the priority for indexing.
    try:
        from docling.document_converter import DocumentConverter  # type: ignore

        conv = DocumentConverter()
        doc = conv.convert(path)
        image_refs = _docling_extract_image_refs(doc)
        # Best-effort: doc.export_to_markdown() is common.
        md = ""
        if hasattr(doc, "document") and hasattr(doc.document, "export_to_markdown"):
            md = str(doc.document.export_to_markdown() or "")
        elif hasattr(doc, "export_to_markdown"):
            md = str(doc.export_to_markdown() or "")
        txt = md
        return {"engine": "docling", "markdown": md, "text": txt, "image_refs": image_refs}
    except Exception as e:
        return {"engine": "docling", "error": str(e)[:800], "markdown": "", "text": "", "image_refs": []}


def _try_obj_to_dict(obj: Any) -> Any:
    if obj is None:
        return None
    for meth in ("model_dump", "dict", "to_dict"):
        fn = getattr(obj, meth, None)
        if callable(fn):
            try:
                return fn()
            except Exception:
                pass
    # model_dump_json / json
    for meth in ("model_dump_json", "to_json", "json"):
        fn = getattr(obj, meth, None)
        if callable(fn):
            try:
                raw = fn()
                if isinstance(raw, (str, bytes)):
                    return json.loads(raw)
            except Exception:
                pass
    return None


def _walk_collect_image_nodes(node: Any, path_parts: list[str], out: list[dict[str, Any]]) -> None:
    if node is None:
        return
    if isinstance(node, dict):
        t = str(node.get("type") or node.get("kind") or node.get("block_type") or "").strip().lower()
        cls = str(node.get("class") or node.get("_type") or "").strip().lower()
        if t in {"image", "figure", "picture", "chart"} or cls in {"image", "figure", "picture", "chart"}:
            page = node.get("page") or node.get("page_index") or node.get("page_no")
            bbox = node.get("bbox") or node.get("box") or node.get("rect")
            out.append(
                {
                    "locator": "/".join(path_parts),
                    "page": page,
                    "bbox": bbox,
                    "caption": node.get("caption") or node.get("title") or "",
                }
            )
        for k, v in node.items():
            _walk_collect_image_nodes(v, path_parts + [str(k)], out)
        return
    if isinstance(node, list):
        for i, it in enumerate(node):
            _walk_collect_image_nodes(it, path_parts + [str(i)], out)
        return
    # dataclass/pydantic-ish objects
    d = _try_obj_to_dict(node)
    if isinstance(d, (dict, list)):
        _walk_collect_image_nodes(d, path_parts + [node.__class__.__name__], out)


def _docling_extract_image_refs(doc: Any) -> list[dict[str, Any]]:
    """
    Best-effort extraction of embedded image/table/figure references from Docling output.
    We do NOT export the actual image bytes here; only positions/locators.
    """
    root = None
    if doc is not None and hasattr(doc, "document"):
        root = getattr(doc, "document")
    if root is None:
        root = doc
    d = _try_obj_to_dict(root)
    if d is None:
        # fallback: attempt to access __dict__
        try:
            d = root.__dict__  # type: ignore[attr-defined]
        except Exception:
            d = None
    out: list[dict[str, Any]] = []
    _walk_collect_image_nodes(d, ["docling"], out)
    # normalize + stable ids
    refs: list[dict[str, Any]] = []
    for i, it in enumerate(out):
        loc = str(it.get("locator") or f"docling/{i}")
        page = it.get("page")
        bbox = it.get("bbox")
        cap = str(it.get("caption") or "").strip()
        ref_id = hashlib.sha256((loc + "|" + str(page) + "|" + str(bbox)).encode("utf-8", errors="replace")).hexdigest()[:16]
        refs.append(
            {
                "ref_id": ref_id,
                "locator": loc,
                "page": page,
                "bbox": bbox,
                "caption": cap,
                "position": {
                    "kind": "page_bbox" if (page is not None or bbox is not None) else "locator",
                    "page": page,
                    "bbox": bbox,
                    "locator": loc,
                },
            }
        )
    return refs


def _mineru_parse(path: str) -> dict[str, Any]:
    """
    MinerU integration via configurable command template to avoid API lock-in.
    DOC_OCR_MINERU_CMD example:
      mineru parse --input {input} --output {output}
    The parser then reads output/{basename}.md or output/result.json if present.
    """
    cmd_tpl = getenv("DOC_OCR_MINERU_CMD", "").strip()
    if not cmd_tpl:
        return {"engine": "mineru", "error": "DOC_OCR_MINERU_CMD not configured", "text": "", "markdown": ""}
    timeout_s = getenv_int("DOC_OCR_MINERU_TIMEOUT_S", 180)
    out_dir = tempfile.mkdtemp(prefix="dococr-mineru-")
    cmd_str = cmd_tpl.replace("{input}", shlex.quote(path)).replace("{output}", shlex.quote(out_dir))
    cmd = shlex.split(cmd_str)
    try:
        rc, out, err = _run_cmd(cmd, timeout_s)
        if rc != 0:
            return {"engine": "mineru", "error": f"mineru rc={rc}: {(err or out)[:600]}", "text": "", "markdown": ""}
        p = Path(path)
        md_candidates = [
            Path(out_dir) / f"{p.stem}.md",
            Path(out_dir) / "result.md",
        ]
        md = ""
        for c in md_candidates:
            if c.exists():
                md = c.read_text(encoding="utf-8", errors="replace")
                break
        txt = md
        if not txt:
            # best-effort json fallback
            j = Path(out_dir) / "result.json"
            if j.exists():
                raw = j.read_text(encoding="utf-8", errors="replace")
                txt = raw[:20000]
        return {"engine": "mineru", "markdown": md, "text": txt, "output_dir": out_dir}
    except Exception as e:
        return {"engine": "mineru", "error": str(e)[:800], "text": "", "markdown": ""}


def _score_candidate_result(r: dict[str, Any]) -> tuple[float, dict[str, Any]]:
    """
    Score extractor candidate quality for selection.
    Higher is better.
    """
    text = str(r.get("text") or "").strip()
    md = str(r.get("markdown") or "").strip()
    image_refs = r.get("image_refs") if isinstance(r.get("image_refs"), list) else []
    err = str(r.get("error") or "").strip()

    text_len = len(text)
    md_len = len(md)
    img_n = len(image_refs)

    score = 0.0
    # Strong preference for non-empty, sufficiently rich text.
    if text_len > 0:
        score += min(60.0, (text_len / 4000.0) * 60.0)
    if md_len > 0:
        score += min(20.0, (md_len / 3000.0) * 20.0)
    # Image refs are useful signals for layout-rich docs.
    if img_n > 0:
        score += min(15.0, float(img_n) * 1.5)
    # Penalize explicit parser errors.
    if err:
        score -= 30.0
    # Slight penalty for suspiciously tiny outputs.
    if text_len < 64 and md_len < 64:
        score -= 10.0

    details = {
        "engine": str(r.get("engine") or ""),
        "text_len": text_len,
        "markdown_len": md_len,
        "image_refs": img_n,
        "has_error": bool(err),
        "score": score,
    }
    return score, details


def _pick_best_candidate(raw_results: list[dict[str, Any]]) -> tuple[dict[str, Any], list[dict[str, Any]], float]:
    """
    Return:
    - selected candidate result
    - candidate score diagnostics
    - confidence in [0,1]
    """
    if not raw_results:
        return {"engine": "", "text": "", "markdown": "", "image_refs": []}, [], 0.0
    scored: list[tuple[float, dict[str, Any], dict[str, Any]]] = []
    for r in raw_results:
        sc, detail = _score_candidate_result(r)
        scored.append((sc, r, detail))
    scored.sort(key=lambda x: x[0], reverse=True)
    best = scored[0]
    second = scored[1] if len(scored) > 1 else None
    margin = best[0] - (second[0] if second else 0.0)
    confidence = 0.5
    if margin >= 25:
        confidence = 0.95
    elif margin >= 15:
        confidence = 0.85
    elif margin >= 8:
        confidence = 0.75
    elif margin >= 3:
        confidence = 0.65
    else:
        confidence = 0.55
    return best[1], [x[2] for x in scored], confidence


def _build_index_text(raw_text: str, extra_texts: list[str]) -> str:
    max_chars = getenv_int("DOC_OCR_INDEX_MAX_CHARS", 20000)
    # Keep index text compact: no giant JSON dumps; only concatenated human text.
    parts: list[str] = []
    if raw_text:
        parts.append(raw_text)
    for t in extra_texts:
        if t:
            parts.append(t)
    merged = "\n\n".join(parts).strip()
    return _truncate(merged, max_chars)


@dataclass
class ExtractResult:
    ok: bool
    file_id: str
    path: str
    kind: str  # image|document|text|unknown
    index_text: str
    image_refs: list[dict[str, Any]]
    artifacts: dict[str, str]
    meta: dict[str, Any]


@dataclass
class RawExtractResult:
    ok: bool
    file_id: str
    path: str
    kind: str
    text: str
    markdown: str
    table: dict[str, Any] | None
    spreadsheet: dict[str, Any] | None
    image_refs: list[dict[str, Any]]
    artifacts: dict[str, str]
    meta: dict[str, Any]
    confidence: float | None
    size_bytes: int


def _result_to_output(r: ExtractResult) -> dict[str, Any]:
    return {
        "file_id": r.file_id,
        "path": r.path,
        "kind": r.kind,
        "index_text": r.index_text,
        "image_refs": r.image_refs,
        "artifacts": r.artifacts,
        "meta": r.meta,
    }


def _raw_result_to_output(r: RawExtractResult) -> dict[str, Any]:
    return {
        "file_id": r.file_id,
        "path": r.path,
        "kind": r.kind,
        "text": r.text,
        "markdown": r.markdown,
        "table": r.table,
        "spreadsheet": r.spreadsheet,
        "image_refs": r.image_refs,
        "artifacts": r.artifacts,
        "meta": r.meta,
        "confidence": r.confidence,
        "size_bytes": r.size_bytes,
    }


def _postprocess_raw_result(raw: RawExtractResult) -> ExtractResult:
    doc_text = raw.text.strip() or raw.markdown.strip()
    if raw.spreadsheet:
        doc_text = _excel_build_index_text(raw.spreadsheet)
    elif raw.table:
        doc_text = _table_build_index_text(raw.table)

    meta = dict(raw.meta)
    min_conf = float(getenv("DOC_OCR_MIN_CONFIDENCE_FOR_INDEX", "0.60"))
    if isinstance(raw.confidence, (int, float)) and float(raw.confidence) < min_conf:
        meta["fallback"] = True
        meta["fallback_reason"] = "low_confidence"
        meta["min_confidence_for_index"] = min_conf
        doc_text = _meta_index_text(raw.path, raw.kind, raw.size_bytes, note=f"low confidence parse: {float(raw.confidence):.2f}")
    if not doc_text.strip():
        meta["fallback"] = True
        meta["fallback_reason"] = str(meta.get("fallback_reason") or "empty_parse_result")
        note = "parser returned empty content"
        if meta.get("fallback_reason") == "extract_exception":
            note = str(meta.get("error") or note)[:200]
        doc_text = _meta_index_text(raw.path, raw.kind, raw.size_bytes, note=note)

    index_text = _build_index_text(doc_text, [_meta_index_text(raw.path, raw.kind, raw.size_bytes)])
    return ExtractResult(
        ok=True,
        file_id=raw.file_id,
        path=raw.path,
        kind=raw.kind,
        index_text=index_text,
        image_refs=raw.image_refs,
        artifacts=raw.artifacts,
        meta=meta,
    )


def _extract_worker(path_v: str, file_id_v: str, prefer_v: str, owner_uid: str, bucket: str, qq: Any) -> None:
    tmp_dl: str | None = None
    stage = "materialize"
    try:
        local_path, tmp_dl = _materialize_local_file(path_v, file_id_v, owner_uid, bucket)
        stage = "extract_raw"
        raw_r = extract_raw(local_path, file_id_v, prefer_v)
        stage = "postprocess"
        r = _postprocess_raw_result(raw_r)
        out_res = _result_to_output(r)
        out_raw = _raw_result_to_output(raw_r)
        if _is_logical_storage_path(path_v):
            logical_out = path_v.strip().lstrip("/")
            for d in (out_res, out_raw):
                if not isinstance(d, dict):
                    continue
                d["path"] = logical_out
                m = d.get("meta")
                if isinstance(m, dict):
                    d["meta"] = {**m, "source_read": "file_gateway"}
        qq.put({"ok": True, "result": out_res, "raw_result": out_raw})
    except Exception as ex:
        tb = traceback.format_exc(limit=8)
        _log_event(
            "dococr_extract_worker_error",
            {
                "stage": stage,
                "path": path_v,
                "file_id": file_id_v,
                "error": str(ex)[:800],
                "traceback": tb[:2000],
            },
        )
        qq.put({"ok": False, "error": f"stage={stage}: {str(ex)[:900]}"})
    finally:
        if tmp_dl and os.path.isfile(tmp_dl):
            try:
                os.unlink(tmp_dl)
            except OSError:
                pass


def extract_raw(path: str, file_id: str, prefer_engine: str) -> RawExtractResult:
    if not path or not os.path.isabs(path):
        raise RuntimeError("path must be absolute")
    if not os.path.isfile(path):
        raise RuntimeError("path not a file")
    if not _path_is_allowed(path):
        raise RuntimeError("path not allowed by DOC_OCR_ALLOWED_PATH_PREFIXES")
    if not file_id:
        file_id = f"path:{path}"
    source_path = path

    kind = "unknown"
    artifacts: dict[str, str] = {}
    meta: dict[str, Any] = {"engine": "", "ts": _now_unix()}
    st = os.stat(path)
    size_bytes = int(st.st_size)

    # Keep stable shard by file_id.
    shard = hashlib.sha256(file_id.encode("utf-8", errors="replace")).hexdigest()[:8]
    max_file_bytes = getenv_int("DOC_OCR_MAX_FILE_BYTES", 256 * 1024 * 1024)
    if max_file_bytes > 0 and size_bytes > max_file_bytes:
        note = f"file too large for deep parse: {size_bytes} > {max_file_bytes}"
        meta.update(
            {
                "engine": "fallback-meta",
                "fallback": True,
                "fallback_reason": "file_too_large",
                "size_bytes": size_bytes,
                "max_file_bytes": max_file_bytes,
            }
        )
        artifacts["manifest_json"] = _artifact_write(
            f"dococr/{shard}/{file_id}/manifest.json",
            json.dumps(
                {
                    "path": path,
                    "file_id": file_id,
                    "size_bytes": size_bytes,
                    "fallback_reason": "file_too_large",
                },
                ensure_ascii=False,
            ),
        )
        return RawExtractResult(
            ok=True,
            file_id=file_id,
            path=source_path,
            kind="oversized",
            text="",
            markdown="",
            table=None,
            spreadsheet=None,
            image_refs=[],
            artifacts=artifacts,
            meta=meta,
            confidence=None,
            size_bytes=size_bytes,
        )

    prefer = (prefer_engine or "").strip().lower()

    if _is_plain_text_path(path) and prefer in {"", "auto", "text_fast", "native", "fast"}:
        text = _plain_text_extract(path, shard, file_id, artifacts)
        meta.update(
            {
                "engine": "text_fast",
                "canonical_kind": "text",
                "selection_strategy": "native_text",
            }
        )
        return RawExtractResult(
            ok=True,
            file_id=file_id,
            path=source_path,
            kind="text",
            text=text,
            markdown=text if path.lower().endswith((".md", ".markdown")) else "",
            table=None,
            spreadsheet=None,
            image_refs=[],
            artifacts=artifacts,
            meta=meta,
            confidence=0.98 if text.strip() else None,
            size_bytes=size_bytes,
        )

    if _is_docx_path(path) and prefer in {"", "auto", "docx_fast", "office_fast", "native", "fast"}:
        fast = _docx_fast_extract(path, shard, file_id, artifacts)
        meta.update(
            {
                "engine": "docx_fast",
                "canonical_kind": "document",
                "selection_strategy": "native_docx_xml",
                "docx_fast_xml_parts": fast.get("xml_parts", []),
                "embedded_image_count": fast.get("embedded_image_count", 0),
            }
        )
        return RawExtractResult(
            ok=True,
            file_id=file_id,
            path=source_path,
            kind="document",
            text=str(fast.get("text") or ""),
            markdown="",
            table=None,
            spreadsheet=None,
            image_refs=fast.get("image_refs") if isinstance(fast.get("image_refs"), list) else [],
            artifacts=artifacts,
            meta=meta,
            confidence=0.95 if str(fast.get("text") or "").strip() else None,
            size_bytes=size_bytes,
        )

    if _is_pptx_path(path) and prefer in {"", "auto", "pptx_fast", "office_fast", "native", "fast"}:
        fast = _pptx_fast_extract(path, shard, file_id, artifacts)
        meta.update(
            {
                "engine": "pptx_fast",
                "canonical_kind": "document",
                "selection_strategy": "native_pptx_xml",
                "pptx_fast_xml_parts": fast.get("xml_parts", []),
                "embedded_image_count": fast.get("embedded_image_count", 0),
            }
        )
        return RawExtractResult(
            ok=True,
            file_id=file_id,
            path=source_path,
            kind="document",
            text=str(fast.get("text") or ""),
            markdown="",
            table=None,
            spreadsheet=None,
            image_refs=fast.get("image_refs") if isinstance(fast.get("image_refs"), list) else [],
            artifacts=artifacts,
            meta=meta,
            confidence=0.95 if str(fast.get("text") or "").strip() else None,
            size_bytes=size_bytes,
        )

    if _is_office_text_convert_path(path) and prefer in {"", "auto", "office_text", "office_fast", "native", "fast"}:
        text = _office_text_convert_extract(path, shard, file_id, artifacts, meta)
        if _pdf_text_layer_rich_enough(text):
            meta.update(
                {
                    "engine": "office_text",
                    "canonical_kind": "document",
                    "selection_strategy": "office_text_fast_path",
                    "deferred_enrichment": {
                        "layout_parse": True,
                        "embedded_images": True,
                        "mode": "append_only",
                    },
                }
            )
            return RawExtractResult(
                ok=True,
                file_id=file_id,
                path=source_path,
                kind="document",
                text=text,
                markdown="",
                table=None,
                spreadsheet=None,
                image_refs=[],
                artifacts=artifacts,
                meta=meta,
                confidence=0.92,
                size_bytes=size_bytes,
            )

    # Normalize before deep extraction to reduce type explosion.
    norm_path = _normalize_for_extraction(path, shard, file_id, artifacts, meta)
    if norm_path and norm_path != path and os.path.isfile(norm_path):
        path = norm_path

    if _is_image_path(path):
        kind = "image"
        ocr_errors: list[str] = []
        out: dict[str, Any] = {}
        try:
            out = _paddleocr_image(path)
        except Exception as ex:
            ocr_errors.append(f"paddleocr: {str(ex)[:500]}")
        if not str(out.get("text") or "").strip() and getenv("DOC_OCR_TESSERACT_FALLBACK", "1").strip() != "0":
            try:
                tess = _tesseract_image(path)
                if str(tess.get("text") or "").strip():
                    out = tess
                elif not out:
                    out = tess
            except Exception as ex:
                ocr_errors.append(f"tesseract: {str(ex)[:500]}")
        if not out:
            out = {"engine": "image-ocr-empty", "text": "", "blocks": []}
        meta["engine"] = out.get("engine")
        meta["canonical_kind"] = _canonical_kind(path, kind)
        if ocr_errors:
            meta["ocr_errors"] = ocr_errors
        text = str(out.get("text") or "")
        blocks = out.get("blocks") if isinstance(out.get("blocks"), list) else []
        artifacts["ocr_blocks_json"] = _artifact_write(
            f"dococr/{shard}/{file_id}/ocr_blocks.json",
            json.dumps({"path": path, "file_id": file_id, "blocks": blocks}, ensure_ascii=False),
        )
        artifacts["ocr_text_txt"] = _artifact_write(
            f"dococr/{shard}/{file_id}/ocr_text.txt",
            text,
        )
        return RawExtractResult(
            ok=True,
            file_id=file_id,
            path=source_path,
            kind=kind,
            text=text,
            markdown="",
            table=None,
            spreadsheet=None,
            image_refs=[],
            artifacts=artifacts,
            meta=meta,
            confidence=None,
            size_bytes=size_bytes,
        )

    # Document / text file
    if _is_excel_path(path) or _is_csv_path(path):
        kind = "spreadsheet"
    else:
        kind = "document" if _is_doc_path(path) else "text"

    if _is_pdf_path(path) and _pdf_text_layer_fast_enabled():
        layer_txt = _pdf_extract_text_layer(path)
        if _pdf_text_layer_rich_enough(layer_txt):
            meta.update(
                {
                    "engine": "pdf_text_layer",
                    "canonical_kind": "document",
                    "selection_strategy": "pdf_text_layer_fast_path",
                    "pdf_text_layer": True,
                    "pdf_text_layer_chars": len(layer_txt),
                    "deferred_enrichment": {
                        "pdf_embedded_images": True,
                        "layout_parse": True,
                        "mode": "append_only",
                    },
                }
            )
            artifacts["content_txt"] = _artifact_write(f"dococr/{shard}/{file_id}/content.txt", layer_txt)
            return RawExtractResult(
                ok=True,
                file_id=file_id,
                path=source_path,
                kind=kind,
                text=layer_txt,
                markdown=layer_txt,
                table=None,
                spreadsheet=None,
                image_refs=[],
                artifacts=artifacts,
                meta=meta,
                confidence=0.95,
                size_bytes=size_bytes,
            )

    # Excel: structured-first path (highest accuracy)
    if _is_excel_path(path):
        ext = (Path(path).suffix or "").lower()
        try:
            if ext == ".xlsx":
                excel_obj = _excel_extract_xlsx(path)
            else:
                excel_obj = _excel_extract_xls(path)
        finally:
            # ensure resources are released when supported
            try:
                if "wb" in locals() and hasattr(locals()["wb"], "close"):
                    locals()["wb"].close()
            except Exception:
                pass

        meta["engine"] = excel_obj.get("engine", "excel_struct")
        meta["canonical_kind"] = _canonical_kind(path, kind)
        best_image_refs = excel_obj.get("image_refs") if isinstance(excel_obj.get("image_refs"), list) else []
        artifacts["tables_json"] = _artifact_write(
            f"dococr/{shard}/{file_id}/tables.json",
            json.dumps(
                {
                    "path": path,
                    "file_id": file_id,
                    "format": excel_obj.get("format"),
                    "truncated": bool(excel_obj.get("truncated")),
                    "sheets": excel_obj.get("sheets"),
                },
                ensure_ascii=False,
            ),
        )
        if best_image_refs:
            artifacts["embedded_images_json"] = _artifact_write(
                f"dococr/{shard}/{file_id}/embedded_images.json",
                json.dumps({"path": path, "file_id": file_id, "image_refs": best_image_refs}, ensure_ascii=False),
            )
        return RawExtractResult(
            ok=True,
            file_id=file_id,
            path=source_path,
            kind=kind,
            text="",
            markdown="",
            table=None,
            spreadsheet=excel_obj,
            image_refs=best_image_refs,
            artifacts=artifacts,
            meta=meta,
            confidence=None,
            size_bytes=size_bytes,
        )

    # CSV/TSV: structured-first
    if _is_csv_path(path):
        csv_obj = _csv_extract(path)
        meta["engine"] = csv_obj.get("engine", "csv_struct")
        meta["canonical_kind"] = _canonical_kind(path, kind)
        artifacts["tables_json"] = _artifact_write(
            f"dococr/{shard}/{file_id}/tables.json",
            json.dumps(
                {
                    "path": path,
                    "file_id": file_id,
                    "format": "csv",
                    "delimiter": csv_obj.get("delimiter"),
                    "truncated": bool(csv_obj.get("truncated")),
                    "header": csv_obj.get("header"),
                    "rows": csv_obj.get("rows"),
                    "row_count": csv_obj.get("row_count"),
                    "col_count": csv_obj.get("col_count"),
                },
                ensure_ascii=False,
            ),
        )
        artifacts["evidence_head_txt"] = _artifact_write(
            f"dococr/{shard}/{file_id}/evidence_head.txt",
            str(csv_obj.get("evidence_head") or ""),
        )
        return RawExtractResult(
            ok=True,
            file_id=file_id,
            path=source_path,
            kind=kind,
            text="",
            markdown="",
            table=csv_obj,
            spreadsheet=None,
            image_refs=[],
            artifacts=artifacts,
            meta=meta,
            confidence=None,
            size_bytes=size_bytes,
        )

    pdf_embed_refs: list[dict[str, Any]] = []
    if _is_pdf_path(path):
        pdf_embed_refs = _pdf_export_embedded_rasters(path, shard, file_id, artifacts)
        if pdf_embed_refs:
            meta["pdf_embed_export_count"] = len(pdf_embed_refs)

    engines = []
    if prefer in {"docling", "mineru"}:
        engines = [prefer]
    else:
        engines = ["docling", "mineru"]

    raw_results: list[dict[str, Any]] = []
    for eng in engines:
        if eng == "docling":
            r = _docling_parse(path)
        else:
            r = _mineru_parse(path)
        raw_results.append(r)

    selected, candidate_scores, confidence = _pick_best_candidate(raw_results)
    best_text = str(selected.get("text") or "").strip()
    best_md = str(selected.get("markdown") or "").strip()
    best_image_refs = selected.get("image_refs") if isinstance(selected.get("image_refs"), list) else []
    best_image_refs = list(pdf_embed_refs) + list(best_image_refs)

    if _is_pdf_path(path):
        layer_txt = _pdf_extract_text_layer(path)
        if layer_txt.strip():
            best_text = _merge_pdf_text_layer(best_text, layer_txt)
            best_md = _merge_pdf_text_layer(best_md, layer_txt)
            meta["pdf_text_layer"] = True
            meta["pdf_text_layer_chars"] = len(layer_txt)
            _log_event(
                "pdf_text_layer_merge",
                {
                    "path": path,
                    "chars": len(layer_txt),
                    "file_id": file_id,
                    "had_parser_text": bool(str(selected.get("text") or selected.get("markdown") or "").strip()),
                },
            )
            # Docling often scores empty output with low confidence; that would replace index with placeholder.
            min_conf = float(getenv("DOC_OCR_MIN_CONFIDENCE_FOR_INDEX", "0.60"))
            if confidence is None or float(confidence) < min_conf:
                confidence = max(float(confidence or 0.0), min(min_conf + 0.08, 0.88))

    meta["engine"] = str(selected.get("engine") or (raw_results[0].get("engine") if raw_results else ""))
    meta["candidate_scores"] = candidate_scores
    meta["confidence"] = confidence
    meta["selection_strategy"] = "scored_candidates"
    meta["canonical_kind"] = _canonical_kind(path, kind)
    artifacts["parse_results_json"] = _artifact_write(
        f"dococr/{shard}/{file_id}/parse_results.json",
        json.dumps({"path": path, "file_id": file_id, "results": raw_results}, ensure_ascii=False),
    )
    if best_md:
        artifacts["content_md"] = _artifact_write(f"dococr/{shard}/{file_id}/content.md", best_md)
    if best_text:
        artifacts["content_txt"] = _artifact_write(f"dococr/{shard}/{file_id}/content.txt", best_text)
    if best_image_refs:
        artifacts["embedded_images_json"] = _artifact_write(
            f"dococr/{shard}/{file_id}/embedded_images.json",
            json.dumps({"path": path, "file_id": file_id, "image_refs": best_image_refs}, ensure_ascii=False),
        )

    return RawExtractResult(
        ok=True,
        file_id=file_id,
        path=source_path,
        kind=kind,
        text=best_text,
        markdown=best_md,
        table=None,
        spreadsheet=None,
        image_refs=best_image_refs,
        artifacts=artifacts,
        meta=meta,
        confidence=confidence,
        size_bytes=size_bytes,
    )


def extract(path: str, file_id: str, prefer_engine: str) -> ExtractResult:
    return _postprocess_raw_result(extract_raw(path, file_id, prefer_engine))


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
            self._write_json(
                200,
                {
                    "ok": True,
                    "service": "doc-ocr-module",
                    "allowed_path_prefixes": _allowed_prefixes(),
                    "artifact_root": str(_artifact_root()),
                    "file_gateway_configured": _file_gateway_configured(),
                },
            )
            return
        if up.path.startswith("/capabilities"):
            self._write_json(
                200,
                {
                    "ok": True,
                    "capabilities": ["dococr.extract", "dococr.raw_extract"],
                    "delivery": ["invoke"],
                },
            )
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
            if action not in {"dococr.extract", "dococr.raw_extract"}:
                self._write_json(400, {"ok": False, "error": "unsupported action"})
                return
            p = str(inp.get("path") or "").strip()
            file_id = str(inp.get("file_id") or inp.get("asset_id") or "").strip()
            prefer_engine = str(inp.get("engine") or getenv("DOC_OCR_ENGINE", "auto")).strip()
            owner_uid = str(inp.get("owner_user_id") or "").strip()
            bucket = str(inp.get("storage_bucket") or "").strip()

            # Run extraction in a subprocess so timeout can force-release resources.
            timeout_s = getenv_int("DOC_OCR_EXTRACT_TIMEOUT_S", 180)
            q: mp.Queue = mp.Queue()

            proc = mp.Process(
                target=_extract_worker,
                args=(p, file_id, prefer_engine, owner_uid, bucket, q),
                daemon=True,
            )
            proc.start()
            msg = None
            deadline = time.monotonic() + max(1, timeout_s)
            while time.monotonic() < deadline:
                wait_s = min(0.25, max(0.01, deadline - time.monotonic()))
                try:
                    msg = q.get(timeout=wait_s)
                    break
                except queue.Empty:
                    if not proc.is_alive():
                        break
            if msg is None:
                if proc.is_alive():
                    proc.terminate()
                    proc.join(timeout=3)
                    raise RuntimeError(f"extract timeout after {timeout_s}s")
                try:
                    msg = q.get_nowait()
                except queue.Empty:
                    msg = {"ok": False, "error": "extract worker returned no payload"}
            proc.join(timeout=3)
            if not bool(msg.get("ok")):
                raise RuntimeError(str(msg.get("error") or "extract failed"))
            output_key = "raw_result" if action == "dococr.raw_extract" else "result"
            outp = msg.get(output_key) if isinstance(msg.get(output_key), dict) else {}
            response_index_text = str(outp.get("index_text") or "").strip()
            if not response_index_text:
                response_index_text = str(outp.get("text") or outp.get("markdown") or "").strip()

            self._write_json(
                200,
                {
                    "ok": True,
                    "output": {
                        "file_id": outp.get("file_id", ""),
                        "path": outp.get("path", ""),
                        "kind": outp.get("kind", "unknown"),
                        "index_text": response_index_text,
                        "text": outp.get("text", ""),
                        "markdown": outp.get("markdown", ""),
                        "table": outp.get("table"),
                        "spreadsheet": outp.get("spreadsheet"),
                        "confidence": outp.get("confidence"),
                        "image_refs": outp.get("image_refs", []),
                        "artifacts": outp.get("artifacts", {}),
                        "meta": outp.get("meta", {}),
                    },
                },
            )
            m = outp.get("meta") if isinstance(outp.get("meta"), dict) else {}
            _log_event(
                "dococr_extract_done",
                {
                    "path": outp.get("path", ""),
                    "file_id": outp.get("file_id", ""),
                    "kind": outp.get("kind", ""),
                    "engine": m.get("engine", ""),
                    "canonical_kind": m.get("canonical_kind", ""),
                    "fallback": bool(m.get("fallback", False)),
                    "fallback_reason": str(m.get("fallback_reason") or ""),
                    "confidence": m.get("confidence"),
                },
            )
        except Exception as e:
            # Do not let files get lost from indexing on parser failures.
            p = ""
            file_id = ""
            action = ""
            try:
                obj = json.loads(raw.decode("utf-8", errors="replace")) if raw else {}
                action = str(obj.get("action") or "").strip()
                inp = obj.get("input") or {}
                if isinstance(inp, dict) and "input" in inp and isinstance(inp.get("input"), dict):
                    inp = inp["input"]
                p = str(inp.get("path") or "").strip()
                file_id = str(inp.get("file_id") or inp.get("asset_id") or "").strip()
            except Exception:
                pass

            fallback_kind = "unknown"
            size_bytes = 0
            if p:
                if _is_excel_path(p) or _is_csv_path(p):
                    fallback_kind = "spreadsheet"
                elif _is_doc_path(p):
                    fallback_kind = "document"
                elif _is_image_path(p):
                    fallback_kind = "image"
                else:
                    fallback_kind = "text"
                try:
                    size_bytes = int(os.stat(p).st_size)
                except Exception:
                    size_bytes = 0
            fallback_text = _meta_index_text(p or "<unknown>", fallback_kind, size_bytes, note=f"extract failed: {str(e)[:200]}")
            fallback_meta = {
                "engine": "fallback-meta",
                "canonical_kind": fallback_kind,
                "fallback": True,
                "fallback_reason": "extract_exception",
                "error": str(e)[:500],
                "ts": _now_unix(),
            }
            if action == "dococr.raw_extract":
                fallback_output = {
                    "file_id": file_id or (f"path:{p}" if p else ""),
                    "path": p,
                    "kind": fallback_kind,
                    "text": "",
                    "markdown": "",
                    "table": None,
                    "spreadsheet": None,
                    "confidence": None,
                    "image_refs": [],
                    "artifacts": {},
                    "meta": fallback_meta,
                    "size_bytes": size_bytes,
                }
            else:
                fallback_output = {
                    "file_id": file_id or (f"path:{p}" if p else ""),
                    "path": p,
                    "kind": fallback_kind,
                    "index_text": fallback_text,
                    "image_refs": [],
                    "artifacts": {},
                    "meta": fallback_meta,
                }
            self._write_json(
                200,
                {
                    "ok": True,
                    "output": fallback_output,
                },
            )
            _log_event(
                "dococr_extract_fallback",
                {
                    "path": p,
                    "file_id": file_id,
                    "kind": fallback_kind,
                    "fallback_reason": "extract_exception",
                    "error": str(e)[:300],
                },
            )


def main() -> None:
    bind = getenv("DOC_OCR_BIND", "0.0.0.0:19122").strip()
    host, _, port_s = bind.partition(":")
    port = int(port_s or "19122")
    _artifact_root().mkdir(parents=True, exist_ok=True)
    httpd = ThreadingHTTPServer((host, port), Handler)
    print(
        json.dumps(
            {
                "event": "doc_ocr_listen",
                "bind": bind,
                "allowed_path_prefixes": _allowed_prefixes(),
                "artifact_root": str(_artifact_root()),
            },
            ensure_ascii=False,
        ),
        flush=True,
        file=sys.stderr,
    )
    httpd.serve_forever()


if __name__ == "__main__":
    main()
