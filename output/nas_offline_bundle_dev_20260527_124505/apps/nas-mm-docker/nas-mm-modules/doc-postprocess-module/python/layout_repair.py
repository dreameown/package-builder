"""Rule-based layout repair + optional gated LLM normalization for doc-postprocess."""
from __future__ import annotations

import hashlib
import json
import os
import re
import urllib.error
import urllib.request
from typing import Any

_RE_UNICODE_SPACE = re.compile(
    r"[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]+"
)
_RE_SPACES = re.compile(r"[ \t\f\v]+")


def _getenv(key: str, default: str) -> str:
    v = os.getenv(key)
    return v if v else default


def _getenv_int(key: str, default: int) -> int:
    raw = _getenv(key, str(default)).strip()
    try:
        return int(raw)
    except Exception:
        return default


def _getenv_float(key: str, default: float) -> float:
    raw = _getenv(key, str(default)).strip()
    try:
        return float(raw)
    except Exception:
        return default


def _sha256_utf8(s: str) -> str:
    return hashlib.sha256(s.encode("utf-8")).hexdigest()


def normalize_unicode_spaces(s: str) -> str:
    return _RE_UNICODE_SPACE.sub(" ", s)


def collapse_blank_lines(s: str) -> str:
    return re.sub(r"\n{3,}", "\n\n", s)


def is_headingish_line(line: str, max_len: int = 88) -> bool:
    t = line.strip()
    if not t or len(t) > max_len:
        return False
    letters = [c for c in t if c.isalpha()]
    if len(letters) < 3:
        return False
    alpha = "".join(letters)
    upper_ratio = sum(1 for c in alpha if c.isupper()) / max(1, len(alpha))
    wcount = len(t.split())
    if upper_ratio >= 0.82 and wcount <= 14:
        return True
    if wcount <= 9 and t[0].isalpha() and t[0].isupper() and not t.rstrip().endswith(
        (".", "!", "?", ":", ";", ",")
    ):
        if upper_ratio >= 0.35:
            return True
    return False


def merge_split_heading_lines(text: str) -> str:
    if _getenv_int("DOC_POSTPROCESS_MERGE_HEADING_LINES", 1) == 0:
        return text
    max_join = max(2, _getenv_int("DOC_POSTPROCESS_HEADING_MERGE_MAX_LINES", 5))
    lines = text.splitlines()
    out: list[str] = []
    i = 0
    while i < len(lines):
        raw_line = lines[i]
        stripped = raw_line.strip()
        if not stripped:
            out.append(raw_line)
            i += 1
            continue
        if not is_headingish_line(stripped):
            out.append(raw_line)
            i += 1
            continue
        merged: list[str] = [re.sub(_RE_SPACES.pattern, " ", stripped)]
        j = i + 1
        joins = 0
        while j < len(lines) and joins < max_join - 1:
            nxt = lines[j].strip()
            if not nxt:
                break
            if not is_headingish_line(nxt):
                break
            merged.append(re.sub(_RE_SPACES.pattern, " ", nxt))
            joins += 1
            j += 1
        if len(merged) >= 2:
            out.append(" ".join(merged))
            i = j
        else:
            out.append(raw_line)
            i += 1
    return "\n".join(out)


def apply_rule_repair(doc_text: str) -> tuple[str, dict[str, Any]]:
    """Unicode spaces, blank lines, merge split heading-like lines."""
    if _getenv_int("DOC_POSTPROCESS_LAYOUT_RULES", 1) == 0:
        return doc_text, {"enabled": False}
    before = doc_text
    s = normalize_unicode_spaces(doc_text)
    s = _RE_SPACES.sub(" ", s)
    s = merge_split_heading_lines(s)
    s = collapse_blank_lines(s)
    s = "\n".join(x.rstrip() for x in s.splitlines())
    s = s.strip()
    meta: dict[str, Any] = {
        "enabled": True,
        "chars_in": len(before),
        "chars_out": len(s),
        "changed": s != before.strip(),
    }
    return s, meta


def broken_heading_caps_run(doc_text: str) -> bool:
    """Two+ consecutive short MOSTLY-ALL-CAPS lines (PDF column / heading splits)."""
    lines = [ln.strip() for ln in doc_text.splitlines() if ln.strip()]
    run = 0
    for ln in lines[:120]:
        letters = [c for c in ln if c.isalpha()]
        if len(letters) < 3 or len(ln) > 72:
            run = 0
            continue
        up = sum(1 for c in letters if c.isupper()) / max(1, len(letters))
        if up >= 0.9 and len(ln.split()) <= 10:
            run += 1
            if run >= 2:
                return True
        else:
            run = 0
    return False


def _llm_should_run(meta: dict[str, Any], confidence: Any, doc_text: str) -> bool:
    if not _getenv("DOC_POSTPROCESS_LLM_REPAIR_URL", "").strip():
        return False
    if _getenv_int("DOC_POSTPROCESS_LLM_REPAIR", 1) == 0:
        return False
    if len(str(doc_text or "").strip()) < 80:
        return False
    fr = str(meta.get("fallback_reason") or "")
    bad_fr = fr in ("empty_parse_result", "extract_exception", "low_confidence")
    try:
        cf = float(confidence) if isinstance(confidence, (int, float)) else 1.0
    except Exception:
        cf = 1.0
    thr = _getenv_float("DOC_POSTPROCESS_LLM_CONFIDENCE_TRIGGER", 0.72)
    low_cf = cf < thr
    suspicious = broken_heading_caps_run(doc_text)
    return bool(bad_fr or low_cf or suspicious)


def _parse_openai_json_content(raw: bytes) -> dict[str, Any] | None:
    try:
        root = json.loads(raw.decode("utf-8", errors="replace")) if raw else {}
    except json.JSONDecodeError:
        return None
    choices = root.get("choices")
    if not isinstance(choices, list) or not choices:
        return None
    c0 = choices[0]
    if not isinstance(c0, dict):
        return None
    msg = c0.get("message")
    if not isinstance(msg, dict):
        return None
    content = msg.get("content")
    if not isinstance(content, str) or not content.strip():
        return None
    s = content.strip()
    if s.startswith("```"):
        s = re.sub(r"^```[a-zA-Z0-9]*\s*", "", s)
        s = re.sub(r"\s*```$", "", s).strip()
    try:
        out = json.loads(s)
    except json.JSONDecodeError:
        return None
    return out if isinstance(out, dict) else None


def _llm_layout_repair_prefix(snippet: str) -> dict[str, Any]:
    url = _getenv("DOC_POSTPROCESS_LLM_REPAIR_URL", "").strip()
    if not url:
        return {"applied": False, "error": "no_url"}
    api_key = _getenv("DOC_POSTPROCESS_LLM_REPAIR_API_KEY", "").strip()
    model = _getenv("DOC_POSTPROCESS_LLM_REPAIR_MODEL", "gpt-4o-mini").strip()
    timeout_s = max(5, _getenv_int("DOC_POSTPROCESS_LLM_REPAIR_TIMEOUT_S", 45))
    sha_in = _sha256_utf8(snippet)
    sys_prompt = (
        "You normalize OCR/layout text only: fix broken line breaks in headings, unify odd unicode spaces, "
        "merge clearly split title lines. Do NOT add facts, numbers, or content not supported by the input. "
        "Output a single JSON object with keys: input_sha256 (string, must equal the given value), "
        "normalized (string, UTF-8), note (short string, may be empty). "
        "The normalized text must be only a cleaned version of the input prefix (same language, no translation)."
    )
    user_obj = {"input_sha256": sha_in, "text_prefix": snippet}
    body: dict[str, Any] = {
        "model": model,
        "temperature": 0,
        "messages": [
            {"role": "system", "content": sys_prompt},
            {"role": "user", "content": json.dumps(user_obj, ensure_ascii=False)},
        ],
    }
    if _getenv("DOC_POSTPROCESS_LLM_REPAIR_JSON_MODE", "1").strip() != "0":
        body["response_format"] = {"type": "json_object"}
    raw_body = json.dumps(body, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=raw_body,
        headers={"Content-Type": "application/json; charset=utf-8"},
        method="POST",
    )
    if api_key:
        req.add_header("Authorization", "Bearer " + api_key)
    extra = _getenv("DOC_POSTPROCESS_LLM_REPAIR_EXTRA_HEADERS", "").strip()
    if extra:
        for line in extra.split("\n"):
            line = line.strip()
            if ":" in line:
                k, v = line.split(":", 1)
                k, v = k.strip(), v.strip()
                if k and v:
                    req.add_header(k, v)
    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            raw = resp.read()
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        return {"error": str(e)[:400], "applied": False}
    parsed = _parse_openai_json_content(raw)
    if not parsed:
        return {"error": "unparseable_llm_response", "applied": False}
    if str(parsed.get("input_sha256") or "").strip() != sha_in:
        return {"error": "sha_mismatch", "applied": False}
    norm = parsed.get("normalized")
    if not isinstance(norm, str):
        return {"error": "missing_normalized", "applied": False}
    note = str(parsed.get("note") or "")[:500]
    max_growth = max(1.0, _getenv_float("DOC_POSTPROCESS_LLM_MAX_GROWTH_RATIO", 1.35))
    if len(norm) > int(float(len(snippet)) * max_growth) + 200:
        return {"error": "normalized_too_long", "applied": False}
    return {
        "applied": True,
        "input_sha256": sha_in,
        "normalized_sha256": _sha256_utf8(norm),
        "chars_in": len(snippet),
        "chars_out": len(norm),
        "note": note,
        "normalized_prefix": norm,
    }


def maybe_llm_repair(
    doc_text: str, meta: dict[str, Any], confidence: Any
) -> tuple[str, dict[str, Any] | None]:
    """
    If gated and URL configured, repair a prefix of doc_text via OpenAI-compatible chat API.
    Returns (possibly updated doc_text, llm trace or None).
    """
    if not _llm_should_run(meta, confidence, doc_text):
        return doc_text, None
    max_in = max(200, _getenv_int("DOC_POSTPROCESS_LLM_REPAIR_MAX_INPUT_CHARS", 3200))
    snippet = doc_text[:max_in]
    if len(snippet.strip()) < 40:
        return doc_text, None
    llm_out = _llm_layout_repair_prefix(snippet)
    if not llm_out.get("applied"):
        return doc_text, llm_out
    norm = llm_out.get("normalized_prefix")
    if not isinstance(norm, str):
        return doc_text, llm_out
    rest = doc_text[max_in:]
    merged = norm + rest
    out_meta = {k: v for k, v in llm_out.items() if k != "normalized_prefix"}
    out_meta["prefix_len"] = len(snippet)
    out_meta["rest_len"] = len(rest)
    out_meta["merged_len"] = len(merged)
    return merged, out_meta
