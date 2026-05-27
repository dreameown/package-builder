package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
)

var qdrantCollectionEnsureCache sync.Map

func ensureQdrantCollections(cfg Config) error {
	for _, collection := range []string{"face", "object", "image_global"} {
		cacheKey := qdrantCollectionName(cfg, collection)
		if _, ok := qdrantCollectionEnsureCache.Load(cacheKey); ok {
			continue
		}
		body := map[string]any{
			"vectors": map[string]any{
				"size":     cfg.EmbeddingDim,
				"distance": "Cosine",
				"on_disk":  true,
			},
			"hnsw_config": map[string]any{
				"m":            16,
				"ef_construct": 100,
				"on_disk":      true,
			},
			"optimizers_config": map[string]any{
				"default_segment_number": 2,
				"memmap_threshold":       20000,
			},
			"quantization_config": map[string]any{
				"scalar": map[string]any{
					"type":       "int8",
					"quantile":   0.99,
					"always_ram": false,
				},
			},
			"on_disk_payload": true,
		}
		raw, status, err := qdrantRequest(cfg, http.MethodPut, "/collections/"+qdrantCollectionName(cfg, collection), body)
		if err != nil {
			return err
		}
		// Qdrant returns 409 when the collection already exists (idempotent restart).
		if status >= 200 && status < 300 || status == http.StatusConflict {
			if err := ensureQdrantPayloadIndexes(cfg, collection); err != nil {
				return err
			}
			qdrantCollectionEnsureCache.Store(cacheKey, true)
			continue
		}
		return fmt.Errorf("qdrant ensure collection=%s status=%d body=%s", collection, status, truncateDiagnose(string(raw), 300))
	}
	return nil
}

func ensureQdrantPayloadIndexes(cfg Config, collection string) error {
	for _, idx := range []struct {
		field  string
		schema string
	}{
		{field: "asset_id", schema: "keyword"},
		{field: "owner_user_id", schema: "keyword"},
		{field: "is_public", schema: "bool"},
		{field: "visibility_tokens", schema: "keyword"},
		{field: "acl_epoch", schema: "integer"},
		{field: "collection", schema: "keyword"},
	} {
		body := map[string]any{
			"field_name":   idx.field,
			"field_schema": idx.schema,
		}
		raw, status, err := qdrantRequest(cfg, http.MethodPut, "/collections/"+qdrantCollectionName(cfg, collection)+"/index", body)
		if err != nil {
			return err
		}
		if status >= 200 && status < 300 || status == http.StatusConflict {
			continue
		}
		return fmt.Errorf("qdrant payload index collection=%s field=%s status=%d body=%s", collection, idx.field, status, truncateDiagnose(string(raw), 300))
	}
	return nil
}

func qdrantCollectionName(cfg Config, collection string) string {
	prefix := strings.TrimSpace(cfg.QdrantCollectionPrefix)
	if prefix == "" {
		prefix = "mmidx"
	}
	return prefix + "_" + collection
}

// qdrantPointIDFromEmbeddingID maps logical embedding_id to a Qdrant point id.
// Qdrant REST only accepts uint64 or UUID — arbitrary strings (e.g. pathsha1:...) return 400.
func qdrantPointIDFromEmbeddingID(embeddingID string) string {
	key := strings.TrimSpace(embeddingID)
	if key == "" {
		key = "_"
	}
	return uuid.NewSHA1(uuid.NameSpaceURL, []byte("nas.turn/mm-index/v1|"+key)).String()
}

func qdrantUpsertEmbedding(cfg Config, item qdrantUpsertItem) error {
	emb := item.Embedding
	payload := map[string]any{
		"embedding_id":      emb.EmbeddingID,
		"segment_id":        emb.SegmentID,
		"asset_id":          emb.AssetID,
		"collection":        emb.Collection,
		"model_version":     emb.ModelVersion,
		"score_hint":        emb.ScoreHint,
		"owner_user_id":     strings.TrimSpace(item.OwnerUserID),
		"is_public":         item.IsPublic,
		"visibility_tokens": item.VisibilityTokens,
		"acl_epoch":         item.ACLEpoch,
	}
	if item.Cover != nil {
		payload["cover"] = item.Cover
	}
	body := map[string]any{
		"points": []map[string]any{
			{
				"id":      qdrantPointIDFromEmbeddingID(emb.EmbeddingID),
				"vector":  emb.Vector,
				"payload": payload,
			},
		},
	}
	raw, status, err := qdrantRequest(cfg, http.MethodPut, "/collections/"+qdrantCollectionName(cfg, emb.Collection)+"/points?wait=true", body)
	if err != nil {
		return err
	}
	if status < 200 || status >= 300 {
		return fmt.Errorf("qdrant upsert status=%d body=%s", status, truncateDiagnose(string(raw), 400))
	}
	return nil
}

func qdrantSearch(cfg Config, collection string, vector []float64, limit int, requesterUserID string, requesterTokens []string) ([]map[string]any, error) {
	body := map[string]any{
		"vector":       vector,
		"limit":        limit,
		"with_payload": true,
	}
	requesterUserID = strings.TrimSpace(requesterUserID)
	body["filter"] = map[string]any{"should": qdrantVisibilityShould(requesterTokens, requesterUserID)}
	raw, status, err := qdrantRequest(cfg, http.MethodPost, "/collections/"+qdrantCollectionName(cfg, collection)+"/points/search", body)
	if err != nil {
		return nil, err
	}
	if status < 200 || status >= 300 {
		return nil, fmt.Errorf("qdrant search status=%d", status)
	}
	var resp map[string]any
	if err := json.Unmarshal(raw, &resp); err != nil {
		return nil, err
	}
	resultArr, _ := resp["result"].([]any)
	out := make([]map[string]any, 0, len(resultArr))
	for _, item := range resultArr {
		m, ok := item.(map[string]any)
		if !ok {
			continue
		}
		payload, _ := m["payload"].(map[string]any)
		if payload == nil {
			payload = map[string]any{}
		}
		out = append(out, map[string]any{
			"embedding_id":  asString(payload["embedding_id"]),
			"segment_id":    asString(payload["segment_id"]),
			"asset_id":      asString(payload["asset_id"]),
			"modality":      collection,
			"score":         toFloat(m["score"]),
			"model_version": asString(payload["model_version"]),
			"cover":         payload["cover"],
		})
	}
	return out, nil
}

func qdrantSetVisibilityByAsset(cfg Config, collection, assetID, ownerUserID string, isPublic bool, visibilityTokens []string, aclEpoch int64) error {
	body := map[string]any{
		"payload": map[string]any{
			"owner_user_id":     ownerUserID,
			"is_public":         isPublic,
			"visibility_tokens": visibilityTokens,
			"acl_epoch":         aclEpoch,
		},
		"filter": map[string]any{
			"must": []map[string]any{
				{"key": "asset_id", "match": map[string]any{"value": assetID}},
			},
		},
	}
	raw, status, err := qdrantRequest(cfg, http.MethodPost, "/collections/"+qdrantCollectionName(cfg, collection)+"/points/payload?wait=true", body)
	if err != nil {
		return err
	}
	if status < 200 || status >= 300 {
		return fmt.Errorf("qdrant set payload status=%d body=%s", status, truncateDiagnose(string(raw), 300))
	}
	return nil
}

func qdrantDeleteByAsset(cfg Config, collection string, assetID string) error {
	body := map[string]any{
		"filter": map[string]any{
			"must": []map[string]any{
				{"key": "asset_id", "match": map[string]any{"value": assetID}},
			},
		},
	}
	raw, status, err := qdrantRequest(cfg, http.MethodPost, "/collections/"+qdrantCollectionName(cfg, collection)+"/points/delete?wait=true", body)
	if err != nil {
		return err
	}
	if status < 200 || status >= 300 {
		return fmt.Errorf("qdrant delete status=%d body=%s", status, truncateDiagnose(string(raw), 300))
	}
	return nil
}

func isReadableBy(assetMeta map[string]any, requesterUserID string, requesterTokens []string) bool {
	if readBool(assetMeta, "is_public") {
		return true
	}
	if len(requesterTokens) > 0 {
		allowed := map[string]struct{}{}
		for _, tok := range requesterTokens {
			if tok = strings.TrimSpace(tok); tok != "" {
				allowed[tok] = struct{}{}
			}
		}
		for _, tok := range readStringList(assetMeta, "visibility_tokens") {
			if _, ok := allowed[tok]; ok {
				return true
			}
		}
	}
	if requesterUserID == "" {
		return false
	}
	return strings.TrimSpace(readString(assetMeta, "owner_user_id")) == requesterUserID
}

func mmDiagnostics(cfg Config) map[string]any {
	out := map[string]any{
		"service":                   "mm-index-module",
		"db_path":                   cfg.DBPath,
		"gateway_config_url":        cfg.GatewayConfigURL,
		"qdrant_url":                cfg.QdrantURL,
		"embedding_dim_config":      cfg.EmbeddingDim,
		"storage_backend":           cfg.StorageBackend,
		"embeddings_base_url_set":   strings.TrimSpace(cfg.EmbeddingsBaseURL) != "",
		"embeddings_model_nonempty": strings.TrimSpace(cfg.EmbeddingsModel) != "",
	}
	if storeSvc != nil {
		snapshot := storeSvc.Snapshot()
		assetsWithTokens := 0
		tokenRows := 0
		for _, meta := range snapshot.Assets {
			tokens := readStringList(meta, "visibility_tokens")
			if len(tokens) > 0 {
				assetsWithTokens++
				tokenRows += len(tokens)
			}
		}
		out["sqlite_assets_count"] = len(snapshot.Assets)
		out["visibility_assets_with_tokens"] = assetsWithTokens
		out["visibility_token_values"] = tokenRows
	}
	colOut := map[string]any{}
	blockers := make([]string, 0, 8)
	if strings.TrimSpace(cfg.QdrantURL) == "" {
		blockers = append(blockers, "NO_QDRANT_URL")
		out["qdrant_collections"] = colOut
		out["blocking_issues"] = blockers
		out["evidence"] = map[string]any{"multimodal_mm_vector_recall_possible": false}
		return out
	}
	if cfg.EmbeddingDim <= 0 {
		blockers = append(blockers, "EMBEDDING_DIM_INVALID")
	}

	hasPoints := false
	qdrantOK := true
	for _, logical := range []string{"face", "object", "image_global"} {
		qName := qdrantCollectionName(cfg, logical)
		raw, status, err := qdrantRequest(cfg, http.MethodGet, "/collections/"+url.PathEscape(qName), nil)
		row := map[string]any{"qdrant_collection_name": qName}
		if err != nil {
			row["error"] = err.Error()
			qdrantOK = false
			blockers = append(blockers, "QDRANT_HTTP_ERROR_"+logical)
		} else if status < 200 || status >= 300 {
			row["error"] = fmt.Sprintf("http_status_%d", status)
			row["body_trunc"] = truncateDiagnose(string(raw), 200)
			qdrantOK = false
			blockers = append(blockers, "QDRANT_COLLECTION_"+logical+"_BAD_STATUS")
		} else {
			var parsed map[string]any
			points := 0
			_ = json.Unmarshal(raw, &parsed)
			if res, ok := parsed["result"].(map[string]any); ok {
				points = int(toFloat(res["points_count"]))
			}
			row["points_count"] = points
			if points > 0 {
				hasPoints = true
			}
		}
		colOut[logical] = row
	}
	out["qdrant_collections"] = colOut
	if qdrantOK && !hasPoints {
		blockers = append(blockers, "ALL_MM_QDRANT_COLLECTIONS_ZERO_POINTS")
	}
	out["blocking_issues"] = blockers
	out["evidence"] = map[string]any{
		"multimodal_mm_vector_recall_possible": qdrantOK && hasPoints && cfg.EmbeddingDim > 0,
		"image_global_auto_ingest_configured":  strings.TrimSpace(cfg.EmbeddingsBaseURL) != "",
	}
	return out
}

func truncateDiagnose(s string, n int) string {
	if n <= 0 || len(s) <= n {
		return s
	}
	return s[:n]
}

func qdrantRequest(cfg Config, method string, path string, body map[string]any) ([]byte, int, error) {
	base := strings.TrimRight(strings.TrimSpace(cfg.QdrantURL), "/")
	if base == "" {
		return nil, 0, fmt.Errorf("qdrant_url is empty")
	}
	var r io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		r = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, base+path, r)
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	if strings.TrimSpace(cfg.QdrantAPIKey) != "" {
		req.Header.Set("api-key", strings.TrimSpace(cfg.QdrantAPIKey))
	}
	timeoutMS := cfg.RequestTimeoutMS
	if timeoutMS <= 0 {
		timeoutMS = 30000
	}
	client := &http.Client{Timeout: time.Duration(timeoutMS) * time.Millisecond}
	resp, err := client.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	return raw, resp.StatusCode, nil
}
