package main

import (
	"archive/zip"
	"bytes"
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"encoding/xml"
	"flag"
	"fmt"
	"io"
	"log"
	"math"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"example.com/nas-mm/querynorm"
	"gateway-config-common/configcenter"
	"gateway-config-common/gatewaycfg"
	"gateway-config-common/sqlitemaint"
	"github.com/google/uuid"
	_ "modernc.org/sqlite"
)

type Config struct {
	ConfigModule           string `json:"config_module"`
	ListenAddr             string `json:"listen_addr"`
	ListenUnixSocket       string `json:"listen_unix_socket"`
	DBPath                 string `json:"db_path"`
	GatewayConfigURL       string `json:"gateway_config_url"`
	QdrantURL              string `json:"qdrant_url"`
	QdrantAPIKey           string `json:"qdrant_api_key"`
	QdrantCollectionPrefix string `json:"qdrant_collection_prefix"`
	RequestTimeoutMS       int    `json:"request_timeout_ms"`

	EmbeddingsBaseURL string `json:"embeddings_base_url"`
	EmbeddingsAPIKey  string `json:"embeddings_api_key"`
	EmbeddingsModel   string `json:"embeddings_model"`

	ChunkChars              int    `json:"chunk_chars"`
	ChunkOverlapChars       int    `json:"chunk_overlap_chars"`
	MaxChunks               int    `json:"max_chunks"`
	MaxReadBytes            int    `json:"max_read_bytes"`
	MaxContentTextBytes     int    `json:"max_content_text_bytes"`
	MaxAggregatedTextBytes  int    `json:"max_aggregated_text_bytes"`
	MaxFTSBlobBytes         int    `json:"max_fts_blob_bytes"`
	DeepIndexMaxReadBytes   int    `json:"deep_index_max_read_bytes"`
	DeepIndexMaxTextBytes   int    `json:"deep_index_max_text_bytes"`
	DeepIndexMaxChunks      int    `json:"deep_index_max_chunks"`
	SemanticMode            string `json:"semantic_mode"`
	VectorSummaryMaxPoints  int    `json:"vector_summary_max_points"`
	VectorChunkMaxPoints    int    `json:"vector_chunk_max_points"`
	FTSCandidateK           int    `json:"fts_candidate_k"`
	VectorSummaryCandidateK int    `json:"vector_summary_candidate_k"`
	VectorChunkCandidateK   int    `json:"vector_chunk_candidate_k"`
	FileGatewayBaseURL      string `json:"file_gateway_base_url"`
	FileGatewaySocket       string `json:"file_gateway_socket"`
	FileGatewayTimeoutMS    int    `json:"file_gateway_timeout_ms"`
	// SemanticQueryEmbedMode: "" or "multi" (default) uses phrase pooling + bridges for query embedding;
	// "single" embeds only the raw query — recommended for multilingual models (e.g. bge-m3) to avoid dilution.
	SemanticQueryEmbedMode string `json:"semantic_query_embed_mode"`
}

func semanticEmbedConfigured(cfg Config) bool {
	return strings.TrimSpace(cfg.EmbeddingsBaseURL) != ""
}

func applyTextIndexLimitDefaults(cfg *Config) {
	if cfg == nil {
		return
	}
	if cfg.MaxContentTextBytes <= 0 {
		cfg.MaxContentTextBytes = cfg.MaxReadBytes
	}
	if cfg.MaxAggregatedTextBytes <= 0 {
		cfg.MaxAggregatedTextBytes = maxInt(cfg.MaxReadBytes, cfg.ChunkChars*cfg.MaxChunks*2)
	}
	if cfg.MaxFTSBlobBytes <= 0 {
		cfg.MaxFTSBlobBytes = maxInt(cfg.MaxAggregatedTextBytes, cfg.ChunkChars*cfg.MaxChunks*2)
	}
	if cfg.DeepIndexMaxReadBytes <= 0 {
		cfg.DeepIndexMaxReadBytes = cfg.MaxReadBytes * 4
	}
	if cfg.DeepIndexMaxTextBytes <= 0 {
		cfg.DeepIndexMaxTextBytes = cfg.MaxContentTextBytes * 4
	}
	if cfg.DeepIndexMaxChunks <= 0 {
		cfg.DeepIndexMaxChunks = cfg.MaxChunks * 4
	}
	if cfg.FTSCandidateK <= 0 {
		cfg.FTSCandidateK = 160
	}
	if cfg.VectorSummaryCandidateK <= 0 {
		cfg.VectorSummaryCandidateK = 160
	}
	if cfg.VectorChunkCandidateK <= 0 {
		cfg.VectorChunkCandidateK = 80
	}
}

type InvokeRequest struct {
	Action string         `json:"action"`
	Input  map[string]any `json:"input"`
}

type InvokeResponse struct {
	OK     bool           `json:"ok"`
	Output map[string]any `json:"output,omitempty"`
	Error  string         `json:"error,omitempty"`
}

type server struct {
	cfg Config
	db  *sql.DB
}

var qdrantCollectionEnsureCache sync.Map

func (s *server) effectiveIndexConfig(input map[string]any) Config {
	cfg := s.cfg
	applyTextIndexLimitDefaults(&cfg)
	if readBool(input, "deep_index") || strings.EqualFold(readString(input, "index_depth"), "deep") {
		cfg.MaxReadBytes = maxInt(cfg.MaxReadBytes, cfg.DeepIndexMaxReadBytes)
		cfg.MaxContentTextBytes = maxInt(cfg.MaxContentTextBytes, cfg.DeepIndexMaxTextBytes)
		cfg.MaxAggregatedTextBytes = maxInt(cfg.MaxAggregatedTextBytes, cfg.DeepIndexMaxTextBytes)
		cfg.MaxFTSBlobBytes = maxInt(cfg.MaxFTSBlobBytes, cfg.DeepIndexMaxTextBytes)
		cfg.MaxChunks = maxInt(cfg.MaxChunks, cfg.DeepIndexMaxChunks)
	}
	return cfg
}

func main() {
	var configPath string
	flag.StringVar(&configPath, "config", "./configs/config.json", "path to config file")
	flag.Parse()

	cfg, err := loadConfig(configPath)
	if err != nil {
		log.Fatalf("load config failed: %v", err)
	}
	if err := applyModuleConfig(&cfg); err != nil {
		log.Fatalf("load module config failed: %v", err)
	}
	if cfg.RequestTimeoutMS <= 0 {
		log.Fatalf("request_timeout_ms must be > 0")
	}
	if cfg.ChunkChars <= 0 {
		log.Fatalf("chunk_chars must be > 0")
	}
	if cfg.ChunkOverlapChars < 0 {
		log.Fatalf("chunk_overlap_chars must be >= 0")
	}
	if cfg.MaxChunks <= 0 {
		log.Fatalf("max_chunks must be > 0")
	}
	if cfg.MaxReadBytes <= 0 {
		log.Fatalf("max_read_bytes must be > 0")
	}
	applyTextIndexLimitDefaults(&cfg)
	if cfg.FileGatewayTimeoutMS <= 0 {
		log.Fatalf("file_gateway_timeout_ms must be > 0")
	}
	cfg.SemanticMode = strings.ToLower(strings.TrimSpace(cfg.SemanticMode))
	if cfg.SemanticMode == "" {
		log.Fatalf("semantic_mode is required")
	}
	// Resolve gateway state_root into db_path only when db_path was left unset in JSON.
	applyGatewayPaths(&cfg)
	if strings.TrimSpace(cfg.ListenUnixSocket) == "" {
		log.Fatalf("listen_unix_socket is required (socket-only module: text-index-module)")
	}
	if strings.TrimSpace(cfg.DBPath) == "" {
		log.Fatalf("db_path is required")
	}

	if err := os.MkdirAll(filepath.Dir(cfg.DBPath), 0o755); err != nil {
		log.Fatalf("mkdir db parent failed: %v", err)
	}
	db, err := sql.Open("sqlite", cfg.DBPath)
	if err != nil {
		log.Fatalf("open sqlite failed: %v", err)
	}
	if err := initSchema(db); err != nil {
		log.Fatalf("init schema failed: %v", err)
	}

	s := &server{cfg: cfg, db: db}
	go func() {
		if _, err := s.backfillVisibilityTokens(context.Background()); err != nil {
			log.Printf("[warn] visibility token backfill failed: %v", err)
		}
	}()
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "service": "text-index-module"})
	})
	mux.HandleFunc("/capabilities", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok": true,
			"capabilities": []string{
				"text.index.upsert",
				"text.index.deepen",
				"text.index.delete",
				"text.index.segments",
				"text.search",
				"text.index.update_visibility",
				"text.index.backfill_visibility",
				"text.index.maintenance",
				"text.diagnostics",
			},
		})
	})
	mux.HandleFunc("/invoke", s.handleInvoke)

	srv := &http.Server{
		Addr:              "", // socket-only
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
	}
	sock := strings.TrimSpace(cfg.ListenUnixSocket)
	_ = os.MkdirAll(filepath.Dir(sock), 0o755)
	_ = os.Remove(sock)
	ln, err := net.Listen("unix", sock)
	if err != nil {
		log.Fatalf("text-index-module listen unix failed: %v", err)
	}
	log.Printf("text-index-module listen_unix_socket=%s db=%s", sock, cfg.DBPath)
	log.Fatal(srv.Serve(ln))
}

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
	act := strings.TrimSpace(req.Action)
	log.Printf("text-index /invoke action=%s remote=%s", act, r.RemoteAddr)
	in := moduleInput(req.Input)
	ctx, cancel := context.WithTimeout(r.Context(), time.Duration(s.cfg.RequestTimeoutMS)*time.Millisecond)
	defer cancel()

	switch act {
	case "text.index.upsert", "text.index.deepen":
		if act == "text.index.deepen" {
			in["deep_index"] = true
		}
		out, err := s.upsert(ctx, in)
		if err != nil {
			writeInvoke(w, InvokeResponse{OK: false, Error: err.Error()})
			return
		}
		writeInvoke(w, InvokeResponse{OK: true, Output: out})
	case "text.index.delete":
		out, err := s.del(ctx, in)
		if err != nil {
			writeInvoke(w, InvokeResponse{OK: false, Error: err.Error()})
			return
		}
		writeInvoke(w, InvokeResponse{OK: true, Output: out})
	case "text.index.segments":
		out, err := s.segments(ctx, in)
		if err != nil {
			writeInvoke(w, InvokeResponse{OK: false, Error: err.Error()})
			return
		}
		writeInvoke(w, InvokeResponse{OK: true, Output: out})
	case "text.search":
		out, err := s.search(ctx, in)
		if err != nil {
			writeInvoke(w, InvokeResponse{OK: false, Error: err.Error()})
			return
		}
		writeInvoke(w, InvokeResponse{OK: true, Output: out})
	case "text.index.update_visibility":
		out, err := s.updateVisibility(ctx, in)
		if err != nil {
			writeInvoke(w, InvokeResponse{OK: false, Error: err.Error()})
			return
		}
		writeInvoke(w, InvokeResponse{OK: true, Output: out})
	case "text.index.backfill_visibility":
		n, err := s.backfillVisibilityTokens(ctx)
		if err != nil {
			writeInvoke(w, InvokeResponse{OK: false, Error: err.Error()})
			return
		}
		writeInvoke(w, InvokeResponse{OK: true, Output: map[string]any{"ok": true, "files_updated": n}})
	case "text.index.maintenance":
		out, err := s.maintenance(ctx, in)
		if err != nil {
			writeInvoke(w, InvokeResponse{OK: false, Error: err.Error()})
			return
		}
		writeInvoke(w, InvokeResponse{OK: true, Output: out})
	case "text.diagnostics":
		writeInvoke(w, InvokeResponse{OK: true, Output: s.diagnostics(ctx)})
	default:
		writeInvoke(w, InvokeResponse{OK: false, Error: "unsupported action"})
	}
}

func (s *server) diagnostics(ctx context.Context) map[string]any {
	out := map[string]any{
		"service":                   "text-index-module",
		"db_path":                   s.cfg.DBPath,
		"gateway_config_url":        s.cfg.GatewayConfigURL,
		"qdrant_url":                s.cfg.QdrantURL,
		"semantic_mode":             s.cfg.SemanticMode,
		"embeddings_base_url_set":   semanticEmbedConfigured(s.cfg),
		"embeddings_model_nonempty": strings.TrimSpace(s.cfg.EmbeddingsModel) != "",
		"semantic_query_embed_mode": strings.TrimSpace(s.cfg.SemanticQueryEmbedMode),
	}
	var filesCount, ftsRows, filesWithTokens, visibilityTokens int
	_ = s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM files`).Scan(&filesCount)
	_ = s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM file_texts_fts`).Scan(&ftsRows)
	_ = s.db.QueryRowContext(ctx, `SELECT COUNT(DISTINCT file_id) FROM file_visibility_tokens`).Scan(&filesWithTokens)
	_ = s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM file_visibility_tokens`).Scan(&visibilityTokens)
	out["sqlite_files_count"] = filesCount
	out["sqlite_fts_row_count"] = ftsRows
	out["visibility_files_with_tokens"] = filesWithTokens
	out["visibility_token_rows"] = visibilityTokens

	ptSum, ptChunk := -1, -1
	var sumErr, chunkErr string
	if strings.TrimSpace(s.cfg.QdrantURL) != "" {
		n, err := qdrantCount(ctx, s.cfg, "text_summary")
		if err != nil {
			sumErr = err.Error()
		} else {
			ptSum = n
		}
		n2, err2 := qdrantCount(ctx, s.cfg, "text_chunk")
		if err2 != nil {
			chunkErr = err2.Error()
		} else {
			ptChunk = n2
		}
	}
	out["qdrant_points_text_summary"] = ptSum
	out["qdrant_points_text_chunk"] = ptChunk
	if sumErr != "" {
		out["qdrant_count_text_summary_error"] = truncate(sumErr, 400)
	}
	if chunkErr != "" {
		out["qdrant_count_text_chunk_error"] = truncate(chunkErr, 400)
	}

	probeDim := 0
	var probeErr string
	if semanticEmbedConfigured(s.cfg) {
		vec, err := embedOpenAICompatible(ctx, s.cfg, "diag")
		if err != nil {
			probeErr = err.Error()
		} else {
			probeDim = len(vec)
		}
	}
	out["probe_embedding_dim"] = probeDim
	if probeErr != "" {
		out["probe_embedding_error"] = truncate(probeErr, 400)
	}

	blockers := make([]string, 0, 8)
	if strings.TrimSpace(s.cfg.QdrantURL) == "" {
		blockers = append(blockers, "NO_QDRANT_URL")
	}
	if filesCount == 0 {
		blockers = append(blockers, "NO_SQLITE_FILES")
	}
	if !semanticEmbedConfigured(s.cfg) {
		blockers = append(blockers, "NO_EMBEDDINGS_BASE_URL")
	}
	if probeErr != "" {
		blockers = append(blockers, "EMBED_PROBE_FAILED")
	}
	if sumErr != "" {
		blockers = append(blockers, "QDRANT_COUNT_SUMMARY_FAILED")
	}
	if chunkErr != "" {
		blockers = append(blockers, "QDRANT_COUNT_CHUNK_FAILED")
	}
	if strings.TrimSpace(s.cfg.QdrantURL) != "" && sumErr == "" && chunkErr == "" && ptSum == 0 && ptChunk == 0 {
		blockers = append(blockers, "QDRANT_TEXT_VECTORS_EMPTY")
	}

	vectorRecallPossible := probeDim > 0 && (ptSum > 0 || ptChunk > 0)
	out["blocking_issues"] = blockers
	out["evidence"] = map[string]any{
		"vector_recall_possible": vectorRecallPossible,
		"meaning":                diagnosticsMeanings(blockers),
	}
	for _, b := range blockers {
		if b == "QDRANT_TEXT_VECTORS_EMPTY" {
			out["next_step"] = "Invoke text.index.upsert for each file (file_id+path required). Expect semantic_upsert_kinds>=1 and no semantic_errors; then qdrant points must rise."
			break
		}
	}
	return out
}

func diagnosticsMeanings(codes []string) map[string]string {
	all := map[string]string{
		"NO_QDRANT_URL":               "qdrant_url not configured.",
		"NO_SQLITE_FILES":             "No rows in files table.",
		"NO_EMBEDDINGS_BASE_URL":      "embeddings_base_url not configured.",
		"EMBED_PROBE_FAILED":          "Cannot reach embeddings HTTP API from this process.",
		"QDRANT_COUNT_SUMMARY_FAILED": "Failed to count text_summary collection.",
		"QDRANT_COUNT_CHUNK_FAILED":   "Failed to count text_chunk collection.",
		"QDRANT_TEXT_VECTORS_EMPTY":   "No vectors in Qdrant; semantic/CJK recall cannot work until text.index.upsert writes points.",
	}
	out := make(map[string]string)
	for _, c := range codes {
		if s, ok := all[c]; ok {
			out[c] = s
		}
	}
	return out
}

func initSchema(db *sql.DB) error {
	_, err := db.Exec(`
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS files (
  file_id TEXT PRIMARY KEY,
  path TEXT UNIQUE,
  name TEXT,
  owner_user_id TEXT NOT NULL DEFAULT '',
  is_public INTEGER NOT NULL DEFAULT 0,
  acl_epoch INTEGER NOT NULL DEFAULT 0,
  cover_json TEXT,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS file_visibility_tokens (
  file_id TEXT NOT NULL,
  token TEXT NOT NULL,
  PRIMARY KEY(file_id, token),
  FOREIGN KEY(file_id) REFERENCES files(file_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_file_visibility_tokens_token ON file_visibility_tokens(token);

CREATE TABLE IF NOT EXISTS file_texts (
  file_id TEXT PRIMARY KEY,
  path TEXT UNIQUE,
  content_text TEXT,
  image_refs_json TEXT,
  ops_meta_json TEXT,
  exact_fields_json TEXT,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY(file_id) REFERENCES files(file_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS file_text_segments (
  file_id TEXT NOT NULL,
  source TEXT NOT NULL,
  content_text TEXT,
  status INTEGER NOT NULL DEFAULT 3,
  error TEXT,
  metadata_json TEXT,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY(file_id, source),
  FOREIGN KEY(file_id) REFERENCES files(file_id) ON DELETE CASCADE
);

CREATE VIRTUAL TABLE IF NOT EXISTS file_texts_fts USING fts5(
  file_id UNINDEXED,
  path UNINDEXED,
  name,
  content_text
);
`)
	if err != nil {
		return err
	}
	_, _ = db.Exec(`ALTER TABLE files ADD COLUMN owner_user_id TEXT NOT NULL DEFAULT ''`)
	_, _ = db.Exec(`ALTER TABLE files ADD COLUMN is_public INTEGER NOT NULL DEFAULT 0`)
	_, _ = db.Exec(`ALTER TABLE files ADD COLUMN acl_epoch INTEGER NOT NULL DEFAULT 0`)
	_, _ = db.Exec(`ALTER TABLE files ADD COLUMN cover_json TEXT`)
	_, _ = db.Exec(`ALTER TABLE file_texts ADD COLUMN ops_meta_json TEXT`)
	_, _ = db.Exec(`ALTER TABLE file_texts ADD COLUMN exact_fields_json TEXT`)
	_, _ = db.Exec(`ALTER TABLE file_text_segments ADD COLUMN metadata_json TEXT`)
	return nil
}

func (s *server) upsert(ctx context.Context, input map[string]any) (map[string]any, error) {
	cfg := s.effectiveIndexConfig(input)
	fileID := readString(input, "file_id")
	path := readString(input, "path")
	name := readString(input, "name")
	if fileID == "" {
		fileID = readString(input, "asset_id")
	}
	if fileID == "" || path == "" {
		return nil, fmt.Errorf("file_id (or asset_id) and path are required")
	}
	if name == "" {
		name = filepath.Base(path)
	}

	ownerUserID := readString(input, "owner_user_id")
	storageBucket := readString(input, "storage_bucket")
	isPublic := readBool(input, "is_public")
	aclEpoch := readInt64(input, "acl_epoch")
	visibilityTokens := normalizeVisibilityTokens(ownerUserID, path, isPublic, readStringList(input, "visibility_tokens"))
	coverJSON := normalizeCoverJSON(input)
	if !hasCoverInput(input) {
		var prev string
		if err := s.db.QueryRowContext(ctx, `SELECT COALESCE(cover_json,'') FROM files WHERE file_id=?`, fileID).Scan(&prev); err == nil && strings.TrimSpace(prev) != "" && prev != "null" {
			coverJSON = prev
		}
	}
	content := readString(input, "content_text")
	if strings.TrimSpace(content) == "" {
		for _, key := range []string{"index_text", "text", "markdown"} {
			if s := strings.TrimSpace(readString(input, key)); s != "" {
				content = s
				break
			}
		}
	}
	content = mergeSupplementalContentText(content, input)
	content, contentTruncated := truncateBytesUTF8(content, cfg.MaxContentTextBytes)
	segmentSource := normalizeContentTextSource(input, content)
	segmentStatus := normalizeSegmentStatus(readString(input, "content_text_status"))
	segmentError := strings.TrimSpace(readString(input, "content_text_error"))
	segmentMetaJSON := normalizeSegmentMetadataJSON(input, segmentSource)
	imageRefsJSON := normalizeImageRefsJSON(input)
	if !hasImageRefsInput(input) {
		var prev string
		if err := s.db.QueryRowContext(ctx, `SELECT COALESCE(image_refs_json,'') FROM file_texts WHERE file_id=?`, fileID).Scan(&prev); err == nil && strings.TrimSpace(prev) != "" && prev != "null" {
			imageRefsJSON = prev
		}
	}
	opsMetaJSON := ""
	opsMetaRaw, opsHas := input["ops_meta"]
	if !opsHas || opsMetaRaw == nil {
		var prev string
		if err := s.db.QueryRowContext(ctx, `SELECT COALESCE(ops_meta_json,'') FROM file_texts WHERE file_id=?`, fileID).Scan(&prev); err == nil && strings.TrimSpace(prev) != "" && prev != "null" {
			opsMetaJSON = prev
		}
	} else {
		opsMetaJSON = normalizeJSONField(opsMetaRaw)
	}
	exactFieldsJSON := ""
	efRaw, efHas := input["exact_fields"]
	if !efHas || efRaw == nil {
		var prev string
		if err := s.db.QueryRowContext(ctx, `SELECT COALESCE(exact_fields_json,'') FROM file_texts WHERE file_id=?`, fileID).Scan(&prev); err == nil && strings.TrimSpace(prev) != "" && prev != "null" {
			exactFieldsJSON = prev
		}
	} else {
		exactFieldsJSON = normalizeJSONField(efRaw)
	}
	if content == "" {
		// Read plain text via file-gateway to keep all raw file access in one service.
		ext := strings.ToLower(filepath.Ext(path))
		if ext == ".txt" || ext == ".md" || ext == ".log" {
			b, err := fetchTextFromFileGateway(ctx, cfg, path, ownerUserID, storageBucket, cfg.MaxReadBytes)
			if err == nil {
				content = string(b)
				content, contentTruncated = truncateBytesUTF8(content, cfg.MaxContentTextBytes)
			}
		} else if ext == ".docx" {
			b, err := fetchTextFromFileGateway(ctx, cfg, path, ownerUserID, storageBucket, cfg.MaxReadBytes)
			if err == nil {
				if text, extractErr := extractDOCXText(b, cfg.MaxContentTextBytes); extractErr == nil && strings.TrimSpace(text) != "" {
					content = text
					content, contentTruncated = truncateBytesUTF8(content, cfg.MaxContentTextBytes)
					if strings.TrimSpace(readString(input, "content_text_source")) == "" {
						segmentSource = "docx_fast"
						segmentMetaJSON = normalizeSegmentMetadataJSON(input, segmentSource)
					}
				} else if extractErr != nil {
					log.Printf("[warn] docx_fast_extract failed path=%q file_id=%q err=%v", path, fileID, extractErr)
				}
			} else {
				log.Printf("[warn] docx_fast_fetch failed path=%q file_id=%q err=%v", path, fileID, err)
			}
		}
	}
	// Always index at least name/path so keyword search works for non-text binaries.
	if content == "" {
		ext := strings.ToLower(filepath.Ext(path))
		content = strings.TrimSpace(fmt.Sprintf("file:%s path:%s ext:%s", name, path, ext))
		if strings.TrimSpace(readString(input, "content_text_source")) == "" {
			segmentSource = "base_metadata"
			segmentMetaJSON = normalizeSegmentMetadataJSON(input, segmentSource)
		}
	}
	indexPlan := classifyTextIndexPlan(input, path, content)
	segmentMetaJSON = mergeSystemSegmentMetadata(segmentMetaJSON, map[string]any{
		"content_truncated":        contentTruncated,
		"max_content_text_bytes":   cfg.MaxContentTextBytes,
		"deep_index_available":     contentTruncated,
		"deep_index_reason":        deepIndexReason(contentTruncated),
		"index_tier":               indexPlan.Tier,
		"index_tier_reason":        indexPlan.Reason,
		"configured_max_chunks":    cfg.MaxChunks,
		"configured_chunk_chars":   cfg.ChunkChars,
		"configured_chunk_overlap": cfg.ChunkOverlapChars,
	})

	now := time.Now().Unix()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	if _, err := tx.ExecContext(ctx, `
INSERT INTO files(file_id, path, name, updated_at) VALUES(?,?,?,?)
ON CONFLICT(file_id) DO UPDATE SET path=excluded.path, name=excluded.name, updated_at=excluded.updated_at
`, fileID, path, name, now); err != nil {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE files SET owner_user_id=?, is_public=?, acl_epoch=?, cover_json=? WHERE file_id=?`, ownerUserID, boolToInt(isPublic), aclEpoch, coverJSON, fileID); err != nil {
		return nil, err
	}
	if err := replaceVisibilityTokens(ctx, tx, fileID, visibilityTokens); err != nil {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `
	INSERT OR IGNORE INTO file_text_segments(file_id, source, content_text, status, updated_at, metadata_json)
	SELECT file_id, 'legacy', content_text, 3, updated_at, '{"source":"legacy"}'
FROM file_texts
WHERE file_id = ? AND length(trim(COALESCE(content_text,''))) > 0
  AND NOT EXISTS (SELECT 1 FROM file_text_segments WHERE file_id = ?)
`, fileID, fileID); err != nil {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `
INSERT INTO file_texts(file_id, path, content_text, updated_at, ops_meta_json, exact_fields_json) VALUES(?,?,?,?,?,?)
ON CONFLICT(file_id) DO UPDATE SET
path=excluded.path, content_text=excluded.content_text, updated_at=excluded.updated_at,
ops_meta_json=excluded.ops_meta_json, exact_fields_json=excluded.exact_fields_json
`, fileID, path, content, now, opsMetaJSON, exactFieldsJSON); err != nil {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `
UPDATE file_texts SET image_refs_json = ? WHERE file_id = ?
`, imageRefsJSON, fileID); err != nil {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `
INSERT INTO file_text_segments(file_id, source, content_text, status, error, metadata_json, updated_at)
VALUES(?,?,?,?,?,?,?)
ON CONFLICT(file_id, source) DO UPDATE SET
content_text=excluded.content_text, status=excluded.status, error=excluded.error,
metadata_json=excluded.metadata_json, updated_at=excluded.updated_at
	`, fileID, segmentSource, content, segmentStatusCode(segmentStatus), segmentError, segmentMetaJSON, now); err != nil {
		return nil, err
	}
	aggregatedContent, segmentSources, err := aggregateTextSegments(ctx, tx, fileID)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(aggregatedContent) == "" {
		aggregatedContent = content
	}
	aggregatedContent, aggregatedTruncated := truncateBytesUTF8(aggregatedContent, cfg.MaxAggregatedTextBytes)
	if _, err := tx.ExecContext(ctx, `
UPDATE file_texts SET content_text = ?, updated_at = ? WHERE file_id = ?
`, aggregatedContent, now, fileID); err != nil {
		return nil, err
	}
	// Refresh FTS row (simple strategy: delete+insert).
	// Include JSON string values so tags/labels in ops_meta/exact_fields are keyword-searchable (FTS does not see raw JSON columns).
	// path is UNINDEXED on file_texts_fts — fold path+name into content_text blob so English folder/filenames (e.g. diary/) are MATCH-able.
	indexedFTSText := buildIndexedTextBlob(path, name, aggregatedContent, opsMetaJSON, exactFieldsJSON)
	indexedFTSText, ftsTruncated := truncateBytesUTF8(indexedFTSText, cfg.MaxFTSBlobBytes)
	_, _ = tx.ExecContext(ctx, `DELETE FROM file_texts_fts WHERE file_id = ?`, fileID)
	if _, err := tx.ExecContext(ctx, `
INSERT INTO file_texts_fts(file_id, path, name, content_text) VALUES(?,?,?,?)
`, fileID, path, name, indexedFTSText); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}

	// Optional: Qdrant upsert for semantic search (errors surfaced in semantic_errors — previously swallowed).
	vecKindsUpserted := 0
	var semanticErrors []string
	pushSemErr := func(msg string) {
		const max = 420
		if len(msg) > max {
			msg = msg[:max]
		}
		semanticErrors = append(semanticErrors, msg)
	}
	semanticSummaryEnabled := cfg.SemanticMode == "summary_only" || cfg.SemanticMode == "summary_and_chunks"
	semanticChunkEnabled := cfg.SemanticMode == "summary_and_chunks" && indexPlan.Deep
	embedSource := strings.TrimSpace(buildEmbedSourceBlob(path, name, aggregatedContent, opsMetaJSON, exactFieldsJSON))
	if embedSource == "" {
		embedSource = strings.TrimSpace(aggregatedContent)
	}
	if strings.TrimSpace(cfg.QdrantURL) != "" && semanticEmbedConfigured(cfg) && embedSource != "" && semanticSummaryEnabled {
		if cfg.VectorSummaryMaxPoints > 0 {
			if cnt, err := qdrantCount(ctx, cfg, "text_summary"); err == nil && cnt >= cfg.VectorSummaryMaxPoints {
				semanticSummaryEnabled = false
			}
		}
		if cfg.VectorChunkMaxPoints > 0 {
			if cnt, err := qdrantCount(ctx, cfg, "text_chunk"); err == nil && cnt >= cfg.VectorChunkMaxPoints {
				semanticChunkEnabled = false
			}
		}
	}
	if strings.TrimSpace(cfg.QdrantURL) != "" && semanticEmbedConfigured(cfg) && embedSource != "" && semanticSummaryEnabled {
		opsMetaPayload := parseJSONString(opsMetaJSON)
		exactFieldsPayload := parseJSONString(exactFieldsJSON)
		coverPayload := parseJSONString(coverJSON)
		indexTierValue := indexPlan.Tier
		deepIndexAvailable := contentTruncated || aggregatedTruncated || ftsTruncated
		sum := summarizeFallback(embedSource, 500)
		vec, err := embedOpenAICompatible(ctx, cfg, sum)
		switch {
		case err != nil:
			pushSemErr("text_summary embed: " + err.Error())
		case len(vec) == 0:
			pushSemErr("text_summary embed: empty vector")
		default:
			if err := ensureQdrantCollection(ctx, cfg, "text_summary", len(vec)); err != nil {
				pushSemErr("text_summary collection: " + err.Error())
				break
			}
			if err := qdrantUpsert(ctx, cfg, "text_summary", stablePointID(fileID+"|text_summary"), vec, map[string]any{
				"file_id":              fileID,
				"path":                 path,
				"name":                 name,
				"vector_kind":          "text_summary",
				"owner_user_id":        ownerUserID,
				"is_public":            isPublic,
				"visibility_tokens":    visibilityTokens,
				"acl_epoch":            aclEpoch,
				"ops_meta":             opsMetaPayload,
				"exact_fields":         exactFieldsPayload,
				"cover":                coverPayload,
				"index_tier":           indexTierValue,
				"deep_index_available": deepIndexAvailable,
			}); err != nil {
				pushSemErr("text_summary qdrant: " + err.Error())
			} else {
				vecKindsUpserted++
			}
		}
		if semanticChunkEnabled {
			chunks := chunkText(embedSource, cfg.ChunkChars, cfg.ChunkOverlapChars, cfg.MaxChunks)
			if len(chunks) > 0 {
				chunkDim := 0
				chunkUpserts := 0
				for i, ch := range chunks {
					if strings.TrimSpace(ch) == "" {
						continue
					}
					v, err := embedOpenAICompatible(ctx, cfg, ch)
					if err != nil {
						pushSemErr(fmt.Sprintf("text_chunk[%d] embed: %v", i, err))
						break
					}
					if len(v) == 0 {
						pushSemErr(fmt.Sprintf("text_chunk[%d] embed: empty vector", i))
						break
					}
					if chunkDim == 0 {
						chunkDim = len(v)
						if err := ensureQdrantCollection(ctx, cfg, "text_chunk", chunkDim); err != nil {
							pushSemErr("text_chunk collection: " + err.Error())
							break
						}
					}
					if err := qdrantUpsert(ctx, cfg, "text_chunk", stablePointID(fmt.Sprintf("%s|text_chunk|%d", fileID, i)), v, map[string]any{
						"file_id":              fileID,
						"path":                 path,
						"name":                 name,
						"vector_kind":          "text_chunk",
						"chunk_index":          i,
						"owner_user_id":        ownerUserID,
						"is_public":            isPublic,
						"visibility_tokens":    visibilityTokens,
						"acl_epoch":            aclEpoch,
						"index_tier":           indexTierValue,
						"deep_index_available": deepIndexAvailable,
					}); err != nil {
						pushSemErr(fmt.Sprintf("text_chunk[%d] qdrant: %v", i, err))
						break
					}
					chunkUpserts++
				}
				if chunkUpserts > 0 {
					vecKindsUpserted++
				}
			}
		}
	}

	out := map[string]any{
		"file_id":                  fileID,
		"path":                     path,
		"name":                     name,
		"fts_indexed":              true,
		"semantic_upsert_kinds":    vecKindsUpserted,
		"semantic_mode":            cfg.SemanticMode,
		"semantic_summary_enabled": semanticSummaryEnabled,
		"semantic_chunk_enabled":   semanticChunkEnabled,
		"image_refs_count":         countImageRefs(imageRefsJSON),
		"cover":                    parseJSONString(coverJSON),
		"text_segment_source":      segmentSource,
		"text_segment_status":      segmentStatus,
		"text_segment_sources":     segmentSources,
		"text_segments_count":      len(segmentSources),
		"index_tier_reason":        indexPlan.Reason,
	}
	if len(semanticErrors) > 0 {
		out["semantic_errors"] = semanticErrors
	}
	out["index_tier"] = indexPlan.Tier
	out["deep_index"] = indexPlan.Deep
	out["deep_index_available"] = contentTruncated || aggregatedTruncated || ftsTruncated
	out["truncation"] = map[string]any{
		"content_text":              contentTruncated,
		"aggregated_content":        aggregatedTruncated,
		"fts_blob":                  ftsTruncated,
		"max_content_text_bytes":    cfg.MaxContentTextBytes,
		"max_aggregated_text_bytes": cfg.MaxAggregatedTextBytes,
		"max_fts_blob_bytes":        cfg.MaxFTSBlobBytes,
	}
	return out, nil
}

type txExecContext interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}

func replaceVisibilityTokens(ctx context.Context, tx txExecContext, fileID string, tokens []string) error {
	if _, err := tx.ExecContext(ctx, `DELETE FROM file_visibility_tokens WHERE file_id=?`, fileID); err != nil {
		return err
	}
	for _, tok := range tokens {
		tok = strings.TrimSpace(tok)
		if tok == "" {
			continue
		}
		if _, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO file_visibility_tokens(file_id, token) VALUES(?,?)`, fileID, tok); err != nil {
			return err
		}
	}
	return nil
}

func (s *server) backfillVisibilityTokens(ctx context.Context) (int, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT file_id, COALESCE(path,''), COALESCE(owner_user_id,''), COALESCE(is_public,0), COALESCE(acl_epoch,0) FROM files`)
	if err != nil {
		return 0, err
	}
	defer rows.Close()
	type row struct {
		fileID, path, owner string
		isPublic            bool
		aclEpoch            int64
	}
	items := []row{}
	for rows.Next() {
		var it row
		var pub int
		if err := rows.Scan(&it.fileID, &it.path, &it.owner, &pub, &it.aclEpoch); err != nil {
			return 0, err
		}
		it.isPublic = pub != 0
		items = append(items, it)
	}
	if err := rows.Err(); err != nil {
		return 0, err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	for _, it := range items {
		tokens := normalizeVisibilityTokens(it.owner, it.path, it.isPublic, nil)
		if err := replaceVisibilityTokens(ctx, tx, it.fileID, tokens); err != nil {
			_ = tx.Rollback()
			return 0, err
		}
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	for _, it := range items {
		tokens := normalizeVisibilityTokens(it.owner, it.path, it.isPublic, nil)
		for _, kind := range textVectorKinds() {
			_ = qdrantSetPayloadByFileID(ctx, s.cfg, kind, it.fileID, it.owner, it.isPublic, tokens, it.aclEpoch)
		}
	}
	if len(items) > 0 {
		log.Printf("[visibility] backfilled text-index visibility tokens files=%d", len(items))
	}
	return len(items), nil
}

func (s *server) del(ctx context.Context, input map[string]any) (map[string]any, error) {
	fileID := readString(input, "file_id")
	if fileID == "" {
		fileID = readString(input, "asset_id")
	}
	if fileID == "" {
		return nil, fmt.Errorf("file_id (or asset_id) required")
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	_, _ = tx.ExecContext(ctx, `DELETE FROM file_texts_fts WHERE file_id = ?`, fileID)
	if _, err := tx.ExecContext(ctx, `DELETE FROM files WHERE file_id = ?`, fileID); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	qdrantDeleted, qdrantErrors := s.deleteTextVectors(ctx, fileID)
	out := map[string]any{"file_id": fileID, "deleted": true, "qdrant_delete_sent": qdrantDeleted}
	if len(qdrantErrors) > 0 {
		out["qdrant_delete_errors"] = qdrantErrors
	}
	return out, nil
}

func (s *server) segments(ctx context.Context, input map[string]any) (map[string]any, error) {
	fileID := readString(input, "file_id")
	path := readString(input, "path")
	if fileID == "" && path == "" {
		return nil, fmt.Errorf("file_id or path required")
	}
	if fileID == "" {
		if err := s.db.QueryRowContext(ctx, `SELECT file_id FROM files WHERE path=?`, path).Scan(&fileID); err != nil {
			return nil, err
		}
	}
	rows, err := s.db.QueryContext(ctx, `
	SELECT source, COALESCE(status,0), COALESCE(error,''), length(COALESCE(content_text,'')),
       substr(COALESCE(content_text,''),1,240), COALESCE(metadata_json,''), updated_at
FROM file_text_segments
WHERE file_id=?
ORDER BY updated_at ASC, source ASC
`, fileID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []map[string]any{}
	for rows.Next() {
		var source, segErr, preview, metaJSON string
		var statusCode int
		var contentLen, updatedAt int
		if err := rows.Scan(&source, &statusCode, &segErr, &contentLen, &preview, &metaJSON, &updatedAt); err != nil {
			return nil, err
		}
		items = append(items, map[string]any{
			"source":      source,
			"status":      segmentStatusFromCode(statusCode),
			"error":       segErr,
			"content_len": contentLen,
			"preview":     preview,
			"metadata":    parseJSONString(metaJSON),
			"updated_at":  updatedAt,
		})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	var contentLen int
	_ = s.db.QueryRowContext(ctx, `SELECT length(COALESCE(content_text,'')) FROM file_texts WHERE file_id=?`, fileID).Scan(&contentLen)
	return map[string]any{
		"file_id":          fileID,
		"path":             path,
		"segments":         items,
		"segments_count":   len(items),
		"content_text_len": contentLen,
	}, nil
}

func (s *server) maintenance(ctx context.Context, input map[string]any) (map[string]any, error) {
	walThreshold := int64(readInt(input, "wal_threshold_bytes"))
	reclaimThreshold := int64(readInt(input, "reclaim_threshold_bytes"))
	result, err := sqlitemaint.Run(ctx, s.db, s.cfg.DBPath, sqlitemaint.Options{
		Mode:                   readString(input, "mode"),
		WALThresholdBytes:      walThreshold,
		ReclaimThresholdBytes:  reclaimThreshold,
		FreelistRatioThreshold: toFloat(input["freelist_ratio_threshold"]),
		ForceCheckpoint:        readBool(input, "force_checkpoint"),
		ForceVacuum:            readBool(input, "force_vacuum"),
		OptimizeFTS:            readBool(input, "optimize_fts"),
		FTSOptimizeSQL:         `INSERT INTO file_texts_fts(file_texts_fts) VALUES('optimize')`,
	})
	if err != nil {
		return nil, err
	}
	out := result.Map()
	out["thresholds"].(map[string]any)["qdrant_note"] = "Qdrant optimizers compact deleted text points asynchronously after point deletion."
	return out, nil
}

func (s *server) search(ctx context.Context, input map[string]any) (map[string]any, error) {
	searchStart := time.Now()
	q := strings.TrimSpace(readString(input, "query"))
	if q == "" {
		q = strings.TrimSpace(readString(input, "q"))
	}
	if q == "" {
		q = strings.TrimSpace(readString(input, "keyword"))
	}
	limit := readInt(input, "limit")
	offset := readInt(input, "offset")
	mode := strings.ToLower(strings.TrimSpace(readString(input, "mode")))
	requesterUserID := strings.TrimSpace(readString(input, "requester_user_id"))
	requesterTokens := requesterVisibilityTokens(requesterUserID, readStringList(input, "requester_visibility_tokens"))
	exactFilters := toMap(input["exact_filters"])
	searchIntent := normalizeTextSearchIntent(readString(input, "intent"))
	// When true (gateway multimodal lane), run SQLite FTS only — skips Qdrant / local embed so the
	// gateway can overlap FTS with its own query embedding.
	ftsOnly := readBool(input, "fts_only")
	if mode == "" {
		mode = "hybrid"
	}
	if limit <= 0 {
		limit = 20
	}
	if limit > 100 {
		limit = 100
	}
	if offset < 0 {
		offset = 0
	}
	if q == "" {
		return map[string]any{"hits": []any{}, "total": 0, "mode": mode, "q": q}, nil
	}

	ftsCandidateK := searchCandidateK(input, "fts_candidate_k", s.cfg.FTSCandidateK, limit+offset, 200)
	summaryCandidateK := searchCandidateK(input, "vector_summary_candidate_k", s.cfg.VectorSummaryCandidateK, limit+offset, 1000)
	chunkCandidateK := searchCandidateK(input, "vector_chunk_candidate_k", s.cfg.VectorChunkCandidateK, limit+offset, 1000)
	wantVector := !ftsOnly && (mode == "hybrid" || mode == "vector") && strings.TrimSpace(s.cfg.QdrantURL) != ""
	ftsStart := time.Now()
	var ftsHits []hit
	var ftsTotal int
	var ftsErr error
	var ftsMS int64

	vecHits := []hit{}
	var vectorDiag string
	var vecMS int64
	var embedMS int64
	var qSummaryMS int64
	var qChunkMS int64
	var qdrantSummaryErr error
	var qdrantChunkErr error

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		ftsHits, ftsTotal, ftsErr = searchFTS(ctx, s.db, q, ftsCandidateK, 0, requesterUserID, requesterTokens, exactFilters)
		ftsMS = time.Since(ftsStart).Milliseconds()
	}()

	if wantVector {
		wg.Add(1)
		go func() {
			defer wg.Done()
			vecStart := time.Now()
			vec := pooledQueryVector(input)
			var embedErr error
			if len(vec) == 0 && semanticEmbedConfigured(s.cfg) {
				embedStart := time.Now()
				mode := strings.ToLower(strings.TrimSpace(s.cfg.SemanticQueryEmbedMode))
				if mode == "single" {
					vec, embedErr = embedOpenAICompatible(ctx, s.cfg, strings.TrimSpace(q))
				} else {
					vec, embedErr = embedQueryMeanPooled(ctx, s.cfg, q)
				}
				embedMS = time.Since(embedStart).Milliseconds()
			}
			switch {
			case embedErr != nil:
				vectorDiag = "embed: " + truncate(embedErr.Error(), 360)
			case len(vec) == 0:
				if semanticEmbedConfigured(s.cfg) {
					vectorDiag = "embed: empty_vector_response"
				} else {
					vectorDiag = "no_query_vector configure embeddings_base_url or use multimodal gateway query_vectors"
				}
			default:
				var qwg sync.WaitGroup
				var h1 []hit
				var h2 []hit
				qwg.Add(2)
				go func() {
					defer qwg.Done()
					start := time.Now()
					h1, qdrantSummaryErr = qdrantSearch(ctx, s.cfg, "text_summary", vec, summaryCandidateK, requesterUserID, requesterTokens, exactFilters)
					qSummaryMS = time.Since(start).Milliseconds()
				}()
				go func() {
					defer qwg.Done()
					start := time.Now()
					h2, qdrantChunkErr = qdrantSearch(ctx, s.cfg, "text_chunk", vec, chunkCandidateK, requesterUserID, requesterTokens, exactFilters)
					qChunkMS = time.Since(start).Milliseconds()
				}()
				qwg.Wait()
				vecHits = append(vecHits, h1...)
				vecHits = append(vecHits, h2...)
				if qdrantSummaryErr != nil || qdrantChunkErr != nil {
					var b strings.Builder
					if qdrantSummaryErr != nil {
						b.WriteString("text_summary:")
						b.WriteString(truncate(qdrantSummaryErr.Error(), 180))
					}
					if qdrantChunkErr != nil {
						if b.Len() > 0 {
							b.WriteString("; ")
						}
						b.WriteString("text_chunk:")
						b.WriteString(truncate(qdrantChunkErr.Error(), 180))
					}
					vectorDiag = truncate(b.String(), 420)
				} else if len(vecHits) == 0 {
					vectorDiag = "qdrant_no_hits_likely_empty_collections_or_visibility_filter"
				}
			}
			vecMS = time.Since(vecStart).Milliseconds()
		}()
	}
	wg.Wait()

	var fused []hit
	vecHitsBeforeFilter := len(vecHits)
	vecHitsAfterFilter := len(vecHits)
	if ftsOnly {
		fused = ftsHits
	} else {
		switch mode {
		case "text":
			fused = ftsHits
		case "vector":
			fused = dedupBest(vecHits)
			fused = filterWeakVectorOnlyHits(fused, ftsTotal)
			vecHitsAfterFilter = len(fused)
			if os.Getenv("TEXT_SEARCH_DEMOTE_IMAGE_VECTORS") != "0" {
				fused = applyTextSearchModalityBias(searchIntent, exactFilters, fused, ftsTotal)
			}
		default:
			filteredVecHits := filterWeakVectorOnlyHits(dedupBest(vecHits), ftsTotal)
			vecHitsAfterFilter = len(filteredVecHits)
			fused = fuseRRF(filteredVecHits, ftsHits)
			if os.Getenv("TEXT_SEARCH_DEMOTE_IMAGE_VECTORS") != "0" {
				fused = applyTextSearchModalityBias(searchIntent, exactFilters, fused, ftsTotal)
			}
		}
	}

	total := len(fused)
	start := offset
	if start > total {
		start = total
	}
	end := start + limit
	if end > total {
		end = total
	}
	paged := fused[start:end]
	out := make([]any, 0, len(paged))
	for _, h := range paged {
		out = append(out, map[string]any{
			"file_id":       h.FileID,
			"path":          h.Path,
			"name":          h.Name,
			"score":         h.Score,
			"vector_kind":   h.VectorKind,
			"from_text":     h.FromText,
			"from_vector":   h.FromVector,
			"lexical_match": h.LexicalMatch,
			"image_refs": func() any {
				if h.ImageRefs != nil {
					return h.ImageRefs
				}
				return []any{}
			}(),
			"ops_meta":             h.OpsMeta,
			"exact_fields":         h.ExactFields,
			"cover":                h.Cover,
			"index_tier":           h.IndexTier,
			"deep_index_available": h.DeepIndexAvailable,
		})
	}
	resp := map[string]any{
		"ok":                 true,
		"q":                  q,
		"mode":               mode,
		"limit":              limit,
		"offset":             offset,
		"total":              maxInt(total, ftsTotal),
		"count":              len(out),
		"hits":               out,
		"fts_total":          ftsTotal,
		"vec_count":          len(vecHits),
		"vec_filtered_count": vecHitsBeforeFilter - vecHitsAfterFilter,
		"fused_total":        total,
		"candidate_k": map[string]any{
			"fts":            ftsCandidateK,
			"vector_summary": summaryCandidateK,
			"vector_chunk":   chunkCandidateK,
		},
		"timing_ms": map[string]any{
			"total":          time.Since(searchStart).Milliseconds(),
			"fts":            ftsMS,
			"vector_total":   vecMS,
			"embed":          embedMS,
			"qdrant_summary": qSummaryMS,
			"qdrant_chunk":   qChunkMS,
		},
	}
	if strings.TrimSpace(vectorDiag) != "" {
		resp["vector_diag"] = vectorDiag
	}
	log.Printf(
		"[search.trace] q=%q mode=%s fts_only=%v total_ms=%d fts_ms=%d fts_total=%d fts_err=%q vec_enabled=%v vec_ms=%d embed_ms=%d qdrant_summary_ms=%d qdrant_chunk_ms=%d qdrant_summary_err=%q qdrant_chunk_err=%q vec_hits=%d fused_total=%d vector_diag=%q",
		truncate(q, 80), mode, ftsOnly,
		time.Since(searchStart).Milliseconds(),
		ftsMS, ftsTotal, truncate(errorString(ftsErr), 160),
		wantVector, vecMS, embedMS, qSummaryMS, qChunkMS,
		truncate(errorString(qdrantSummaryErr), 160), truncate(errorString(qdrantChunkErr), 160),
		len(vecHits), total, truncate(vectorDiag, 240),
	)
	return resp, nil
}

func errorString(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

type hit struct {
	FileID             string
	Path               string
	Name               string
	Score              float64
	VectorKind         string
	FromText           bool
	FromVector         bool
	LexicalMatch       bool
	ImageRefs          any
	OpsMeta            any
	ExactFields        any
	Cover              any
	IndexTier          string
	DeepIndexAvailable bool
}

func searchFTS(ctx context.Context, db *sql.DB, q string, limit, offset int, requesterUserID string, requesterTokens []string, exactFilters map[string]any) ([]hit, int, error) {
	if limit <= 0 {
		limit = 20
	}
	if limit > 200 {
		limit = 200
	}
	if offset < 0 {
		offset = 0
	}
	ftsQ := ftsQueryFromInput(q)
	if strings.TrimSpace(ftsQ) == "" {
		return nil, 0, fmt.Errorf("empty fts query")
	}

	filterSQL, filterArgs := buildExactFilterSQL(exactFilters)
	visSQL, visArgs := visibilityWhereSQL(requesterTokens, requesterUserID)
	var total int
	if err := db.QueryRowContext(ctx, `
SELECT COUNT(*)
FROM file_texts_fts ft
JOIN files f ON f.file_id = ft.file_id
LEFT JOIN file_texts t ON t.file_id = ft.file_id
WHERE file_texts_fts MATCH ? AND `+visSQL+filterSQL+`
`, append(append([]any{ftsQ}, visArgs...), filterArgs...)...).Scan(&total); err != nil {
		return nil, 0, err
	}
	// When OR matches nothing, try proximity (NEAR) across consecutive tokens — better for
	// multi-word headings than OR (which hits any single token anywhere).
	if total == 0 {
		if nearQ := querynorm.FTSNearChainClause(q, 0); nearQ != "" {
			var nearTotal int
			if err := db.QueryRowContext(ctx, `
SELECT COUNT(*)
FROM file_texts_fts ft
JOIN files f ON f.file_id = ft.file_id
LEFT JOIN file_texts t ON t.file_id = ft.file_id
WHERE file_texts_fts MATCH ? AND `+visSQL+filterSQL+`
`, append(append([]any{nearQ}, visArgs...), filterArgs...)...).Scan(&nearTotal); err == nil && nearTotal > 0 {
				ftsQ = nearQ
				total = nearTotal
			}
		}
	}
	if total == 0 {
		// Substring fallbacks (same chain for CJK + Latin): exact phrase LIKE → tokens joined by
		// '%' (handles broken headings / mixed scripts) → per-token AND on lower(blob).
		// Previously CJK queries returned immediately after the first LIKE, so flex + contains
		// never ran when the full phrase was not contiguous in content_text.
		qTrim := strings.TrimSpace(q)
		if qTrim != "" && utf8.RuneCountInString(qTrim) >= 2 {
			if h, n, err := searchLikeFallback(ctx, db, qTrim, limit, offset, requesterUserID, requesterTokens, exactFilters); err == nil && n > 0 {
				return h, n, nil
			}
			if parts := strings.Fields(qTrim); len(parts) >= 2 {
				flexLike := "%" + strings.Join(parts, "%") + "%"
				if h, n, err := searchLikeFallbackWithPattern(ctx, db, flexLike, limit, offset, requesterUserID, requesterTokens, exactFilters); err == nil && n > 0 {
					return h, n, nil
				}
			}
		}
		if toks := querynorm.TokensForContains(q); len(toks) >= 2 {
			h, n, err := searchMultiKeywordContains(ctx, db, toks, limit, offset, requesterUserID, requesterTokens, exactFilters)
			if err != nil {
				return nil, 0, err
			}
			if n > 0 {
				return h, n, nil
			}
		}
		return []hit{}, 0, nil
	}

	rows, err := db.QueryContext(ctx, `
SELECT ft.file_id, ft.path, COALESCE(f.name,''), COALESCE(t.image_refs_json,''), COALESCE(t.ops_meta_json,''), COALESCE(t.exact_fields_json,''), COALESCE(f.cover_json,''), -bm25(file_texts_fts) AS score
FROM file_texts_fts ft
JOIN files f ON f.file_id = ft.file_id
LEFT JOIN file_texts t ON t.file_id = ft.file_id
WHERE file_texts_fts MATCH ?
  AND `+visSQL+`
  `+filterSQL+`
ORDER BY score DESC
LIMIT ? OFFSET ?
`, append(append(append([]any{ftsQ}, visArgs...), filterArgs...), limit, offset)...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()

	out := make([]hit, 0, limit)
	for rows.Next() {
		var fileID, path, name string
		var imageRefsJSON, opsMetaJSON, exactFieldsJSON, coverJSON string
		var score float64
		if err := rows.Scan(&fileID, &path, &name, &imageRefsJSON, &opsMetaJSON, &exactFieldsJSON, &coverJSON, &score); err != nil {
			return nil, 0, err
		}
		var parsed any = []any{}
		if strings.TrimSpace(imageRefsJSON) != "" {
			var tmp any
			if err := json.Unmarshal([]byte(imageRefsJSON), &tmp); err == nil {
				parsed = tmp
			}
		}
		out = append(out, hit{
			FileID:       fileID,
			Path:         path,
			Name:         name,
			Score:        score,
			VectorKind:   "fts",
			FromText:     true,
			LexicalMatch: true,
			ImageRefs:    parsed,
			OpsMeta:      parseJSONString(opsMetaJSON),
			ExactFields:  parseJSONString(exactFieldsJSON),
			Cover:        parseJSONString(coverJSON),
		})
	}
	return out, total, rows.Err()
}

func searchLikeFallback(ctx context.Context, db *sql.DB, q string, limit, offset int, requesterUserID string, requesterTokens []string, exactFilters map[string]any) ([]hit, int, error) {
	return searchLikeFallbackWithPattern(ctx, db, "%"+q+"%", limit, offset, requesterUserID, requesterTokens, exactFilters)
}

// searchLikeFallbackWithPattern runs LIKE using a caller-built pattern (e.g. "%a%b%" for whitespace-flexible phrase match).
func searchLikeFallbackWithPattern(ctx context.Context, db *sql.DB, like string, limit, offset int, requesterUserID string, requesterTokens []string, exactFilters map[string]any) ([]hit, int, error) {
	if limit <= 0 {
		limit = 20
	}
	if limit > 200 {
		limit = 200
	}
	if offset < 0 {
		offset = 0
	}
	filterSQL, filterArgs := buildExactFilterSQL(exactFilters)
	visSQL, visArgs := visibilityWhereSQL(requesterTokens, requesterUserID)

	var total int
	if err := db.QueryRowContext(ctx, `
SELECT COUNT(*)
FROM file_texts t
JOIN files f ON f.file_id = t.file_id
WHERE (COALESCE(t.content_text,'') LIKE ? OR COALESCE(f.name,'') LIKE ? OR COALESCE(t.path,'') LIKE ?
   OR COALESCE(t.ops_meta_json,'') LIKE ? OR COALESCE(t.exact_fields_json,'') LIKE ?)
  AND `+visSQL+filterSQL+`
`, append(append([]any{like, like, like, like, like}, visArgs...), filterArgs...)...).Scan(&total); err != nil {
		return nil, 0, err
	}
	if total == 0 {
		return []hit{}, 0, nil
	}

	rows, err := db.QueryContext(ctx, `
SELECT t.file_id, t.path, COALESCE(f.name,''), COALESCE(t.image_refs_json,''), COALESCE(t.ops_meta_json,''), COALESCE(t.exact_fields_json,''), COALESCE(f.cover_json,'')
FROM file_texts t
JOIN files f ON f.file_id = t.file_id
WHERE (COALESCE(t.content_text,'') LIKE ? OR COALESCE(f.name,'') LIKE ? OR COALESCE(t.path,'') LIKE ?
   OR COALESCE(t.ops_meta_json,'') LIKE ? OR COALESCE(t.exact_fields_json,'') LIKE ?)
  AND `+visSQL+`
  `+filterSQL+`
ORDER BY t.updated_at DESC
LIMIT ? OFFSET ?
`, append(append(append([]any{like, like, like, like, like}, visArgs...), filterArgs...), limit, offset)...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()

	out := make([]hit, 0, limit)
	for rows.Next() {
		var fileID, path, name string
		var imageRefsJSON, opsMetaJSON, exactFieldsJSON, coverJSON string
		if err := rows.Scan(&fileID, &path, &name, &imageRefsJSON, &opsMetaJSON, &exactFieldsJSON, &coverJSON); err != nil {
			return nil, 0, err
		}
		var parsed any = []any{}
		if strings.TrimSpace(imageRefsJSON) != "" {
			var tmp any
			if err := json.Unmarshal([]byte(imageRefsJSON), &tmp); err == nil {
				parsed = tmp
			}
		}
		out = append(out, hit{
			FileID:       fileID,
			Path:         path,
			Name:         name,
			Score:        0.001,
			VectorKind:   "like",
			FromText:     true,
			LexicalMatch: true,
			ImageRefs:    parsed,
			OpsMeta:      parseJSONString(opsMetaJSON),
			ExactFields:  parseJSONString(exactFieldsJSON),
			Cover:        parseJSONString(coverJSON),
		})
	}
	return out, total, rows.Err()
}

// searchMultiKeywordContains requires every token to appear somewhere in text/json/name/path (case-insensitive).
func searchMultiKeywordContains(ctx context.Context, db *sql.DB, tokens []string, limit, offset int, requesterUserID string, requesterTokens []string, exactFilters map[string]any) ([]hit, int, error) {
	if limit <= 0 {
		limit = 20
	}
	if limit > 200 {
		limit = 200
	}
	if offset < 0 {
		offset = 0
	}
	seen := map[string]struct{}{}
	var uniq []string
	for _, t := range tokens {
		t = strings.TrimSpace(strings.ToLower(t))
		if t == "" {
			continue
		}
		if _, ok := seen[t]; ok {
			continue
		}
		seen[t] = struct{}{}
		uniq = append(uniq, t)
		if len(uniq) >= 12 {
			break
		}
	}
	if len(uniq) < 2 {
		return nil, 0, nil
	}
	filterSQL, filterArgs := buildExactFilterSQL(exactFilters)
	visSQL, visArgs := visibilityWhereSQL(requesterTokens, requesterUserID)
	blob := `lower(COALESCE(t.content_text,'') || ' ' || COALESCE(t.ops_meta_json,'') || ' ' || COALESCE(t.exact_fields_json,'') || ' ' || COALESCE(f.name,'') || ' ' || COALESCE(t.path,''))`
	var conds []string
	var tokArgs []any
	for _, t := range uniq {
		conds = append(conds, "instr("+blob+", ?) > 0")
		tokArgs = append(tokArgs, t)
	}
	whereAND := strings.Join(conds, " AND ")
	countSQL := `
SELECT COUNT(*)
FROM file_texts t
JOIN files f ON f.file_id = t.file_id
WHERE ` + visSQL + `
  AND ` + whereAND + filterSQL
	countArgs := append([]any{}, visArgs...)
	countArgs = append(countArgs, tokArgs...)
	countArgs = append(countArgs, filterArgs...)
	var total int
	if err := db.QueryRowContext(ctx, countSQL, countArgs...).Scan(&total); err != nil {
		return nil, 0, err
	}
	if total == 0 {
		return []hit{}, 0, nil
	}
	selectSQL := `
SELECT t.file_id, t.path, COALESCE(f.name,''), COALESCE(t.image_refs_json,''), COALESCE(t.ops_meta_json,''), COALESCE(t.exact_fields_json,''), COALESCE(f.cover_json,'')
FROM file_texts t
JOIN files f ON f.file_id = t.file_id
WHERE ` + visSQL + `
  AND ` + whereAND + filterSQL + `
ORDER BY t.updated_at DESC
LIMIT ? OFFSET ?
`
	qArgs := append([]any{}, visArgs...)
	qArgs = append(qArgs, tokArgs...)
	qArgs = append(qArgs, filterArgs...)
	qArgs = append(qArgs, limit, offset)
	rows, err := db.QueryContext(ctx, selectSQL, qArgs...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := make([]hit, 0, limit)
	for rows.Next() {
		var fileID, path, name string
		var imageRefsJSON, opsMetaJSON, exactFieldsJSON, coverJSON string
		if err := rows.Scan(&fileID, &path, &name, &imageRefsJSON, &opsMetaJSON, &exactFieldsJSON, &coverJSON); err != nil {
			return nil, 0, err
		}
		var parsed any = []any{}
		if strings.TrimSpace(imageRefsJSON) != "" {
			var tmp any
			if err := json.Unmarshal([]byte(imageRefsJSON), &tmp); err == nil {
				parsed = tmp
			}
		}
		out = append(out, hit{
			FileID:       fileID,
			Path:         path,
			Name:         name,
			Score:        0.002,
			VectorKind:   "contains",
			FromText:     true,
			LexicalMatch: true,
			ImageRefs:    parsed,
			OpsMeta:      parseJSONString(opsMetaJSON),
			ExactFields:  parseJSONString(exactFieldsJSON),
			Cover:        parseJSONString(coverJSON),
		})
	}
	return out, total, rows.Err()
}

// mergeSupplementalContentText appends vision-derived fields passed alongside content_text (image pipeline).
// doc-ocr upserts later use content_text_merge so OCR enriches instead of replacing earlier text.
func mergeSupplementalContentText(content string, input map[string]any) string {
	var parts []string
	if s := strings.TrimSpace(content); s != "" {
		parts = append(parts, s)
	}
	if s := strings.TrimSpace(readString(input, "image_global_embed_text")); s != "" {
		parts = append(parts, s)
	}
	if tags, ok := input["tags"].([]any); ok {
		var sb strings.Builder
		for _, t := range tags {
			ss, ok := t.(string)
			if !ok {
				continue
			}
			ss = strings.TrimSpace(ss)
			if ss == "" {
				continue
			}
			if sb.Len() > 0 {
				sb.WriteByte(' ')
			}
			sb.WriteString(ss)
		}
		if sb.Len() > 0 {
			parts = append(parts, sb.String())
		}
	}
	return strings.TrimSpace(strings.Join(parts, "\n"))
}

func normalizeContentTextSource(input map[string]any, content string) string {
	for _, key := range []string{"content_text_source", "text_source", "segment_source"} {
		if s := sanitizeSegmentSource(readString(input, key)); s != "" {
			return s
		}
	}
	if strings.TrimSpace(readString(input, "image_global_embed_text")) != "" {
		return "image_context"
	}
	if _, ok := input["tags"]; ok {
		return "tags"
	}
	if strings.TrimSpace(content) == "" {
		return "base_metadata"
	}
	if readBool(input, "content_text_merge") {
		return "supplemental"
	}
	return "primary"
}

func sanitizeSegmentSource(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	if s == "" {
		return ""
	}
	var b strings.Builder
	lastUnderscore := false
	for _, r := range s {
		ok := (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9')
		if ok {
			b.WriteRune(r)
			lastUnderscore = false
			continue
		}
		if r == '_' || r == '-' || r == '.' || r == ':' || r == '/' || r == ' ' {
			if !lastUnderscore && b.Len() > 0 {
				b.WriteByte('_')
				lastUnderscore = true
			}
		}
	}
	out := strings.Trim(b.String(), "_")
	if len(out) > 80 {
		out = out[:80]
		out = strings.TrimRight(out, "_")
	}
	return out
}

func normalizeSegmentStatus(s string) string {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "pending", "running", "done", "partial", "timeout", "failed", "skipped":
		return strings.ToLower(strings.TrimSpace(s))
	default:
		return "done"
	}
}

func segmentStatusCode(s string) int {
	switch normalizeSegmentStatus(s) {
	case "pending":
		return 1
	case "running":
		return 2
	case "done":
		return 3
	case "partial":
		return 4
	case "timeout":
		return 5
	case "failed":
		return 6
	case "skipped":
		return 7
	default:
		return 3
	}
}

func segmentStatusFromCode(code int) string {
	switch code {
	case 1:
		return "pending"
	case 2:
		return "running"
	case 3:
		return "done"
	case 4:
		return "partial"
	case 5:
		return "timeout"
	case 6:
		return "failed"
	case 7:
		return "skipped"
	default:
		return "done"
	}
}

func normalizeSegmentMetadataJSON(input map[string]any, source string) string {
	meta := map[string]any{"source": source}
	if raw, ok := input["content_text_meta"]; ok && raw != nil {
		if m := toMap(raw); len(m) > 0 {
			for k, v := range m {
				meta[k] = v
			}
		} else if s, ok := raw.(string); ok && strings.TrimSpace(s) != "" {
			meta["raw"] = strings.TrimSpace(s)
		}
	}
	if b, err := json.Marshal(meta); err == nil {
		return string(b)
	}
	return `{"source":"` + source + `"}`
}

func mergeSystemSegmentMetadata(raw string, fields map[string]any) string {
	meta := map[string]any{}
	if strings.TrimSpace(raw) != "" {
		if parsed := parseJSONString(raw); parsed != nil {
			if m, ok := parsed.(map[string]any); ok {
				for k, v := range m {
					meta[k] = v
				}
			}
		}
	}
	for k, v := range fields {
		if v == nil {
			continue
		}
		meta[k] = v
	}
	if b, err := json.Marshal(meta); err == nil {
		return string(b)
	}
	return raw
}

type textIndexPlan struct {
	Tier   string
	Deep   bool
	Reason string
}

func classifyTextIndexPlan(input map[string]any, path, content string) textIndexPlan {
	if readBool(input, "deep_index") || strings.EqualFold(readString(input, "index_depth"), "deep") {
		return textIndexPlan{Tier: "deep", Deep: true, Reason: "explicit_deep_index"}
	}
	switch strings.ToLower(strings.TrimSpace(readString(input, "index_tier"))) {
	case "deep":
		return textIndexPlan{Tier: "deep", Deep: true, Reason: "explicit_index_tier"}
	case "base", "summary", "summary_only":
		return textIndexPlan{Tier: "base", Deep: false, Reason: "explicit_base_tier"}
	}
	if readBool(input, "important") || readBool(input, "favorite") || readBool(input, "starred") || readBool(input, "pinned") {
		return textIndexPlan{Tier: "deep", Deep: true, Reason: "explicit_importance_signal"}
	}
	if score := toFloat(input["index_priority_score"]); score >= 60 {
		return textIndexPlan{Tier: "deep", Deep: true, Reason: "priority_score"}
	}
	if isImportantDocumentPath(path) && utf8.RuneCountInString(strings.TrimSpace(content)) >= 2000 {
		return textIndexPlan{Tier: "deep", Deep: true, Reason: "important_document_path"}
	}
	return textIndexPlan{Tier: "base", Deep: false, Reason: "default_summary_only"}
}

func isImportantDocumentPath(path string) bool {
	path = strings.ToLower(filepath.ToSlash(strings.TrimSpace(path)))
	if path == "" {
		return false
	}
	ext := strings.ToLower(filepath.Ext(path))
	switch ext {
	case ".md", ".markdown", ".txt", ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".go", ".py", ".js", ".ts", ".tsx", ".jsx", ".java", ".rs", ".swift", ".kt", ".sql":
	default:
		return false
	}
	importantDirs := []string{"/docs/", "/documents/", "/notes/", "/projects/", "/contracts/", "/knowledge/", "/kb/", "/work/"}
	for _, marker := range importantDirs {
		if strings.Contains(path, marker) {
			return true
		}
	}
	return false
}

func deepIndexReason(truncated bool) string {
	if truncated {
		return "text_truncated_by_storage_guard"
	}
	return ""
}

func aggregateTextSegments(ctx context.Context, tx *sql.Tx, fileID string) (string, []string, error) {
	rows, err := tx.QueryContext(ctx, `
SELECT source, COALESCE(content_text,''), status
FROM file_text_segments
WHERE file_id = ?
ORDER BY
  CASE source
    WHEN 'base_metadata' THEN 10
    WHEN 'primary' THEN 20
    WHEN 'native_text' THEN 25
    WHEN 'docx_fast' THEN 30
    WHEN 'dococr' THEN 40
    WHEN 'pdf_ocr' THEN 45
    WHEN 'image_ocr' THEN 50
    WHEN 'image_context' THEN 60
    WHEN 'video_ops' THEN 70
    WHEN 'legacy' THEN 90
    ELSE 80
  END,
  updated_at ASC,
  source ASC
`, fileID)
	if err != nil {
		return "", nil, err
	}
	defer rows.Close()

	var parts []string
	var sources []string
	for rows.Next() {
		var source, content string
		var statusCode int
		if err := rows.Scan(&source, &content, &statusCode); err != nil {
			return "", nil, err
		}
		status := segmentStatusFromCode(statusCode)
		if status == "failed" || status == "timeout" || status == "skipped" {
			continue
		}
		content = strings.TrimSpace(content)
		if content == "" {
			continue
		}
		duplicate := false
		for i, prev := range parts {
			if strings.Contains(prev, content) {
				duplicate = true
				break
			}
			if strings.Contains(content, prev) {
				parts[i] = content
				duplicate = true
				break
			}
		}
		if duplicate {
			sources = append(sources, source)
			continue
		}
		parts = append(parts, content)
		sources = append(sources, source)
	}
	if err := rows.Err(); err != nil {
		return "", nil, err
	}
	return strings.TrimSpace(strings.Join(parts, "\n\n")), sources, nil
}

// buildConcatRawBlob merges path, name, content_text with JSON string values for ops_meta / exact_fields (no FTS extras).
// path is duplicated here because file_texts_fts.path is UNINDEXED — MATCH does not scan it unless it appears in an indexed column.
func buildConcatRawBlob(path, name, content, opsMetaJSON, exactFieldsJSON string) string {
	var b strings.Builder
	for _, s := range []string{strings.TrimSpace(path), strings.TrimSpace(name), strings.TrimSpace(content)} {
		if s == "" {
			continue
		}
		if b.Len() > 0 {
			b.WriteByte(' ')
		}
		b.WriteString(s)
	}
	for _, extra := range []string{extractJSONValueStrings(opsMetaJSON), extractJSONValueStrings(exactFieldsJSON)} {
		if extra == "" {
			continue
		}
		if b.Len() > 0 {
			b.WriteByte(' ')
		}
		b.WriteString(extra)
	}
	return strings.TrimSpace(b.String())
}

// buildIndexedTextBlob builds the FTS blob: CJK token augmentation + Han-derived pinyin tokens.
func buildIndexedTextBlob(path, name, content, opsMetaJSON, exactFieldsJSON string) string {
	raw := buildConcatRawBlob(path, name, content, opsMetaJSON, exactFieldsJSON)
	out := querynorm.AugmentBlobForFTS(raw)
	if py := querynorm.AugmentPinyinForFTS(raw); py != "" {
		out = out + " " + py
	}
	return out
}

// buildEmbedSourceBlob is like buildIndexedTextBlob but omits pinyin markers so embeddings stay natural language.
func buildEmbedSourceBlob(path, name, content, opsMetaJSON, exactFieldsJSON string) string {
	raw := buildConcatRawBlob(path, name, content, opsMetaJSON, exactFieldsJSON)
	return querynorm.AugmentBlobForFTS(raw)
}

func extractJSONValueStrings(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" || raw == "{}" || raw == "[]" {
		return ""
	}
	var root any
	if err := json.Unmarshal([]byte(raw), &root); err != nil {
		return ""
	}
	var parts []string
	var walk func(any)
	walk = func(x any) {
		switch t := x.(type) {
		case string:
			s := strings.TrimSpace(t)
			if s != "" {
				parts = append(parts, s)
			}
		case []any:
			for _, it := range t {
				walk(it)
			}
		case map[string]any:
			for _, it := range t {
				walk(it)
			}
		}
	}
	walk(root)
	return strings.Join(parts, " ")
}

func normalizeImageRefsJSON(input map[string]any) string {
	if input == nil {
		return "[]"
	}
	if raw, ok := input["image_refs"]; ok {
		switch vv := raw.(type) {
		case []any:
			if b, err := json.Marshal(vv); err == nil {
				return string(b)
			}
		case string:
			if strings.TrimSpace(vv) != "" {
				return vv
			}
		}
	}
	if raw, ok := input["image_refs_json"]; ok {
		if s, ok2 := raw.(string); ok2 && strings.TrimSpace(s) != "" {
			return s
		}
	}
	return "[]"
}

func hasImageRefsInput(input map[string]any) bool {
	if input == nil {
		return false
	}
	if raw, ok := input["image_refs"]; ok && raw != nil {
		switch vv := raw.(type) {
		case []any:
			return true
		case string:
			return strings.TrimSpace(vv) != ""
		default:
			return true
		}
	}
	if raw, ok := input["image_refs_json"]; ok && raw != nil {
		if s, ok2 := raw.(string); ok2 {
			return strings.TrimSpace(s) != ""
		}
		return true
	}
	return false
}

func normalizeCoverJSON(input map[string]any) string {
	if input == nil {
		return "{}"
	}
	if raw, ok := input["cover"]; ok && raw != nil {
		if s, ok2 := raw.(string); ok2 && strings.TrimSpace(s) != "" {
			return s
		}
		return normalizeJSONField(raw)
	}
	if raw, ok := input["cover_json"]; ok && raw != nil {
		if s, ok2 := raw.(string); ok2 && strings.TrimSpace(s) != "" {
			return s
		}
		return normalizeJSONField(raw)
	}
	return "{}"
}

func hasCoverInput(input map[string]any) bool {
	if input == nil {
		return false
	}
	if raw, ok := input["cover"]; ok && raw != nil {
		if s, ok2 := raw.(string); ok2 {
			return strings.TrimSpace(s) != ""
		}
		return true
	}
	if raw, ok := input["cover_json"]; ok && raw != nil {
		if s, ok2 := raw.(string); ok2 {
			return strings.TrimSpace(s) != ""
		}
		return true
	}
	return false
}

func countImageRefs(imageRefsJSON string) int {
	imageRefsJSON = strings.TrimSpace(imageRefsJSON)
	if imageRefsJSON == "" || imageRefsJSON == "[]" {
		return 0
	}
	var v []any
	if err := json.Unmarshal([]byte(imageRefsJSON), &v); err != nil {
		return 0
	}
	return len(v)
}

var (
	textSearchImagePathRe = regexp.MustCompile(`(?i)\.(jpe?g|png|gif|webp|bmp|tiff?|heic|heif|avif|raw|dng|cr2|cr3|nef|arw|orf|rw2)$`)
	textSearchDocPathRe   = regexp.MustCompile(`(?i)\.(pdf|docx?|pptx?|xlsx?|rtf|md|txt)$`)
)

func textSearchEnvFloat(key string, def float64) float64 {
	s := strings.TrimSpace(os.Getenv(key))
	if s == "" {
		return def
	}
	v, err := strconv.ParseFloat(s, 64)
	if err != nil || v <= 0 {
		return def
	}
	return v
}

func normalizeTextSearchIntent(v string) string {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "semantic":
		return "semantic"
	case "identity":
		return "identity"
	case "image", "visual", "media", "photo":
		return "image"
	default:
		return "hybrid"
	}
}

// skipImageVectorDemotion mirrors gateway logic: only skip demotion when the caller
// explicitly asks for image-oriented results (intent or exact_filters), not from query keywords.
func skipImageVectorDemotion(intent string, exactFilters map[string]any) bool {
	switch strings.TrimSpace(intent) {
	case "identity", "image":
		return true
	}
	if readBool(exactFilters, "is_image") {
		return true
	}
	return false
}

func exactFieldsIsImage(v any) bool {
	m, ok := v.(map[string]any)
	if !ok {
		return false
	}
	x, ok := m["is_image"]
	if !ok {
		return false
	}
	switch t := x.(type) {
	case bool:
		return t
	case string:
		ts := strings.TrimSpace(t)
		return strings.EqualFold(ts, "true") || ts == "1"
	case float64:
		return t != 0
	default:
		return false
	}
}

// applyTextSearchModalityBias reduces vector-only scores for photo-like assets unless the
// client declared image/identity intent or filtered to is_image, and lightly boosts document
// paths when FTS missed.
func applyTextSearchModalityBias(intent string, exactFilters map[string]any, fused []hit, ftsTotal int) []hit {
	if len(fused) == 0 {
		return fused
	}
	skipDemote := skipImageVectorDemotion(intent, exactFilters)
	demote := textSearchEnvFloat("TEXT_SEARCH_IMAGE_VECTOR_SCORE_MULT", 0.28)
	docBoost := textSearchEnvFloat("TEXT_SEARCH_DOC_VECTOR_FTS_EMPTY_MULT", 1.2)
	if demote > 1 {
		demote = 1
	}
	out := make([]hit, len(fused))
	copy(out, fused)
	for i := range out {
		h := &out[i]
		p := strings.TrimSpace(h.Path)
		isImg := textSearchImagePathRe.MatchString(p) || exactFieldsIsImage(h.ExactFields)
		if !skipDemote && isImg && h.FromVector && !h.FromText {
			h.Score *= demote
			continue
		}
		if ftsTotal == 0 && textSearchDocPathRe.MatchString(p) && h.FromVector {
			h.Score *= docBoost
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Score > out[j].Score })
	return out
}

func filterWeakVectorOnlyHits(in []hit, ftsTotal int) []hit {
	if len(in) == 0 {
		return in
	}
	if os.Getenv("TEXT_SEARCH_VECTOR_MIN_SCORE_DISABLE") == "1" {
		return in
	}
	minScore := textSearchEnvFloat("TEXT_SEARCH_VECTOR_MIN_SCORE", 0.22)
	if ftsTotal == 0 {
		minScore = textSearchEnvFloat("TEXT_SEARCH_VECTOR_MIN_SCORE_FTS_EMPTY", 0.28)
	}
	if minScore <= 0 {
		return in
	}
	out := make([]hit, 0, len(in))
	for _, h := range in {
		if h.FromText || h.LexicalMatch || h.Score >= minScore {
			out = append(out, h)
		}
	}
	return out
}

func fuseRRF(vecHits, txtHits []hit) []hit {
	type agg struct {
		h   hit
		rrf float64
	}
	byID := map[string]*agg{}
	add := func(h hit, rank int, fromV, fromT bool) {
		if h.FileID == "" {
			return
		}
		a := byID[h.FileID]
		if a == nil {
			a = &agg{h: h}
			byID[h.FileID] = a
		}
		const k = 60.0
		a.rrf += 1.0 / (k + float64(rank))
		a.h.FromVector = a.h.FromVector || fromV
		a.h.FromText = a.h.FromText || fromT
		a.h.LexicalMatch = a.h.LexicalMatch || h.LexicalMatch
		if h.Score > a.h.Score {
			a.h.Score = h.Score
			a.h.Path = h.Path
			a.h.Name = h.Name
			a.h.VectorKind = h.VectorKind
		}
	}
	for i, h := range vecHits {
		add(h, i+1, true, false)
	}
	for i, h := range txtHits {
		add(h, i+1, false, true)
	}
	out := make([]hit, 0, len(byID))
	for _, a := range byID {
		a.h.Score = a.rrf
		out = append(out, a.h)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Score > out[j].Score })
	return out
}

func dedupBest(in []hit) []hit {
	best := map[string]hit{}
	for _, h := range in {
		if h.FileID == "" {
			continue
		}
		prev, ok := best[h.FileID]
		if !ok || h.Score > prev.Score {
			if ok {
				h.LexicalMatch = h.LexicalMatch || prev.LexicalMatch
			}
			best[h.FileID] = h
		} else if h.LexicalMatch && !prev.LexicalMatch {
			prev.LexicalMatch = true
			best[h.FileID] = prev
		}
	}
	out := make([]hit, 0, len(best))
	for _, h := range best {
		out = append(out, h)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Score > out[j].Score })
	return out
}

func ftsQueryFromInput(q string) string {
	q = strings.TrimSpace(q)
	if q == "" {
		return ""
	}
	return querynorm.FTSMatchClause(q)
}

func chunkText(s string, chunkChars, overlapChars, maxChunks int) []string {
	s = strings.TrimSpace(s)
	if s == "" || chunkChars <= 0 {
		return nil
	}
	if overlapChars < 0 {
		overlapChars = 0
	}
	step := chunkChars - overlapChars
	if step <= 0 {
		step = chunkChars
	}
	rs := []rune(s)
	out := []string{}
	for start := 0; start < len(rs); start += step {
		end := start + chunkChars
		if end > len(rs) {
			end = len(rs)
		}
		out = append(out, strings.TrimSpace(string(rs[start:end])))
		if end >= len(rs) {
			break
		}
		if maxChunks > 0 && len(out) >= maxChunks {
			break
		}
	}
	return out
}

func summarizeFallback(s string, maxChars int) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	s = strings.Join(strings.Fields(s), " ")
	return truncate(s, maxChars)
}

func truncate(s string, maxChars int) string {
	if maxChars <= 0 {
		return s
	}
	rs := []rune(s)
	if len(rs) <= maxChars {
		return s
	}
	return string(rs[:maxChars])
}

func truncateBytesUTF8(s string, maxBytes int) (string, bool) {
	if maxBytes <= 0 || len(s) <= maxBytes {
		return s, false
	}
	out := s[:maxBytes]
	for len(out) > 0 && !utf8.ValidString(out) {
		out = out[:len(out)-1]
	}
	return out, true
}

func fetchTextFromFileGateway(ctx context.Context, cfg Config, p, userID, bucket string, maxBytes int) ([]byte, error) {
	if strings.TrimSpace(cfg.FileGatewayBaseURL) == "" && strings.TrimSpace(cfg.FileGatewaySocket) == "" {
		return nil, fmt.Errorf("file_gateway_base_url/file_gateway_socket is empty")
	}
	if strings.TrimSpace(userID) == "" {
		return nil, fmt.Errorf("owner_user_id is required for file gateway read")
	}
	if maxBytes <= 0 {
		maxBytes = 4 * 1024 * 1024
	}
	reqBody := map[string]any{
		"path":   p,
		"offset": 0,
		"limit":  maxBytes,
	}
	rawReq, _ := json.Marshal(reqBody)
	callCtx, cancel := context.WithTimeout(ctx, time.Duration(maxInt(cfg.FileGatewayTimeoutMS, 3000))*time.Millisecond)
	defer cancel()
	u := strings.TrimRight(strings.TrimSpace(cfg.FileGatewayBaseURL), "/") + "/v1/files/read"
	if strings.TrimSpace(cfg.FileGatewaySocket) != "" {
		u = "http://unix/v1/files/read"
	}
	req, err := http.NewRequestWithContext(callCtx, http.MethodPost, u, bytes.NewReader(rawReq))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-NAS-User-Id", strings.TrimSpace(userID))
	if strings.TrimSpace(bucket) != "" {
		req.Header.Set("X-NAS-Storage-Bucket", strings.TrimSpace(bucket))
	}
	client := &http.Client{}
	if strings.TrimSpace(cfg.FileGatewaySocket) != "" {
		sp := strings.TrimSpace(cfg.FileGatewaySocket)
		client.Transport = &http.Transport{
			DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, "unix", sp)
			},
		}
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return nil, fmt.Errorf("file gateway status=%d body=%s", resp.StatusCode, strings.TrimSpace(string(b)))
	}
	var out struct {
		OK       bool   `json:"ok"`
		Encoding string `json:"encoding"`
		Content  string `json:"content"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return nil, err
	}
	if !out.OK {
		return nil, fmt.Errorf("file gateway responded ok=false")
	}
	if strings.ToLower(strings.TrimSpace(out.Encoding)) != "base64" {
		return nil, fmt.Errorf("unsupported file gateway encoding: %s", out.Encoding)
	}
	data, err := base64.StdEncoding.DecodeString(out.Content)
	if err != nil {
		return nil, err
	}
	if len(data) > maxBytes {
		return nil, fmt.Errorf("file gateway read exceeds max bytes")
	}
	return data, nil
}

func extractDOCXText(data []byte, maxBytes int) (string, error) {
	if len(data) == 0 {
		return "", nil
	}
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return "", err
	}
	wanted := map[string]bool{
		"word/document.xml":  true,
		"word/footnotes.xml": true,
		"word/endnotes.xml":  true,
		"word/comments.xml":  true,
	}
	for _, f := range zr.File {
		name := strings.ToLower(f.Name)
		if (strings.HasPrefix(name, "word/header") || strings.HasPrefix(name, "word/footer")) && strings.HasSuffix(name, ".xml") {
			wanted[f.Name] = true
		}
	}
	var parts []string
	appendText := func(s string) bool {
		s = strings.TrimSpace(s)
		if s == "" {
			return true
		}
		parts = append(parts, s)
		if maxBytes <= 0 {
			return true
		}
		return len(strings.Join(parts, "\n")) < maxBytes
	}
	for _, f := range zr.File {
		if !wanted[f.Name] {
			continue
		}
		rc, err := f.Open()
		if err != nil {
			return "", err
		}
		chunks, parseErr := collectDOCXXMLText(rc)
		_ = rc.Close()
		if parseErr != nil {
			return "", parseErr
		}
		for _, ch := range chunks {
			if !appendText(ch) {
				out := strings.Join(parts, "\n")
				out, _ = truncateBytesUTF8(out, maxBytes)
				return out, nil
			}
		}
	}
	out := strings.Join(parts, "\n")
	out, _ = truncateBytesUTF8(out, maxBytes)
	return out, nil
}

func collectDOCXXMLText(r io.Reader) ([]string, error) {
	dec := xml.NewDecoder(r)
	var paragraphs []string
	var cur strings.Builder
	inText := false
	flush := func() {
		s := strings.TrimSpace(cur.String())
		if s != "" {
			paragraphs = append(paragraphs, s)
		}
		cur.Reset()
	}
	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "t":
				inText = true
			case "tab":
				cur.WriteByte('\t')
			case "br", "cr":
				cur.WriteByte('\n')
			}
		case xml.CharData:
			if inText {
				cur.Write([]byte(t))
			}
		case xml.EndElement:
			switch t.Name.Local {
			case "t":
				inText = false
			case "p":
				flush()
			}
		}
	}
	flush()
	return paragraphs, nil
}

func ensureQdrantCollection(ctx context.Context, cfg Config, kind string, dim int) error {
	if strings.TrimSpace(cfg.QdrantURL) == "" || dim <= 0 {
		return nil
	}
	cacheKey := qdrantCollectionName(cfg, kind) + "|" + strconv.Itoa(dim)
	if _, ok := qdrantCollectionEnsureCache.Load(cacheKey); ok {
		return nil
	}
	body := map[string]any{
		"vectors": map[string]any{
			"size":     dim,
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
	raw, status, err := qdrantRequest(ctx, cfg, http.MethodPut, "/collections/"+qdrantCollectionName(cfg, kind), body)
	if err != nil {
		return err
	}
	if status < 200 || status >= 300 {
		if status != http.StatusConflict {
			msg := strings.TrimSpace(string(raw))
			if len(msg) > 280 {
				msg = msg[:280]
			}
			if msg != "" {
				return fmt.Errorf("status=%d %s", status, msg)
			}
			return fmt.Errorf("status=%d", status)
		}
	}
	if err := ensureQdrantPayloadIndexes(ctx, cfg, kind); err != nil {
		return err
	}
	qdrantCollectionEnsureCache.Store(cacheKey, true)
	return nil
}

func qdrantCollectionName(cfg Config, kind string) string {
	prefix := strings.TrimSpace(cfg.QdrantCollectionPrefix)
	if prefix == "" {
		prefix = "txtidx"
	}
	kind = strings.TrimSpace(kind)
	if kind == "" {
		kind = "text"
	}
	return prefix + "_" + kind
}

func textVectorKinds() []string {
	return []string{"text_summary", "text_chunk"}
}

func qdrantUpsert(ctx context.Context, cfg Config, kind string, id string, vector []float64, payload map[string]any) error {
	if strings.TrimSpace(cfg.QdrantURL) == "" {
		return nil
	}
	body := map[string]any{
		"points": []map[string]any{
			{
				"id":      id,
				"vector":  vector,
				"payload": payload,
			},
		},
	}
	raw, status, err := qdrantRequest(ctx, cfg, http.MethodPut, "/collections/"+qdrantCollectionName(cfg, kind)+"/points", body)
	if err != nil {
		return err
	}
	if status < 200 || status >= 300 {
		msg := strings.TrimSpace(string(raw))
		if len(msg) > 420 {
			msg = msg[:420]
		}
		if msg != "" {
			return fmt.Errorf("qdrant upsert status=%d: %s", status, msg)
		}
		return fmt.Errorf("qdrant upsert status=%d", status)
	}
	return nil
}

func (s *server) deleteTextVectors(ctx context.Context, fileID string) (bool, []string) {
	if strings.TrimSpace(s.cfg.QdrantURL) == "" {
		return false, nil
	}
	sent := false
	var errs []string
	for _, kind := range textVectorKinds() {
		if err := qdrantDeleteByFileID(ctx, s.cfg, kind, fileID); err != nil {
			errs = append(errs, kind+": "+truncate(err.Error(), 240))
			continue
		}
		sent = true
	}
	return sent, errs
}

func qdrantDeleteByFileID(ctx context.Context, cfg Config, kind, fileID string) error {
	if strings.TrimSpace(cfg.QdrantURL) == "" {
		return nil
	}
	body := map[string]any{
		"filter": map[string]any{
			"must": []map[string]any{
				{"key": "file_id", "match": map[string]any{"value": fileID}},
			},
		},
	}
	raw, status, err := qdrantRequest(ctx, cfg, http.MethodPost, "/collections/"+qdrantCollectionName(cfg, kind)+"/points/delete?wait=true", body)
	if err != nil {
		return err
	}
	if status == http.StatusNotFound {
		return nil
	}
	if status < 200 || status >= 300 {
		msg := strings.TrimSpace(string(raw))
		if len(msg) > 300 {
			msg = msg[:300]
		}
		if msg != "" {
			return fmt.Errorf("qdrant delete status=%d: %s", status, msg)
		}
		return fmt.Errorf("qdrant delete status=%d", status)
	}
	return nil
}

func ensureQdrantPayloadIndexes(ctx context.Context, cfg Config, kind string) error {
	for _, idx := range []struct {
		field  string
		schema string
	}{
		{field: "file_id", schema: "keyword"},
		{field: "owner_user_id", schema: "keyword"},
		{field: "is_public", schema: "bool"},
		{field: "visibility_tokens", schema: "keyword"},
		{field: "acl_epoch", schema: "integer"},
		{field: "vector_kind", schema: "keyword"},
		{field: "index_tier", schema: "keyword"},
	} {
		body := map[string]any{
			"field_name":   idx.field,
			"field_schema": idx.schema,
		}
		raw, status, err := qdrantRequest(ctx, cfg, http.MethodPut, "/collections/"+qdrantCollectionName(cfg, kind)+"/index", body)
		if err != nil {
			return err
		}
		if status >= 200 && status < 300 || status == http.StatusConflict {
			continue
		}
		msg := strings.TrimSpace(string(raw))
		if len(msg) > 280 {
			msg = msg[:280]
		}
		if msg != "" {
			return fmt.Errorf("payload index %s status=%d %s", idx.field, status, msg)
		}
		return fmt.Errorf("payload index %s status=%d", idx.field, status)
	}
	return nil
}

func qdrantSearch(ctx context.Context, cfg Config, kind string, vector []float64, limit int, requesterUserID string, requesterTokens []string, exactFilters map[string]any) ([]hit, error) {
	if strings.TrimSpace(cfg.QdrantURL) == "" {
		return nil, nil
	}
	if limit <= 0 {
		limit = 20
	}
	body := map[string]any{
		"vector":       vector,
		"limit":        limit,
		"with_payload": true,
	}
	requesterUserID = strings.TrimSpace(requesterUserID)
	body["filter"] = map[string]any{
		"must":   buildQdrantExactMust(exactFilters),
		"should": qdrantVisibilityShould(requesterTokens, requesterUserID),
	}
	raw, status, err := qdrantRequest(ctx, cfg, http.MethodPost, "/collections/"+qdrantCollectionName(cfg, kind)+"/points/search", body)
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
	out := make([]hit, 0, len(resultArr))
	for _, item := range resultArr {
		m, ok := item.(map[string]any)
		if !ok {
			continue
		}
		payload, _ := m["payload"].(map[string]any)
		if payload == nil {
			payload = map[string]any{}
		}
		fileID := strings.TrimSpace(asString(payload["file_id"]))
		out = append(out, hit{
			FileID:             fileID,
			Path:               strings.TrimSpace(asString(payload["path"])),
			Name:               strings.TrimSpace(asString(payload["name"])),
			Score:              toFloat(m["score"]),
			VectorKind:         strings.TrimSpace(asString(payload["vector_kind"])),
			FromVector:         true,
			OpsMeta:            payload["ops_meta"],
			ExactFields:        payload["exact_fields"],
			Cover:              payload["cover"],
			IndexTier:          strings.TrimSpace(asString(payload["index_tier"])),
			DeepIndexAvailable: readBool(payload, "deep_index_available"),
		})
	}
	return out, nil
}

func (s *server) updateVisibility(ctx context.Context, input map[string]any) (map[string]any, error) {
	fileID := strings.TrimSpace(readString(input, "file_id"))
	if fileID == "" {
		fileID = strings.TrimSpace(readString(input, "asset_id"))
	}
	if fileID == "" {
		return nil, fmt.Errorf("file_id (or asset_id) required")
	}
	ownerUserID := strings.TrimSpace(readString(input, "owner_user_id"))
	isPublic := readBool(input, "is_public")
	aclEpoch := readInt64(input, "acl_epoch")
	var existingPath string
	_ = s.db.QueryRowContext(ctx, `SELECT COALESCE(path,'') FROM files WHERE file_id=?`, fileID).Scan(&existingPath)
	visibilityTokens := normalizeVisibilityTokens(ownerUserID, existingPath, isPublic, readStringList(input, "visibility_tokens"))
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `UPDATE files SET owner_user_id=?, is_public=?, acl_epoch=?, updated_at=unixepoch() WHERE file_id=?`, ownerUserID, boolToInt(isPublic), aclEpoch, fileID); err != nil {
		return nil, err
	}
	if err := replaceVisibilityTokens(ctx, tx, fileID, visibilityTokens); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	for _, kind := range textVectorKinds() {
		_ = qdrantSetPayloadByFileID(ctx, s.cfg, kind, fileID, ownerUserID, isPublic, visibilityTokens, aclEpoch)
	}
	return map[string]any{
		"file_id":           fileID,
		"owner_user_id":     ownerUserID,
		"is_public":         isPublic,
		"visibility_tokens": visibilityTokens,
		"acl_epoch":         aclEpoch,
		"updated":           true,
	}, nil
}

func qdrantSetPayloadByFileID(ctx context.Context, cfg Config, kind, fileID, ownerUserID string, isPublic bool, visibilityTokens []string, aclEpoch int64) error {
	if strings.TrimSpace(cfg.QdrantURL) == "" {
		return nil
	}
	body := map[string]any{
		"payload": map[string]any{
			"owner_user_id":     ownerUserID,
			"is_public":         isPublic,
			"visibility_tokens": visibilityTokens,
			"acl_epoch":         aclEpoch,
		},
		"filter": map[string]any{
			"must": []map[string]any{
				{"key": "file_id", "match": map[string]any{"value": fileID}},
			},
		},
	}
	_, status, err := qdrantRequest(ctx, cfg, http.MethodPost, "/collections/"+qdrantCollectionName(cfg, kind)+"/points/payload", body)
	if err != nil {
		return err
	}
	if status < 200 || status >= 300 {
		return fmt.Errorf("qdrant set payload status=%d", status)
	}
	return nil
}

func qdrantCount(ctx context.Context, cfg Config, kind string) (int, error) {
	if strings.TrimSpace(cfg.QdrantURL) == "" {
		return 0, nil
	}
	raw, status, err := qdrantRequest(ctx, cfg, http.MethodPost, "/collections/"+qdrantCollectionName(cfg, kind)+"/points/count", map[string]any{
		"exact": true,
	})
	if err != nil {
		return 0, err
	}
	if status < 200 || status >= 300 {
		return 0, fmt.Errorf("qdrant count status=%d", status)
	}
	var resp map[string]any
	if err := json.Unmarshal(raw, &resp); err != nil {
		return 0, err
	}
	result, _ := resp["result"].(map[string]any)
	if result == nil {
		return 0, nil
	}
	return int(toFloat(result["count"])), nil
}

func qdrantRequest(ctx context.Context, cfg Config, method string, p string, body map[string]any) ([]byte, int, error) {
	base := strings.TrimRight(strings.TrimSpace(cfg.QdrantURL), "/")
	if base == "" {
		return nil, 0, fmt.Errorf("qdrant_url is empty")
	}
	var r io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		r = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, base+p, r)
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	if strings.TrimSpace(cfg.QdrantAPIKey) != "" {
		req.Header.Set("api-key", strings.TrimSpace(cfg.QdrantAPIKey))
	}
	client := &http.Client{Timeout: time.Duration(maxInt(cfg.RequestTimeoutMS, 3000)) * time.Millisecond}
	resp, err := client.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	return raw, resp.StatusCode, nil
}

func embedOpenAICompatible(ctx context.Context, cfg Config, text string) ([]float64, error) {
	base := strings.TrimRight(strings.TrimSpace(cfg.EmbeddingsBaseURL), "/")
	if base == "" {
		return nil, fmt.Errorf("embeddings_base_url is required")
	}
	text = strings.TrimSpace(text)
	if text == "" {
		return nil, fmt.Errorf("empty embedding input")
	}
	endpoint := strings.TrimSuffix(base, "/v1")
	url := strings.TrimRight(endpoint, "/") + "/v1/embeddings"
	// Omit model: NAS AI gateway resolves embed task model server-side (task_model / routing).
	payload := map[string]any{"input": text}
	raw, _ := json.Marshal(payload)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	req.Header.Set("content-type", "application/json")
	if strings.TrimSpace(cfg.EmbeddingsAPIKey) != "" {
		req.Header.Set("authorization", "Bearer "+strings.TrimSpace(cfg.EmbeddingsAPIKey))
	}
	client := &http.Client{Timeout: time.Duration(maxInt(cfg.RequestTimeoutMS, 3000)) * time.Millisecond}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("embeddings http %d: %s", resp.StatusCode, truncate(string(body), 400))
	}
	var parsed map[string]any
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, err
	}
	var emb []any
	if data, _ := parsed["data"].([]any); len(data) > 0 {
		item, _ := data[0].(map[string]any)
		emb, _ = item["embedding"].([]any)
	}
	if len(emb) == 0 {
		emb, _ = parsed["embedding"].([]any)
	}
	if len(emb) == 0 {
		return nil, fmt.Errorf("embeddings: empty data")
	}
	out := make([]float64, 0, len(emb))
	for _, it := range emb {
		switch n := it.(type) {
		case float64:
			out = append(out, n)
		case int:
			out = append(out, float64(n))
		case int64:
			out = append(out, float64(n))
		}
	}
	return out, nil
}

func stablePointID(key string) string {
	// Qdrant REST API accepts point IDs as uint64 or UUID strings only — arbitrary strings return 400.
	key = strings.TrimSpace(key)
	if key == "" {
		key = "_"
	}
	return uuid.NewSHA1(uuid.NameSpaceURL, []byte("nas.turn/text-index/v1|"+key)).String()
}

func loadConfig(path string) (Config, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return Config{}, err
	}
	var c Config
	if err := json.Unmarshal(raw, &c); err != nil {
		return Config{}, err
	}
	return c, nil
}

func applyModuleConfig(cfg *Config) error {
	if cfg == nil {
		return nil
	}
	if strings.TrimSpace(cfg.ConfigModule) == "" {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	m, err := configcenter.FetchMergedModuleConfigFromGateway(
		ctx,
		cfg.GatewayConfigURL,
		cfg.ConfigModule,
		5*time.Second,
	)
	if err != nil {
		return err
	}
	baseRaw, _ := json.Marshal(cfg)
	var base map[string]any
	if err := json.Unmarshal(baseRaw, &base); err != nil {
		return err
	}
	configcenter.MergeConfigMapNonEmpty(m, base)
	raw, _ := json.Marshal(m)
	var merged Config
	if err := json.Unmarshal(raw, &merged); err != nil {
		return err
	}
	if strings.TrimSpace(merged.ConfigModule) == "" {
		merged.ConfigModule = cfg.ConfigModule
	}
	*cfg = merged
	return nil
}

func applyGatewayPaths(cfg *Config) {
	if cfg == nil {
		return
	}
	url, _, ok := gatewaycfg.ResolvePaths(cfg.GatewayConfigURL, cfg.RequestTimeoutMS, "text-index", log.Printf)
	cfg.GatewayConfigURL = url
	if _, selfRef, found := gatewaycfg.ResolveModuleRef(cfg.GatewayConfigURL, cfg.RequestTimeoutMS, "text-index", "text-index-module", log.Printf); found {
		if strings.TrimSpace(selfRef.SocketPath) != "" {
			cfg.ListenUnixSocket = strings.TrimSpace(selfRef.SocketPath)
		}
	}
	if !ok {
		return
	}
	if _, mod, found := gatewaycfg.ResolveModuleRef(cfg.GatewayConfigURL, cfg.RequestTimeoutMS, "text-index", "file-gateway-module", log.Printf); found {
		if strings.TrimSpace(cfg.FileGatewaySocket) == "" {
			cfg.FileGatewayBaseURL = strings.TrimSpace(mod.BaseURL)
			cfg.FileGatewaySocket = strings.TrimSpace(mod.SocketPath)
			if mod.TimeoutMS > 0 {
				cfg.FileGatewayTimeoutMS = mod.TimeoutMS
			}
		} else if strings.TrimSpace(cfg.FileGatewayBaseURL) == "" {
			cfg.FileGatewayBaseURL = strings.TrimSpace(mod.BaseURL)
		}
	}
}

func writeInvoke(w http.ResponseWriter, resp InvokeResponse) {
	w.Header().Set("content-type", "application/json")
	_ = json.NewEncoder(w).Encode(resp)
}

func moduleInput(input map[string]any) map[string]any {
	if input == nil {
		return map[string]any{}
	}
	v, ok := input["input"]
	if !ok {
		return input
	}
	inner, ok := v.(map[string]any)
	if !ok || inner == nil {
		return input
	}
	return inner
}

func readString(m map[string]any, k string) string {
	if m == nil {
		return ""
	}
	v, _ := m[k]
	s, _ := v.(string)
	return strings.TrimSpace(s)
}

func readInt(m map[string]any, k string) int {
	if m == nil {
		return 0
	}
	v, ok := m[k]
	if !ok {
		return 0
	}
	switch n := v.(type) {
	case float64:
		return int(n)
	case int:
		return n
	default:
		return 0
	}
}

func searchCandidateK(input map[string]any, key string, configured, minimum, maximum int) int {
	v := readInt(input, key)
	if v <= 0 {
		v = configured
	}
	if v < minimum {
		v = minimum
	}
	if maximum > 0 && v > maximum {
		v = maximum
	}
	return v
}

func readBool(m map[string]any, k string) bool {
	if m == nil {
		return false
	}
	v, ok := m[k]
	if !ok {
		return false
	}
	switch b := v.(type) {
	case bool:
		return b
	case string:
		return strings.EqualFold(strings.TrimSpace(b), "true") || strings.TrimSpace(b) == "1"
	case float64:
		return b != 0
	case int:
		return b != 0
	default:
		return false
	}
}

func boolToInt(v bool) int {
	if v {
		return 1
	}
	return 0
}

func normalizeJSONField(v any) string {
	if v == nil {
		return ""
	}
	raw, err := json.Marshal(v)
	if err != nil {
		return ""
	}
	return string(raw)
}

func parseJSONString(s string) any {
	s = strings.TrimSpace(s)
	if s == "" {
		return nil
	}
	var out any
	if err := json.Unmarshal([]byte(s), &out); err != nil {
		return nil
	}
	return out
}

func toMap(v any) map[string]any {
	m, _ := v.(map[string]any)
	if m == nil {
		return map[string]any{}
	}
	return m
}

func buildExactFilterSQL(exactFilters map[string]any) (string, []any) {
	if len(exactFilters) == 0 {
		return "", nil
	}
	parts := make([]string, 0, len(exactFilters))
	args := make([]any, 0, len(exactFilters))
	for k, v := range exactFilters {
		key := safeJSONKey(k)
		if key == "" {
			continue
		}
		parts = append(parts, fmt.Sprintf("json_extract(t.exact_fields_json, '$.%s') = ?", key))
		args = append(args, v)
	}
	if len(parts) == 0 {
		return "", nil
	}
	return " AND " + strings.Join(parts, " AND "), args
}

func buildQdrantExactMust(exactFilters map[string]any) []map[string]any {
	out := make([]map[string]any, 0, len(exactFilters))
	for k, v := range exactFilters {
		key := safeJSONKey(k)
		if key == "" {
			continue
		}
		out = append(out, map[string]any{
			"key": "exact_fields." + key,
			"match": map[string]any{
				"value": v,
			},
		})
	}
	return out
}

func safeJSONKey(k string) string {
	k = strings.TrimSpace(k)
	if k == "" {
		return ""
	}
	for _, r := range k {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' {
			continue
		}
		return ""
	}
	return k
}

func asString(v any) string {
	s, _ := v.(string)
	return s
}

func pooledQueryVector(input map[string]any) []float64 {
	qv, _ := input["query_vectors"].(map[string]any)
	for _, k := range []string{"text_summary", "text_chunk", "object", "image_global"} {
		if vec := jsonFloatVector(qv[k]); len(vec) > 0 {
			return vec
		}
	}
	return nil
}

func vectorSearchQueryPhrases(q string) []string {
	q = strings.TrimSpace(q)
	if q == "" {
		return nil
	}
	seen := map[string]struct{}{}
	var out []string
	add := func(s string) {
		s = strings.TrimSpace(strings.Join(strings.Fields(s), " "))
		if s == "" {
			return
		}
		if _, ok := seen[s]; ok {
			return
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	add(q)
	add(strings.ToLower(q))
	if aux := querynorm.EmbedAuxPhrase(q); aux != "" {
		add(aux)
	}
	if querynorm.ContainsCJK(q) {
		add("A photo depicting " + q)
		add("这是一张关于" + q + "的图片")
	}
	for _, br := range querynorm.EmbedBridgePhrases(q) {
		add(br)
	}
	if len(out) > 12 {
		return out[:12]
	}
	return out
}

// embedQueryMeanPooled embeds multiple phrase variants and mean-pools (L2 normalized).
func embedQueryMeanPooled(ctx context.Context, cfg Config, q string) ([]float64, error) {
	phrases := vectorSearchQueryPhrases(q)
	if len(phrases) == 0 {
		return nil, fmt.Errorf("empty query phrases")
	}
	var vecs [][]float64
	for _, p := range phrases {
		v, err := embedOpenAICompatible(ctx, cfg, p)
		if err != nil {
			return nil, err
		}
		if len(v) > 0 {
			vecs = append(vecs, v)
		}
	}
	if len(vecs) == 0 {
		return nil, fmt.Errorf("no embeddings")
	}
	return meanPoolVectorsL2(vecs), nil
}

func meanPoolVectorsL2(vs [][]float64) []float64 {
	if len(vs) == 0 {
		return nil
	}
	dim := len(vs[0])
	if dim == 0 {
		return nil
	}
	out := make([]float64, dim)
	n := 0.0
	for _, v := range vs {
		if len(v) != dim {
			continue
		}
		for i := range v {
			out[i] += v[i]
		}
		n++
	}
	if n == 0 {
		return nil
	}
	for i := range out {
		out[i] /= n
	}
	// L2 normalize for cosine-friendly distance.
	var norm float64
	for _, x := range out {
		norm += x * x
	}
	if norm > 0 {
		norm = math.Sqrt(norm)
		for i := range out {
			out[i] /= norm
		}
	}
	return out
}

func jsonFloatVector(v any) []float64 {
	switch arr := v.(type) {
	case []float64:
		return arr
	case []any:
		out := make([]float64, 0, len(arr))
		for _, it := range arr {
			switch n := it.(type) {
			case float64:
				out = append(out, n)
			case int:
				out = append(out, float64(n))
			case int64:
				out = append(out, float64(n))
			}
		}
		return out
	default:
		return nil
	}
}

func toFloat(v any) float64 {
	switch n := v.(type) {
	case float64:
		return n
	case int:
		return float64(n)
	default:
		return 0
	}
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func init() {
	if _, err := os.Stat("./configs/config.json"); err == nil {
		return
	}
	_ = os.Chdir(filepath.Dir(os.Args[0]))
}
