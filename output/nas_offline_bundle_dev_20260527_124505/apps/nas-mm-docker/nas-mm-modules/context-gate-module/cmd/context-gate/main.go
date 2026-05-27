package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"flag"
	"fmt"
	"image"
	_ "image/gif"
	"image/jpeg"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync/atomic"
	"time"

	"gateway-config-common/configcenter"
	"gateway-config-common/gatewaycfg"

	"github.com/seaweedfs/goexif/exif"
	_ "golang.org/x/image/tiff"
	_ "golang.org/x/image/webp"
)

type Config struct {
	ConfigModule          string   `json:"config_module"`
	ListenAddr            string   `json:"listen_addr"`
	ListenUnixSocket      string   `json:"listen_unix_socket"`
	LogLevel              string   `json:"log_level"`
	GatewayConfigURL      string   `json:"gateway_config_url"`
	LLMChatURL            string   `json:"llm_chat_url"`
	LLMAPIKey             string   `json:"llm_api_key"`
	LLMChatModel          string   `json:"llm_chat_model"`
	LLMVisionModel        string   `json:"llm_vision_model"`
	RequestTimeoutMS      int      `json:"request_timeout_ms"`
	CompletionCallbackURL string   `json:"completion_callback_url"`
	LLMVisionEnabled      bool     `json:"llm_vision_enabled"`
	LLMVisionMaxImageMB   int      `json:"llm_vision_max_image_mb"`
	LLMVisionMaxEdge      int      `json:"llm_vision_max_edge"`
	LLMVisionJPEGQuality  int      `json:"llm_vision_jpeg_quality"`
	RAGIngestExtWhitelist []string `json:"rag_ingest_ext_whitelist"`
	RAGImagePathKeywords  []string `json:"rag_image_path_keywords"`
	RAGImageTagKeywords   []string `json:"rag_image_tag_keywords"`
	FileGatewayBaseURL    string   `json:"file_gateway_base_url"`
	FileGatewaySocket     string   `json:"file_gateway_socket"`
	FileGatewayTimeoutMS  int      `json:"file_gateway_timeout_ms"`
}

type InvokeRequest struct {
	Action string         `json:"action"`
	Input  map[string]any `json:"input"`
}

type InvokeResponse struct {
	OK     bool           `json:"ok"`
	Output map[string]any `json:"output,omitempty"`
	Error  string         `json:"error,omitempty"`
	TaskID string         `json:"task_id,omitempty"`
}

var runtimeLogLevel atomic.Value
var nextLogLevelSyncUnix atomic.Int64
var logLevelSyncInFlight atomic.Int32

var supportedImageExts = map[string]struct{}{
	".jpg": {}, ".jpeg": {}, ".png": {}, ".webp": {}, ".gif": {}, ".bmp": {},
	".tif": {}, ".tiff": {}, ".heic": {}, ".heif": {}, ".avif": {}, ".raw": {},
	".dng": {}, ".cr2": {}, ".cr3": {}, ".nef": {}, ".arw": {}, ".orf": {}, ".rw2": {},
}

var supportedVideoExts = map[string]struct{}{
	".mp4": {}, ".mkv": {}, ".mov": {}, ".avi": {}, ".m4v": {}, ".webm": {},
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
	if lv, ok, err := fetchGatewayLogLevel(cfg.GatewayConfigURL, cfg.RequestTimeoutMS); ok {
		cfg.LogLevel = lv
		log.Printf("context-gate-module log_level from gateway config: %s", cfg.LogLevel)
	} else if err != nil {
		log.Printf("context-gate-module gateway log_level fetch failed, keep module config: %v", err)
	}
	if strings.TrimSpace(cfg.LogLevel) == "" {
		log.Fatalf("log_level is required")
	}
	setRuntimeLogLevel(cfg.LogLevel)
	log.Printf("context-gate-module effective log_level=%s", cfg.LogLevel)
	if !cfg.LLMVisionEnabled {
		log.Fatalf("llm_vision_enabled must be true")
	}
	if cfg.LLMVisionMaxImageMB <= 0 {
		log.Fatalf("llm_vision_max_image_mb must be > 0")
	}
	if cfg.LLMVisionMaxEdge <= 0 {
		log.Fatalf("llm_vision_max_edge must be > 0")
	}
	if cfg.LLMVisionJPEGQuality <= 0 {
		log.Fatalf("llm_vision_jpeg_quality must be > 0")
	}
	if cfg.LLMVisionJPEGQuality > 95 {
		cfg.LLMVisionJPEGQuality = 95
	}
	if cfg.FileGatewayTimeoutMS <= 0 {
		log.Fatalf("file_gateway_timeout_ms must be > 0")
	}
	if _, selfRef, found := gatewaycfg.ResolveModuleRef(cfg.GatewayConfigURL, cfg.RequestTimeoutMS, "context-gate", "context-gate-module", log.Printf); found {
		if strings.TrimSpace(selfRef.SocketPath) != "" {
			cfg.ListenUnixSocket = strings.TrimSpace(selfRef.SocketPath)
		}
	}
	// Prefer file_gateway_* from gateway merged module JSON (nas-config–derived); registry is fallback only.
	if _, mod, found := gatewaycfg.ResolveModuleRef(cfg.GatewayConfigURL, cfg.RequestTimeoutMS, "context-gate", "file-gateway-module", log.Printf); found {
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
	if strings.TrimSpace(cfg.ListenUnixSocket) == "" {
		log.Fatalf("listen_unix_socket is required (socket-only module: context-gate-module)")
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "service": "context-gate-module"})
	})
	mux.HandleFunc("/capabilities", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok": true,
			"capabilities": []string{
				"context.extract.full",
			},
			"delivery": []string{"invoke"},
		})
	})
	mux.HandleFunc("/invoke", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var req InvokeRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeInvoke(w, InvokeResponse{OK: false, Error: "invalid json"})
			return
		}
		if strings.TrimSpace(req.Action) != "context.extract.full" {
			writeInvoke(w, InvokeResponse{OK: false, Error: "unsupported action"})
			return
		}
		out, err := extractContext(cfg, moduleInput(req.Input))
		if err != nil {
			writeInvoke(w, InvokeResponse{OK: false, Error: err.Error()})
			return
		}
		writeInvoke(w, InvokeResponse{OK: true, Output: out})
	})
	mux.HandleFunc("/enqueue", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var req InvokeRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeInvoke(w, InvokeResponse{OK: false, Error: "invalid json"})
			return
		}
		if strings.TrimSpace(req.Action) != "context.extract.full" {
			writeInvoke(w, InvokeResponse{OK: false, Error: "unsupported action"})
			return
		}
		taskID := fmt.Sprintf("ctxq-%d", time.Now().UnixNano())
		in := moduleInput(req.Input)
		out, err := extractContext(cfg, in)
		if err != nil {
			writeInvoke(w, InvokeResponse{OK: false, Error: err.Error()})
			return
		}
		runID := readString(req.Input, "run_id")
		nodeID := readString(req.Input, "node_id")
		if runID != "" && nodeID != "" && strings.TrimSpace(cfg.CompletionCallbackURL) != "" {
			go reportCompletion(cfg, runID, nodeID, true, out, "")
		}
		writeInvoke(w, InvokeResponse{OK: true, TaskID: taskID, Output: map[string]any{"enqueued": true, "task_id": taskID}})
	})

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
		log.Fatalf("context-gate-module listen unix failed: %v", err)
	}
	log.Printf("context-gate-module listen_unix_socket=%s", sock)
	log.Fatal(srv.Serve(ln))
}

func reportCompletion(cfg Config, runID, nodeID string, success bool, output map[string]any, errMsg string) {
	body := map[string]any{
		"run_id":  runID,
		"node_id": nodeID,
		"success": success,
		"output":  output,
		"error":   errMsg,
	}
	raw, _ := json.Marshal(body)
	req, err := http.NewRequest(http.MethodPost, cfg.CompletionCallbackURL, bytes.NewReader(raw))
	if err != nil {
		return
	}
	req.Header.Set("content-type", "application/json")
	client := &http.Client{Timeout: time.Duration(cfg.RequestTimeoutMS) * time.Millisecond}
	resp, err := client.Do(req)
	if err != nil {
		return
	}
	_ = resp.Body.Close()
}

func writeInvoke(w http.ResponseWriter, resp InvokeResponse) {
	w.Header().Set("content-type", "application/json")
	_ = json.NewEncoder(w).Encode(resp)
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

func extractContext(cfg Config, input map[string]any) (map[string]any, error) {
	trySyncLogLevel(cfg)
	path := readString(input, "path")
	ownerUserID := readString(input, "owner_user_id")
	storageBucket := readString(input, "storage_bucket")
	mime := strings.ToLower(readString(input, "mime"))
	ext := strings.ToLower(readString(input, "ext"))
	if ext == "" && path != "" {
		ext = strings.ToLower(filepath.Ext(path))
	}
	if path == "" {
		return nil, fmt.Errorf("path is required")
	}
	ingestOp := strings.ToLower(strings.TrimSpace(readString(input, "ingest_op")))
	if ingestOp == "delete" {
		debugLog(cfg, "ingest_op=delete skip file gateway + llm path=%s", path)
		return deleteIngestStub(cfg, path, mime, ext), nil
	}
	if ownerUserID != "" {
		if err := validateFileAccessViaGateway(cfg, path, ownerUserID, storageBucket); err != nil {
			return nil, fmt.Errorf("file gateway access check failed: %w", err)
		}
	}
	isImage := isSupportedImage(mime, ext)
	isVideo := isSupportedVideo(mime, ext)
	isLivePhotoVideo := isLikelyLivePhotoVideo(path, mime, ext)
	isDoc := inList(ext, ".pdf", ".doc", ".docx", ".ppt", ".pptx", ".xls", ".xlsx")
	isText := strings.HasPrefix(mime, "text/") || inList(ext, ".txt", ".md")
	ragExtAllowed := make(map[string]struct{})
	for _, e := range effectiveRAGIngestExtWhitelist(cfg) {
		ragExtAllowed[e] = struct{}{}
	}
	_, isRAGSupported := ragExtAllowed[ext]

	// Base heuristics first, then let LLM refine if configured.
	out := map[string]any{
		"is_image":            isImage,
		"is_video":            isVideo,
		"is_live_photo_video": isLivePhotoVideo,
		"video_title":         "",
		"is_cinema_video":     false,
		"is_selfshot_video":   false,
		"is_document":         isDoc,
		"is_text":             isText,
		"is_rag_supported":    isRAGSupported,
		// When true and is_image, doc-ocr runs (see pipeline when). Documents/text use is_document/is_text.
		"needs_ocr":               false,
		"has_person":              false,
		"has_animal":              false,
		"vision_status":           "not_applicable",
		"tags":                    []string{},
		"animal_species":          "",
		"animal_breed_candidates": []string{},
		"multilingual_terms":      []string{},
		"search_text_zh":          "",
		"search_text_en":          "",
		"quality":                 map[string]any{"score": 0.5, "good": true},
		"main_info": map[string]any{
			"primary_subject": "",
			"scene":           "",
			"objects":         []string{},
			"summary":         "",
		},
		"image_global_embed_text":    "",
		"image_global_embed_sources": []string{},
	}

	if strings.TrimSpace(cfg.LLMChatURL) == "" {
		debugLog(cfg, "llm disabled: fallback to heuristic only, path=%s ext=%s", path, ext)
		applyVideoHints(path, ext, out)
		if isImage && isRAGSupported {
			out["is_rag_supported"] = allowRAGImageByWhitelist(path, nil, cfg)
		}
		if isImage && !isVideo {
			out["vision_status"] = "not_configured"
			out["needs_vision_retry"] = true
			setImageGlobalEmbedText(path, out)
			// No vision model: cannot classify text vs scene; run OCR on images (safe default).
			out["needs_ocr"] = true
		}
		return out, nil
	}
	llmOut := map[string]any{}
	var err error
	if isImage && cfg.LLMVisionEnabled {
		debugLog(cfg, "vision request start: path=%s ext=%s mime=%s", path, ext, mime)
		meta := map[string]any{
			"path": path,
			"ext":  ext,
			"mime": mime,
		}
		if sb := readFloat64(input, "size_bytes"); sb > 0 {
			meta["size_bytes"] = sb
		}
		if ts := readFloat64(input, "event_ts"); ts > 0 {
			meta["event_ts"] = ts
		}
		llmOut, err = callLLMVision(cfg, path, ownerUserID, storageBucket, meta)
	} else {
		debugLog(cfg, "text-only request start: path=%s ext=%s mime=%s", path, ext, mime)
		prompt := fmt.Sprintf("仅根据路径与扩展名推断文件语义。严格返回一个 JSON 对象，键名必须为英文：has_person(bool), has_animal(bool), animal_species(简短英文，如 cat/dog，无法判断为空), animal_breed_candidates(可能的动物品种候选数组，无法判断为空数组), tags(简短中文词组成的数组), multilingual_terms(中英文及常见别名检索词数组), search_text_zh(一句中文检索描述), search_text_en(one English search caption), quality_score(0..1 数字), quality_good(bool), primary_subject(简体中文), scene(简体中文), objects(简体中文短词数组), summary(简体中文一两句), needs_ocr(bool)。拟人化、穿衣、站立或卡通风格的猫狗等宠物仍视为 animal；若背景中有人但主体是动物，primary_subject 和动物字段以主体动物为准。needs_ocr：仅当路径/扩展名暗示扫描件、截图、票据、证件类照片等需要 OCR 时为 true，日常随手拍为 false；若不是图片则为 false。tags、primary_subject、scene、objects、summary 一律用简体中文。path=%s mime=%s ext=%s", path, mime, ext)
		llmOut, err = callLLM(cfg, prompt)
	}
	if err != nil {
		debugLog(cfg, "llm request failed, fallback heuristic: path=%s err=%v", path, err)
		// Keep heuristic output when LLM fails; still expose embed text for downstream mm-index.
		if isImage && !isVideo {
			out["vision_status"] = "failed"
			out["needs_vision_retry"] = true
			out["vision_error"] = shorten(err.Error(), 240)
			setImageGlobalEmbedText(path, out)
			out["needs_ocr"] = true
		}
		return out, nil
	}
	if raw, mErr := json.Marshal(llmOut); mErr == nil {
		debugLog(cfg, "llm parsed output: path=%s json=%s", path, string(raw))
	}
	if isImage && !isVideo {
		out["vision_status"] = "ok"
		out["needs_vision_retry"] = false
	}
	if v, ok := llmOut["has_person"].(bool); ok {
		out["has_person"] = v
	}
	if v, ok := llmOut["has_animal"].(bool); ok {
		out["has_animal"] = v
	}
	if tags := stringListFromLLM(llmOut["tags"]); len(tags) > 0 {
		out["tags"] = tags
	}
	if s, ok := llmOut["animal_species"].(string); ok {
		out["animal_species"] = strings.TrimSpace(s)
	}
	if breeds := stringListFromLLM(llmOut["animal_breed_candidates"]); len(breeds) > 0 {
		out["animal_breed_candidates"] = breeds
	}
	if terms := stringListFromLLM(llmOut["multilingual_terms"]); len(terms) > 0 {
		out["multilingual_terms"] = terms
	}
	if s, ok := llmOut["search_text_zh"].(string); ok {
		out["search_text_zh"] = strings.TrimSpace(s)
	}
	if s, ok := llmOut["search_text_en"].(string); ok {
		out["search_text_en"] = strings.TrimSpace(s)
	}
	mainInfo := map[string]any{
		"primary_subject": "",
		"scene":           "",
		"objects":         []string{},
		"summary":         "",
	}
	if s, ok := llmOut["primary_subject"].(string); ok {
		mainInfo["primary_subject"] = strings.TrimSpace(s)
	}
	if s, ok := llmOut["scene"].(string); ok {
		mainInfo["scene"] = strings.TrimSpace(s)
	}
	if s, ok := llmOut["summary"].(string); ok {
		mainInfo["summary"] = strings.TrimSpace(s)
	}
	if arr, ok := llmOut["objects"].([]any); ok {
		objs := make([]string, 0, len(arr))
		for _, it := range arr {
			if s, ok := it.(string); ok && strings.TrimSpace(s) != "" {
				objs = append(objs, strings.TrimSpace(s))
			}
		}
		mainInfo["objects"] = objs
	}
	out["main_info"] = mainInfo
	quality := map[string]any{"score": 0.5, "good": true}
	if score, ok := llmOut["quality_score"].(float64); ok {
		quality["score"] = score
	}
	if good, ok := llmOut["quality_good"].(bool); ok {
		quality["good"] = good
	}
	out["quality"] = quality
	normalizeVisionAnimalSignals(out)
	if isImage && isRAGSupported {
		tagList, _ := out["tags"].([]string)
		out["is_rag_supported"] = allowRAGImageByWhitelist(path, tagList, cfg)
	}
	if isImage && !isVideo {
		if v, ok := parseLLMNeedsOCR(llmOut); ok {
			out["needs_ocr"] = v
		} else {
			// Model omitted field: prefer running OCR so ID cards / screenshots are not skipped.
			out["needs_ocr"] = true
		}
		if inferLikelyHasTextDocument(out, path) {
			out["needs_ocr"] = true
		}
	}
	applyVideoHints(path, ext, out)
	if isImage && !isVideo {
		setImageGlobalEmbedText(path, out)
	}
	return out, nil
}

func stringListFromLLM(v any) []string {
	arr, ok := v.([]any)
	if !ok {
		return nil
	}
	out := make([]string, 0, len(arr))
	seen := map[string]struct{}{}
	for _, it := range arr {
		s, ok := it.(string)
		if !ok {
			continue
		}
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		if _, exists := seen[s]; exists {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	return out
}

func normalizeVisionAnimalSignals(out map[string]any) {
	if out == nil {
		return
	}
	species := strings.ToLower(strings.TrimSpace(readString(out, "animal_species")))
	if species != "" {
		out["has_animal"] = true
		out["animal_species"] = species
		return
	}
	text := strings.ToLower(strings.Join(collectVisionText(out), " "))
	if text == "" {
		return
	}
	if species = inferAnimalSpeciesFromText(text); species == "" {
		return
	}
	out["has_animal"] = true
	out["animal_species"] = species
	terms := stringListFromAny(out["multilingual_terms"])
	if len(terms) == 0 {
		terms = []string{species}
	}
	if species == "cat" && !containsStringFold(terms, "cat") {
		terms = append(terms, "cat", "猫", "宠物猫")
	}
	if species == "dog" && !containsStringFold(terms, "dog") {
		terms = append(terms, "dog", "狗", "宠物狗")
	}
	out["multilingual_terms"] = dedupeStrings(terms)
}

func collectVisionText(out map[string]any) []string {
	parts := []string{}
	add := func(s string) {
		s = strings.TrimSpace(s)
		if s != "" {
			parts = append(parts, s)
		}
	}
	for _, key := range []string{"search_text_zh", "search_text_en", "animal_species"} {
		if s, ok := out[key].(string); ok {
			add(s)
		}
	}
	for _, key := range []string{"tags", "animal_breed_candidates", "multilingual_terms"} {
		for _, s := range stringListFromAny(out[key]) {
			add(s)
		}
	}
	if mi, ok := out["main_info"].(map[string]any); ok {
		for _, key := range []string{"primary_subject", "scene", "summary"} {
			if s, ok := mi[key].(string); ok {
				add(s)
			}
		}
		for _, s := range stringListFromAny(mi["objects"]) {
			add(s)
		}
	}
	return parts
}

func inferAnimalSpeciesFromText(text string) string {
	animalKeywords := []struct {
		species string
		words   []string
	}{
		{"cat", []string{"cat", "kitten", "feline", "猫", "猫咪", "小猫", "橘猫", "狸花猫", "英短", "布偶", "暹罗", "宠物猫"}},
		{"dog", []string{"dog", "puppy", "canine", "狗", "狗狗", "小狗", "犬", "宠物狗"}},
		{"bird", []string{"bird", "parrot", "鸟", "鹦鹉"}},
		{"rabbit", []string{"rabbit", "bunny", "兔", "兔子"}},
	}
	for _, group := range animalKeywords {
		for _, word := range group.words {
			if strings.Contains(text, strings.ToLower(word)) {
				return group.species
			}
		}
	}
	if strings.Contains(text, "animal") || strings.Contains(text, "pet") || strings.Contains(text, "动物") || strings.Contains(text, "宠物") {
		return "animal"
	}
	return ""
}

func stringListFromAny(v any) []string {
	switch arr := v.(type) {
	case []string:
		return dedupeStrings(arr)
	case []any:
		out := make([]string, 0, len(arr))
		for _, it := range arr {
			if s, ok := it.(string); ok {
				out = append(out, s)
			}
		}
		return dedupeStrings(out)
	default:
		return nil
	}
}

func dedupeStrings(in []string) []string {
	out := make([]string, 0, len(in))
	seen := map[string]struct{}{}
	for _, s := range in {
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		key := strings.ToLower(s)
		if _, ok := seen[key]; ok {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, s)
	}
	return out
}

func containsStringFold(in []string, needle string) bool {
	needle = strings.ToLower(strings.TrimSpace(needle))
	for _, s := range in {
		if strings.ToLower(strings.TrimSpace(s)) == needle {
			return true
		}
	}
	return false
}

// parseLLMNeedsOCR reads needs_ocr or image_has_text from vision/chat JSON.
func parseLLMNeedsOCR(m map[string]any) (bool, bool) {
	if m == nil {
		return false, false
	}
	if v, ok := m["needs_ocr"]; ok {
		if b, ok2 := coerceLLMBool(v); ok2 {
			return b, true
		}
	}
	if v, ok := m["image_has_text"]; ok {
		if b, ok2 := coerceLLMBool(v); ok2 {
			return b, true
		}
	}
	return false, false
}

func coerceLLMBool(v any) (bool, bool) {
	switch t := v.(type) {
	case bool:
		return t, true
	case float64:
		return t != 0, true
	case json.Number:
		i, err := t.Int64()
		if err != nil {
			f, err2 := t.Float64()
			if err2 != nil {
				return false, false
			}
			return f != 0, true
		}
		return i != 0, true
	case string:
		s := strings.ToLower(strings.TrimSpace(t))
		if s == "true" || s == "yes" || s == "1" {
			return true, true
		}
		if s == "false" || s == "no" || s == "0" {
			return false, true
		}
		return false, false
	default:
		return false, false
	}
}

// inferLikelyHasTextDocument boosts needs_ocr when caption/tags/path suggest ID, receipt, or dense text.
func inferLikelyHasTextDocument(out map[string]any, path string) bool {
	var parts []string
	if mi, ok := out["main_info"].(map[string]any); ok {
		for _, k := range []string{"summary", "primary_subject", "scene"} {
			if s, ok := mi[k].(string); ok {
				parts = append(parts, s)
			}
		}
	}
	if tags, ok := out["tags"].([]string); ok {
		parts = append(parts, tags...)
	}
	parts = append(parts, path)
	combined := strings.Join(parts, " ")
	for _, k := range []string{
		"身份证", "护照", "驾照", "行驶证", "港澳", "台胞", "军官证", "社保卡", "医保卡",
		"证件", "卡号", "姓名", "签发", "有效期限", "公民身份", "居民身份证",
	} {
		if strings.Contains(combined, k) {
			return true
		}
	}
	low := strings.ToLower(combined)
	for _, k := range []string{
		"id card", "identity card", "passport", "driver license", "license card",
		"national id", "resident card", "receipt", "invoice", "screenshot", "document photo",
		"flat lay", "personal details",
	} {
		if strings.Contains(low, k) {
			return true
		}
	}
	return false
}

// deleteIngestStub returns a minimal context payload when event.op=delete.
// The file may already be gone from file-gateway (404); downstream nodes usually gate on upsert-only anyway.
func deleteIngestStub(cfg Config, path, mime, ext string) map[string]any {
	ext = strings.ToLower(strings.TrimSpace(ext))
	if ext == "" && path != "" {
		ext = strings.ToLower(filepath.Ext(path))
	}
	mime = strings.ToLower(strings.TrimSpace(mime))
	isImage := isSupportedImage(mime, ext)
	isVideo := isSupportedVideo(mime, ext)
	isLivePhotoVideo := isLikelyLivePhotoVideo(path, mime, ext)
	isDoc := inList(ext, ".pdf", ".doc", ".docx", ".ppt", ".pptx", ".xls", ".xlsx")
	isText := strings.HasPrefix(mime, "text/") || inList(ext, ".txt", ".md")
	ragExtAllowed := make(map[string]struct{})
	for _, e := range effectiveRAGIngestExtWhitelist(cfg) {
		ragExtAllowed[e] = struct{}{}
	}
	_, isRAGSupported := ragExtAllowed[ext]
	out := map[string]any{
		"is_image":            isImage,
		"is_video":            isVideo,
		"is_live_photo_video": isLivePhotoVideo,
		"video_title":         "",
		"is_cinema_video":     false,
		"is_selfshot_video":   false,
		"is_document":         isDoc,
		"is_text":             isText,
		"is_rag_supported":    isRAGSupported,
		"needs_ocr":           false,
		"has_person":          false,
		"has_animal":          false,
		"tags":                []string{},
		"quality":             map[string]any{"score": 0.5, "good": true},
		"main_info": map[string]any{
			"primary_subject": "",
			"scene":           "",
			"objects":         []string{},
			"summary":         "",
		},
		"image_global_embed_text":    "",
		"image_global_embed_sources": []string{},
	}
	applyVideoHints(path, ext, out)
	if isImage && isRAGSupported {
		out["is_rag_supported"] = allowRAGImageByWhitelist(path, nil, cfg)
	}
	return out
}

func validateFileAccessViaGateway(cfg Config, filePath, ownerUserID, storageBucket string) error {
	base := strings.TrimRight(strings.TrimSpace(cfg.FileGatewayBaseURL), "/")
	socketPath := strings.TrimSpace(cfg.FileGatewaySocket)
	if base == "" && socketPath == "" {
		return fmt.Errorf("file_gateway_base_url/file_gateway_socket is empty")
	}
	reqBody := map[string]any{
		"path":   filePath,
		"offset": 0,
		"limit":  1,
	}
	raw, _ := json.Marshal(reqBody)
	url := base + "/v1/files/read"
	if socketPath != "" {
		url = "http://unix/v1/files/read"
	}
	req, err := http.NewRequest(http.MethodPost, url, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-NAS-User-Id", strings.TrimSpace(ownerUserID))
	if strings.TrimSpace(storageBucket) != "" {
		req.Header.Set("X-NAS-Storage-Bucket", strings.TrimSpace(storageBucket))
	}
	timeoutMS := cfg.FileGatewayTimeoutMS
	if timeoutMS <= 0 {
		timeoutMS = 4000
	}
	client := &http.Client{Timeout: time.Duration(timeoutMS) * time.Millisecond}
	if socketPath != "" {
		sp := socketPath
		client.Transport = &http.Transport{
			DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, "unix", sp)
			},
		}
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("status=%d", resp.StatusCode)
	}
	return nil
}

func setImageGlobalEmbedText(path string, out map[string]any) {
	text, sources := buildImageGlobalEmbedText(path, out)
	out["image_global_embed_text"] = text
	out["image_global_embed_sources"] = sources
}

// buildImageGlobalEmbedText packs content-derived caption fields for mm-index text-to-vector image_global ingest.
// Filename/path are intentionally excluded; they stay searchable through text-index name/path.
func buildImageGlobalEmbedText(path string, out map[string]any) (string, []string) {
	if out == nil {
		return "", []string{}
	}
	seen := map[string]struct{}{}
	var parts []string
	sourceSeen := map[string]struct{}{}
	var sources []string
	addSource := func(source string) {
		source = strings.TrimSpace(source)
		if source == "" {
			return
		}
		if _, ok := sourceSeen[source]; ok {
			return
		}
		sourceSeen[source] = struct{}{}
		sources = append(sources, source)
	}
	add := func(source string, text string) {
		text = strings.TrimSpace(text)
		if text == "" {
			return
		}
		if _, ok := seen[text]; ok {
			return
		}
		seen[text] = struct{}{}
		parts = append(parts, text)
		addSource(source)
	}
	if mi, ok := out["main_info"].(map[string]any); ok {
		for _, k := range []string{"summary", "primary_subject", "scene"} {
			if text, ok := mi[k].(string); ok {
				add("main_info."+k, text)
			}
		}
		if arr, ok := mi["objects"].([]any); ok {
			for _, it := range arr {
				if text, ok := it.(string); ok {
					add("main_info.objects", text)
				}
			}
		}
		if arr, ok := mi["objects"].([]string); ok {
			for _, text := range arr {
				add("main_info.objects", text)
			}
		}
	}
	if tags, ok := out["tags"].([]string); ok {
		for _, tag := range tags {
			add("tags", tag)
		}
	}
	for _, key := range []string{"animal_species", "search_text_zh", "search_text_en"} {
		if text, ok := out[key].(string); ok {
			add(key, text)
		}
	}
	for _, key := range []string{"animal_breed_candidates", "multilingual_terms"} {
		if arr, ok := out[key].([]string); ok {
			for _, text := range arr {
				add(key, text)
			}
		}
		if arr, ok := out[key].([]any); ok {
			for _, it := range arr {
				if text, ok := it.(string); ok {
					add(key, text)
				}
			}
		}
	}
	sort.Strings(sources)
	return strings.TrimSpace(strings.Join(parts, " ")), sources
}

func applyVideoHints(path, ext string, out map[string]any) {
	if out == nil {
		return
	}
	isVideo, _ := out["is_video"].(bool)
	if !isVideo {
		return
	}
	title := normalizeVideoTitle(path, ext)
	out["video_title"] = title
	lowerPath := strings.ToLower(path)
	lowerTitle := strings.ToLower(title)
	cinemaKeywords := []string{
		"电影", "剧集", "电视剧", "综艺", "anime", "movie", "series", "season", "episode", "ep", "蓝光", "bluray", "webrip",
	}
	selfshotKeywords := []string{
		"dcim", "camera", "自拍视频", "随手拍", "vlog", "record", "clip", "拍摄", "shot", "gopro",
	}
	isCinema := containsAny(lowerPath, cinemaKeywords) || containsAny(lowerTitle, cinemaKeywords)
	isSelfshot := containsAny(lowerPath, selfshotKeywords) || containsAny(lowerTitle, selfshotKeywords)
	if isCinema {
		out["is_cinema_video"] = true
		out["is_selfshot_video"] = false
		return
	}
	if isSelfshot {
		out["is_selfshot_video"] = true
		out["is_cinema_video"] = false
		return
	}
	// Default strategy: unknown videos are treated as self-shot for safety,
	// so frame sampling + person/animal indexing still runs.
	out["is_selfshot_video"] = true
}

func normalizeVideoTitle(path, ext string) string {
	name := strings.TrimSpace(filepath.Base(path))
	if name == "" {
		return ""
	}
	if ext != "" {
		name = strings.TrimSuffix(name, ext)
	}
	clean := regexp.MustCompile(`[\[\]\(\)\._\-]+`).ReplaceAllString(name, " ")
	clean = strings.Join(strings.Fields(clean), " ")
	return strings.TrimSpace(clean)
}

func containsAny(source string, keywords []string) bool {
	for _, kw := range keywords {
		k := strings.ToLower(strings.TrimSpace(kw))
		if k == "" {
			continue
		}
		if strings.Contains(source, k) {
			return true
		}
	}
	return false
}

func callLLM(cfg Config, prompt string) (map[string]any, error) {
	body := map[string]any{
		"messages": []map[string]string{
			{"role": "system", "content": "只输出一个 JSON 对象，不要用 markdown 代码块，不要任何解释。描述性字符串用简体中文。"},
			{"role": "user", "content": prompt},
		},
		"temperature": 0.1,
	}
	if m := strings.TrimSpace(cfg.LLMChatModel); m != "" {
		body["model"] = m
	}
	raw, _ := json.Marshal(body)
	req, err := http.NewRequest(http.MethodPost, cfg.LLMChatURL, bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	req.Header.Set("content-type", "application/json")
	if strings.TrimSpace(cfg.LLMAPIKey) != "" {
		req.Header.Set("authorization", "Bearer "+cfg.LLMAPIKey)
	}
	client := &http.Client{Timeout: time.Duration(cfg.RequestTimeoutMS) * time.Millisecond}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	bodyRaw, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("llm status=%d body=%s", resp.StatusCode, shorten(string(bodyRaw), 512))
	}
	var out map[string]any
	if err := json.Unmarshal(bodyRaw, &out); err != nil {
		return nil, fmt.Errorf("decode llm envelope failed: %w body=%s", err, shorten(string(bodyRaw), 512))
	}
	choices, _ := out["choices"].([]any)
	if len(choices) == 0 {
		return nil, fmt.Errorf("empty llm choices")
	}
	ch, _ := choices[0].(map[string]any)
	msg, _ := ch["message"].(map[string]any)
	content, _ := msg["content"].(string)
	debugLog(cfg, "llm raw content: %s", content)
	parsed, err := parseJSONFromLLMContent(cfg, content)
	if err != nil {
		return nil, fmt.Errorf("decode llm content failed: %w content=%s", err, shorten(content, 512))
	}
	return parsed, nil
}

func callLLMVision(cfg Config, path, ownerUserID, storageBucket string, fileMeta map[string]any) (map[string]any, error) {
	rawImage, mimeUsed, exifMeta, err := loadAndCompressImageForVision(cfg, path, ownerUserID, storageBucket, cfg.LLMVisionMaxEdge, cfg.LLMVisionJPEGQuality)
	if err != nil {
		return nil, err
	}
	maxBytes := cfg.LLMVisionMaxImageMB * 1024 * 1024
	if maxBytes > 0 && len(rawImage) > maxBytes {
		return nil, fmt.Errorf("image exceeds llm_vision_max_image_mb")
	}
	dataMIME := strings.TrimSpace(mimeUsed)
	if dataMIME == "" {
		dataMIME = "image/jpeg"
	}
	dataURL := "data:" + dataMIME + ";base64," + base64.StdEncoding.EncodeToString(rawImage)
	userText := "分析这张图片，严格返回一个 JSON 对象，键名必须为英文：has_person(bool), has_animal(bool), animal_species(简短英文，如 cat/dog，无法判断为空), animal_breed_candidates(可能的动物品种候选数组，例如 British Shorthair/Russian Blue/Calico；不确定可给低粒度候选，无法判断为空数组), tags(简短中文标签数组), multilingual_terms(中英文及常见别名检索词数组，包含画面主体、动物类别、可能品种、颜色、关键物体), search_text_zh(一句中文检索描述), search_text_en(one English search caption), quality_score(0..1), quality_good(bool), primary_subject(简体中文), scene(简体中文), objects(中文短词数组), summary(不超过60字的简体中文), needs_ocr(bool)。拟人化、穿衣、站立或卡通风格的猫狗等宠物仍视为 animal；若背景中有人但主体是动物，primary_subject 和动物字段以主体动物为准。needs_ocr：若画面中有值得 OCR 的正文（证件、票据、文档、截图、标牌、界面文字等）为 true；若以人/景/物为主、仅有零星小字为 false。tags、primary_subject、scene、objects、summary 一律用简体中文；search_text_en 和 animal_species 使用英文。"
	if fileMeta == nil {
		fileMeta = map[string]any{}
	}
	if exifMeta != nil && len(exifMeta) > 0 {
		fileMeta["exif"] = exifMeta
	}
	if len(fileMeta) > 0 {
		if rawMeta, err := json.Marshal(fileMeta); err == nil {
			userText = userText + "\n\n已知文件元信息(JSON，可能不完整)：\n" + shorten(string(rawMeta), 1500)
		}
	}
	body := map[string]any{
		"messages": []any{
			map[string]any{
				"role":    "system",
				"content": "你是图像内容理解助手。除 JSON 键名外，所有描述性内容使用简体中文。只输出 JSON，不要 markdown，不要解释。",
			},
			map[string]any{
				"role": "user",
				"content": []any{
					map[string]any{
						"type": "text",
						"text": userText,
					},
					map[string]any{
						"type": "image_url",
						"image_url": map[string]any{
							"url": dataURL,
						},
					},
				},
			},
		},
		"temperature": 0.1,
	}
	if m := strings.TrimSpace(cfg.LLMVisionModel); m != "" {
		body["model"] = m
	}
	raw, _ := json.Marshal(body)
	req, err := http.NewRequest(http.MethodPost, cfg.LLMChatURL, bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	req.Header.Set("content-type", "application/json")
	if strings.TrimSpace(cfg.LLMAPIKey) != "" {
		req.Header.Set("authorization", "Bearer "+cfg.LLMAPIKey)
	}
	client := &http.Client{Timeout: time.Duration(cfg.RequestTimeoutMS) * time.Millisecond}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	bodyRaw, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("llm vision status=%d body=%s", resp.StatusCode, shorten(string(bodyRaw), 512))
	}
	var out map[string]any
	if err := json.Unmarshal(bodyRaw, &out); err != nil {
		return nil, fmt.Errorf("decode llm vision envelope failed: %w body=%s", err, shorten(string(bodyRaw), 512))
	}
	choices, _ := out["choices"].([]any)
	if len(choices) == 0 {
		return nil, fmt.Errorf("empty llm choices")
	}
	ch, _ := choices[0].(map[string]any)
	msg, _ := ch["message"].(map[string]any)
	content, _ := msg["content"].(string)
	debugLog(cfg, "llm vision raw content: path=%s content=%s", path, content)
	parsed, err := parseJSONFromLLMContent(cfg, content)
	if err != nil {
		return nil, fmt.Errorf("decode llm vision content failed: %w content=%s", err, shorten(content, 512))
	}
	return parsed, nil
}

func parseJSONFromLLMContent(cfg Config, content string) (map[string]any, error) {
	clean := normalizeLLMContent(content)
	tries := []string{clean}
	if obj := extractFirstJSONObject(clean); obj != "" && obj != clean {
		tries = append(tries, obj)
	}
	for _, t := range tries {
		var parsed map[string]any
		if err := json.Unmarshal([]byte(t), &parsed); err == nil {
			return parsed, nil
		}
		fixed := fixCommonJSONIssues(t)
		if fixed != t {
			if err := json.Unmarshal([]byte(fixed), &parsed); err == nil {
				return parsed, nil
			}
		}
	}
	repaired, err := repairJSONViaLLM(cfg, clean)
	if err != nil {
		return nil, err
	}
	obj := normalizeLLMContent(repaired)
	if extracted := extractFirstJSONObject(obj); extracted != "" {
		obj = extracted
	}
	obj = fixCommonJSONIssues(obj)
	var parsed map[string]any
	if err := json.Unmarshal([]byte(obj), &parsed); err != nil {
		return nil, err
	}
	return parsed, nil
}

func normalizeLLMContent(content string) string {
	s := strings.TrimSpace(content)
	s = strings.TrimPrefix(s, "```json")
	s = strings.TrimPrefix(s, "```")
	s = strings.TrimSuffix(s, "```")
	return strings.TrimSpace(s)
}

func extractFirstJSONObject(s string) string {
	start := strings.Index(s, "{")
	if start < 0 {
		return ""
	}
	depth := 0
	inString := false
	escaped := false
	for i := start; i < len(s); i++ {
		ch := s[i]
		if inString {
			if escaped {
				escaped = false
				continue
			}
			if ch == '\\' {
				escaped = true
				continue
			}
			if ch == '"' {
				inString = false
			}
			continue
		}
		switch ch {
		case '"':
			inString = true
		case '{':
			depth++
		case '}':
			depth--
			if depth == 0 {
				return strings.TrimSpace(s[start : i+1])
			}
		}
	}
	return ""
}

func fixCommonJSONIssues(s string) string {
	out := strings.TrimSpace(s)
	replacer := strings.NewReplacer(
		"“", "\"", "”", "\"",
		"‘", "'", "’", "'",
	)
	out = replacer.Replace(out)
	trailingComma := regexp.MustCompile(`,\s*([}\]])`)
	out = trailingComma.ReplaceAllString(out, "$1")
	return strings.TrimSpace(out)
}

func repairJSONViaLLM(cfg Config, broken string) (string, error) {
	repairPrompt := "将以下内容修复为合法的 JSON 对象，只输出 JSON，不要任何解释。\n\n" + shorten(broken, 4000)
	body := map[string]any{
		"messages": []map[string]string{
			{"role": "system", "content": "你是 JSON 修复工具，只输出严格的 JSON 对象，不要 markdown。"},
			{"role": "user", "content": repairPrompt},
		},
		"temperature": 0,
	}
	if m := strings.TrimSpace(cfg.LLMChatModel); m != "" {
		body["model"] = m
	}
	raw, _ := json.Marshal(body)
	req, err := http.NewRequest(http.MethodPost, cfg.LLMChatURL, bytes.NewReader(raw))
	if err != nil {
		return "", err
	}
	req.Header.Set("content-type", "application/json")
	if strings.TrimSpace(cfg.LLMAPIKey) != "" {
		req.Header.Set("authorization", "Bearer "+cfg.LLMAPIKey)
	}
	timeoutMS := cfg.RequestTimeoutMS / 2
	if timeoutMS <= 0 {
		timeoutMS = 10000
	}
	client := &http.Client{Timeout: time.Duration(timeoutMS) * time.Millisecond}
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	bodyRaw, err := io.ReadAll(resp.Body)
	if err != nil {
		return "", err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", fmt.Errorf("json repair status=%d body=%s", resp.StatusCode, shorten(string(bodyRaw), 512))
	}
	var out map[string]any
	if err := json.Unmarshal(bodyRaw, &out); err != nil {
		return "", err
	}
	choices, _ := out["choices"].([]any)
	if len(choices) == 0 {
		return "", fmt.Errorf("empty json repair choices")
	}
	ch, _ := choices[0].(map[string]any)
	msg, _ := ch["message"].(map[string]any)
	content, _ := msg["content"].(string)
	debugLog(cfg, "llm json repair raw content: %s", content)
	return content, nil
}

func shorten(s string, max int) string {
	text := strings.TrimSpace(s)
	if max <= 0 || len(text) <= max {
		return text
	}
	return text[:max] + "...(truncated)"
}

func loadAndCompressImageForVision(cfg Config, path, ownerUserID, storageBucket string, maxEdge int, jpegQuality int) ([]byte, string, map[string]any, error) {
	var src image.Image
	if strings.TrimSpace(ownerUserID) != "" {
		raw, err := readFileAllViaGateway(cfg, path, ownerUserID, storageBucket, 32*1024*1024)
		if err != nil {
			return nil, "", nil, err
		}
		exifMeta := extractExifMetaBestEffort(raw)
		src, _, err = image.Decode(bytes.NewReader(raw))
		if err != nil {
			src, err = decodeImageWithFFmpeg(raw, path)
			if err != nil {
				return nil, "", exifMeta, err
			}
		}
		resized := resizeImageKeepRatio(src, maxEdge)
		var out bytes.Buffer
		// Use JPEG to reduce payload/token pressure for vision calls.
		if err := jpeg.Encode(&out, resized, &jpeg.Options{Quality: jpegQuality}); err != nil {
			return nil, "", exifMeta, err
		}
		return out.Bytes(), "image/jpeg", exifMeta, nil
	} else {
		return nil, "", nil, fmt.Errorf("owner_user_id is required for vision image read (no local fs fallback)")
	}
}

func isSupportedImage(mime, ext string) bool {
	mime = strings.ToLower(strings.TrimSpace(mime))
	ext = strings.ToLower(strings.TrimSpace(ext))
	if strings.HasPrefix(mime, "image/") {
		return true
	}
	_, ok := supportedImageExts[ext]
	return ok
}

func isSupportedVideo(mime, ext string) bool {
	mime = strings.ToLower(strings.TrimSpace(mime))
	ext = strings.ToLower(strings.TrimSpace(ext))
	if strings.HasPrefix(mime, "video/") {
		return true
	}
	_, ok := supportedVideoExts[ext]
	return ok
}

func isLikelyLivePhotoVideo(p, mime, ext string) bool {
	if !isSupportedVideo(mime, ext) || !inList(ext, ".mov", ".mp4", ".m4v") {
		return false
	}
	name := strings.ToLower(strings.TrimSuffix(filepath.Base(p), filepath.Ext(p)))
	return strings.HasPrefix(name, "img_") || strings.HasPrefix(name, "img-") || strings.HasPrefix(name, "livephoto") || strings.Contains(name, "live_photo")
}

func decodeImageWithFFmpeg(raw []byte, sourcePath string) (image.Image, error) {
	if len(raw) == 0 {
		return nil, fmt.Errorf("empty image")
	}
	ext := strings.ToLower(filepath.Ext(sourcePath))
	if ext == "" {
		ext = ".img"
	}
	dir, err := os.MkdirTemp("", "context-gate-image-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	inPath := filepath.Join(dir, "input"+ext)
	outPath := filepath.Join(dir, "frame.jpg")
	if err := os.WriteFile(inPath, raw, 0o600); err != nil {
		return nil, err
	}
	cmd := exec.Command("ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", inPath, "-frames:v", "1", "-f", "image2", "-vcodec", "mjpeg", outPath)
	if out, err := cmd.CombinedOutput(); err != nil {
		return nil, fmt.Errorf("decode image via ffmpeg failed: %w: %s", err, shorten(string(out), 300))
	}
	f, err := os.Open(outPath)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	img, _, err := image.Decode(f)
	return img, err
}

func extractExifMetaBestEffort(raw []byte) map[string]any {
	// EXIF usually exists in original JPEG bytes; PNG/WebP often have none.
	if len(raw) < 16 {
		return nil
	}
	x, err := exif.Decode(bytes.NewReader(raw))
	if err != nil || x == nil {
		return nil
	}
	out := map[string]any{}
	getStr := func(tag exif.FieldName, key string) {
		if f, err := x.Get(tag); err == nil && f != nil {
			if s, err2 := f.StringVal(); err2 == nil {
				s = strings.TrimSpace(s)
				if s != "" {
					out[key] = s
				}
			} else {
				// Fall back to generic string; may include rationals.
				ss := strings.TrimSpace(f.String())
				if ss != "" {
					out[key] = ss
				}
			}
		}
	}
	getStr(exif.Make, "make")
	getStr(exif.Model, "model")
	getStr(exif.LensModel, "lens_model")
	getStr(exif.DateTimeOriginal, "datetime_original")
	getStr(exif.DateTime, "datetime")
	getStr(exif.Orientation, "orientation")
	getStr(exif.FocalLength, "focal_length")
	getStr(exif.ExposureTime, "exposure_time")
	getStr(exif.FNumber, "fnumber")
	getStr(exif.ISOSpeedRatings, "iso")
	if lat, lon, err := x.LatLong(); err == nil {
		out["gps_lat"] = lat
		out["gps_lon"] = lon
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func readFileAllViaGateway(cfg Config, filePath, ownerUserID, storageBucket string, maxBytes int) ([]byte, error) {
	base := strings.TrimRight(strings.TrimSpace(cfg.FileGatewayBaseURL), "/")
	socketPath := strings.TrimSpace(cfg.FileGatewaySocket)
	if base == "" && socketPath == "" {
		return nil, fmt.Errorf("file_gateway_base_url/file_gateway_socket is empty")
	}
	if maxBytes <= 0 {
		maxBytes = 8 * 1024 * 1024
	}
	step := 1024 * 1024
	offset := 0
	var out bytes.Buffer
	for {
		reqBody := map[string]any{"path": filePath, "offset": offset, "limit": step}
		raw, _ := json.Marshal(reqBody)
		url := base + "/v1/files/read"
		if socketPath != "" {
			url = "http://unix/v1/files/read"
		}
		req, err := http.NewRequest(http.MethodPost, url, bytes.NewReader(raw))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-NAS-User-Id", strings.TrimSpace(ownerUserID))
		if strings.TrimSpace(storageBucket) != "" {
			req.Header.Set("X-NAS-Storage-Bucket", strings.TrimSpace(storageBucket))
		}
		timeoutMS := cfg.FileGatewayTimeoutMS
		if timeoutMS <= 0 {
			timeoutMS = 8000
		}
		client := &http.Client{Timeout: time.Duration(timeoutMS) * time.Millisecond}
		if socketPath != "" {
			sp := socketPath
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
		var parsed struct {
			OK       bool   `json:"ok"`
			Content  string `json:"content"`
			Encoding string `json:"encoding"`
			EOF      bool   `json:"eof"`
		}
		err = json.NewDecoder(resp.Body).Decode(&parsed)
		_ = resp.Body.Close()
		if err != nil {
			return nil, err
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 || !parsed.OK {
			return nil, fmt.Errorf("file-gateway status=%d", resp.StatusCode)
		}
		if strings.ToLower(strings.TrimSpace(parsed.Encoding)) != "base64" {
			return nil, fmt.Errorf("unsupported encoding=%s", parsed.Encoding)
		}
		chunk, err := base64.StdEncoding.DecodeString(parsed.Content)
		if err != nil {
			return nil, err
		}
		if out.Len()+len(chunk) > maxBytes {
			return nil, fmt.Errorf("file too large")
		}
		if len(chunk) > 0 {
			_, _ = out.Write(chunk)
		}
		offset += len(chunk)
		if parsed.EOF || len(chunk) == 0 {
			break
		}
	}
	return out.Bytes(), nil
}

func resizeImageKeepRatio(src image.Image, maxEdge int) image.Image {
	if src == nil || maxEdge <= 0 {
		return src
	}
	b := src.Bounds()
	w := b.Dx()
	h := b.Dy()
	if w <= 0 || h <= 0 {
		return src
	}
	if w <= maxEdge && h <= maxEdge {
		return src
	}
	var nw, nh int
	if w >= h {
		nw = maxEdge
		nh = int(float64(h) * float64(maxEdge) / float64(w))
	} else {
		nh = maxEdge
		nw = int(float64(w) * float64(maxEdge) / float64(h))
	}
	if nw < 1 {
		nw = 1
	}
	if nh < 1 {
		nh = 1
	}
	dst := image.NewRGBA(image.Rect(0, 0, nw, nh))
	for y := 0; y < nh; y++ {
		sy := b.Min.Y + (y*h)/nh
		for x := 0; x < nw; x++ {
			sx := b.Min.X + (x*w)/nw
			dst.Set(x, y, src.At(sx, sy))
		}
	}
	return dst
}

func inList(v string, set ...string) bool {
	for _, s := range set {
		if v == s {
			return true
		}
	}
	return false
}

func effectiveRAGIngestExtWhitelist(cfg Config) []string {
	if len(cfg.RAGIngestExtWhitelist) == 0 {
		// Default to document/text for RAG ingest.
		// Image/person/object primary retrieval should go through mm-index.
		return []string{
			".pdf", ".doc", ".docx", ".ppt", ".pptx", ".xls", ".xlsx",
			".txt", ".md",
		}
	}
	out := make([]string, 0, len(cfg.RAGIngestExtWhitelist))
	seen := make(map[string]struct{}, len(cfg.RAGIngestExtWhitelist))
	for _, raw := range cfg.RAGIngestExtWhitelist {
		e := strings.ToLower(strings.TrimSpace(raw))
		if e == "" {
			continue
		}
		if !strings.HasPrefix(e, ".") {
			e = "." + e
		}
		if _, ok := seen[e]; ok {
			continue
		}
		seen[e] = struct{}{}
		out = append(out, e)
	}
	if len(out) == 0 {
		return []string{
			".pdf", ".doc", ".docx", ".ppt", ".pptx", ".xls", ".xlsx",
			".txt", ".md",
		}
	}
	return out
}

func allowRAGImageByWhitelist(path string, tags []string, cfg Config) bool {
	pathLower := strings.ToLower(strings.TrimSpace(path))
	pathKeywords := cfg.RAGImagePathKeywords
	if len(pathKeywords) == 0 {
		pathKeywords = []string{"report", "invoice", "sheet", "table", "chart", "screenshot", "scan", "doc"}
	}
	for _, kw := range pathKeywords {
		k := strings.TrimSpace(strings.ToLower(kw))
		if k != "" && strings.Contains(pathLower, k) {
			return true
		}
	}
	tagKeywords := cfg.RAGImageTagKeywords
	if len(tagKeywords) == 0 {
		tagKeywords = []string{"chart", "table", "diagram", "document", "screenshot", "invoice", "report"}
	}
	normalizedTags := make(map[string]struct{}, len(tags))
	for _, tag := range tags {
		t := strings.ToLower(strings.TrimSpace(tag))
		if t == "" {
			continue
		}
		normalizedTags[t] = struct{}{}
	}
	for _, kw := range tagKeywords {
		k := strings.TrimSpace(strings.ToLower(kw))
		if k == "" {
			continue
		}
		if _, ok := normalizedTags[k]; ok {
			return true
		}
	}
	return false
}

func readString(m map[string]any, k string) string {
	if m == nil {
		return ""
	}
	v, _ := m[k]
	s, _ := v.(string)
	return strings.TrimSpace(s)
}

func readFloat64(m map[string]any, k string) float64 {
	if m == nil {
		return 0
	}
	v := m[k]
	switch t := v.(type) {
	case float64:
		return t
	case float32:
		return float64(t)
	case int:
		return float64(t)
	case int64:
		return float64(t)
	case json.Number:
		f, _ := t.Float64()
		return f
	default:
		return 0
	}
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

func fetchGatewayLogLevel(infoURL string, timeoutMS int) (string, bool, error) {
	url := gatewaycfg.EnsureInfoURL(infoURL)
	level, err := gatewaycfg.FetchLogLevel(url, timeoutMS)
	if err != nil {
		return "", false, err
	}
	return level, true, nil
}

func trySyncLogLevel(cfg Config) {
	if strings.EqualFold(getRuntimeLogLevel(), "debug") {
		return
	}
	now := time.Now().Unix()
	if now < nextLogLevelSyncUnix.Load() {
		return
	}
	if !logLevelSyncInFlight.CompareAndSwap(0, 1) {
		return
	}
	defer logLevelSyncInFlight.Store(0)
	nextLogLevelSyncUnix.Store(now + 15)
	timeoutMS := cfg.RequestTimeoutMS
	if timeoutMS <= 0 || timeoutMS > 1500 {
		timeoutMS = 1500
	}
	level, ok, err := fetchGatewayLogLevel(cfg.GatewayConfigURL, timeoutMS)
	if !ok {
		if err != nil && strings.EqualFold(getRuntimeLogLevel(), "debug") {
			log.Printf("[DEBUG] log_level sync skipped: err=%v", err)
		}
		return
	}
	prev := getRuntimeLogLevel()
	if !strings.EqualFold(strings.TrimSpace(prev), strings.TrimSpace(level)) {
		setRuntimeLogLevel(level)
		log.Printf("context-gate-module runtime log_level updated: %s -> %s", prev, level)
	}
}

func setRuntimeLogLevel(level string) {
	lv := strings.TrimSpace(level)
	if lv == "" {
		lv = "info"
	}
	runtimeLogLevel.Store(strings.ToLower(lv))
}

func getRuntimeLogLevel() string {
	v := runtimeLogLevel.Load()
	if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
		return s
	}
	return "info"
}

func debugLog(cfg Config, format string, args ...any) {
	if strings.EqualFold(getRuntimeLogLevel(), "debug") {
		log.Printf("[DEBUG] "+format, args...)
	}
}

// Ensure relative default path works when binary launched from repo root.
func init() {
	if _, err := os.Stat("./configs/config.json"); err == nil {
		return
	}
	_ = os.Chdir(filepath.Dir(os.Args[0]))
}
