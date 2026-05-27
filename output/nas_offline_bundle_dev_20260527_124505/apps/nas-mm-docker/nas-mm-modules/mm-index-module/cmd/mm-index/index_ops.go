package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"sort"
	"strings"
	"time"
)

func deleteIndex(input map[string]any) (map[string]any, error) {
	assetID := strings.TrimSpace(readString(input, "asset_id"))
	if assetID == "" {
		assetID = strings.TrimSpace(readString(input, "file_id"))
	}
	if assetID == "" {
		return nil, fmt.Errorf("asset_id (or file_id) required")
	}
	collections := readCollections(input)
	if len(collections) == 0 {
		collections = []string{"face", "object", "image_global"}
	}

	deletedEmbeddings := 0
	deletedSegments := 0
	deletedAsset := false
	nowUnix := time.Now().Unix()
	_, err := storeSvc.DoWrite(func(st *Store) (any, error) {
		st.DeletedAssets[assetID] = nowUnix
		deletedEmbeddings, deletedSegments, deletedAsset = hardDeleteAssetLocked(st, assetID, collections)
		if err := saveStore(storePath, *st); err != nil {
			return nil, err
		}
		return nil, nil
	})
	if err != nil {
		return nil, err
	}

	qdrantDeleted := false
	if strings.EqualFold(cfgGlobal.StorageBackend, "qdrant") {
		for _, c := range collections {
			if err := qdrantDeleteByAsset(cfgGlobal, c, assetID); err != nil {
				log.Printf("[warn] qdrant delete failed asset_id=%s collection=%s: %v", assetID, c, err)
			} else {
				qdrantDeleted = true
			}
		}
	}
	_ = writeAudit("soft_delete", map[string]any{
		"asset_id":             assetID,
		"deleted_asset":        deletedAsset,
		"deleted_segments":     deletedSegments,
		"deleted_embeddings":   deletedEmbeddings,
		"qdrant_delete_sent":   qdrantDeleted,
		"collections":          collections,
		"soft_deleted_at_unix": nowUnix,
		"actor_id":             readString(input, "actor_id"),
		"actor_source":         readString(input, "actor_source"),
	})

	return map[string]any{
		"asset_id":             assetID,
		"deleted_asset":        deletedAsset,
		"deleted_segments":     deletedSegments,
		"deleted_embeddings":   deletedEmbeddings,
		"qdrant_delete_sent":   qdrantDeleted,
		"collections":          collections,
		"soft_deleted_at_unix": nowUnix,
	}, nil
}

// augmentSegmentsImageGlobalFromText builds one image_global segment via text embedding when the pipeline sets image_global_auto_embed.
func augmentSegmentsImageGlobalFromText(input map[string]any) error {
	if !readBool(input, "image_global_auto_embed") {
		return nil
	}
	segs, _ := input["segments"].([]any)
	if len(segs) > 0 {
		return nil
	}
	embedText := strings.TrimSpace(readString(input, "image_global_embed_text"))
	sources := readStringList(input, "image_global_embed_sources")
	if !hasSemanticImageGlobalSource(sources) || embedText == "" {
		input["image_global_auto_embed_skipped"] = true
		input["image_global_auto_embed_skip_reason"] = "missing_content_semantic_source"
		return nil
	}
	if strings.TrimSpace(cfgGlobal.EmbeddingsBaseURL) == "" {
		return fmt.Errorf("image_global_auto_embed: embeddings_base_url is empty")
	}
	timeoutMS := cfgGlobal.RequestTimeoutMS
	if timeoutMS < 3000 {
		timeoutMS = 3000
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(timeoutMS)*time.Millisecond)
	defer cancel()
	vec, err := embedOpenAICompatible(ctx, cfgGlobal, embedText)
	if err != nil {
		return fmt.Errorf("image_global_auto_embed: %w", err)
	}
	if cfgGlobal.EmbeddingDim > 0 && len(vec) != cfgGlobal.EmbeddingDim {
		return fmt.Errorf("image_global_auto_embed: embedding dim=%d expected=%d", len(vec), cfgGlobal.EmbeddingDim)
	}
	assetID := strings.TrimSpace(readString(input, "asset_id"))
	if assetID == "" {
		assetID = strings.TrimSpace(readString(input, "file_id"))
	}
	segID := assetID + ":image_global"
	input["segments"] = []any{
		map[string]any{
			"segment_id": segID,
			"modality":   "image",
			"embeddings": []any{
				map[string]any{
					"collection":    "image_global",
					"vector":        vec,
					"model_version": strings.TrimSpace(cfgGlobal.EmbeddingsModel),
				},
			},
		},
	}
	return nil
}

func readStringList(m map[string]any, k string) []string {
	if m == nil {
		return nil
	}
	switch arr := m[k].(type) {
	case []string:
		out := make([]string, 0, len(arr))
		for _, it := range arr {
			if s := strings.TrimSpace(it); s != "" {
				out = append(out, s)
			}
		}
		return out
	case []any:
		out := make([]string, 0, len(arr))
		for _, it := range arr {
			if s := strings.TrimSpace(asString(it)); s != "" {
				out = append(out, s)
			}
		}
		return out
	case string:
		if s := strings.TrimSpace(arr); s != "" {
			return []string{s}
		}
	}
	return nil
}

func hasSemanticImageGlobalSource(sources []string) bool {
	for _, source := range sources {
		source = strings.ToLower(strings.TrimSpace(source))
		switch {
		case source == "tags",
			source == "animal_species",
			source == "search_text_zh",
			source == "search_text_en",
			source == "animal_breed_candidates",
			source == "multilingual_terms",
			strings.HasPrefix(source, "main_info."):
			return true
		}
	}
	return false
}

func upsertIndex(input map[string]any) (map[string]any, error) {
	assetID := strings.TrimSpace(readString(input, "asset_id"))
	if assetID == "" {
		assetID = strings.TrimSpace(readString(input, "file_id"))
	}
	if assetID == "" {
		return nil, fmt.Errorf("asset_id (or file_id) required")
	}
	if err := augmentSegmentsImageGlobalFromText(input); err != nil {
		return nil, err
	}
	if readBool(input, "image_global_auto_embed_skipped") {
		return map[string]any{
			"asset_id":             assetID,
			"segments_processed":   0,
			"embeddings_upserted":  0,
			"skipped":              true,
			"skip_reason":          readString(input, "image_global_auto_embed_skip_reason"),
			"image_global_sources": readStringList(input, "image_global_embed_sources"),
		}, nil
	}
	segments, errs := validateUpsertSchema(input, cfgGlobal.EmbeddingDim)
	if len(errs) > 0 {
		return nil, fmt.Errorf("schema validation failed: %s", strings.Join(errs, "; "))
	}
	now := time.Now().UTC().Format(time.RFC3339)
	filePath := strings.TrimSpace(readString(input, "path"))
	ownerUserID := strings.TrimSpace(readString(input, "owner_user_id"))
	isPublic := readBool(input, "is_public")
	aclEpoch := readInt64(input, "acl_epoch")
	visibilityTokens := normalizeVisibilityTokens(ownerUserID, filePath, isPublic, readStringList(input, "visibility_tokens"))
	cover := normalizeCover(input)
	inserted := 0
	qdrantUpserts := make([]qdrantUpsertItem, 0, 16)
	_, err := storeSvc.DoWrite(func(st *Store) (any, error) {
		delete(st.DeletedAssets, assetID)
		st.Assets[assetID] = map[string]any{
			"asset_id":          assetID,
			"file_path":         filePath,
			"tenant_id":         readString(input, "tenant_id"),
			"user_id":           readString(input, "user_id"),
			"owner_user_id":     ownerUserID,
			"is_public":         isPublic,
			"visibility_tokens": visibilityTokens,
			"acl_epoch":         aclEpoch,
			"cover":             cover,
			"created_at":        now,
			"updated_at":        now,
		}
		for _, segAny := range segments {
			seg, ok := segAny.(map[string]any)
			if !ok {
				continue
			}
			segmentID := strings.TrimSpace(readString(seg, "segment_id"))
			if segmentID == "" {
				continue
			}
			modality := strings.TrimSpace(readString(seg, "modality"))
			if modality == "" {
				modality = "unknown"
			}
			st.Segments[segmentID] = map[string]any{
				"segment_id":  segmentID,
				"asset_id":    assetID,
				"modality":    modality,
				"frame_index": readInt(seg, "frame_index"),
				"bbox":        seg["bbox"],
				"created_at":  now,
			}
			embs, _ := seg["embeddings"].([]any)
			for _, embAny := range embs {
				emb, ok := embAny.(map[string]any)
				if !ok {
					continue
				}
				collection := strings.TrimSpace(readString(emb, "collection"))
				if collection == "" {
					continue
				}
				vec := toFloatSlice(emb["vector"])
				if len(vec) == 0 {
					continue
				}
				embeddingID := strings.TrimSpace(readString(emb, "embedding_id"))
				if embeddingID == "" {
					embeddingID = fmt.Sprintf("%s:%s:%d", segmentID, collection, inserted+1)
				}
				embRecord := Embedding{
					EmbeddingID:  embeddingID,
					SegmentID:    segmentID,
					AssetID:      assetID,
					Collection:   collection,
					ModelVersion: readString(emb, "model_version"),
					Vector:       vec,
					ScoreHint:    readFloat(emb, "score_hint"),
				}
				st.Embeddings[embeddingID] = embRecord
				if strings.EqualFold(cfgGlobal.StorageBackend, "qdrant") {
					qdrantUpserts = append(qdrantUpserts, qdrantUpsertItem{
						Embedding:        embRecord,
						OwnerUserID:      ownerUserID,
						IsPublic:         isPublic,
						VisibilityTokens: visibilityTokens,
						ACLEpoch:         aclEpoch,
						Cover:            cover,
					})
					// Qdrant is the source of truth for vector search. Keep only
					// embedding metadata in SQLite so the local DB cannot grow with
					// full JSON-encoded vectors.
					embRecord.Vector = nil
					st.Embeddings[embeddingID] = embRecord
				}
				inserted++
			}
		}
		if err := saveStore(storePath, *st); err != nil {
			return nil, err
		}
		return nil, nil
	})
	if err != nil {
		return nil, err
	}
	if strings.EqualFold(cfgGlobal.StorageBackend, "qdrant") {
		qdrantFailCount := 0
		var firstErr error
		for _, item := range qdrantUpserts {
			if err := qdrantUpsertEmbedding(cfgGlobal, item); err != nil {
				qdrantFailCount++
				if firstErr == nil {
					firstErr = fmt.Errorf("embedding_id=%s: %w", item.Embedding.EmbeddingID, err)
				}
				log.Printf("[error] qdrant upsert failed embedding_id=%s: %v", item.Embedding.EmbeddingID, err)
			}
		}
		if qdrantFailCount > 0 {
			return nil, fmt.Errorf("qdrant upsert failed for %d/%d embeddings, first_error=%v", qdrantFailCount, len(qdrantUpserts), firstErr)
		}
	}
	_ = writeAudit("upsert", map[string]any{
		"asset_id":            assetID,
		"segments_processed":  len(segments),
		"embeddings_upserted": inserted,
		"tenant_id":           readString(input, "tenant_id"),
		"user_id":             readString(input, "user_id"),
		"actor_id":            readString(input, "actor_id"),
		"actor_source":        readString(input, "actor_source"),
	})
	return map[string]any{
		"asset_id":            assetID,
		"segments_processed":  len(segments),
		"embeddings_upserted": inserted,
	}, nil
}

func normalizeCover(input map[string]any) any {
	if input == nil {
		return nil
	}
	if raw, ok := input["cover"]; ok && raw != nil {
		if s, ok := raw.(string); ok {
			return parseCoverString(s)
		}
		return raw
	}
	if raw, ok := input["cover_json"]; ok && raw != nil {
		if s, ok := raw.(string); ok {
			return parseCoverString(s)
		}
		return raw
	}
	return nil
}

func parseCoverString(s string) any {
	s = strings.TrimSpace(s)
	if s == "" {
		return nil
	}
	var out any
	if err := json.Unmarshal([]byte(s), &out); err == nil {
		return out
	}
	return s
}

func gcDeleted(input map[string]any) (map[string]any, error) {
	graceSeconds := readInt(input, "grace_seconds")
	if graceSeconds <= 0 {
		graceSeconds = cfgGlobal.SoftDeleteGraceSeconds
	}
	now := time.Now().Unix()
	purgedAssets := 0
	_, err := storeSvc.DoWrite(func(st *Store) (any, error) {
		for assetID, deletedAt := range st.DeletedAssets {
			if now-deletedAt < int64(graceSeconds) {
				continue
			}
			hardDeleteAssetLocked(st, assetID, []string{"face", "object", "image_global"})
			delete(st.DeletedAssets, assetID)
			purgedAssets++
		}
		if err := saveStore(storePath, *st); err != nil {
			return nil, err
		}
		return nil, nil
	})
	if err != nil {
		return nil, err
	}
	_ = writeAudit("gc_delete", map[string]any{
		"grace_seconds": graceSeconds,
		"purged_assets": purgedAssets,
	})
	return map[string]any{
		"ok":            true,
		"grace_seconds": graceSeconds,
		"purged_assets": purgedAssets,
	}, nil
}

func searchIndex(input map[string]any) (map[string]any, error) {
	limit := readInt(input, "limit")
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	queryVectors, _ := input["query_vectors"].(map[string]any)
	requesterUserID := strings.TrimSpace(readString(input, "requester_user_id"))
	requesterTokens := requesterVisibilityTokens(requesterUserID, readStringList(input, "requester_visibility_tokens"))
	if len(queryVectors) == 0 {
		return map[string]any{"hits": []any{}}, nil
	}
	allHits := make([]map[string]any, 0, limit*3)
	snapshot := storeSvc.Snapshot()
	for _, collection := range []string{"face", "object", "image_global"} {
		qv := toFloatSlice(queryVectors[collection])
		if len(qv) == 0 {
			continue
		}
		if strings.EqualFold(cfgGlobal.StorageBackend, "qdrant") {
			qHits, err := qdrantSearch(cfgGlobal, collection, qv, limit, requesterUserID, requesterTokens)
			if err != nil {
				return nil, fmt.Errorf("qdrant search failed collection=%s: %w", collection, err)
			}
			allHits = append(allHits, qHits...)
			continue
		}
		candidates := make([]map[string]any, 0, 256)
		for _, emb := range snapshot.Embeddings {
			if emb.Collection != collection {
				continue
			}
			vec := emb.Vector
			if len(vec) == 0 {
				continue
			}
			assetMeta := snapshot.Assets[emb.AssetID]
			if !isReadableBy(assetMeta, requesterUserID, requesterTokens) {
				continue
			}
			score := cosine(qv, vec)
			candidates = append(candidates, map[string]any{
				"embedding_id":  emb.EmbeddingID,
				"segment_id":    emb.SegmentID,
				"asset_id":      emb.AssetID,
				"modality":      collection,
				"score":         score,
				"model_version": emb.ModelVersion,
				"cover":         assetMeta["cover"],
			})
		}
		sort.Slice(candidates, func(i, j int) bool {
			return readFloat(candidates[i], "score") > readFloat(candidates[j], "score")
		})
		if len(candidates) > limit {
			candidates = candidates[:limit]
		}
		allHits = append(allHits, candidates...)
	}

	sort.Slice(allHits, func(i, j int) bool {
		return readFloat(allHits[i], "score") > readFloat(allHits[j], "score")
	})
	if len(allHits) > limit*3 {
		allHits = allHits[:limit*3]
	}
	outHits := make([]any, 0, len(allHits))
	for _, h := range allHits {
		outHits = append(outHits, h)
	}
	return map[string]any{
		"hits":   outHits,
		"recall": calcRecallMetrics(input, outHits),
	}, nil
}

func calcRecallMetrics(input map[string]any, hits []any) map[string]any {
	rawGT, ok := input["ground_truth_asset_ids"].([]any)
	if !ok || len(rawGT) == 0 {
		return map[string]any{}
	}
	gt := make(map[string]struct{}, len(rawGT))
	for _, it := range rawGT {
		s, _ := it.(string)
		s = strings.TrimSpace(s)
		if s != "" {
			gt[s] = struct{}{}
		}
	}
	if len(gt) == 0 {
		return map[string]any{}
	}
	hit := false
	for _, h := range hits {
		m, ok := h.(map[string]any)
		if !ok {
			continue
		}
		asset := strings.TrimSpace(asString(m["asset_id"]))
		if _, exists := gt[asset]; exists {
			hit = true
			break
		}
	}
	metrics.recallSamples.Add(1)
	if hit {
		metrics.recallHitSum.Add(1)
	}
	recallAtK := 0.0
	s := metrics.recallSamples.Load()
	if s > 0 {
		recallAtK = float64(metrics.recallHitSum.Load()) / float64(s)
	}
	return map[string]any{
		"sampled":              true,
		"hit":                  hit,
		"running_recall_at_k":  recallAtK,
		"running_sample_count": s,
	}
}

func rebuildClusters(input map[string]any) (map[string]any, error) {
	collection := strings.TrimSpace(readString(input, "collection"))
	if collection == "" {
		collection = "face"
	}
	count := 0
	_, err := storeSvc.DoWrite(func(st *Store) (any, error) {
		for embeddingID, emb := range st.Embeddings {
			if emb.Collection != collection {
				continue
			}
			clusterID := fmt.Sprintf("%s:%s", collection, emb.AssetID)
			st.ClusterMembers[clusterID] = appendUnique(st.ClusterMembers[clusterID], embeddingID)
			count++
		}
		if err := saveStore(storePath, *st); err != nil {
			return nil, err
		}
		return nil, nil
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"collection":         collection,
		"cluster_membership": count,
		"mode":               "offline",
	}, nil
}

func updateVisibility(input map[string]any) (map[string]any, error) {
	assetID := strings.TrimSpace(readString(input, "asset_id"))
	if assetID == "" {
		assetID = strings.TrimSpace(readString(input, "file_id"))
	}
	if assetID == "" {
		return nil, fmt.Errorf("asset_id (or file_id) required")
	}
	ownerUserID := strings.TrimSpace(readString(input, "owner_user_id"))
	isPublic := readBool(input, "is_public")
	aclEpoch := readInt64(input, "acl_epoch")
	var existingPath string
	if meta := storeSvc.Snapshot().Assets[assetID]; meta != nil {
		existingPath = strings.TrimSpace(readString(meta, "file_path"))
	}
	visibilityTokens := normalizeVisibilityTokens(ownerUserID, existingPath, isPublic, readStringList(input, "visibility_tokens"))
	collections := []string{"face", "object", "image_global"}
	_, err := storeSvc.DoWrite(func(st *Store) (any, error) {
		meta := st.Assets[assetID]
		if meta == nil {
			meta = map[string]any{"asset_id": assetID}
		}
		meta["owner_user_id"] = ownerUserID
		meta["is_public"] = isPublic
		meta["visibility_tokens"] = visibilityTokens
		meta["acl_epoch"] = aclEpoch
		meta["updated_at"] = time.Now().UTC().Format(time.RFC3339)
		st.Assets[assetID] = meta
		if err := saveStore(storePath, *st); err != nil {
			return nil, err
		}
		return nil, nil
	})
	if err != nil {
		return nil, err
	}
	for _, c := range collections {
		_ = qdrantSetVisibilityByAsset(cfgGlobal, c, assetID, ownerUserID, isPublic, visibilityTokens, aclEpoch)
	}
	return map[string]any{
		"asset_id":          assetID,
		"owner_user_id":     ownerUserID,
		"is_public":         isPublic,
		"visibility_tokens": visibilityTokens,
		"acl_epoch":         aclEpoch,
		"updated":           true,
	}, nil
}

func backfillQdrantVisibilityPayloads(cfg Config) int {
	snapshot := storeSvc.Snapshot()
	updated := 0
	for assetID, meta := range snapshot.Assets {
		ownerUserID := strings.TrimSpace(readString(meta, "owner_user_id"))
		isPublic := readBool(meta, "is_public")
		filePath := strings.TrimSpace(readString(meta, "file_path"))
		aclEpoch := readInt64(meta, "acl_epoch")
		tokens := normalizeVisibilityTokens(ownerUserID, filePath, isPublic, readStringList(meta, "visibility_tokens"))
		for _, c := range []string{"face", "object", "image_global"} {
			_ = qdrantSetVisibilityByAsset(cfg, c, assetID, ownerUserID, isPublic, tokens, aclEpoch)
		}
		if len(tokens) > 0 {
			updated++
		}
	}
	if updated > 0 {
		log.Printf("[visibility] backfilled mm-index qdrant visibility payloads assets=%d", updated)
	}
	return updated
}
