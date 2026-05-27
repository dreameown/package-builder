# `project.default.json` Configuration Reference

This document explains key fields in `configs/project.default.json`.

## Top-level

- `service_name`: Service identity used in logs/runtime info.
- `log_level`: `debug|info|warn|error`. Production should prefer `info`.

## `http`

- `listen_addr`: HTTP bind address for gateway APIs (for example `127.0.0.1:8100`).

## `ingest`

- `max_bytes`: Max request payload size for `/events`.
- `max_events`: Max event count per `/events` request.
- `queue_capacity`: Fallback in-memory queue capacity.
- `queue_workers`: Fallback in-memory queue worker count.
- `default_pipeline_id`: Pipeline used for ingest events.

### `ingest.nats` (primary ingest stream)

- `url`: NATS endpoint.
- `stream`: JetStream stream for ingest data.
- `subject`: Subject used by `/events` publisher.
- `durable`: Durable consumer name.
- `ack_wait_sec`: Ack timeout before redelivery.
- `max_deliver`: Max redelivery attempts.
- `max_ack_pending`: Max unacked messages.
- `pull_batch`: Pull consumer fetch size.
- `pull_timeout_sec`: Pull fetch timeout.

### `ingest.completion` (async completion stream)

Same semantics as `ingest.nats`, but dedicated to async task completion events.

- Default subject is `nas.mm.tasks.done`.
- Scheduler consumes this stream to close `enqueued` tasks.

## `paths`

- `state_root`: Runtime state root (includes dead-letter file).
- `data_root`: Host mount root used to resolve event relative paths.
- `artifact_root`: Artifact output root.
- `workflow_root`: Pipeline definition directory.
- `policy_root`: Policy directory.
- `registry_store`: Module registry persistent file path.

## `scheduler`

- `max_global_concurrency`: Global max in-flight task count.
- `run_ttl_seconds`: TTL for terminal runs (`done/error`) before cleanup.
- `max_runs_keep`: Hard cap for run records kept in memory.
- `dead_letter_max_keep`: Max dead-letter records persisted.

### `scheduler.dispatch`

- `priority_realtime`, `priority_delayed`, `priority_scheduled`:
  Base scores by run mode.
- `aging_factor`: Waiting-age multiplier (anti-starvation).
- `retry_bonus`: Score bonus for retries.
- `cost_penalty`: Penalty to avoid expensive tasks monopolizing slots.

### `scheduler.deadline`

- `require_progress_for_extension`: When true, deadline extension is granted only with progress gating logic.

### `scheduler.admission`

- `enable`: Enable admission guard for heavy tasks.
- `max_heavy_running`: Max concurrent heavy tasks.
- `heavy_timeout_ms`: Task timeout threshold used to classify heavy tasks.

### `scheduler.circuit_breaker`

- `enable`: Enable per-module circuit breaker.
- `failure_threshold`: Consecutive failures before opening circuit.
- `open_seconds`: Circuit open window.

## `modules[]`

Each module entry:

- `id`: Stable module identifier (must match pipeline `module_id`).
- `kind`: Category label for management/routing.
- `base_url`: Module service base URL.
- `timeout_ms`: Default module timeout when node timeout is unset.
- `enabled`: Default enabled state at startup.

