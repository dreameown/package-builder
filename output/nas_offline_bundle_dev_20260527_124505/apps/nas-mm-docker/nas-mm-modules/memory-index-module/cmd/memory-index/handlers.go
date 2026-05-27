package main

import (
	"context"
	"crypto/sha1"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

func (s *server) handleInvoke(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req InvokeRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeInvoke(w, InvokeResponse{OK: false, Error: "invalid json"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), time.Duration(s.cfg.RequestTimeoutMS)*time.Millisecond)
	defer cancel()
	in := moduleInput(req.Input)
	switch strings.TrimSpace(req.Action) {
	case "memory.index.upsert":
		out, err := s.upsert(ctx, in, inferSourceType(in))
		writeResult(w, out, err)
	case "memory.chat.upsert":
		out, err := s.upsert(ctx, in, "chat")
		writeResult(w, out, err)
	case "memory.chat.summarize":
		out, err := s.summarizeChat(ctx, in)
		writeResult(w, out, err)
	case "memory.index.attach_index":
		out, err := s.attachIndex(ctx, in)
		writeResult(w, out, err)
	case "memory.search":
		out, err := s.search(ctx, in)
		writeResult(w, out, err)
	case "memory.index.delete":
		out, err := s.delete(ctx, in)
		writeResult(w, out, err)
	case "memory.index.gc":
		out, err := s.gc(ctx, in)
		writeResult(w, out, err)
	case "memory.overview":
		out, err := s.overview(ctx, in)
		writeResult(w, out, err)
	case "memory.diagnostics":
		writeInvoke(w, InvokeResponse{OK: true, Output: s.diagnostics(ctx)})
	default:
		writeInvoke(w, InvokeResponse{OK: false, Error: "unsupported action"})
	}
}

func writeResult(w http.ResponseWriter, out map[string]any, err error) {
	if err != nil {
		writeInvoke(w, InvokeResponse{OK: false, Error: err.Error()})
		return
	}
	writeInvoke(w, InvokeResponse{OK: true, Output: out})
}

func (s *server) upsert(ctx context.Context, input map[string]any, sourceType string) (map[string]any, error) {
	artifactID := readString(input, "artifact_id")
	if artifactID == "" {
		artifactID = readString(input, "file_id")
	}
	if artifactID == "" {
		artifactID = readString(input, "asset_id")
	}
	path := readString(input, "path")
	if path == "" {
		path = readString(input, "abs_path")
	}
	if artifactID == "" {
		artifactID = stableID(sourceType + ":" + path + ":" + readString(input, "conversation_id"))
	}
	if artifactID == "" || (path == "" && sourceType != "chat") {
		return nil, fmt.Errorf("artifact_id/file_id and path are required")
	}
	ownerUserID := readString(input, "owner_user_id")
	visibility := normalizeVisibility(input)
	if ownerUserID == "" {
		return nil, fmt.Errorf("owner_user_id is required")
	}
	decision := s.decide(input, sourceType)
	now := time.Now().Unix()
	if err := s.recordDecision(ctx, artifactID, path, ownerUserID, visibility, "upsert", decision); err != nil {
		return nil, err
	}
	if !decision.Process {
		return map[string]any{"processed": false, "decision": decision}, nil
	}
	text := candidateText(input)
	text, textTruncated := truncateBytesUTF8(text, s.cfg.MaxEpisodeTextBytes)
	summary := readString(input, "summary")
	if summary == "" {
		summary = summarizeFallback(text, path)
	}
	summary, summaryTruncated := truncateBytesUTF8(summary, s.cfg.MaxSummaryBytes)
	topics := topicsFromInput(input, text, path)
	meta := map[string]any{
		"input":                    compactMetadata(input),
		"text_truncated":           textTruncated,
		"summary_truncated":        summaryTruncated,
		"decision_reason":          decision.Reason,
		"processing_tier":          decision.Tier,
		"graph_backend":            s.cfg.Backend,
		"graphiti_forward_pending": s.cfg.Backend == "graphiti",
	}
	title := readString(input, "title")
	if title == "" {
		title = readString(input, "name")
	}
	if title == "" && path != "" {
		title = filepath.Base(path)
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	_, err = tx.ExecContext(ctx, `
INSERT INTO artifacts(artifact_id,path,owner_user_id,source_type,kind,ext,mime,size_bytes,title,summary,topics_json,metadata_json,visibility,status,updated_at)
	VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
ON CONFLICT(artifact_id) DO UPDATE SET
  path=excluded.path, owner_user_id=excluded.owner_user_id, source_type=excluded.source_type,
  kind=excluded.kind, ext=excluded.ext, mime=excluded.mime, size_bytes=excluded.size_bytes,
  title=excluded.title, summary=excluded.summary, topics_json=excluded.topics_json,
	  metadata_json=excluded.metadata_json, visibility=excluded.visibility, status=excluded.status, updated_at=excluded.updated_at
	`, artifactID, path, ownerUserID, sourceType, decision.Kind, extOf(path, readString(input, "ext")),
			readString(input, "mime"), readInt64(input, "size_bytes"), title, summary, normalizeJSON(topics), normalizeJSON(meta), visibilityCode(visibility), artifactStatusCode("active"), now)
	if err != nil {
		return nil, err
	}
	episodeID := stableID(fmt.Sprintf("%s:%s:%d:%s", artifactID, sourceType, now, text))
	_, err = tx.ExecContext(ctx, `
INSERT OR REPLACE INTO episodes(episode_id,artifact_id,owner_user_id,visibility,source_type,episode_kind,text,summary,metadata_json,token_budget_hint,created_at)
VALUES(?,?,?,?,?,?,?,?,?,?,?)
	`, episodeID, artifactID, ownerUserID, visibilityCode(visibility), sourceType, decision.Tier, text, summary, normalizeJSON(meta), len(text)/4, now)
	if err != nil {
		return nil, err
	}
	for _, fact := range factsFromInput(input, artifactID, text) {
		_, err = tx.ExecContext(ctx, `
INSERT OR REPLACE INTO facts(fact_id,artifact_id,owner_user_id,visibility,subject,predicate,object,fact_text,confidence,metadata_json,created_at)
VALUES(?,?,?,?,?,?,?,?,?,?,?)
	`, fact["fact_id"], artifactID, ownerUserID, visibilityCode(visibility), fact["subject"], fact["predicate"], fact["object"], fact["fact_text"], fact["confidence"], fact["metadata_json"], now)
		if err != nil {
			return nil, err
		}
	}
	for _, topic := range topics {
		if strings.TrimSpace(topic) == "" {
			continue
		}
		_, _ = tx.ExecContext(ctx, `
INSERT INTO topics(topic,owner_user_id,visibility,artifact_count,updated_at) VALUES(?,?,?,1,?)
ON CONFLICT(topic,owner_user_id,visibility) DO UPDATE SET artifact_count=artifact_count+1, updated_at=excluded.updated_at
	`, topic, ownerUserID, visibilityCode(visibility), now)
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM tombstones WHERE artifact_id=?`, artifactID); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return map[string]any{
		"processed":    true,
		"artifact_id":  artifactID,
		"episode_id":   episodeID,
		"topics":       topics,
		"summary":      summary,
		"decision":     decision,
		"backend":      s.cfg.Backend,
		"source_type":  sourceType,
		"text_bytes":   len(text),
		"summary_only": decision.Tier == "summary_only",
	}, nil
}

func (s *server) attachIndex(ctx context.Context, input map[string]any) (map[string]any, error) {
	artifactID := readString(input, "artifact_id")
	if artifactID == "" {
		artifactID = readString(input, "file_id")
	}
	if artifactID == "" {
		artifactID = readString(input, "asset_id")
	}
	path := readString(input, "path")
	if artifactID == "" && path == "" {
		return nil, fmt.Errorf("artifact_id/file_id or path is required")
	}
	if artifactID == "" {
		artifactID = stableID("document:" + path)
	}
	moduleID := readString(input, "module_id")
	indexKind := readString(input, "index_kind")
	if moduleID == "" || indexKind == "" {
		return nil, fmt.Errorf("module_id and index_kind are required")
	}
	status := readString(input, "status")
	if status == "" {
		status = "indexed"
	}
	collections := parseCSVish(input["collections"])
	ownerUserID := readString(input, "owner_user_id")
	visibility := normalizeVisibility(input)
	if ownerUserID == "" {
		ownerUserID, visibility = s.artifactOwnerVisibility(ctx, artifactID, path, visibility)
	}
	if ownerUserID == "" {
		return nil, fmt.Errorf("owner_user_id is required")
	}
	payload := map[string]any{}
	for _, key := range []string{
		"output", "text_index_output", "mm_index_output", "semantic_upsert_kinds",
		"semantic_mode", "index_tier", "deep_index", "segments_processed",
		"embeddings_upserted", "image_refs_count", "text_segment_sources",
	} {
		if v, ok := input[key]; ok {
			payload[key] = v
		}
	}
	now := time.Now().Unix()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	_, err = tx.ExecContext(ctx, `
INSERT INTO artifacts(artifact_id,path,owner_user_id,source_type,kind,title,summary,topics_json,metadata_json,visibility,status,updated_at)
	VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
ON CONFLICT(artifact_id) DO UPDATE SET
  path=CASE WHEN excluded.path<>'' THEN excluded.path ELSE artifacts.path END,
  owner_user_id=CASE WHEN excluded.owner_user_id<>'' THEN excluded.owner_user_id ELSE artifacts.owner_user_id END,
  visibility=excluded.visibility,
  updated_at=excluded.updated_at,
	  status=excluded.status
	`, artifactID, path, ownerUserID, "index", indexKind, filepath.Base(path), "", "[]", "{}", visibilityCode(visibility), artifactStatusCode("active"), now)
	if err != nil {
		return nil, err
	}
	_, err = tx.ExecContext(ctx, `
INSERT INTO index_links(artifact_id,module_id,index_kind,owner_user_id,visibility,status,collections_json,payload_json,updated_at)
VALUES(?,?,?,?,?,?,?,?,?)
ON CONFLICT(artifact_id,module_id,index_kind) DO UPDATE SET
  owner_user_id=excluded.owner_user_id,
  visibility=excluded.visibility,
  status=excluded.status,
  collections_json=excluded.collections_json,
  payload_json=excluded.payload_json,
  updated_at=excluded.updated_at
	`, artifactID, moduleID, indexKind, ownerUserID, visibilityCode(visibility), indexLinkStatusCode(status), normalizeJSON(collections), normalizeJSON(payload), now)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return map[string]any{
		"attached":    true,
		"artifact_id": artifactID,
		"module_id":   moduleID,
		"index_kind":  indexKind,
		"status":      status,
		"collections": collections,
	}, nil
}

func (s *server) delete(ctx context.Context, input map[string]any) (map[string]any, error) {
	artifactID := readString(input, "artifact_id")
	if artifactID == "" {
		artifactID = readString(input, "file_id")
	}
	if artifactID == "" {
		artifactID = readString(input, "asset_id")
	}
	path := readString(input, "path")
	now := time.Now().Unix()
	if artifactID == "" && path == "" {
		return nil, fmt.Errorf("artifact_id/file_id or path is required")
	}
	if artifactID == "" {
		artifactID = stableID("document:" + path)
	}
	reason := readString(input, "reason")
	if reason == "" {
		reason = readString(input, "actor_source")
	}
	if reason == "" {
		reason = "delete_event"
	}
	ownerUserID := readString(input, "owner_user_id")
	visibility := normalizeVisibility(input)
	if ownerUserID == "" {
		ownerUserID, visibility = s.artifactOwnerVisibility(ctx, artifactID, path, visibility)
	}
	if ownerUserID == "" {
		return nil, fmt.Errorf("owner_user_id is required")
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	_, err = tx.ExecContext(ctx, `UPDATE artifacts SET status=?, updated_at=? WHERE artifact_id=? OR path=?`, artifactStatusCode("deleted"), now, artifactID, path)
	if err != nil {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE index_links SET status=?, updated_at=? WHERE artifact_id=?`, indexLinkStatusCode("deleted"), now, artifactID); err != nil {
		return nil, err
	}
	_, err = tx.ExecContext(ctx, `
INSERT INTO tombstones(artifact_id,path,owner_user_id,visibility,reason,deleted_at,hard_deleted_at)
VALUES(?,?,?,?,?,?,0)
ON CONFLICT(artifact_id) DO UPDATE SET path=excluded.path, owner_user_id=excluded.owner_user_id, visibility=excluded.visibility, reason=excluded.reason, deleted_at=excluded.deleted_at, hard_deleted_at=0
	`, artifactID, path, ownerUserID, visibilityCode(visibility), reason, now)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return map[string]any{"deleted": true, "artifact_id": artifactID, "grace_seconds": s.cfg.SoftDeleteGraceSeconds}, nil
}

func (s *server) gc(ctx context.Context, input map[string]any) (map[string]any, error) {
	batch := int(readInt64(input, "batch_size"))
	if batch <= 0 {
		batch = s.cfg.HardDeleteBatchSize
	}
	cutoff := time.Now().Unix() - int64(s.cfg.SoftDeleteGraceSeconds)
	rows, err := s.db.QueryContext(ctx, `SELECT artifact_id FROM tombstones WHERE hard_deleted_at=0 AND deleted_at<=? LIMIT ?`, cutoff, batch)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ids := []string{}
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil {
			ids = append(ids, id)
		}
	}
	now := time.Now().Unix()
	for _, id := range ids {
		_, _ = s.db.ExecContext(ctx, `DELETE FROM artifacts WHERE artifact_id=?`, id)
		_, _ = s.db.ExecContext(ctx, `DELETE FROM index_links WHERE artifact_id=?`, id)
		_, _ = s.db.ExecContext(ctx, `UPDATE tombstones SET hard_deleted_at=? WHERE artifact_id=?`, now, id)
	}
	return map[string]any{"hard_deleted": len(ids), "cutoff": cutoff}, nil
}

func (s *server) overview(ctx context.Context, input map[string]any) (map[string]any, error) {
	owner := readString(input, "owner_user_id")
	limit := int(readInt64(input, "limit"))
	if limit <= 0 || limit > 100 {
		limit = 20
	}
	where := "WHERE status=1"
	args := []any{}
	if owner != "" {
		where += " AND (owner_user_id=? OR visibility=2)"
		args = append(args, owner)
	} else {
		where += " AND visibility=2"
	}
	rows, err := s.db.QueryContext(ctx, `SELECT artifact_id,path,owner_user_id,visibility,source_type,title,summary,topics_json,updated_at FROM artifacts `+where+` ORDER BY updated_at DESC LIMIT ?`, append(args, limit)...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	artifacts := []map[string]any{}
	for rows.Next() {
			var id, path, ownerUserID, sourceType, title, summary, topicsJSON string
			var visibilityCodeValue int
			var updated int64
			if rows.Scan(&id, &path, &ownerUserID, &visibilityCodeValue, &sourceType, &title, &summary, &topicsJSON, &updated) == nil {
				artifacts = append(artifacts, map[string]any{"artifact_id": id, "path": path, "owner_user_id": ownerUserID, "visibility": visibilityFromCode(visibilityCodeValue), "source_type": sourceType, "title": title, "summary": summary, "topics": parseJSONList(topicsJSON), "index_links": s.indexLinks(ctx, id), "updated_at": updated})
			}
		}
		topicWhere := "WHERE visibility=2"
	topicArgs := []any{}
	if owner != "" {
			topicWhere = "WHERE owner_user_id=? OR visibility=2"
		topicArgs = append(topicArgs, owner)
	}
	topicArgs = append(topicArgs, limit)
	topicRows, _ := s.db.QueryContext(ctx, `SELECT topic, owner_user_id, visibility, artifact_count, updated_at FROM topics `+topicWhere+` ORDER BY updated_at DESC LIMIT ?`, topicArgs...)
	topics := []map[string]any{}
	if topicRows != nil {
		defer topicRows.Close()
		for topicRows.Next() {
				var topic, topicOwner string
				var visibilityCodeValue int
				var count int
				var updated int64
				if topicRows.Scan(&topic, &topicOwner, &visibilityCodeValue, &count, &updated) == nil {
					topics = append(topics, map[string]any{"topic": topic, "owner_user_id": topicOwner, "visibility": visibilityFromCode(visibilityCodeValue), "artifact_count": count, "updated_at": updated})
				}
			}
	}
	return map[string]any{"artifacts": artifacts, "topics": topics}, nil
}

func (s *server) search(ctx context.Context, input map[string]any) (map[string]any, error) {
	q := strings.TrimSpace(readString(input, "query"))
	owner := readString(input, "owner_user_id")
	limit := int(readInt64(input, "limit"))
	if limit <= 0 {
		limit = 20
	}
	if limit > 100 {
		limit = 100
	}
	offset := int(readInt64(input, "offset"))
	if offset < 0 {
		offset = 0
	}
	kinds := parseCSVish(input["source_types"])
	where := []string{"a.status=1"}
	args := []any{}
	if owner != "" {
		where = append(where, "(a.owner_user_id=? OR a.visibility=2)")
		args = append(args, owner)
	} else {
		where = append(where, "a.visibility=2")
	}
	if len(kinds) > 0 {
		holders := make([]string, 0, len(kinds))
		for _, k := range kinds {
			k = strings.TrimSpace(k)
			if k == "" {
				continue
			}
			holders = append(holders, "?")
			args = append(args, k)
		}
		if len(holders) > 0 {
			where = append(where, "a.source_type IN ("+strings.Join(holders, ",")+")")
		}
	}
	queryArgs := []any{}
	if q != "" {
		like := "%" + strings.ToLower(q) + "%"
		where = append(where, `(lower(a.title) LIKE ? OR lower(a.summary) LIKE ? OR lower(a.topics_json) LIKE ? OR EXISTS (
SELECT 1 FROM facts f WHERE f.artifact_id=a.artifact_id AND lower(f.fact_text || ' ' || f.subject || ' ' || f.predicate || ' ' || f.object) LIKE ?
) OR EXISTS (
SELECT 1 FROM index_links il WHERE il.artifact_id=a.artifact_id AND lower(il.module_id || ' ' || il.index_kind || ' ' || il.collections_json || ' ' || il.payload_json) LIKE ?
))`)
		queryArgs = append(queryArgs, like, like, like, like, like)
	}
	allArgs := append(args, queryArgs...)
	allArgs = append(allArgs, limit, offset)
	rows, err := s.db.QueryContext(ctx, `
SELECT a.artifact_id,a.path,a.owner_user_id,a.visibility,a.source_type,a.kind,a.title,a.summary,a.topics_json,a.updated_at
FROM artifacts a
WHERE `+strings.Join(where, " AND ")+`
ORDER BY a.updated_at DESC
LIMIT ? OFFSET ?`, allArgs...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	hits := []map[string]any{}
	for rows.Next() {
		var id, path, ownerUserID, sourceType, kind, title, summary, topicsJSON string
		var visibilityCodeValue int
		var updated int64
		if rows.Scan(&id, &path, &ownerUserID, &visibilityCodeValue, &sourceType, &kind, &title, &summary, &topicsJSON, &updated) != nil {
			continue
		}
		facts := s.factsForArtifact(ctx, id, 8)
		links := s.indexLinks(ctx, id)
		score := graphRecallScore(q, title, summary, topicsJSON, facts, links)
		hits = append(hits, map[string]any{
			"artifact_id":   id,
			"asset_id":      id,
			"path":          path,
			"owner_user_id": ownerUserID,
			"visibility":    visibilityFromCode(visibilityCodeValue),
			"source_type":   sourceType,
			"kind":          kind,
			"title":         title,
			"summary":       summary,
			"topics":        parseJSONList(topicsJSON),
			"facts":         facts,
			"index_links":   links,
			"score":         score,
			"source":        "memory_graph",
			"updated_at":    updated,
		})
	}
	sort.SliceStable(hits, func(i, j int) bool {
		return toFloat64Local(hits[i]["score"]) > toFloat64Local(hits[j]["score"])
	})
	return map[string]any{
		"hits":   hits,
		"total":  len(hits),
		"query":  q,
		"limit":  limit,
		"offset": offset,
		"mode":   "memory_graph",
	}, nil
}

func (s *server) diagnostics(ctx context.Context) map[string]any {
	return map[string]any{
		"service":                   "memory-index-module",
		"backend":                   s.cfg.Backend,
		"db_path":                   s.cfg.DBPath,
		"graphiti_base_url_set":     strings.TrimSpace(s.cfg.GraphitiBaseURL) != "",
		"llm_chat_url_set":          strings.TrimSpace(s.cfg.LLMChatURL) != "",
		"llm_chat_model_set":        strings.TrimSpace(s.cfg.LLMChatModel) != "",
		"artifacts_count":           countRows(ctx, s.db, "artifacts"),
		"episodes_count":            countRows(ctx, s.db, "episodes"),
		"facts_count":               countRows(ctx, s.db, "facts"),
		"index_links_count":         countRows(ctx, s.db, "index_links"),
		"tombstones_count":          countRows(ctx, s.db, "tombstones"),
		"max_episode_text_bytes":    s.cfg.MaxEpisodeTextBytes,
		"soft_delete_grace_seconds": s.cfg.SoftDeleteGraceSeconds,
		"discard_low_value":         s.cfg.DiscardLowValue,
		"process_document_events":   s.cfg.ProcessDocumentEvents,
		"process_image_events":      s.cfg.ProcessImageEvents,
		"process_chat_events":       s.cfg.ProcessChatEvents,
		"process_video_events":      s.cfg.ProcessVideoEvents,
	}
}

func (s *server) factsForArtifact(ctx context.Context, artifactID string, limit int) []map[string]any {
	if limit <= 0 {
		limit = 8
	}
	rows, err := s.db.QueryContext(ctx, `SELECT owner_user_id,visibility,subject,predicate,object,fact_text,confidence,created_at FROM facts WHERE artifact_id=? ORDER BY confidence DESC, created_at DESC LIMIT ?`, artifactID, limit)
	if err != nil {
		return []map[string]any{}
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var ownerUserID, subject, predicate, object, factText string
		var visibilityCodeValue int
		var confidence float64
		var created int64
		if rows.Scan(&ownerUserID, &visibilityCodeValue, &subject, &predicate, &object, &factText, &confidence, &created) == nil {
			out = append(out, map[string]any{
				"owner_user_id": ownerUserID,
				"visibility":    visibilityFromCode(visibilityCodeValue),
				"subject":       subject,
				"predicate":     predicate,
				"object":        object,
				"fact_text":     factText,
				"confidence":    confidence,
				"created_at":    created,
			})
		}
	}
	return out
}

func (s *server) indexLinks(ctx context.Context, artifactID string) []map[string]any {
	rows, err := s.db.QueryContext(ctx, `SELECT module_id,index_kind,owner_user_id,visibility,status,collections_json,payload_json,updated_at FROM index_links WHERE artifact_id=? ORDER BY updated_at DESC`, artifactID)
	if err != nil {
		return []map[string]any{}
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var moduleID, indexKind, ownerUserID, collectionsJSON, payloadJSON string
		var visibilityCodeValue, statusCodeValue int
		var updated int64
		if rows.Scan(&moduleID, &indexKind, &ownerUserID, &visibilityCodeValue, &statusCodeValue, &collectionsJSON, &payloadJSON, &updated) == nil {
			out = append(out, map[string]any{
				"module_id":     moduleID,
				"index_kind":    indexKind,
				"owner_user_id": ownerUserID,
				"visibility":    visibilityFromCode(visibilityCodeValue),
				"status":        indexLinkStatusFromCode(statusCodeValue),
				"collections":   parseJSONList(collectionsJSON),
				"payload":       parseJSONObject(payloadJSON),
				"updated_at":    updated,
			})
		}
	}
	return out
}

func (s *server) recordDecision(ctx context.Context, artifactID, path, ownerUserID, visibility, op string, d Decision) error {
	decision := "discard"
	if d.Process {
		decision = "process"
	}
	_, err := s.db.ExecContext(ctx, `
INSERT INTO processing_decisions(artifact_id,path,owner_user_id,visibility,op,decision,reason,kind,tier,created_at)
VALUES(?,?,?,?,?,?,?,?,?,?)
	`, artifactID, path, ownerUserID, visibilityCode(visibility), op, decision, d.Reason, d.Kind, d.Tier, time.Now().Unix())
	return err
}

func (s *server) artifactOwnerVisibility(ctx context.Context, artifactID, path, fallbackVisibility string) (string, string) {
	var owner string
	var visibilityCodeValue int
	err := s.db.QueryRowContext(ctx, `
SELECT owner_user_id, visibility
FROM artifacts
WHERE artifact_id=? OR (?<>'' AND path=?)
ORDER BY updated_at DESC
LIMIT 1
	`, artifactID, path, path).Scan(&owner, &visibilityCodeValue)
	if err != nil {
		return "", fallbackVisibility
	}
	visibility := visibilityFromCode(visibilityCodeValue)
	if strings.TrimSpace(visibility) == "" {
		visibility = fallbackVisibility
	}
	return strings.TrimSpace(owner), normalizeVisibility(map[string]any{"visibility": visibility})
}

func stableID(s string) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	sum := sha1.Sum([]byte(s))
	return "memsha1:" + hex.EncodeToString(sum[:])
}

func summarizeFallback(text, path string) string {
	text = strings.Join(strings.Fields(text), " ")
	if text == "" {
		return filepath.Base(path)
	}
	if len(text) > 360 {
		text = text[:360]
	}
	return text
}

func topicsFromInput(input map[string]any, text, path string) []string {
	items := parseCSVish(input["topics"])
	items = append(items, parseCSVish(input["tags"])...)
	if len(items) == 0 {
		if ext := extOf(path, readString(input, "ext")); ext != "" {
			items = append(items, strings.TrimPrefix(ext, "."))
		}
	}
	seen := map[string]struct{}{}
	out := []string{}
	for _, item := range items {
		item = strings.TrimSpace(strings.ToLower(item))
		if item == "" {
			continue
		}
		if _, ok := seen[item]; ok {
			continue
		}
		seen[item] = struct{}{}
		out = append(out, item)
		if len(out) >= 16 {
			break
		}
	}
	return out
}

func factsFromInput(input map[string]any, artifactID, text string) []map[string]any {
	rawFacts, ok := input["facts"].([]any)
	if !ok || len(rawFacts) == 0 {
		if strings.TrimSpace(text) == "" {
			return nil
		}
		factText := summarizeFallback(text, "")
		return []map[string]any{{
			"fact_id":       stableID(artifactID + ":summary:" + factText),
			"subject":       artifactID,
			"predicate":     "summarizes",
			"object":        "",
			"fact_text":     factText,
			"confidence":    0.35,
			"metadata_json": "{}",
		}}
	}
	out := []map[string]any{}
	for _, raw := range rawFacts {
		m, _ := raw.(map[string]any)
		if m == nil {
			continue
		}
		factText := readString(m, "fact_text")
		if factText == "" {
			factText = strings.TrimSpace(readString(m, "subject") + " " + readString(m, "predicate") + " " + readString(m, "object"))
		}
		if factText == "" {
			continue
		}
		conf := 0.5
		if v, ok := m["confidence"].(float64); ok {
			conf = v
		}
		out = append(out, map[string]any{
			"fact_id":       stableID(artifactID + ":" + factText),
			"subject":       readString(m, "subject"),
			"predicate":     readString(m, "predicate"),
			"object":        readString(m, "object"),
			"fact_text":     factText,
			"confidence":    conf,
			"metadata_json": normalizeJSON(m),
		})
	}
	return out
}

func compactMetadata(input map[string]any) map[string]any {
	out := map[string]any{}
	for _, key := range []string{"file_id", "asset_id", "path", "abs_path", "owner_user_id", "mime", "ext", "size_bytes", "source", "event_ts", "content_text_source"} {
		if v, ok := input[key]; ok {
			out[key] = v
		}
	}
	return out
}

func parseJSONList(s string) []any {
	var out []any
	if err := json.Unmarshal([]byte(s), &out); err != nil {
		return []any{}
	}
	return out
}

func parseJSONObject(s string) map[string]any {
	var out map[string]any
	if err := json.Unmarshal([]byte(s), &out); err != nil {
		return map[string]any{}
	}
	if out == nil {
		return map[string]any{}
	}
	return out
}

func graphRecallScore(q, title, summary, topicsJSON string, facts []map[string]any, links []map[string]any) float64 {
	q = strings.ToLower(strings.TrimSpace(q))
	if q == "" {
		return 0.1
	}
	score := 0.0
	add := func(text string, weight float64) {
		text = strings.ToLower(text)
		if text == "" {
			return
		}
		if strings.Contains(text, q) {
			score += weight
		}
		for _, token := range strings.Fields(q) {
			if len([]rune(token)) >= 2 && strings.Contains(text, token) {
				score += weight * 0.25
			}
		}
	}
	add(title, 1.4)
	add(summary, 1.0)
	add(topicsJSON, 1.2)
	for _, f := range facts {
		add(readString(f, "fact_text"), 1.1)
		add(readString(f, "subject")+" "+readString(f, "predicate")+" "+readString(f, "object"), 0.8)
	}
	for _, l := range links {
		add(readString(l, "module_id")+" "+readString(l, "index_kind")+" "+normalizeJSON(l["collections"]), 0.4)
	}
	if score == 0 {
		return 0.05
	}
	if score > 10 {
		score = 10
	}
	return score / 10
}

func toFloat64Local(v any) float64 {
	switch n := v.(type) {
	case float64:
		return n
	case int:
		return float64(n)
	case int64:
		return float64(n)
	default:
		return 0
	}
}

var _ = sql.ErrNoRows
