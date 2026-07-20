#!/usr/bin/env python3
"""Minimal loopback proxy preserving ai-system's OpenAI /v1 contract.

OVMS text generation uses /v3 while the NAS worker deliberately calls /v1.
The proxy changes only the path and passes JSON/SSE bodies through unchanged.
It is loopback-only and is not an authentication boundary.
"""
from __future__ import annotations

import argparse
import http.client
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit


def _coalesce_system_messages(payload: dict) -> None:
    """Merge multiple system messages into a single leading one.

    The Qwen3.6 chat template raises 'System message must be at the beginning'
    for any system message after the first, which OVMS surfaces as the opaque
    'Response generation failed'. The NAS chat path routinely sends more than
    one system message (a worker-injected default plus the caller's own), so
    collapse them here into one leading system block to match the template's
    single-system contract.
    """
    messages = payload.get("messages")
    if not isinstance(messages, list):
        return
    system_texts = []
    others = []
    for msg in messages:
        if isinstance(msg, dict) and msg.get("role") == "system":
            content = msg.get("content")
            if isinstance(content, str):
                system_texts.append(content)
            elif isinstance(content, list):
                for item in content:
                    if isinstance(item, dict) and item.get("type") == "text":
                        system_texts.append(item.get("text", ""))
        else:
            others.append(msg)
    if len(system_texts) < 2:
        return
    merged = {"role": "system", "content": "\n\n".join(t for t in system_texts if t)}
    payload["messages"] = [merged, *others]


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    upstream = "http://127.0.0.1:8001"
    model = "qwen3.6-35b-a3b"

    def log_message(self, fmt: str, *args: object) -> None:
        return

    def _send_json(self, code: int, body: object) -> None:
        raw = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self) -> None:
        if self.path in ("/health", "/healthz"):
            self._send_json(200, {"status": "ok"})
        elif self.path == "/v1/models":
            self._send_json(200, {"object": "list", "data": [{"id": self.model, "object": "model", "owned_by": "intel-ovms"}]})
        else:
            self._forward()

    def do_POST(self) -> None:
        self._forward()

    def _forward(self) -> None:
        parts = urlsplit(self.upstream)
        path = self.path
        if path.startswith("/v1/"):
            path = "/v3/" + path[len("/v1/"):]
        length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(length) if length else None
        # ai-system's routing layer may use a product-facing alias (for
        # example qwen3.6-flash), while a single OVMS servable accepts only
        # its configured model name. Normalize generation requests at this
        # boundary; embedding and unrelated paths remain untouched.
        if body and path in ("/v3/chat/completions", "/v3/completions"):
            try:
                payload = json.loads(body)
                payload["model"] = self.model
                _coalesce_system_messages(payload)
                body = json.dumps(payload, separators=(",", ":")).encode()
            except (TypeError, ValueError, json.JSONDecodeError):
                pass
        conn = http.client.HTTPConnection(parts.hostname, parts.port or 80, timeout=900)
        headers = {k: v for k, v in self.headers.items() if k.lower() not in {"host", "connection", "transfer-encoding"}}
        if body is not None:
            headers["Content-Length"] = str(len(body))
        try:
            conn.request(self.command, path, body=body, headers=headers)
            response = conn.getresponse()
            self.send_response(response.status, response.reason)
            for key, value in response.getheaders():
                if key.lower() not in {"connection", "keep-alive", "transfer-encoding", "content-length"}:
                    self.send_header(key, value)
            # We cannot know an SSE response length. Closing the loopback
            # connection at the end is HTTP/1.1-compliant and preserves stream.
            self.send_header("Connection", "close")
            self.end_headers()
            while chunk := response.read(64 * 1024):
                self.wfile.write(chunk)
                self.wfile.flush()
        except OSError as exc:
            self._send_json(502, {"error": {"message": f"OVMS unavailable: {exc}", "type": "upstream_error"}})
        finally:
            conn.close()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--listen", default="127.0.0.1:8000")
    parser.add_argument("--upstream", default="http://127.0.0.1:8001")
    parser.add_argument("--model", default="qwen3.6-35b-a3b")
    args = parser.parse_args()
    host, port = args.listen.rsplit(":", 1)
    Handler.upstream, Handler.model = args.upstream, args.model
    ThreadingHTTPServer((host, int(port)), Handler).serve_forever()


if __name__ == "__main__":
    main()
