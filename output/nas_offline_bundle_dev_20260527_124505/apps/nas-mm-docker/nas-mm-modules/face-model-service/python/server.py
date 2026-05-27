from __future__ import annotations

import hashlib
import json
import math
import os
import socketserver
import sys
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import cv2
import numpy as np

# Lazy-loaded InsightFace app (downloads weights on first use).
_face_app: Any = None
_face_app_error: str = ""


class UnixThreadingHTTPServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True
    allow_reuse_address = True


def getenv(key: str, default: str) -> str:
    v = os.getenv(key)
    return v if v else default


def getenv_int(key: str, default: int) -> int:
    raw = getenv(key, str(default)).strip()
    try:
        return int(raw)
    except Exception:
        return default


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


def _simple_embedding_bgr(img_bgr: np.ndarray, dim: int) -> list[float]:
    """Deterministic fallback when InsightFace is unavailable (dev only)."""
    small = cv2.resize(img_bgr, (32, 32))
    hist = [0.0] * dim
    for c in range(3):
        ch = small[:, :, c].ravel()
        for i, v in enumerate(ch.astype(np.float64)):
            hist[(i + c * 1000) % dim] += float(v)
    return _normalize(hist)


def get_face_app() -> Any:
    global _face_app, _face_app_error
    if _face_app is not None:
        return _face_app
    try:
        from insightface.app import FaceAnalysis
    except Exception as e:  # pragma: no cover
        _face_app_error = f"insightface import failed: {e}"
        raise RuntimeError(_face_app_error) from e

    name = getenv("FACE_MODEL_NAME", "buffalo_l")
    root = getenv("INSIGHTFACE_ROOT", os.path.expanduser("~/.insightface"))
    try:
        app = FaceAnalysis(name=name, root=root)
        ctx_id = getenv_int("FACE_MODEL_CTX_ID", -1)
        det_size = getenv_int("FACE_DET_SIZE", 640)
        if det_size <= 0:
            det_size = 640
        app.prepare(ctx_id=ctx_id, det_size=(det_size, det_size))
        _face_app = app
        _face_app_error = ""
        return app
    except Exception as e:
        _face_app_error = str(e)[:1000]
        raise


def model_status() -> dict[str, Any]:
    name = getenv("FACE_MODEL_NAME", "buffalo_l")
    root = getenv("INSIGHTFACE_ROOT", os.path.expanduser("~/.insightface"))
    model_dir = Path(root) / "models" / name
    return {
        "name": name,
        "root": root,
        "model_dir": str(model_dir),
        "model_dir_exists": model_dir.is_dir(),
        "loaded": _face_app is not None,
        "last_error": _face_app_error,
    }


def _bbox_xywh_from_insight(bbox: np.ndarray) -> dict[str, int]:
    x1, y1, x2, y2 = [int(round(float(x))) for x in bbox[:4]]
    w = max(1, x2 - x1)
    h = max(1, y2 - y1)
    return {"x": x1, "y": y1, "w": w, "h": h}


def detect_and_embed(path: str, file_id: str) -> dict[str, Any]:
    if not path or not os.path.isabs(path):
        raise RuntimeError("path must be absolute")
    if not os.path.isfile(path):
        raise RuntimeError("path not a file")

    img_bgr = cv2.imread(path, cv2.IMREAD_COLOR)
    if img_bgr is None:
        raise RuntimeError("cv2.imread failed")

    dim = getenv_int("FACE_EMBEDDING_DIM", 512)
    use_simple = getenv("FACE_MODEL_SIMPLE_FALLBACK", "").strip().lower() in (
        "1",
        "true",
        "yes",
        "on",
    )

    if use_simple:
        vec = _simple_embedding_bgr(img_bgr, max(dim, 1024))
        seg_id = hashlib.sha256(f"{file_id}|simple|0".encode()).hexdigest()[:24]
        return _response_payload(
            file_id,
            path,
            [
                _segment(
                    seg_id,
                    0,
                    {"x": 0, "y": 0, "w": img_bgr.shape[1], "h": img_bgr.shape[0]},
                    vec[:dim] if len(vec) >= dim else vec + [0.0] * (dim - len(vec)),
                    0.25,
                    simple=True,
                )
            ],
            model_ver="face-simple-fallback",
        )

    app = get_face_app()
    faces = app.get(img_bgr)

    segments: list[dict[str, Any]] = []
    for idx, face in enumerate(faces):
        bbox = _bbox_xywh_from_insight(face.bbox)
        det_score = float(getattr(face, "det_score", 0.6) or 0.6)
        emb = getattr(face, "normed_embedding", None)
        if emb is None:
            emb = getattr(face, "embedding", None)
        if emb is None:
            continue
        arr = np.asarray(emb, dtype=np.float64).ravel()
        vec = _normalize(arr.tolist())
        if dim > 0 and len(vec) != dim:
            if len(vec) > dim:
                vec = vec[:dim]
            else:
                vec = vec + [0.0] * (dim - len(vec))

        seg_id = hashlib.sha256(
            f"{file_id}|face|{idx}|{bbox['x']}|{bbox['y']}|{bbox['w']}|{bbox['h']}".encode(
                "utf-8"
            )
        ).hexdigest()[:24]

        yaw = pitch = roll = 0.0
        if getattr(face, "pose", None) is not None:
            try:
                p = np.asarray(face.pose).ravel()
                if p.size >= 3:
                    yaw, pitch, roll = float(p[0]), float(p[1]), float(p[2])
            except Exception:
                pass

        segments.append(
            _segment(
                seg_id,
                idx,
                bbox,
                vec,
                det_score,
                yaw=yaw,
                pitch=pitch,
                roll=roll,
                simple=False,
            )
        )

    model_ver = getenv("FACE_MODEL_VERSION_TAG", getenv("FACE_MODEL_NAME", "buffalo_l"))
    return _response_payload(file_id, path, segments, model_ver=model_ver)


def _segment(
    seg_id: str,
    idx: int,
    bbox: dict[str, int],
    vec: list[float],
    confidence: float,
    *,
    yaw: float = 0.0,
    pitch: float = 0.0,
    roll: float = 0.0,
    simple: bool,
) -> dict[str, Any]:
    global_vec = list(vec)
    return {
        "segment_id": seg_id,
        "modality": "face",
        "frame_index": idx,
        "bbox": bbox,
        "attributes": {
            "confidence": confidence,
            "source": "face-model-service",
            "quality_score": min(1.0, max(0.0, confidence)),
            "yaw": yaw,
            "pitch": pitch,
            "roll": roll,
            "insightface": not simple,
            "fallback_detector": simple,
        },
        "embeddings": [
            {
                "collection": "face",
                "model_version": getenv("FACE_MODEL_NAME", "buffalo_l"),
                "score_hint": confidence,
                "vector": vec,
            },
            {
                "collection": "image_global",
                "model_version": "face-global-v1",
                "score_hint": confidence,
                "vector": global_vec,
            },
        ],
    }


def _response_payload(
    file_id: str,
    path: str,
    segments: list[dict[str, Any]],
    *,
    model_ver: str,
) -> dict[str, Any]:
    return {
        "file_id": file_id,
        "path": path,
        "detected": len(segments),
        "model_service": "face-model-service",
        "model_version": model_ver,
        "segments": segments,
    }


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:
        sys.stderr.write(
            json.dumps(
                {"event": "http", "msg": format % args},
                ensure_ascii=False,
            )
            + "\n"
        )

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
                    "service": "face-model-service",
                    "model": model_status(),
                },
            )
            return
        if up.path.startswith("/capabilities"):
            self._write_json(
                200,
                {"ok": True, "capabilities": ["face.model.detect_embed"]},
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
            if action != "face.model.detect_embed":
                self._write_json(400, {"ok": False, "error": "unsupported action"})
                return
            if not isinstance(inp, dict):
                inp = {}
            path = str(inp.get("path") or "").strip()
            file_id = (
                str(inp.get("file_id") or inp.get("asset_id") or "").strip()
                or f"path:{path}"
            )
            self._write_json(200, {"ok": True, "output": detect_and_embed(path, file_id)})
        except Exception as e:
            print(
                json.dumps(
                    {
                        "event": "face_model_invoke_error",
                        "error": str(e)[:1000],
                        "model": model_status(),
                        "traceback": traceback.format_exc(limit=8)[:2500],
                    },
                    ensure_ascii=False,
                ),
                flush=True,
                file=sys.stderr,
            )
            self._write_json(500, {"ok": False, "error": str(e)[:500]})


def main() -> None:
    socket_path = getenv("FACE_MODEL_SOCKET", "").strip()
    if socket_path:
        sock = Path(socket_path)
        sock.parent.mkdir(parents=True, exist_ok=True)
        try:
            sock.unlink()
        except FileNotFoundError:
            pass
        httpd = UnixThreadingHTTPServer(socket_path, Handler)
        os.chmod(socket_path, 0o660)
        print(
            json.dumps({"event": "face_model_listen", "socket": socket_path}, ensure_ascii=False),
            flush=True,
            file=sys.stderr,
        )
        httpd.serve_forever()
        return

    bind = getenv("FACE_MODEL_BIND", "0.0.0.0:19123").strip()
    host, _, port_s = bind.partition(":")
    port = int(port_s or "19123")
    httpd = ThreadingHTTPServer((host, port), Handler)
    print(
        json.dumps({"event": "face_model_listen", "bind": bind}, ensure_ascii=False),
        flush=True,
        file=sys.stderr,
    )
    httpd.serve_forever()


if __name__ == "__main__":
    main()
