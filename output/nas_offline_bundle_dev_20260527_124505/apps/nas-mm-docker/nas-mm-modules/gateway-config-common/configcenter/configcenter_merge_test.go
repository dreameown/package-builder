package configcenter

import "testing"

func TestMergeConfigMapNonEmpty_DoesNotOverrideWithEmptyValues(t *testing.T) {
	dst := map[string]any{
		"listen_unix_socket": "/run/nas/mm/text-index.sock",
		"gateway_config_url": "http+unix://%2Frun%2Fnas%2Fmm%2Fgateway-config.sock",
		"rag_ingest_ext_whitelist": []any{
			".pdf",
			".docx",
		},
		"nested": map[string]any{
			// Unrelated to production path — only tests merge semantics.
			"file_gateway_socket": "/tmp/configcenter-merge-test.sock",
		},
	}
	src := map[string]any{
		"listen_unix_socket":       "   ",
		"gateway_config_url":       "",
		"rag_ingest_ext_whitelist": []any{},
		"nested": map[string]any{
			"file_gateway_socket": "",
		},
	}

	MergeConfigMapNonEmpty(dst, src)

	if got := dst["listen_unix_socket"]; got != "/run/nas/mm/text-index.sock" {
		t.Fatalf("listen_unix_socket should keep original value, got=%v", got)
	}
	if got := dst["gateway_config_url"]; got != "http+unix://%2Frun%2Fnas%2Fmm%2Fgateway-config.sock" {
		t.Fatalf("gateway_config_url should keep original value, got=%v", got)
	}
	arr, _ := dst["rag_ingest_ext_whitelist"].([]any)
	if len(arr) != 2 {
		t.Fatalf("rag_ingest_ext_whitelist should keep original non-empty list, got len=%d", len(arr))
	}
	nested, _ := dst["nested"].(map[string]any)
	if got := nested["file_gateway_socket"]; got != "/tmp/configcenter-merge-test.sock" {
		t.Fatalf("nested.file_gateway_socket should keep original value, got=%v", got)
	}
}

func TestMergeConfigMapNonEmpty_OverridesWithNonEmptyValues(t *testing.T) {
	dst := map[string]any{
		"request_timeout_ms": 8000,
		"nested": map[string]any{
			"timeout_ms": 5000,
		},
	}
	src := map[string]any{
		"request_timeout_ms": 15000,
		"nested": map[string]any{
			"timeout_ms": 8000,
		},
	}

	MergeConfigMapNonEmpty(dst, src)

	if got := dst["request_timeout_ms"]; got != 15000 {
		t.Fatalf("request_timeout_ms should be overridden, got=%v", got)
	}
	nested, _ := dst["nested"].(map[string]any)
	if got := nested["timeout_ms"]; got != 8000 {
		t.Fatalf("nested.timeout_ms should be overridden, got=%v", got)
	}
}
