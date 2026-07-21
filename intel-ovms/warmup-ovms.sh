#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
source "$ROOT/ovms.env"

enabled="${AI_OVMS_WARMUP_ENABLED:-1}"
case "$enabled" in
  1|true|yes|on|True|TRUE) ;;
  *)
    echo "[intel-ovms] 模型预热已禁用" >&2
    exit 0
    ;;
esac

proxy_url="http://127.0.0.1:${AI_OVMS_PROXY_PORT:-8000}"
ready_timeout_s="${AI_OVMS_WARMUP_READY_TIMEOUT_S:-120}"
request_timeout_s="${AI_OVMS_WARMUP_REQUEST_TIMEOUT_S:-180}"
attempts="${AI_OVMS_WARMUP_ATTEMPTS:-3}"

for _ in $(seq 1 "$ready_timeout_s"); do
  if curl -fsS --max-time 2 "$proxy_url/health" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

if ! curl -fsS --max-time 2 "$proxy_url/health" >/dev/null 2>&1; then
  echo "[intel-ovms][warn] 代理在 ${ready_timeout_s}s 内未就绪，跳过模型预热" >&2
  exit 0
fi

payload='{"model":"private/llm-main","messages":[{"role":"user","content":"只回复 OK"}],"max_tokens":8,"stream":false,"chat_template_kwargs":{"enable_thinking":false}}'
for attempt in $(seq 1 "$attempts"); do
  echo "[intel-ovms] 执行模型预热 (${attempt}/${attempts})" >&2
  if result="$(curl -fsS --max-time "$request_timeout_s" \
      -o /dev/null -w 'HTTP %{http_code}, %{time_total}s' \
      -H 'Content-Type: application/json' \
      --data-binary "$payload" \
      "$proxy_url/v1/chat/completions")"; then
    echo "[intel-ovms] 模型预热完成: $result" >&2
    exit 0
  fi
  sleep 5
done

# 预热用于降低首轮延迟，不应因为模型暂时不可用阻断整个 AI 服务启动。
echo "[intel-ovms][warn] 模型预热失败，AI 服务继续启动；请检查 nas-ai-ovms 日志" >&2
exit 0
