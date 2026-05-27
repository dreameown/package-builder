package main

import (
	"encoding/json"
	"net/http"
	"strings"
)

func writeInvoke(w http.ResponseWriter, resp InvokeResponse) {
	w.Header().Set("content-type", "application/json")
	_ = json.NewEncoder(w).Encode(resp)
}

func mountRoutes(mux *http.ServeMux) {
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "service": "mm-index-module"})
	})
	mux.HandleFunc("/metrics", func(w http.ResponseWriter, _ *http.Request) {
		writeMetrics(w)
	})
	mux.HandleFunc("/capabilities", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok": true,
			"capabilities": []string{
				"mm.index.upsert",
				"mm.index.delete",
				"mm.index.gc",
				"mm.search",
				"mm.cluster.rebuild",
				"mm.index.update_visibility",
				"mm.index.backfill_visibility",
				"mm.diagnostics",
			},
			"collections":     []string{"face", "object", "image_global"},
			"storage_backend": cfgGlobal.StorageBackend,
		})
	})
	mux.HandleFunc("/invoke", handleInvoke)
}

func handleInvoke(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req InvokeRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeInvoke(w, InvokeResponse{OK: false, Error: "invalid json"})
		return
	}
	in := moduleInput(req.Input)
	switch strings.TrimSpace(req.Action) {
	case "mm.index.upsert":
		metrics.upsertTotal.Add(1)
		out, err := upsertIndex(in)
		if err != nil {
			metrics.upsertFailed.Add(1)
			writeInvoke(w, InvokeResponse{OK: false, Error: err.Error()})
			return
		}
		writeInvoke(w, InvokeResponse{OK: true, Output: out})
	case "mm.index.delete":
		metrics.deleteTotal.Add(1)
		out, err := deleteIndex(in)
		if err != nil {
			metrics.deleteFailed.Add(1)
			writeInvoke(w, InvokeResponse{OK: false, Error: err.Error()})
			return
		}
		writeInvoke(w, InvokeResponse{OK: true, Output: out})
	case "mm.index.gc":
		out, err := gcDeleted(in)
		if err != nil {
			writeInvoke(w, InvokeResponse{OK: false, Error: err.Error()})
			return
		}
		writeInvoke(w, InvokeResponse{OK: true, Output: out})
	case "mm.search":
		metrics.searchTotal.Add(1)
		out, err := searchIndex(in)
		if err != nil {
			metrics.searchFailed.Add(1)
			writeInvoke(w, InvokeResponse{OK: false, Error: err.Error()})
			return
		}
		writeInvoke(w, InvokeResponse{OK: true, Output: out})
	case "mm.index.update_visibility":
		out, err := updateVisibility(in)
		if err != nil {
			writeInvoke(w, InvokeResponse{OK: false, Error: err.Error()})
			return
		}
		writeInvoke(w, InvokeResponse{OK: true, Output: out})
	case "mm.index.backfill_visibility":
		n := backfillQdrantVisibilityPayloads(cfgGlobal)
		writeInvoke(w, InvokeResponse{OK: true, Output: map[string]any{"ok": true, "assets_updated": n}})
	case "mm.cluster.rebuild":
		metrics.clusterTotal.Add(1)
		out, err := rebuildClusters(in)
		if err != nil {
			metrics.clusterFailed.Add(1)
			writeInvoke(w, InvokeResponse{OK: false, Error: err.Error()})
			return
		}
		writeInvoke(w, InvokeResponse{OK: true, Output: out})
	case "mm.diagnostics":
		writeInvoke(w, InvokeResponse{OK: true, Output: mmDiagnostics(cfgGlobal)})
	default:
		writeInvoke(w, InvokeResponse{OK: false, Error: "unsupported action"})
	}
}
