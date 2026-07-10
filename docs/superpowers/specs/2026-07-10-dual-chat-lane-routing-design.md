# Dual chat-lane routing (main + lite)

Date: 2026-07-10
Status: approved, implementing
Scope: routing abstraction only (the lite runtime is a separate follow-on)

## Goal

Expose two chat models through the existing AI gateway so the upstream app can
choose per request:

- `private/llm-main` — the heavy model for complex / most tasks (Qwen on GPU today).
- `private/llm-lite` — a lightweight model for lightweight tasks. On this Panther
  Lake box it will be a small model on the NPU, but the endpoint is
  architecture-agnostic: the machine's config maps `private/llm-lite` to whatever
  accelerator + upstream is appropriate (npu here, cpu elsewhere).

## Client contract

Same socket, same path, selected by the OpenAI `model` field:

```
POST /v1/chat/completions   (unix:/run/nas/ai-gateway.sock)
{ "model": "private/llm-main" | "private/llm-lite", "messages": [...] }
```

- `GET /v1/models` lists `private/llm-main` always, and `private/llm-lite` only on
  machines where a lite lane is configured.
- Empty/omitted `model` → main lane (unchanged from today).
- Lite requested where configured but upstream down/unset → upstream 5xx (no
  silent fallback to main).
- Lite (`private/llm-lite`, a reserved id) requested where **not** configured →
  `404` (never silently served by main).
- Any other unrecognized `model` id → routes to main (legacy lenient behavior),
  so existing clients that send other ids are never broken. (The old gateway
  ignored the `model` field entirely with `allow_client_model=false`; a strict
  "unknown → 404" would have regressed such clients, so only the reserved lite id
  is strict.)

## Why this approach

Routing already keys on `(task, accel, priority)`; the worker already resolves
chat upstreams per accel (`AI_UPSTREAM_CHAT_<ACCEL>_BASE_URL`), and NATS subjects
are `ai.job.<accel>.<priority>`. The only missing piece is mapping a client model
id to an accelerator lane in the gateway. So we add a small `chat_lanes` map to
`routing.json` and resolve it in the gateway. Rejected alternatives:

- Flip `allow_client_model=true`: too broad, turns the client model into the
  upstream model name, and still doesn't route by accel.
- Header-only (`X-NAS-Accel`): the chosen contract is model-id; headers are easy
  to forget and route silently.

## Accel selection decision

Model id is the **only** accel selector on the chat path. `X-NAS-Accel` /
`X-Accel-Prefer` are **ignored for chat** (but the header code stays in place and
is still honored for non-chat tasks such as embed — we may re-enable it for chat
later).

## Design

All code changes live in `nas-data-service/ai-system` (the gateway/worker Go
source). The worker needs no code change.

### Router (`internal/router/router.go`)

- Extend `FileConfig` with an optional `chat_lanes` map:

  ```json
  "chat_lanes": { "private/llm-lite": { "accel": "npu" } }
  ```

- Parse into `chatLanes map[string]accel.Kind` (skip entries with an invalid
  accel, or whose id equals the default chat model). The **main** lane stays
  implicit from `task_model[chat]` / `task_accel[chat]`, so existing
  `routing.json` files are unchanged.
- Add `ErrUnknownModel`, a small `reservedChatModels` set (default
  `{private/llm-lite}`), and:

  ```go
  // ResolveChatLane maps a client chat model id to a lane.
  //  ""  or default chat model    -> isNamedLane=false (caller uses task-based accel/model)
  //  configured chat_lanes id     -> isNamedLane=true, laneModel/laneAccel set
  //  reserved id, not configured  -> ErrUnknownModel (404)
  //  any other non-empty id       -> isNamedLane=false (lenient main, legacy-compatible)
  func (r *Router) ResolveChatLane(clientModel string) (laneModel string, laneAccel accel.Kind, isNamedLane bool, err error)
  ```

- `CatalogPublicModels()` also returns configured `chat_lanes` ids (deterministic
  order).

### Gateway (`cmd/gateway/main.go`)

- `handleChat`: resolve the lane from the raw client `model`:
  - `ErrUnknownModel` → `http.StatusNotFound`.
  - named lane → `task = chat`, `resolvedModel = laneModel`, `accel = laneAccel`.
  - default lane → existing behavior (vision auto-detect stays for the default
    lane only), `accel = rt.Accel(task, "")` (header ignored).
- `queueAndWait`: add a `forcedAccel accel.Kind` parameter and a `resolvedModel`
  parameter. When `forcedAccel` is non-empty use it (chat path); otherwise compute
  from the header as today (embed path keeps `X-NAS-Accel`). Publish the job with
  `Model = resolvedModel` so the response model echoes the requested lane.
- `/v1/models` already uses `CatalogPublicModels()` — no change beyond the router.

## Config surface (per machine)

Templates live with the gateway/worker source in `nas-data-service/ai-system`:

- `config/routing.json`: add `"chat_lanes": { "private/llm-lite": { "accel": "npu" } }`
  only on machines that have a lite runtime (see `config/routing.lite-example.json`).
- `config/runtime.env`: `AI_UPSTREAM_CHAT_NPU_BASE_URL=http://127.0.0.1:8002` (the
  pluggable lite upstream; empty by default).
- `deploy/systemd/nas-ai-worker-npu.service`: an `-accel npu` worker subscribing to
  `ai.job.npu.*` (template; enable only alongside the lite runtime).
- Documented in `MODEL_RUNTIME.md` ("Dual chat lanes").

A machine that omits `chat_lanes` never advertises or accepts `private/llm-lite`.

## Out of scope (follow-on spec)

The actual lite runtime: an OpenVINO-GenAI OpenAI-compatible shim + small model on
`:8002`, wired as `AI_UPSTREAM_CHAT_NPU_BASE_URL`. This spec treats it as a
pluggable URL.

## Implementation plan

1. Router: unit tests first (`internal/router/router_test.go`) for
   `ResolveChatLane` (empty, main id, lite id, unknown id) and
   `CatalogPublicModels` (with/without lanes). Then implement.
2. Gateway: wire `handleChat` + `queueAndWait` (forced accel + resolved model);
   404 for unknown model.
3. `GOOS=linux GOARCH=amd64 go build`, `go test ./...`.
4. Deploy the backward-compatible gateway to the host (backup current binary),
   verify main lane + `/v1/models` + 404 for an unconfigured lite request.
5. Add the package-builder config surface (routing.json example, runtime.env
   placeholder, npu worker unit template) — lite lane left disabled until the
   runtime follow-on lands.

## Testing

- Router unit tests cover the resolution matrix and catalog.
- Host smoke test (main lane unchanged): `POST /v1/chat/completions`
  `model=private/llm-main` → 200; `GET /v1/models` → `[private/llm-main]`;
  `model=private/llm-lite` (unconfigured) → 404.
