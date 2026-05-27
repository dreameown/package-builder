#!/usr/bin/env python3
import argparse
import json
import os
import re
import signal
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path


ERROR_RE = re.compile(r"(error|failed|failure|fatal|panic|traceback|exception)", re.IGNORECASE)
FATAL_RE = re.compile(r"(fatal|panic)", re.IGNORECASE)
DEFAULT_MAX_BYTES = 10 * 1024 * 1024
DEFAULT_MAX_FILES = 5


def default_log_path() -> Path:
    return Path(os.environ.get("NAS_ERROR_LOG_PATH") or Path(os.environ.get("NAS_LOG_DIR", "/var/log/nas")) / "error-events.jsonl")


def env_int(name: str, default: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        return default
    return value if value > 0 else default


def rotate_if_needed(path: Path) -> None:
    max_bytes = env_int("NAS_ERROR_LOG_MAX_BYTES", DEFAULT_MAX_BYTES)
    max_files = env_int("NAS_ERROR_LOG_MAX_FILES", DEFAULT_MAX_FILES)
    if max_bytes <= 0 or max_files <= 0 or not path.exists():
        return
    try:
        if path.stat().st_size < max_bytes:
            return
    except FileNotFoundError:
        return

    for i in range(max_files - 1, 0, -1):
        src = path.with_name(f"{path.name}.{i}")
        dst = path.with_name(f"{path.name}.{i + 1}")
        if i == max_files - 1 and dst.exists():
            dst.unlink()
        if src.exists():
            src.rename(dst)
    path.rename(path.with_name(f"{path.name}.1"))


def append_event(path: Path, module: str, line: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    event = {
        "module": module,
        "severity": "fatal" if FATAL_RE.search(line) else "error",
        "message": line.rstrip("\n"),
        "timestamp": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "fields": {
            "source": "process-wrapper",
            "pid": str(os.getpid()),
        },
    }
    node_id = os.environ.get("NAS_NODE_ID") or os.environ.get("DEVICE_ID")
    if node_id:
        event["fields"]["node_id"] = node_id
    rotate_if_needed(path)
    with path.open("a", encoding="utf-8") as f:
        f.write(json.dumps(event, ensure_ascii=False, separators=(",", ":")) + "\n")


def should_capture(line: str) -> bool:
    return bool(ERROR_RE.search(line))


def run_stdin(module: str, log_path: Path) -> int:
    for line in sys.stdin:
        sys.stdout.write(line)
        sys.stdout.flush()
        if should_capture(line):
            append_event(log_path, module, line)
    return 0


def run_command(module: str, log_path: Path, command: list[str]) -> int:
    if not command:
        print("nas-error-log-wrapper: missing command after --", file=sys.stderr)
        return 2

    proc = subprocess.Popen(
        command,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        bufsize=1,
    )

    def forward_signal(signum, _frame):
        if proc.poll() is None:
            proc.send_signal(signum)

    for signum in (signal.SIGTERM, signal.SIGINT):
        signal.signal(signum, forward_signal)

    assert proc.stdout is not None
    for line in proc.stdout:
        sys.stdout.write(line)
        sys.stdout.flush()
        if should_capture(line):
            append_event(log_path, module, line)

    return proc.wait()


def main() -> int:
    parser = argparse.ArgumentParser(description="Run a command and persist error-like log lines as NAS JSONL events.")
    parser.add_argument("--module", required=True, help="module name stored in the JSONL event")
    parser.add_argument("--log-path", default=str(default_log_path()), help="JSONL output path")
    parser.add_argument("--stdin", action="store_true", help="read lines from stdin instead of spawning a command")
    parser.add_argument("command", nargs=argparse.REMAINDER, help="command to run, optionally preceded by --")
    args = parser.parse_args()

    command = args.command
    if command and command[0] == "--":
        command = command[1:]

    log_path = Path(args.log_path)
    if args.stdin:
        return run_stdin(args.module, log_path)
    return run_command(args.module, log_path, command)


if __name__ == "__main__":
    raise SystemExit(main())
