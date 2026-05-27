package main

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

func writeMetrics(w http.ResponseWriter) {
	snapshot := storeSvc.Snapshot()
	totalEmbeddings := len(snapshot.Embeddings)
	clusterMembers := 0
	for _, members := range snapshot.ClusterMembers {
		clusterMembers += len(members)
	}
	clusterCoverageRatio := 0.0
	if totalEmbeddings > 0 {
		clusterCoverageRatio = float64(clusterMembers) / float64(totalEmbeddings)
	}
	pendingSoftDelete := len(snapshot.DeletedAssets)

	out := map[string]any{
		"upsert": map[string]any{
			"total":        metrics.upsertTotal.Load(),
			"failed_total": metrics.upsertFailed.Load(),
		},
		"delete": map[string]any{
			"total":        metrics.deleteTotal.Load(),
			"failed_total": metrics.deleteFailed.Load(),
		},
		"search": map[string]any{
			"total":          metrics.searchTotal.Load(),
			"failed_total":   metrics.searchFailed.Load(),
			"recall_samples": metrics.recallSamples.Load(),
			"recall_hits":    metrics.recallHitSum.Load(),
		},
		"cluster": map[string]any{
			"total":                  metrics.clusterTotal.Load(),
			"failed_total":           metrics.clusterFailed.Load(),
			"cluster_coverage_ratio": clusterCoverageRatio,
		},
		"soft_delete": map[string]any{
			"pending_assets": pendingSoftDelete,
		},
	}
	w.Header().Set("content-type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "metrics": out})
}

func writeAudit(action string, payload map[string]any) error {
	if strings.TrimSpace(cfgGlobal.AuditLogPath) == "" {
		return nil
	}
	parent := filepath.Dir(cfgGlobal.AuditLogPath)
	if err := os.MkdirAll(parent, 0o755); err != nil {
		return err
	}
	record := map[string]any{
		"ts":      time.Now().UTC().Format(time.RFC3339),
		"action":  action,
		"payload": payload,
	}
	raw, err := json.Marshal(record)
	if err != nil {
		return err
	}
	f, err := os.OpenFile(cfgGlobal.AuditLogPath, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = f.Write(append(raw, '\n'))
	return err
}
