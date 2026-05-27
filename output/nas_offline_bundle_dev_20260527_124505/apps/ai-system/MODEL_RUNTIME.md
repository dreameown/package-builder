# AI Runtime Compatibility

This document describes what model artifacts should be prepared for the current NAS AI runtime.

## Current runtime architecture

- `ai-system gateway` exposes OpenAI-compatible APIs:
  - `POST /v1/chat/completions`
  - `POST /v1/embeddings`
- `ai-system worker` now forwards requests to upstream inference services (also OpenAI-compatible):
  - Chat (LLM) upstream
  - Embedding upstream

## Required upstream services

Configure worker env:

- `AI_UPSTREAM_CHAT_BASE_URL` (recommended for the local OpenAI-compatible LLM endpoint; CPU/GPU can share one endpoint)
- `AI_UPSTREAM_EMBED_CPU_BASE_URL` / `AI_UPSTREAM_EMBED_GPU_BASE_URL` (embedding upstream; default deployment uses CPU/GPU workers only)

Optional per-accel overrides:

- `AI_UPSTREAM_CHAT_GPU_BASE_URL` / `AI_UPSTREAM_CHAT_CPU_BASE_URL`
- `AI_UPSTREAM_EMBED_CPU_BASE_URL` / `AI_UPSTREAM_EMBED_GPU_BASE_URL` (and `AI_UPSTREAM_EMBED_NPU_BASE_URL` only if an NPU worker is enabled)
- generic fallbacks still supported:
  - `AI_UPSTREAM_CHAT_BASE_URL`
  - `AI_UPSTREAM_EMBED_BASE_URL`
- matching `*_API_KEY` variants when auth is required.

## LLM model format (llama.cpp Vulkan)

The default local LLM runtime uses a target-local Vulkan image:
`nas-ai-llm-vulkan:qwen-gfx1151`.
The installer reuses this image when it already exists on the target. When it
is missing and `AI_LLM_BUILD_LOCAL=1`, Docker builds `Dockerfile.llm-vulkan`
on the target once, installing Ubuntu Vulkan/Mesa runtime packages and
compiling `llama-server` with `GGML_VULKAN=ON`.
Prepare a **GGUF** model file:

- place one non-mmproj `*.gguf` under `/models/private/llm-main`, or
- set `AI_LLM_GGUF_PATH` to the exact file inside the runtime container, or a
  path relative to `AI_LLM_CONTAINER_MODEL_ROOT` (`/models` by default).

Optional multimodal projector:

- pure-text models do not need a projector;
- vision/VL models need a matching `*mmproj*.gguf`;
- set `AI_LLM_MMPROJ_PATH`, or place the projector under `AI_LLM_MMPROJ_DIR`
  so runtime auto-detects it and passes `--mmproj`.
- `AI_LLM_MMPROJ_PATH` may be relative, for example:
  `private/llm-main/mmproj-F16.gguf`.

When `AI_LLM_GGUF_PATH` is empty, the runtime auto-selects the first
non-`*mmproj*.gguf` file in `AI_LLM_MODEL_DIR`. Set `AI_LLM_GGUF_PATH`
explicitly if that directory contains multiple LLM weight files.

Recommended family:

- Qwen2.x/Qwen3 instruct GGUF variants
- Gemma/Gemma-compatible GGUF variants
- quantization selected by the GGUF file itself, such as Q4_K_M/Q5_K_M/Q8_0

The local Vulkan runtime exposes OpenAI-compatible endpoints through llama.cpp server:

- `GET /v1/models`
- `POST /v1/chat/completions`

The local llama.cpp runtime wires serving defaults from `runtime.env`:

- `AI_LLM_CONTAINER_MODEL_ROOT`
- `AI_LLM_MODEL_DIR`
- `AI_LLM_GGUF_PATH`
- `AI_LLM_MMPROJ_PATH`
- `AI_LLM_MMPROJ_DIR`
- `AI_LLM_LLAMA_CPP_CTX_SIZE`
- `AI_LLM_LLAMA_CPP_N_GPU_LAYERS`
- `AI_LLM_LLAMA_CPP_PARALLEL`
- `AI_LLM_LLAMA_CPP_THREADS`
- `AI_LLM_LLAMA_CPP_THREADS_BATCH`
- `AI_LLM_LLAMA_CPP_BATCH_SIZE`
- `AI_LLM_LLAMA_CPP_UBATCH_SIZE`
- `AI_LLM_LLAMA_CPP_CACHE_TYPE_K`
- `AI_LLM_LLAMA_CPP_CACHE_TYPE_V`
- `AI_LLM_LLAMA_CPP_EXTRA_ARGS`

For Qwen GGUF models, keep
`AI_LLM_LLAMA_CPP_EXTRA_ARGS="--jinja -fa auto --image-min-tokens 1024 --kv-unified --mlock --reasoning on --reasoning-format deepseek --reasoning-budget -1"`.
`--jinja` enables llama.cpp's OpenAI-compatible tool calling path, and
`-fa auto` enables flash attention when the runtime/backend supports it.
`--reasoning-format deepseek` is the important parser switch for Qwen-style
`<think>...</think>` output: it moves thinking text into OpenAI-compatible
`reasoning_content` instead of leaving it mixed into `message.content`.
`--reasoning-budget -1` leaves thinking unrestricted so llama.cpp does not cut
the reasoning channel mid-thought and continue the unfinished reasoning scaffold
as normal `content`.
`--image-min-tokens 1024` satisfies Qwen-VL grounding requirements when an
mmproj is present, and `--kv-unified` keeps prompt-cache slot handling aligned
with the current llama.cpp server defaults.
The old Gemma text-tag tool parser is disabled by default; set
`AI_TOOL_CALL_TEXT_FALLBACK=gemma` only when rolling back to that model family.

If startup logs show only `CPU` under `device_info`, the container is not using
the AMD GPU even when `--n-gpu-layers` is set. The compose entrypoint prints
`/dev/dri` and `vulkaninfo --summary` before starting `llama-server`; use those
lines to distinguish a device pass-through issue from a runtime image/driver
issue.

When `AI_LLM_BUILD_LOCAL=1`, startup uses `docker compose up --build` for the
LLM runtime so a stale `nas-ai-llm-vulkan:*` image is rebuilt from
`Dockerfile.llm-vulkan` instead of being silently reused. The entrypoint also
runs `llama-server --list-devices`; if Vulkan/RADV/Radeon is not exposed by
llama.cpp, it exits early instead of falling back to a very slow CPU-only
server.

The Dockerfile intentionally follows llama.cpp's upstream Vulkan container
shape: `GGML_VULKAN=ON`, `GGML_BACKEND_DL=ON`, shared libraries enabled, and all
`*.so*` build outputs copied beside `llama-server`. The image build fails unless
`libggml-vulkan*.so*` is present, because the server discovers dynamic backends
from its executable directory at runtime.

The runtime also needs access to DRI device nodes. Some Ubuntu images do not
contain `video` or `render` group names, so compose adds numeric GIDs instead of
group names. `ai-module-common.sh` auto-detects `/dev/dri/card*` into
`AI_LLM_DRI_CARD_GID` and `/dev/dri/renderD*` into
`AI_LLM_DRI_RENDER_GID`; override them only when the host uses a nonstandard DRI
layout.

Leave `AI_LLM_VULKAN_VISIBLE_DEVICES` empty to let llama.cpp enumerate all
Vulkan devices. The entrypoint unsets an empty `GGML_VK_VISIBLE_DEVICES` because
an empty string can be interpreted differently from an unset variable by GPU
backend selection logic.

## Embedding model format (Infinity side)

Embedding now runs on Infinity (`michaelf34/infinity:latest-cpu` by default).

Required artifact:

- HuggingFace/SentenceTransformers model snapshot mounted under `/models/...`
- recommended source: `BAAI/bge-m3`
- default path: `/models/private/embed-main`

The compose runtime supports this via:

- `AI_EMBED_MODEL_PATH` (default: `/models/private/embed-main`)
- `AI_EMBED_MODEL_NAME` (the served model id that workers request; default: `bge-m3`)
- `AI_EMBED_ENGINE` / `AI_EMBED_DEVICE` / `AI_EMBED_BATCH_SIZE`
- `AI_EMBED_INFINITY_EXTRA_ARGS` for additional `infinity_emb v2` CLI flags.

## NAS model package conventions

Resolver should map model request to a standard download descriptor:

- request:
  - `model_id`
  - `accel`
  - `tenant_id`
  - `scope` (`tenant|system`)
- response:
  - `source_url`
  - `sha256` (optional)
  - `size_bytes` (optional)

## Model naming rules

Model name does not have to be fixed, but must be consistent across:

- `routing.json` (`task_model`)
- runtime container served model name
- actual model directory / served model id

Recommended convention:

- LLM (llama.cpp Vulkan):
  - model dir: `/models/private/llm-main`
  - model file: `/models/private/llm-main/<model>.gguf`
  - served name: `private/llm-main`
  - `routing.json` → `task_model.chat`: `private/llm-main`
- Embed (Infinity):
  - model path: `/models/private/embed-main`
  - served model name: `bge-m3`
  - `routing.json` → `task_model.embed`: `bge-m3`

So, "any name is OK", as long as the three places above match exactly.

HuggingFace source support:

- For the default Vulkan runtime, resolver output should ultimately provide a GGUF artifact
  under `/models/private/llm-main`.
- If resolver returns `source_url` starting with `hf://` (e.g. `hf://Qwen/Qwen2.5-7B-Instruct-GGUF@main`)
  or a HuggingFace web URL, the worker will download the repository snapshot into the model
  directory. Ensure that snapshot contains a usable `*.gguf`.
- Mainland-friendly settings:
  - `AI_HF_ENDPOINT` (default `https://huggingface.co`; can be `https://hf-mirror.com` or your own mirror)
  - `AI_HF_PROXY_URL` (HTTP proxy URL; optional)
  - `AI_HF_CONCURRENCY` (parallel file downloads; default 4)

Resolver CDN auth input (from `server-data-service` worker):

- Config source priority: `nas_all_in_one` config module (unix socket), then local env override.
- Config socket/module:
  - `AI_CONFIG_SOCKET` (default `/run/nas/nas-config.sock`)
  - `AI_CONFIG_MODULE` (default `nas_ai_system`)
- Request `User-Agent`: `AI_MODEL_DOWNLOAD_USER_AGENT` (default `nas-client-agent/1.0`)
- Query param key: `AI_MODEL_CDN_AUTH_QUERY_KEY` (default `cdn1`)
- Query param value: `base64("<device_id>:<unix_timestamp_sec>")`
- `device_id` source: config module field `ai_model_download_device_id` (env `AI_MODEL_DOWNLOAD_DEVICE_ID` as local override)
- Recommended module fields:
  - `ai_model_download_device_id`
  - `ai_model_download_user_agent`
  - `ai_model_cdn_auth_query_key`

`ai-system` worker now:

- resolves model download spec through `AI_MODEL_RESOLVER_URL`
- enqueues download to `download-manager`
- waits job status (`succeeded|failed`)
- writes `.nas.model.ready` marker on success
