#!/usr/bin/env python3
"""OpenAI-compatible shim serving a small LLM on the Intel NPU via OpenVINO-GenAI.

OVMS 2026.2.1's NPU HttpLLMCalculator is unreliable (every generation call fails
with the opaque "Response generation failed"), so NPU-hosted models are served
here directly through openvino_genai.LLMPipeline instead of through OVMS. This
process backs the NAS gateway's lightweight chat lane (private/llm-lite): the
worker forwards OpenAI /v1/chat/completions requests to AI_UPSTREAM_CHAT_NPU_BASE_URL.

Design notes:
- The NPU pipeline is single-tenant; all generation is serialized behind one lock.
- Chat templates are rendered with the model's own HuggingFace template so we can
  toggle Qwen3 thinking (default OFF for fast, JSON-friendly lite tasks).
- Multiple system messages are coalesced into one leading system message, because
  the gateway injects its own system prompt on top of the caller's and some Qwen
  templates reject a second system message.
- The client "model" field is ignored; this server always serves its one model.
"""
from __future__ import annotations

import argparse
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import openvino_genai as ov_genai
from transformers import AutoTokenizer

# Serialize all access to the single NPU pipeline.
_PIPE_LOCK = threading.Lock()
PIPE: ov_genai.LLMPipeline | None = None
HF_TOK = None
SERVED_MODEL = "private/llm-lite"
DEFAULT_MAX_TOKENS = 512
DEFAULT_REPETITION_PENALTY = 1.1


def _coalesce_system_messages(messages: list) -> list:
    """Merge all system messages into a single leading one (see module docstring)."""
    system_texts, others = [], []
    for m in messages:
        if isinstance(m, dict) and m.get("role") == "system":
            system_texts.append(_content_to_text(m.get("content")))
        else:
            others.append(m)
    system_texts = [t for t in system_texts if t]
    if not system_texts:
        return others
    return [{"role": "system", "content": "\n\n".join(system_texts)}, *others]


def _content_to_text(content) -> str:
    """Flatten OpenAI message content (string or list of parts) to plain text."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, dict) and item.get("type") == "text":
                parts.append(item.get("text", ""))
            elif isinstance(item, str):
                parts.append(item)
        return "".join(parts)
    if content is None:
        return ""
    return str(content)


def _normalize_messages(messages: list) -> list:
    out = []
    for m in messages:
        if not isinstance(m, dict):
            continue
        out.append({"role": m.get("role", "user"), "content": _content_to_text(m.get("content"))})
    return _coalesce_system_messages(out)


def _wants_thinking(payload: dict) -> bool:
    ctk = payload.get("chat_template_kwargs")
    if isinstance(ctk, dict) and "enable_thinking" in ctk:
        return bool(ctk["enable_thinking"])
    if "enable_thinking" in payload:
        return bool(payload["enable_thinking"])
    return False  # lite lane defaults to non-thinking


def _render_prompt(messages: list, enable_thinking: bool) -> str:
    return HF_TOK.apply_chat_template(
        messages,
        tokenize=False,
        add_generation_prompt=True,
        enable_thinking=enable_thinking,
    )


def _build_config(payload: dict) -> ov_genai.GenerationConfig:
    cfg = ov_genai.GenerationConfig()
    cfg.max_new_tokens = int(payload.get("max_tokens") or payload.get("max_completion_tokens") or DEFAULT_MAX_TOKENS)
    temp = payload.get("temperature")
    if temp is None or float(temp) <= 0.0:
        cfg.do_sample = False
    else:
        cfg.do_sample = True
        cfg.temperature = float(temp)
        if payload.get("top_p") is not None:
            cfg.top_p = float(payload["top_p"])
    # Small models loop badly under greedy decoding (the app sends temperature=0
    # for deterministic JSON/classification). A mild repetition penalty prevents
    # that without meaningfully changing well-behaved output. Client may override.
    try:
        cfg.repetition_penalty = float(payload.get("repetition_penalty", DEFAULT_REPETITION_PENALTY))
    except (TypeError, ValueError):
        cfg.repetition_penalty = DEFAULT_REPETITION_PENALTY
    stop = payload.get("stop")
    stops = [stop] if isinstance(stop, str) else list(stop) if isinstance(stop, list) else []
    stops = [s for s in stops if s]
    if stops:
        try:
            cfg.stop_strings = set(stops)
            cfg.include_stop_str_in_output = False
        except Exception:
            pass
    return cfg


def _split_thinking(text: str) -> tuple[str, str]:
    """Return (content, reasoning). Moves any <think>...</think> to reasoning."""
    if "<think>" not in text:
        return text, ""
    reasoning_parts, out = [], text
    while "<think>" in out and "</think>" in out:
        pre, rest = out.split("<think>", 1)
        think, post = rest.split("</think>", 1)
        reasoning_parts.append(think.strip())
        out = pre + post
    return out.strip(), "\n".join(p for p in reasoning_parts if p)


def _count_tokens(text: str) -> int:
    try:
        return len(HF_TOK(text, add_special_tokens=False)["input_ids"])
    except Exception:
        return 0


def _generate(prompt: str, cfg: ov_genai.GenerationConfig) -> str:
    with _PIPE_LOCK:
        return str(PIPE.generate(prompt, cfg))


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        return

    def _json(self, code: int, body: object):
        raw = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if self.path in ("/health", "/healthz"):
            self._json(200, {"status": "ok"})
        elif self.path in ("/v1/models", "/models"):
            self._json(200, {"object": "list", "data": [{"id": SERVED_MODEL, "object": "model", "owned_by": "genai-npu"}]})
        else:
            self._json(404, {"error": {"message": "not found", "type": "invalid_request_error"}})

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length) if length else b"{}"
        try:
            payload = json.loads(raw)
        except (ValueError, TypeError):
            self._json(400, {"error": {"message": "invalid json", "type": "invalid_request_error"}})
            return
        if self.path.rstrip("/") in ("/v1/chat/completions", "/chat/completions"):
            self._chat(payload)
        elif self.path.rstrip("/") in ("/v1/completions", "/completions"):
            self._completions(payload)
        else:
            self._json(404, {"error": {"message": "not found", "type": "invalid_request_error"}})

    def _chat(self, payload: dict):
        messages = _normalize_messages(payload.get("messages") or [])
        if not messages:
            self._json(400, {"error": {"message": "messages required", "type": "invalid_request_error"}})
            return
        enable_thinking = _wants_thinking(payload)
        try:
            prompt = _render_prompt(messages, enable_thinking)
        except Exception as exc:  # noqa: BLE001
            self._json(400, {"error": {"message": f"chat template failed: {exc}", "type": "invalid_request_error"}})
            return
        cfg = _build_config(payload)
        created = int(time.time())
        if payload.get("stream"):
            self._chat_stream(prompt, cfg, created)
            return
        try:
            text = _generate(prompt, cfg)
        except Exception as exc:  # noqa: BLE001
            self._json(502, {"error": {"message": f"generation failed: {exc}", "type": "upstream_error"}})
            return
        content, reasoning = _split_thinking(text)
        msg = {"role": "assistant", "content": content}
        if reasoning:
            msg["reasoning_content"] = reasoning
        pt, ct = _count_tokens(prompt), _count_tokens(text)
        self._json(200, {
            "id": f"chatcmpl-npu-{created}",
            "object": "chat.completion",
            "created": created,
            "model": SERVED_MODEL,
            "choices": [{"index": 0, "message": msg, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": pt, "completion_tokens": ct, "total_tokens": pt + ct},
        })

    def _chat_stream(self, prompt: str, cfg: ov_genai.GenerationConfig, created: int):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()
        cid = f"chatcmpl-npu-{created}"

        def send_chunk(delta: dict, finish=None):
            chunk = {
                "id": cid, "object": "chat.completion.chunk", "created": created,
                "model": SERVED_MODEL,
                "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
            }
            self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
            self.wfile.flush()

        send_chunk({"role": "assistant"})
        import queue
        q: "queue.Queue[str | None]" = queue.Queue()

        def streamer(subword: str):
            q.put(subword)
            status = getattr(ov_genai, "StreamingStatus", None)
            return status.RUNNING if status else False

        def run():
            try:
                with _PIPE_LOCK:
                    PIPE.generate(prompt, cfg, streamer)
            finally:
                q.put(None)

        worker = threading.Thread(target=run, daemon=True)
        worker.start()
        try:
            while True:
                piece = q.get()
                if piece is None:
                    break
                send_chunk({"content": piece})
            send_chunk({}, finish="stop")
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        worker.join(timeout=1)

    def _completions(self, payload: dict):
        prompt = payload.get("prompt")
        if isinstance(prompt, list):
            prompt = "\n".join(str(p) for p in prompt)
        prompt = str(prompt or "")
        cfg = _build_config(payload)
        created = int(time.time())
        try:
            text = _generate(prompt, cfg)
        except Exception as exc:  # noqa: BLE001
            self._json(502, {"error": {"message": f"generation failed: {exc}", "type": "upstream_error"}})
            return
        pt, ct = _count_tokens(prompt), _count_tokens(text)
        self._json(200, {
            "id": f"cmpl-npu-{created}", "object": "text_completion", "created": created,
            "model": SERVED_MODEL,
            "choices": [{"index": 0, "text": text, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": pt, "completion_tokens": ct, "total_tokens": pt + ct},
        })


def main():
    global PIPE, HF_TOK, SERVED_MODEL, DEFAULT_MAX_TOKENS, DEFAULT_REPETITION_PENALTY
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True, help="path to the OpenVINO IR directory")
    ap.add_argument("--listen", default="127.0.0.1:8002")
    ap.add_argument("--device", default="NPU")
    ap.add_argument("--served-model", default="private/llm-lite")
    ap.add_argument("--default-max-tokens", type=int, default=512)
    ap.add_argument("--repetition-penalty", type=float, default=1.1)
    args = ap.parse_args()
    SERVED_MODEL = args.served_model
    DEFAULT_MAX_TOKENS = args.default_max_tokens
    DEFAULT_REPETITION_PENALTY = args.repetition_penalty

    print(f"[genai-npu] loading tokenizer from {args.model}", flush=True)
    HF_TOK = AutoTokenizer.from_pretrained(args.model)
    print(f"[genai-npu] loading LLMPipeline on {args.device} (cold NPU compile may take a moment)", flush=True)
    PIPE = ov_genai.LLMPipeline(args.model, args.device)

    host, port = args.listen.rsplit(":", 1)
    srv = ThreadingHTTPServer((host, int(port)), Handler)
    print(f"[genai-npu] serving {SERVED_MODEL} on {args.listen} device={args.device}", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
