package bootstrap

import (
	"encoding/json"
	"testing"

	"nas-mm-gateway/internal/config"
)

func TestApplyGlobalHintsFromMap_FillsOnlyEmptyInfraFields(t *testing.T) {
	branch := ProjectFromJSONMap(t, map[string]any{
		"service_name": "nas-mm-gateway",
		"log_level":    "debug",
		"http":         map[string]any{"listen_unix_socket": "mm/g.sock"},
		"ingest":       minimalIngest(t),
		"discovery":    minimalDiscovery(),
		"paths":        minimalPaths(),
		"scheduler":    minimalScheduler(),
		"modules":      minimalModules(),
	})
	applyGlobalHintsFromMap(&branch, map[string]string{
		"nas_run_dir":         "/must-not-win",
		"nas_weed_mount_host": "/center-weed",
		"nas_nats_url":        "nats://center:4222",
	})
	normalizeProject(&branch)

	if branch.LogLevel != "debug" {
		t.Fatalf("log_level wanted debug from branch, got %q", branch.LogLevel)
	}
	// infra hint must not wipe branch paths.run_dir once set after normalize
	if branch.Paths.RunDir == "/must-not-win" {
		t.Fatalf("nas_run_dir should not override nonempty branch-derived run dir")
	}
	if branch.Paths.DataRoot != "/data" {
		t.Fatalf("nonempty data_root should keep branch value, got %q", branch.Paths.DataRoot)
	}
	if branch.Ingest.NATS.URL != "nats://local:4222" {
		t.Fatalf("nonempty ingest.nats.url should keep branch value, got %q", branch.Ingest.NATS.URL)
	}
}

func TestApplyGlobalHintsFromMap_FillsBlankNATSURL(t *testing.T) {
	branch := ProjectFromJSONMap(t, map[string]any{
		"service_name": "nas-mm-gateway",
		"log_level":    "debug",
		"http":         map[string]any{"listen_unix_socket": "mm/g.sock"},
		"ingest":       minimalIngestMapWithNATSURLs(t, "", ""),
		"discovery":    minimalDiscovery(),
		"paths":        minimalPaths(),
		"scheduler":    minimalScheduler(),
		"modules":      minimalModules(),
	})
	applyGlobalHintsFromMap(&branch, map[string]string{
		"nas_nats_url": "nats://center:4222",
	})
	normalizeProject(&branch)

	if branch.Ingest.NATS.URL != "nats://center:4222" {
		t.Fatalf("expected center NATS URL, got %q", branch.Ingest.NATS.URL)
	}
	if branch.Ingest.Completion.URL != "nats://center:4222" {
		t.Fatalf("expected inherited completion URL, got %q", branch.Ingest.Completion.URL)
	}
}

// --- helpers ---

func ProjectFromJSONMap(t *testing.T, m map[string]any) config.ProjectConfig {
	t.Helper()
	raw, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	var c config.ProjectConfig
	if err := json.Unmarshal(raw, &c); err != nil {
		t.Fatal(err)
	}
	return c
}

func minimalIngest(t *testing.T) map[string]any {
	t.Helper()
	return minimalIngestMapWithNATSURLs(t, "nats://local:4222", "nats://local:4222")
}

func minimalIngestMapWithNATSURLs(t *testing.T, natsURL, completionURL string) map[string]any {
	t.Helper()
	return map[string]any{
		"max_bytes":             float64(1),
		"max_events":            float64(1),
		"queue_capacity":        float64(1),
		"queue_workers":         float64(1),
		"default_pipeline_id":   "default-universal-ingest",
		"meta_only_pipeline_id": "default-metadata-ingest",
		"nats": map[string]any{
			"url": natsURL, "stream": "s", "subject": "sub", "durable": "d",
			"ack_wait_sec": float64(1), "max_deliver": float64(1),
			"max_ack_pending": float64(1), "pull_batch": float64(1), "pull_timeout_sec": float64(1),
		},
		"completion": map[string]any{
			"url": completionURL, "stream": "cs", "subject": "csub", "durable": "cd",
			"ack_wait_sec": float64(1), "max_deliver": float64(1),
			"max_ack_pending": float64(1), "pull_batch": float64(1), "pull_timeout_sec": float64(1),
		},
		"seaweed_sub": minimalSeaweed(),
	}
}

func minimalDiscovery() map[string]any {
	return map[string]any{
		"heartbeat_subject": "nas.mm.modules.heartbeat.>",
		"stale_after_sec":   float64(90),
	}
}

func minimalPaths() map[string]any {
	return map[string]any{
		"run_dir":        "/run/nas",
		"state_root":     "/var/lib/state",
		"data_root":      "/data",
		"artifact_root":  "",
		"workflow_root":  "./wf",
		"policy_root":    "./pol",
		"registry_store": "/var/lib/registry.json",
	}
}

func minimalScheduler() map[string]any {
	return map[string]any{
		"max_global_concurrency": float64(1),
		"run_ttl_seconds":        float64(1),
		"max_runs_keep":          float64(1),
		"dead_letter_max_keep":   float64(1),
		"dispatch": map[string]any{
			"priority_realtime": float64(1), "priority_delayed": float64(1),
			"priority_scheduled": float64(1), "aging_factor": float64(1),
			"retry_bonus": float64(1), "cost_penalty": float64(1),
		},
		"deadline":        map[string]any{"require_progress_for_extension": true},
		"admission":       map[string]any{"enable": true, "max_heavy_running": float64(1), "heavy_timeout_ms": float64(1)},
		"circuit_breaker": map[string]any{"enable": false, "failure_threshold": float64(1), "open_seconds": float64(1)},
	}
}

func minimalModules() []any {
	return []any{map[string]any{
		"id": "mod", "kind": "idx", "socket_path": "/tmp/x.sock",
		"base_url": "", "timeout_ms": float64(2000), "enabled": true,
	}}
}

func minimalSeaweed() map[string]any {
	return map[string]any{
		"enabled": false,
	}
}
