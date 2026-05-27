from __future__ import annotations

import hashlib
import json
import math
import os
import base64
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

try:
    from PIL import Image
except Exception:  # pragma: no cover
    Image = None  # type: ignore


def getenv(key: str, default: str) -> str:
    v = os.getenv(key)
    return v if v else default


def getenv_int(key: str, default: int) -> int:
    raw = getenv(key, str(default)).strip()
    try:
        return int(raw)
    except Exception:
        return default


def _truthy(v: Any) -> bool:
    return str(v or "").strip().lower() in {"1", "true", "yes", "on"}


def _read_body(rfile, headers) -> bytes:
    try:
        ln = int(headers.get("Content-Length", "0"))
    except ValueError:
        ln = 0
    return rfile.read(ln) if ln > 0 else b""


def _normalize(vec: list[float]) -> list[float]:
    norm = math.sqrt(sum(v * v for v in vec))
    if norm <= 0:
        return vec
    return [v / norm for v in vec]


def _simple_crop_embedding(img: Any, dim: int = 1024) -> list[float]:
    rgb = img.convert("RGB")
    small = rgb.resize((32, 32))
    hist = small.histogram()
    vec = [0.0] * dim
    for i, v in enumerate(hist):
        vec[i % dim] += float(v)
    return _normalize(vec)


def _fit_dim(vec: list[float], dim: int) -> list[float]:
    if dim <= 0 or len(vec) == dim:
        return _normalize(vec)
    if len(vec) > dim:
        return _normalize(vec[:dim])
    return _normalize(vec + [0.0] * (dim - len(vec)))


def _animal_labels() -> set[str]:
    raw = getenv(
        "ANIMAL_MODEL_ALLOWED_LABELS",
        "cat,dog,bird,horse,sheep,cow,elephant,bear,zebra,giraffe,animal",
    )
    return {x.strip().lower() for x in raw.split(",") if x.strip()}


def _load_yolo():
    model_path = getenv("ANIMAL_YOLO_MODEL", "").strip()
    if not model_path:
        return None
    try:
        from ultralytics import YOLO  # type: ignore

        return YOLO(model_path)
    except Exception:
        return None


YOLO_MODEL = None
EMBEDDER = None
EMBEDDER_ERROR = ""
EMBEDDER_KEY = ""
EMBEDDER_LOCK = threading.Lock()


def _embedding_backend(config: dict[str, Any] | None = None) -> str:
    if isinstance(config, dict):
        v = str(config.get("backend") or "").strip()
        if v:
            return v.lower()
    return getenv("ANIMAL_EMBEDDING_BACKEND", "simple").strip().lower() or "simple"


def _default_model_for_backend(backend: str) -> str:
    if backend == "dinov2":
        return "facebook/dinov2-small"
    if backend == "siglip":
        return "google/siglip-base-patch16-224"
    if backend == "clip":
        return "openai/clip-vit-base-patch32"
    return ""


class TransformerEmbedder:
    def __init__(self, backend: str, config: dict[str, Any] | None = None) -> None:
        config = config if isinstance(config, dict) else {}
        model_name = str(config.get("model") or "").strip() or getenv("ANIMAL_EMBEDDING_MODEL", "").strip() or _default_model_for_backend(backend)
        if not model_name:
            raise RuntimeError("ANIMAL_EMBEDDING_MODEL is required for transformer backend")
        try:
            import torch  # type: ignore
            from transformers import AutoImageProcessor, AutoModel, AutoProcessor  # type: ignore
        except Exception as e:
            raise RuntimeError(f"transformer embedding dependencies unavailable: {e}") from e

        self.torch = torch
        self.backend = backend
        self.model_name = model_name
        self.device = str(config.get("device") or "").strip() or getenv("ANIMAL_EMBEDDING_DEVICE", "cpu").strip() or "cpu"
        local_only = bool(config.get("local_files_only")) if "local_files_only" in config else _truthy(getenv("ANIMAL_EMBEDDING_LOCAL_FILES_ONLY", "false"))
        try:
            self.processor = AutoProcessor.from_pretrained(model_name, local_files_only=local_only)
        except Exception:
            self.processor = AutoImageProcessor.from_pretrained(model_name, local_files_only=local_only)
        self.model = AutoModel.from_pretrained(model_name, local_files_only=local_only)
        self.model.eval()
        self.model.to(self.device)

    def embed(self, img: Any, dim: int) -> list[float]:
        rgb = img.convert("RGB")
        inputs = self.processor(images=rgb, return_tensors="pt")
        inputs = {k: v.to(self.device) for k, v in inputs.items()}
        with self.torch.no_grad():
            outputs = self.model(**inputs)
        feat = getattr(outputs, "image_embeds", None)
        if feat is None:
            feat = getattr(outputs, "pooler_output", None)
        if feat is None:
            hidden = getattr(outputs, "last_hidden_state", None)
            if hidden is None:
                raise RuntimeError("transformer model returned no image features")
            feat = hidden[:, 0]
        arr = feat.detach().float().cpu().reshape(-1).tolist()
        return _fit_dim([float(x) for x in arr], dim)


def _embedder_key(backend: str, config: dict[str, Any] | None = None) -> str:
    config = config if isinstance(config, dict) else {}
    model = str(config.get("model") or "").strip() or getenv("ANIMAL_EMBEDDING_MODEL", "").strip() or _default_model_for_backend(backend)
    device = str(config.get("device") or "").strip() or getenv("ANIMAL_EMBEDDING_DEVICE", "cpu").strip() or "cpu"
    return f"{backend}|{model}|{device}"


def _get_embedder(config: dict[str, Any] | None = None) -> TransformerEmbedder | None:
    global EMBEDDER, EMBEDDER_ERROR, EMBEDDER_KEY
    config = config if isinstance(config, dict) else {}
    backend = _embedding_backend(config)
    if backend in {"", "simple", "histogram"}:
        return None
    if backend == "auto":
        backend = "dinov2"
    if backend == "transformers":
        backend = getenv("ANIMAL_TRANSFORMER_BACKEND", "dinov2").strip().lower() or "dinov2"
    key = _embedder_key(backend, config)
    with EMBEDDER_LOCK:
        if EMBEDDER is not None and EMBEDDER_KEY == key:
            return EMBEDDER
        try:
            EMBEDDER = TransformerEmbedder(backend, config)
            EMBEDDER_KEY = key
            EMBEDDER_ERROR = ""
            return EMBEDDER
        except Exception as e:
            EMBEDDER_ERROR = str(e)[:1000]
            strict = bool(config.get("strict")) if "strict" in config else _truthy(getenv("ANIMAL_EMBEDDING_STRICT", "false"))
            if strict:
                raise
            print(json.dumps({"event": "animal_embedder_fallback", "error": EMBEDDER_ERROR}, ensure_ascii=False), flush=True, file=sys.stderr)
            return None


def _embed_crop(img: Any, dim: int, config: dict[str, Any] | None = None) -> tuple[list[float], str, str]:
    embedder = _get_embedder(config)
    if embedder is None:
        return _simple_crop_embedding(img, dim), "animal-histogram-v1", "simple"
    return embedder.embed(img, dim), f"animal-{embedder.backend}:{embedder.model_name}", embedder.backend


def _detect_with_yolo(path: str) -> list[dict[str, Any]]:
    global YOLO_MODEL
    if YOLO_MODEL is None:
        YOLO_MODEL = _load_yolo()
    if YOLO_MODEL is None:
        return []
    conf = float(getenv("ANIMAL_YOLO_CONF", "0.25"))
    allowed = _animal_labels()
    out: list[dict[str, Any]] = []
    try:
        results = YOLO_MODEL(path, conf=conf, verbose=False)
        for r in results or []:
            names = getattr(r, "names", {}) or {}
            boxes = getattr(r, "boxes", None)
            if boxes is None:
                continue
            for b in boxes:
                cls_id = int(float(b.cls[0])) if getattr(b, "cls", None) is not None else -1
                score = float(b.conf[0]) if getattr(b, "conf", None) is not None else 0.0
                xyxy = b.xyxy[0].tolist() if getattr(b, "xyxy", None) is not None else None
                if not xyxy or len(xyxy) != 4:
                    continue
                label = str(names.get(cls_id, cls_id)).strip().lower()
                if label not in allowed:
                    continue
                x1, y1, x2, y2 = [max(0.0, float(v)) for v in xyxy]
                out.append(
                    {
                        "label": label,
                        "confidence": score,
                        "bbox": {"x": x1, "y": y1, "w": max(0.0, x2 - x1), "h": max(0.0, y2 - y1)},
                    }
                )
    except Exception:
        return []
    return out


def _string_list(v: Any) -> list[str]:
    if not isinstance(v, list):
        return []
    out: list[str] = []
    seen: set[str] = set()
    for item in v:
        s = str(item or "").strip()
        if not s:
            continue
        key = s.lower()
        if key in seen:
            continue
        seen.add(key)
        out.append(s)
    return out


def _context_species(context: dict[str, Any]) -> str:
    species = str(context.get("animal_species") or "").strip().lower()
    return species if species else ""


def _context_terms(context: dict[str, Any]) -> dict[str, Any]:
    return {
        "context_species": _context_species(context),
        "context_breed_candidates": _string_list(context.get("animal_breed_candidates")),
        "context_terms": _string_list(context.get("multilingual_terms")),
        "context_tags": _string_list(context.get("tags")),
    }


def _embedding_config(v: Any) -> dict[str, Any]:
    if not isinstance(v, dict):
        return {}
    out: dict[str, Any] = {}
    for key in ("backend", "model", "device"):
        s = str(v.get(key) or "").strip()
        if s:
            out[key] = s
    for key in ("local_files_only", "strict"):
        if key in v:
            out[key] = bool(v.get(key))
    if "dim" in v:
        try:
            out["dim"] = int(v.get("dim") or 0)
        except Exception:
            pass
    return out


def detect_and_embed(path: str, file_id: str, context: dict[str, Any] | None = None, image_base64: str = "", image_ext: str = "") -> dict[str, Any]:
    tmp_path = ""
    if image_base64:
        suffix = image_ext if image_ext.startswith(".") else ".img"
        with tempfile.NamedTemporaryFile(prefix="animal-model-", suffix=suffix, delete=False) as f:
            f.write(base64.b64decode(image_base64))
            tmp_path = f.name
        path_for_model = tmp_path
    else:
        if not path or not os.path.isabs(path):
            raise RuntimeError("path must be absolute")
        if not os.path.isfile(path):
            raise RuntimeError("path not a file")
        path_for_model = path
    if Image is None:
        raise RuntimeError("PIL not available")

    img = Image.open(path_for_model).convert("RGB")
    width, height = img.size
    embed_cfg = _embedding_config(context.get("embedding") if isinstance(context, dict) else None)
    dim = int(embed_cfg.get("dim") or getenv_int("ANIMAL_EMBEDDING_DIM", 1024))
    context = context if isinstance(context, dict) else {}
    try:
        detections = _detect_with_yolo(path_for_model)
    finally:
        if tmp_path:
            try:
                os.remove(tmp_path)
            except Exception:
                pass
    if not detections:
        detections = [
            {
                "label": "animal_or_object",
                "confidence": 0.30,
                "bbox": {"x": 0.0, "y": 0.0, "w": float(width), "h": float(height)},
                "fallback": True,
            }
        ]

    segments: list[dict[str, Any]] = []
    model_version = "animal-histogram-v1"
    backend_used = "simple"
    for idx, det in enumerate(detections):
        bbox = det["bbox"]
        x = int(max(0, bbox.get("x", 0)))
        y = int(max(0, bbox.get("y", 0)))
        w = int(max(1, bbox.get("w", width)))
        h = int(max(1, bbox.get("h", height)))
        crop = img.crop((x, y, min(width, x + w), min(height, y + h)))
        animal_vec, model_version, backend_used = _embed_crop(crop, dim, embed_cfg)
        global_vec, global_model_version, _ = _embed_crop(img, dim, embed_cfg)
        seg_id = hashlib.sha256(f"{file_id}|animal|{idx}|{x}|{y}|{w}|{h}".encode("utf-8")).hexdigest()[:24]
        label = str(det.get("label", "animal_or_object") or "animal_or_object").strip().lower()
        ctx_species = _context_species(context)
        if label in {"animal_or_object", "animal", "object", "unknown"} and ctx_species:
            label = ctx_species
        attrs = {
            "label": label,
            "confidence": float(det.get("confidence", 0.0)),
            "source": "animal-model-service",
            "fallback_detector": bool(det.get("fallback", False)),
            "embedding_backend": backend_used,
        }
        attrs.update({k: v for k, v in _context_terms(context).items() if v})
        if EMBEDDER_ERROR:
            attrs["embedding_backend_error"] = EMBEDDER_ERROR
        segments.append(
            {
                "segment_id": seg_id,
                "modality": "object",
                "frame_index": 0,
                "bbox": {"x": x, "y": y, "w": w, "h": h},
                "attributes": attrs,
                "embeddings": [
                    {
                        "collection": "object",
                        "model_version": model_version,
                        "score_hint": float(det.get("confidence", 0.0)),
                        "vector": animal_vec,
                    },
                    {
                        "collection": "image_global",
                        "model_version": global_model_version,
                        "score_hint": 0.5,
                        "vector": global_vec,
                    },
                ],
            }
        )
    return {
        "file_id": file_id,
        "path": path,
        "detected": len(segments),
        "segments": segments,
        "model_service": "animal-model-service",
        "model_version": model_version,
        "embedding_backend": backend_used,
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
            self._write_json(
                200,
                {
                    "ok": True,
                    "service": "animal-model-service",
                    "embedding_backend": _embedding_backend(),
                    "embedder_loaded": EMBEDDER is not None,
                    "embedder_error": EMBEDDER_ERROR,
                },
            )
            return
        if up.path.startswith("/capabilities"):
            self._write_json(200, {"ok": True, "capabilities": ["animal.model.detect_embed"]})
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
            if action != "animal.model.detect_embed":
                self._write_json(400, {"ok": False, "error": "unsupported action"})
                return
            if not isinstance(inp, dict):
                inp = {}
            path = str(inp.get("path") or "").strip()
            file_id = str(inp.get("file_id") or inp.get("asset_id") or "").strip() or f"path:{path}"
            context = inp.get("context") if isinstance(inp.get("context"), dict) else {}
            image_base64 = str(inp.get("image_base64") or "").strip()
            image_ext = str(inp.get("image_ext") or "").strip()
            self._write_json(200, {"ok": True, "output": detect_and_embed(path, file_id, context, image_base64, image_ext)})
        except Exception as e:
            self._write_json(500, {"ok": False, "error": str(e)[:500]})


def main() -> None:
    bind = getenv("ANIMAL_MODEL_BIND", "0.0.0.0:19124").strip()
    host, _, port_s = bind.partition(":")
    port = int(port_s or "19124")
    httpd = ThreadingHTTPServer((host, port), Handler)
    print(json.dumps({"event": "animal_model_listen", "bind": bind}, ensure_ascii=False), flush=True, file=sys.stderr)
    httpd.serve_forever()


if __name__ == "__main__":
    main()
