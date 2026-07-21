# Intel Panther Lake OVMS runtime

Build an Intel bundle with:

```bash
bash prepare_bundle.sh --ai-runtime intel-ovms --source-profile global
```

The bundle uses OVMS `2026.2.1` `python_off` on the host GPU and serves the
official `OpenVINO/Qwen3.6-35B-A3B-int4-ov` IR.  Put that IR in the model
payload at `private/llm-main/ovms-qwen36/`; it is relative to
`NAS_AI_MODEL_DIR`.  This keeps model data out of the system A/B partitions.

The installer configures Intel's `noble unified` GPU repository with a strict
APT pin, installs the bundled OVMS archive, and installs the bundled NPU
driver packages.  It validates the GPU using `clinfo` and, when present,
`/dev/accel/accel0` for the NPU.  The LLM remains on `GPU`; 35B is not an NPU
workload on a 32GB shared-memory Panther Lake host.

`nas-ai-ovms.service` binds OVMS to port 8001 and
`nas-ai-ovms-proxy.service` presents the existing loopback OpenAI `/v1` API
on 8000, translating it to OVMS `/v3`.  The rest of ai-system is unchanged.

The proxy runs `warmup-ovms.sh` after each start. The script sends a minimal
non-streaming chat request so the first user request does not pay the model
page-in cost. Warm-up failure is logged but does not prevent AI services from
starting. `ovms.env` controls the warm-up retries/timeouts and also supplies
the longer request timeouts used by the installer. The OVMS profile keeps them
ordered from the inner call to the outer caller: upstream 240s, worker task
270s, gateway 300s, and NexusGen/OpenClaw 330s. The GPU worker remains
single-concurrency, and the Gateway admits one chat request at a time, to
protect shared iGPU memory during long-context requests.
NATS retries a transient failure at most once, and OpenClaw bounds cumulative
tool-result context to 24,000 characters per model call.

The installed NPU driver is intentionally not routed through OVMS for LLM
generation. OVMS 2026.2.1's NPU `HttpLLMCalculator` is unreliable for this
path. For a small NPU model, use a separate OpenVINO-GenAI OpenAI-compatible
shim and a **stateful, symmetric INT4** IR; do not reuse the GPU continuous
batching IR.

## NPU lightweight chat lane (`private/llm-lite`)

`genai-npu-shim.py` (launched by `run-genai-npu.sh` /
`nas-ai-genai-npu.service`) serves a small model on the NPU through
`openvino_genai.LLMPipeline` and presents an OpenAI `/v1` API on
`AI_GENAI_NPU_PORT` (8002). It backs the gateway's lightweight chat lane: the
worker forwards `private/llm-lite` chat requests to
`AI_UPSTREAM_CHAT_NPU_BASE_URL`.

The shim renders the model's own chat template (thinking OFF by default for fast
JSON-friendly tasks), coalesces multiple system messages, ignores the client
`model` field, and serializes generation behind one lock (the NPU pipeline is
single-tenant).

Prepare the model (one-time, needs a **stateful, symmetric INT4** IR — the GPU
continuous-batching IR will not compile on the NPU):

```bash
optimum-cli export openvino -m Qwen/Qwen2.5-1.5B-Instruct \
  --weight-format int4 --sym --ratio 1.0 --group-size -1 \
  <ir_dir>
# verify: ReadValue count == Assign count == 2 * num_layers
```

A clean instruct model (no "thinking" mode) is preferred for the lite tasks —
it follows "output only JSON" deterministically. Qwen3 *thinking* models are a
poor fit here (Qwen3-0.6B ignores `enable_thinking=false` and rambles); if you
must use one, prefer >=1.7B and keep thinking off.

Place the IR at `${NAS_AI_MODEL_DIR}/private/llm-lite` (or set
`AI_GENAI_NPU_MODEL_DIR`). The shim needs a Python venv with `openvino-genai`
and `transformers` at `AI_GENAI_NPU_VENV`. To activate the lane in ai-system:
set `AI_UPSTREAM_CHAT_NPU_BASE_URL=http://127.0.0.1:8002`, add
`"chat_lanes": { "private/llm-lite": { "accel": "npu" } }` to `routing.json`,
and enable `nas-ai-worker-npu.service`. Without these, `private/llm-lite`
returns 404 and nothing else changes.
