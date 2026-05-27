package httpapi

import (
	"bytes"
	"context"
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"nas-mm-gateway/internal/config"
	"nas-mm-gateway/internal/events"
	"nas-mm-gateway/internal/indexstate"
	"nas-mm-gateway/internal/ingestqueue"
	"nas-mm-gateway/internal/jetstream"
	"nas-mm-gateway/internal/modules"
	"nas-mm-gateway/internal/observability"
	"nas-mm-gateway/internal/scheduler"

	"example.com/nas-mm/querynorm"
)

var (
	gatewayImagePathExtRe  = regexp.MustCompile(`(?i)\.(jpe?g|png|gif|webp|bmp|tiff?|heic|heif|avif|raw|dng|cr2|cr3|nef|arw|orf|rw2)$`)
	gatewayOfficeDocPathRe = regexp.MustCompile(`(?i)\.(pdf|docx?|pptx?|xlsx?|rtf|md|txt|csv|ods|odt|odp)$`)
	gatewayFilenameHintRe  = regexp.MustCompile(`(?i)(^|[\\/])?[\w.-]+\.[a-z0-9]{2,5}$|[_./\\-]|\d`)
)

func gatewayFuseEnvFloat(key string, def float64) float64 {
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

func hitIsOfficeLikeDocument(h map[string]any) bool {
	if h == nil {
		return false
	}
	p := strings.ToLower(strings.TrimSpace(toString(h["path"])))
	if gatewayOfficeDocPathRe.MatchString(p) {
		return true
	}
	if ef, ok := h["exact_fields"].(map[string]any); ok {
		if b, ok2 := readBoolFromAny(ef["is_document"]); ok2 && b {
			return true
		}
	}
	return false
}

// gatewayOfficeDocScoreMult lifts PDF/PPT/office rows in unified ranking for non-image intents.
func gatewayOfficeDocScoreMult(intent string, filters map[string]any, h map[string]any) float64 {
	if strings.TrimSpace(intent) == "image" {
		return 1.0
	}
	if b, ok := toBoolAny(filters["is_image"]); ok && b {
		return 1.0
	}
	if !hitIsOfficeLikeDocument(h) {
		return 1.0
	}
	return gatewayFuseEnvFloat("NAS_MM_SEARCH_OFFICE_DOC_SCORE_MULT", 1.22)
}

// gatewayTextIndexRetrievalBoost rewards hits that the text-index already matched via FTS/LIKE
// (gateway hits omit content_text, so substring lexical boost often misses true PDF matches).
func gatewayTextIndexRetrievalBoost(modID string, h map[string]any) (boost float64, matched bool) {
	if !strings.Contains(strings.ToLower(modID), "text-index") {
		return 0, false
	}
	vk := strings.ToLower(strings.TrimSpace(toString(h["vector_kind"])))
	if b, ok := toBoolAny(h["lexical_match"]); ok && b {
		if vk == "like" || vk == "contains" {
			return gatewayFuseEnvFloat("NAS_MM_SEARCH_TEXT_FALLBACK_FUSE_BOOST", 0.08), true
		}
		return gatewayFuseEnvFloat("NAS_MM_SEARCH_TEXT_FROMTEXT_FUSE_BOOST", 0.22), true
	}
	if vk == "fts" {
		return gatewayFuseEnvFloat("NAS_MM_SEARCH_TEXT_FTS_FUSE_BOOST", 0.36), true
	}
	if vk == "like" || vk == "contains" {
		// Text-index LIKE/contains fallbacks are produced only after the module has
		// matched indexed body text, even though the gateway response intentionally
		// omits content_text. Treat them as lexical evidence so Office/PDF body
		// matches are not discarded by gateway denoising.
		return gatewayFuseEnvFloat("NAS_MM_SEARCH_TEXT_FALLBACK_FUSE_BOOST", 0.08), true
	}
	if b, ok := toBoolAny(h["from_text"]); ok && b {
		return gatewayFuseEnvFloat("NAS_MM_SEARCH_TEXT_FROMTEXT_FUSE_BOOST", 0.22), true
	}
	return 0, false
}

// skipGatewayImageVectorPenalty is true when the client explicitly asked for image-like
// results (intent or filters), not inferred from free-text keywords.
func skipGatewayImageVectorPenalty(intent string, filters map[string]any) bool {
	switch strings.TrimSpace(intent) {
	case "identity", "image":
		return true
	}
	if len(filters) == 0 {
		return false
	}
	if b, ok := toBoolAny(filters["is_image"]); ok && b {
		return true
	}
	return false
}

// gatewayImageSearchPenalty down-weights image-like hits for generic text queries so
// ID-card / photo assets do not dominate PDF/office vector recall.
func gatewayImageSearchPenalty(modID string, h map[string]any, intent string, filters map[string]any) float64 {
	if skipGatewayImageVectorPenalty(intent, filters) {
		return 1.0
	}
	mid := strings.ToLower(modID)
	if strings.Contains(mid, "text-index") {
		path := strings.ToLower(strings.TrimSpace(toString(h["path"])))
		if gatewayImagePathExtRe.MatchString(path) {
			return 0.28
		}
		if ef, ok := h["exact_fields"].(map[string]any); ok {
			if b, ok2 := readBoolFromAny(ef["is_image"]); ok2 && b {
				return 0.28
			}
		}
		return 1.0
	}
	if strings.Contains(mid, "mm-index") {
		mod := strings.ToLower(strings.TrimSpace(toString(h["modality"])))
		if mod == "" {
			mod = strings.ToLower(strings.TrimSpace(toString(h["vector_kind"])))
		}
		if strings.Contains(mod, "image") && !strings.Contains(mod, "document") {
			return 0.32
		}
	}
	return 1.0
}

type unifiedQueryIntent string

const (
	unifiedIntentHybrid        unifiedQueryIntent = "hybrid"
	unifiedIntentFilename      unifiedQueryIntent = "filename"
	unifiedIntentImageSemantic unifiedQueryIntent = "image_semantic"
	unifiedIntentAnimal        unifiedQueryIntent = "animal"
	unifiedIntentIdentity      unifiedQueryIntent = "identity"
)

type hitEvidence struct {
	Labels     []string
	Multiplier float64
	Boost      float64
}

func inferUnifiedQueryIntent(queryText, explicitIntent string, filters map[string]any) unifiedQueryIntent {
	intent := strings.TrimSpace(explicitIntent)
	switch intent {
	case "identity":
		return unifiedIntentIdentity
	case "image", "semantic":
		return unifiedIntentImageSemantic
	}
	if b, ok := toBoolAny(filters["has_animal"]); ok && b {
		return unifiedIntentAnimal
	}
	if b, ok := toBoolAny(filters["is_image"]); ok && b {
		return unifiedIntentImageSemantic
	}
	q := strings.ToLower(strings.TrimSpace(queryText))
	if q == "" {
		return unifiedIntentHybrid
	}
	if inferAnimalSpeciesFromQuery(q) != "" {
		return unifiedIntentAnimal
	}
	if gatewayFilenameHintRe.MatchString(q) {
		return unifiedIntentFilename
	}
	return unifiedIntentHybrid
}

func inferAnimalSpeciesFromQuery(q string) string {
	q = strings.ToLower(strings.TrimSpace(q))
	if q == "" {
		return ""
	}
	groups := []struct {
		species string
		words   []string
	}{
		{"cat", []string{"cat", "cats", "kitten", "feline", "猫", "猫咪", "小猫", "宠物猫", "橘猫", "狸花猫", "英短", "布偶", "暹罗"}},
		{"dog", []string{"dog", "dogs", "puppy", "canine", "狗", "狗狗", "小狗", "宠物狗", "犬"}},
		{"bird", []string{"bird", "parrot", "鸟", "鹦鹉"}},
		{"rabbit", []string{"rabbit", "bunny", "兔", "兔子"}},
	}
	for _, group := range groups {
		for _, word := range group.words {
			if strings.Contains(q, word) {
				return group.species
			}
		}
	}
	return ""
}

func classifyHitEvidence(modID string, h map[string]any, expandedQueries []string, qIntent unifiedQueryIntent) hitEvidence {
	ev := hitEvidence{Multiplier: 1.0}
	add := func(label string) {
		label = strings.TrimSpace(label)
		if label == "" {
			return
		}
		for _, existing := range ev.Labels {
			if existing == label {
				return
			}
		}
		ev.Labels = append(ev.Labels, label)
	}
	name := strings.ToLower(strings.TrimSpace(toString(h["name"])))
	hitPath := strings.ToLower(strings.TrimSpace(toString(h["path"])))
	for _, q := range expandedQueries {
		q = strings.ToLower(strings.TrimSpace(q))
		if q == "" {
			continue
		}
		if name != "" && strings.Contains(name, q) {
			add("filename_match")
			ev.Boost = maxFloat(ev.Boost, 0.28)
		}
		if hitPath != "" && strings.Contains(hitPath, q) {
			add("path_match")
			ev.Boost = maxFloat(ev.Boost, 0.18)
		}
	}
	if b, ok := toBoolAny(h["lexical_match"]); ok && b {
		add("lexical_match")
		ev.Boost = maxFloat(ev.Boost, 0.12)
	}
	vk := strings.ToLower(strings.TrimSpace(toString(h["vector_kind"])))
	if strings.Contains(strings.ToLower(modID), "text-index") {
		switch vk {
		case "fts":
			add("fts_match")
		case "like", "contains":
			add("text_contains_match")
		}
		if b, ok := toBoolAny(h["from_text"]); ok && b {
			add("text_semantic_match")
		}
	}
	if exactFieldsContainAnimalEvidence(h["exact_fields"], inferAnimalSpeciesFromQuery(strings.Join(expandedQueries, " "))) {
		add("animal_species_match")
		ev.Boost = maxFloat(ev.Boost, 0.32)
	}
	if strings.Contains(strings.ToLower(modID), "mm-index") {
		mod := strings.ToLower(strings.TrimSpace(toString(h["modality"])))
		if mod == "" {
			mod = vk
		}
		switch {
		case strings.Contains(mod, "object"):
			add("object_vector")
		case strings.Contains(mod, "image"):
			add("image_global_vector")
		default:
			add("mm_vector")
		}
		if qIntent == unifiedIntentAnimal && !hasAnyEvidence(ev.Labels, "animal_species_match", "filename_match", "path_match") {
			ev.Multiplier *= gatewayFuseEnvFloat("NAS_MM_SEARCH_ANIMAL_VECTOR_ONLY_MULT", 0.18)
		}
	}
	if qIntent == unifiedIntentFilename && hasAnyEvidence(ev.Labels, "filename_match", "path_match") {
		ev.Multiplier *= gatewayFuseEnvFloat("NAS_MM_SEARCH_FILENAME_EVIDENCE_MULT", 1.35)
	}
	sort.Strings(ev.Labels)
	return ev
}

func exactFieldsContainAnimalEvidence(raw any, species string) bool {
	if species == "" {
		return false
	}
	m, ok := raw.(map[string]any)
	if !ok || len(m) == 0 {
		return false
	}
	values := []string{}
	for _, key := range []string{"animal_species", "tags", "multilingual_terms", "summary", "search_text_zh", "search_text_en"} {
		values = append(values, toStringSliceAny(m[key])...)
		if s := strings.TrimSpace(toString(m[key])); s != "" {
			values = append(values, s)
		}
	}
	text := strings.ToLower(strings.Join(values, " "))
	if text == "" {
		return false
	}
	switch species {
	case "cat":
		return strings.Contains(text, "cat") || strings.Contains(text, "kitten") || strings.Contains(text, "feline") || strings.Contains(text, "猫")
	case "dog":
		return strings.Contains(text, "dog") || strings.Contains(text, "puppy") || strings.Contains(text, "canine") || strings.Contains(text, "狗") || strings.Contains(text, "犬")
	default:
		return strings.Contains(text, species)
	}
}

func hasAnyEvidence(labels []string, needles ...string) bool {
	for _, label := range labels {
		for _, needle := range needles {
			if label == needle {
				return true
			}
		}
	}
	return false
}

type Handler struct {
	Modules                 *modules.Manager
	Scheduler               *scheduler.Engine
	IngestQ                 *ingestqueue.Queue
	JS                      *jetstream.Client
	IndexState              *indexstate.Store
	DefaultPipelineID       string
	MaxBytes                int64
	MaxEvents               int
	DataRoot                string
	DefaultEmbeddingBaseURL string
	DefaultEmbeddingModel   string
	DefaultEmbeddingAPIKey  string
}

type searchSnapshot struct {
	Fingerprint string
	Unified     []map[string]any
	CreatedAt   time.Time
}

var (
	searchSessionsMu sync.Mutex
	searchSessions   = map[string]searchSnapshot{}
)

const (
	defaultSearchSessionTTL = 30 * time.Second
	defaultMMCandidateK     = 120
	defaultTextCandidateK   = 120
	maxCandidateK           = 500
	// Cap query variants sent to the embedding HTTP API (fusion still uses full expandQueryVariants).
	multimodalMaxEmbedQueries = 8
	embedHTTPTimeout          = 25 * time.Second
	embedFallbackParallel     = 4
)

func NewHandler(modMgr *modules.Manager, sch *scheduler.Engine, q *ingestqueue.Queue, js *jetstream.Client, idx *indexstate.Store, defaultPipelineID string, maxBytes int64, maxEvents int, dataRoot string, defaultEmbeddingBaseURL, defaultEmbeddingModel, defaultEmbeddingAPIKey string) *Handler {
	return &Handler{
		Modules:                 modMgr,
		Scheduler:               sch,
		IngestQ:                 q,
		JS:                      js,
		IndexState:              idx,
		DefaultPipelineID:       strings.TrimSpace(defaultPipelineID),
		MaxBytes:                maxBytes,
		MaxEvents:               maxEvents,
		DataRoot:                strings.TrimRight(strings.TrimSpace(dataRoot), "/"),
		DefaultEmbeddingBaseURL: strings.TrimSpace(defaultEmbeddingBaseURL),
		DefaultEmbeddingModel:   strings.TrimSpace(defaultEmbeddingModel),
		DefaultEmbeddingAPIKey:  strings.TrimSpace(defaultEmbeddingAPIKey),
	}
}

func (h *Handler) Register(mux *http.ServeMux) {
	mux.HandleFunc("/v1/modules", h.handleModules)
	mux.HandleFunc("/v1/modules/", h.handleModuleAction)
	mux.HandleFunc("/v1/services", h.handleServices)
	mux.HandleFunc("/v1/search/by-service", h.handleSearchByService)
	mux.HandleFunc("/v1/pipelines", h.handlePipelines)
	mux.HandleFunc("/v1/pipelines/runs", h.handlePipelineRuns)
	mux.HandleFunc("/v1/pipelines/runs/", h.handlePipelineRunGet)
	mux.HandleFunc("/v1/pipelines/dead-letters", h.handleDeadLetters)
	mux.HandleFunc("/v1/pipelines/dead-letters/", h.handleDeadLetterRequeue)
	mux.HandleFunc("/v1/pipelines/tasks/complete", h.handleTaskComplete)
	mux.HandleFunc("/v1/index/files", h.handleIndexFiles)
	mux.HandleFunc("/v1/index/files/", h.handleIndexFileByID)
	mux.HandleFunc("/v1/index/replay/file/", h.handleIndexReplayFile)
	mux.HandleFunc("/v1/index/reconcile/replay", h.handleIndexReconcileReplay)
	mux.HandleFunc("/v1/search/graph", h.handleGraphSearch)
	mux.HandleFunc("/v1/search/multimodal", h.handleMultimodalSearch)
	mux.HandleFunc("/v1/index/policy/visibility", h.handleIndexPolicyVisibilityUpdate)
	mux.HandleFunc("/v1/animals/profiles", h.handleAnimalProfiles)
	mux.HandleFunc("/v1/animals/profiles/", h.handleAnimalProfileByID)
	mux.HandleFunc("/v1/animals/timeline/", h.handleAnimalTimelineByID)
	mux.HandleFunc("/v1/animals/rebuild", h.handleAnimalProfilesRebuild)
	mux.HandleFunc("/v1/faces/profiles", h.handleFaceProfiles)
	mux.HandleFunc("/v1/faces/profiles/", h.handleFaceProfileByID)
	mux.HandleFunc("/v1/faces/timeline/", h.handleFaceTimelineByID)
	mux.HandleFunc("/v1/faces/rebuild", h.handleFaceProfilesRebuild)
	mux.HandleFunc("/v1/faces/rename", h.handleFaceRename)
	mux.HandleFunc("/v1/faces/merge", h.handleFaceMerge)
	mux.HandleFunc("/v1/faces/observations/remove", h.handleFaceRemoveFromCluster)
	mux.HandleFunc("/v1/faces/observations/move", h.handleFaceMoveObservation)
	mux.HandleFunc("/v1/faces/observations", h.handleFaceObservationsDelete)
	mux.HandleFunc("/events", h.handleEvents)
	mux.HandleFunc("/events/queue", h.handleEventsQueue)
}

func (h *Handler) handleModules(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"modules": h.Modules.List()})
	case http.MethodPost:
		var req modules.Module
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		out, err := h.Modules.Upsert(req)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, out)
	default:
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
	}
}

func (h *Handler) handleModuleAction(w http.ResponseWriter, r *http.Request) {
	trimmed := strings.TrimPrefix(r.URL.Path, "/v1/modules/")
	parts := strings.Split(trimmed, "/")
	if len(parts) == 0 || strings.TrimSpace(parts[0]) == "" {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "not found"})
		return
	}
	id := parts[0]
	if len(parts) == 1 {
		switch r.Method {
		case http.MethodGet:
			out, ok := h.Modules.Get(id)
			if !ok {
				writeJSON(w, http.StatusNotFound, map[string]any{"error": "module not found"})
				return
			}
			writeJSON(w, http.StatusOK, out)
		case http.MethodDelete:
			out, err := h.Modules.Delete(id)
			if err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
				return
			}
			writeJSON(w, http.StatusOK, out)
		default:
			writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		}
		return
	}
	action := parts[1]
	var (
		out modules.Module
		err error
	)
	switch action {
	case "activate":
		out, err = h.Modules.Activate(id)
	case "deactivate":
		out, err = h.Modules.Deactivate(id)
	case "refresh":
		out, err = h.Modules.Refresh(id)
	case "warmup":
		h.handleModuleWarmup(w, r, id)
		return
	default:
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "unknown action"})
		return
	}
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (h *Handler) handleModuleWarmup(w http.ResponseWriter, r *http.Request, id string) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	mod, ok := h.Modules.Get(id)
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "module not found"})
		return
	}
	var req struct {
		Action        string         `json:"action"`
		Input         map[string]any `json:"input"`
		ActivateAfter bool           `json:"activate_after"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid json"})
		return
	}
	action := strings.TrimSpace(req.Action)
	if action == "" {
		action = mod.Kind + ".batch.bootstrap"
	}
	callCtx, cancel := context.WithTimeout(r.Context(), time.Duration(max(10000, mod.TimeoutMS))*time.Millisecond)
	defer cancel()
	resp, err := modules.InvokeAction(callCtx, mod, action, req.Input)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	if req.ActivateAfter {
		if _, err := h.Modules.Activate(id); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error(), "warmup_output": resp.Output})
			return
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":             true,
		"module_id":      id,
		"action":         action,
		"activated":      req.ActivateAfter,
		"warmup_output":  resp.Output,
		"schema_version": mod.SchemaVersion,
	})
}

func (h *Handler) handleServices(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	mods := h.Modules.List()
	byService := map[string][]map[string]any{}
	for _, mod := range mods {
		if !mod.Enabled {
			continue
		}
		services := mod.Services
		// Keep /v1/services informative even when heartbeat capability payload
		// is temporarily missing: expose built-in search actions for index modules.
		if len(services) == 0 {
			switch mod.ID {
			case "mm-index-module":
				services = []modules.ServiceCapability{{Service: "search", Action: "mm.search"}}
			case "text-index-module":
				services = []modules.ServiceCapability{{Service: "search", Action: "text.search"}}
			}
		}
		for _, svc := range services {
			byService[svc.Service] = append(byService[svc.Service], map[string]any{
				"module_id":     mod.ID,
				"kind":          mod.Kind,
				"action":        svc.Action,
				"input_schema":  svc.InputSchema,
				"output_schema": svc.OutputSchema,
			})
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"services": byService})
}

func (h *Handler) handleSearchByService(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	var req struct {
		Service string         `json:"service"`
		Action  string         `json:"action"`
		Input   map[string]any `json:"input"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid json"})
		return
	}
	service := strings.TrimSpace(req.Service)
	if service == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "service required"})
		return
	}
	mod, action, ok := h.Modules.ResolveServiceAction(service, strings.TrimSpace(req.Action))
	if !ok {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "service unavailable", "service": service})
		return
	}
	callCtx, cancel := context.WithTimeout(r.Context(), time.Duration(max(3000, mod.TimeoutMS))*time.Millisecond)
	defer cancel()
	out, err := modules.InvokeAction(callCtx, mod, action, req.Input)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error(), "service": service, "module_id": mod.ID, "action": action})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":             true,
		"service":        service,
		"module_id":      mod.ID,
		"action":         action,
		"schema_version": mod.SchemaVersion,
		"output":         out.Output,
	})
}

func (h *Handler) handlePipelines(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	ids, err := h.Scheduler.ListPipelines()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"pipelines": ids})
}

func (h *Handler) handlePipelineRuns(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"runs": h.Scheduler.ListRuns()})
	case http.MethodPost:
		var req config.PipelineRunRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		run, err := h.Scheduler.Submit(req.PipelineID, req.Input, req.ScheduledAtUnix)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, run)
	default:
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
	}
}

func (h *Handler) handlePipelineRunGet(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	id := strings.TrimPrefix(r.URL.Path, "/v1/pipelines/runs/")
	run, ok := h.Scheduler.GetRun(id)
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "run not found"})
		return
	}
	writeJSON(w, http.StatusOK, run)
}

func (h *Handler) handleDeadLetters(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"dead_letters": h.Scheduler.ListDeadLetters()})
}

func (h *Handler) handleDeadLetterRequeue(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	id := strings.TrimPrefix(r.URL.Path, "/v1/pipelines/dead-letters/")
	id = strings.TrimSuffix(id, "/requeue")
	id = strings.TrimSpace(id)
	if id == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "dead-letter id required"})
		return
	}
	run, err := h.Scheduler.RequeueDeadLetter(id)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "run": run})
}

func (h *Handler) handleTaskComplete(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	var req struct {
		RunID   string         `json:"run_id"`
		NodeID  string         `json:"node_id"`
		Success bool           `json:"success"`
		Output  map[string]any `json:"output"`
		Error   string         `json:"error"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid json"})
		return
	}
	if err := h.Scheduler.CompleteEnqueuedTask(strings.TrimSpace(req.RunID), strings.TrimSpace(req.NodeID), req.Success, req.Output, req.Error); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	clearSearchSnapshots("task_complete")
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func writeJSON(w http.ResponseWriter, code int, body any) {
	w.Header().Set("content-type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(body)
}

func (h *Handler) handleEvents(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("allow", http.MethodPost)
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	if h.JS == nil && h.IngestQ == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "no ingest backend configured"})
		return
	}
	defer r.Body.Close()
	maxBytes := h.MaxBytes
	if maxBytes <= 0 {
		maxBytes = 10 * 1024 * 1024
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxBytes)
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "read body error"})
		return
	}
	evs, err := events.DecodeIncomingEvents(raw)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid events payload: " + err.Error()})
		return
	}
	observability.Debugf("events.decode ok count=%d remote=%s", len(evs), r.RemoteAddr)
	maxEvents := h.MaxEvents
	if maxEvents <= 0 {
		maxEvents = 1000
	}
	if len(evs) > maxEvents {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "too many events"})
		return
	}
	for i := range evs {
		evs[i].Path = h.resolveEventPath(evs[i].Path)
		evs[i].FileID = events.NormalizeFileID(evs[i].FileID, evs[i].Path)
		if err := events.Validate(evs[i]); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid event: " + err.Error()})
			return
		}
	}
	published := 0
	accepted := 0
	dropped := 0
	for _, ev := range evs {
		if events.IsTrashPath(ev.Path) {
			dropped++
			observability.Debugf("events.ingest drop file_id=%s path=%s reason=trash_path", ev.FileID, ev.Path)
			continue
		}
		if h.IndexState != nil {
			ok, reason, err := h.IndexState.AcceptAndUpsertEvent(ev)
			if err != nil {
				observability.Warnf("indexstate upsert event failed file_id=%s path=%s err=%v", ev.FileID, ev.Path, err)
			}
			if !ok {
				dropped++
				observability.Debugf("events.ingest drop file_id=%s path=%s reason=%s", ev.FileID, ev.Path, reason)
				continue
			}
		}
		accepted++
		if strings.EqualFold(strings.TrimSpace(ev.IndexMode), "directory") {
			observability.Debugf("events.ingest indexstate-only file_id=%s path=%s index_mode=%s", ev.FileID, ev.Path, ev.IndexMode)
			continue
		}
		// Prefer JetStream when available.
		if h.JS != nil {
			if err := h.JS.PublishJSON(r.Context(), ev); err != nil {
				writeJSON(w, http.StatusBadGateway, map[string]any{"error": "jetstream publish failed: " + err.Error()})
				return
			}
			published++
			continue
		}
		if h.IngestQ != nil {
			if err := h.IngestQ.Enqueue(ev); err != nil {
				writeJSON(w, http.StatusServiceUnavailable, map[string]any{
					"error":       "event queue full",
					"received":    len(evs),
					"published":   published,
					"queue_stats": h.IngestQ.Stats(),
				})
				return
			}
			published++
		}
	}
	if accepted > 0 {
		clearSearchSnapshots("events_ingest")
	}
	if h.JS != nil {
		observability.Infof("events.ingest received=%d published=%d backend=jetstream remote=%s", len(evs), published, r.RemoteAddr)
	} else if h.IngestQ != nil {
		observability.Infof("events.ingest received=%d published=%d backend=memqueue depth=%d remote=%s", len(evs), published, h.IngestQ.Depth(), r.RemoteAddr)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"received":  len(evs),
		"accepted":  accepted,
		"dropped":   dropped,
		"published": published,
		"backend": func() string {
			if h.JS != nil {
				return "jetstream"
			}
			return "memqueue"
		}(),
		"queue": func() any {
			if h.IngestQ != nil {
				return h.IngestQ.Stats()
			}
			return nil
		}(),
	})
}

func (h *Handler) resolveEventPath(p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return ""
	}
	if h.DataRoot == "" {
		return p
	}
	if p == h.DataRoot || strings.HasPrefix(p, h.DataRoot+"/") {
		return p
	}
	if strings.HasPrefix(p, "/") {
		return path.Clean(h.DataRoot + p)
	}
	return path.Clean(h.DataRoot + "/" + p)
}

func (h *Handler) handleEventsQueue(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	if h.IngestQ == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "ingest queue not configured"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "queue": h.IngestQ.Stats()})
}

func (h *Handler) handleGraphSearch(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	var req struct {
		Query           string         `json:"query"`
		Limit           int            `json:"limit"`
		Offset          int            `json:"offset"`
		RequesterUserID string         `json:"requester_user_id"`
		OwnerUserID     string         `json:"owner_user_id"`
		SourceTypes     []string       `json:"source_types"`
		Filters         map[string]any `json:"filters"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid json"})
		return
	}
	if req.Limit <= 0 {
		req.Limit = 20
	}
	if req.Limit > 100 {
		req.Limit = 100
	}
	if req.Offset < 0 {
		req.Offset = 0
	}
	mod, ok := h.Modules.Get("memory-index-module")
	if !ok || !mod.Enabled {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "memory-index-module not enabled"})
		return
	}
	owner := strings.TrimSpace(req.OwnerUserID)
	if owner == "" {
		owner = strings.TrimSpace(req.RequesterUserID)
	}
	input := map[string]any{
		"query":             req.Query,
		"limit":             req.Limit,
		"offset":            req.Offset,
		"owner_user_id":     owner,
		"requester_user_id": strings.TrimSpace(req.RequesterUserID),
		"source_types":      req.SourceTypes,
		"filters":           req.Filters,
	}
	callCtx, cancel := context.WithTimeout(r.Context(), time.Duration(max(2000, mod.TimeoutMS))*time.Millisecond)
	defer cancel()
	out, err := modules.InvokeAction(callCtx, mod, "memory.search", input)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error(), "module_id": mod.ID})
		return
	}
	resp := map[string]any{
		"ok":             true,
		"query":          req.Query,
		"limit":          req.Limit,
		"offset":         req.Offset,
		"source":         "memory_graph",
		"queried_module": mod.ID,
		"hits":           toMapList(out.Output["hits"]),
		"total":          out.Output["total"],
		"mode":           out.Output["mode"],
	}
	if owner != "" {
		resp["owner_user_id"] = owner
	}
	writeJSON(w, http.StatusOK, resp)
}

func (h *Handler) handleIndexFiles(w http.ResponseWriter, r *http.Request) {
	if h.IndexState == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "index state disabled"})
		return
	}
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	if p := strings.TrimSpace(r.URL.Query().Get("path")); p != "" {
		resolved := h.resolveEventPath(p)
		if fs, ok := h.IndexState.GetByPath(resolved); ok {
			writeJSON(w, http.StatusOK, map[string]any{"file": fs})
			return
		}
		// Indexed paths are often deeper than data_root + logical segment (e.g. .../users/x/documents/a.pdf).
		if fs, ok := h.IndexState.FindUniquePathSuffix(p); ok {
			writeJSON(w, http.StatusOK, map[string]any{"file": fs})
			return
		}
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "file not found by path"})
		return
	}
	limit, _ := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("limit")))
	writeJSON(w, http.StatusOK, map[string]any{"files": h.IndexState.List(limit)})
}

func (h *Handler) handleIndexFileByID(w http.ResponseWriter, r *http.Request) {
	if h.IndexState == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "index state disabled"})
		return
	}
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	id := strings.TrimSpace(strings.TrimPrefix(r.URL.Path, "/v1/index/files/"))
	if id == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "file_id required"})
		return
	}
	fs, ok := h.IndexState.Get(id)
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "file not found"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"file": fs})
}

func (h *Handler) handleIndexReplayFile(w http.ResponseWriter, r *http.Request) {
	if h.IndexState == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "index state disabled"})
		return
	}
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	id := strings.TrimSpace(strings.TrimPrefix(r.URL.Path, "/v1/index/replay/file/"))
	if id == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "file_id required"})
		return
	}
	fs, ok := h.IndexState.Get(id)
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "file not found"})
		return
	}
	pipelineID := h.DefaultPipelineID
	if p := strings.TrimSpace(r.URL.Query().Get("pipeline_id")); p != "" {
		pipelineID = p
	}
	if pipelineID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "pipeline_id required"})
		return
	}
	_, err := h.Scheduler.Submit(pipelineID, events.BuildSchedulerRunInput(fs.LastEvent), 0)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "replayed_file_id": id, "pipeline_id": pipelineID})
}

func (h *Handler) handleIndexReconcileReplay(w http.ResponseWriter, r *http.Request) {
	if h.IndexState == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "index state disabled"})
		return
	}
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	pipelineID := h.DefaultPipelineID
	if p := strings.TrimSpace(r.URL.Query().Get("pipeline_id")); p != "" {
		pipelineID = p
	}
	if pipelineID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "pipeline_id required"})
		return
	}
	limit, _ := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("limit")))
	if limit <= 0 {
		limit = 200
	}
	files := h.IndexState.List(limit)
	replayed := 0
	errorsN := 0
	for _, fs := range files {
		if fs == nil {
			continue
		}
		needsReplay := false
		for _, st := range fs.NodeStates {
			if st.Status == "failed" {
				needsReplay = true
				break
			}
		}
		if !needsReplay {
			continue
		}
		if _, err := h.Scheduler.Submit(pipelineID, events.BuildSchedulerRunInput(fs.LastEvent), 0); err != nil {
			errorsN++
			continue
		}
		replayed++
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":          true,
		"pipeline_id": pipelineID,
		"checked":     len(files),
		"replayed":    replayed,
		"errors":      errorsN,
	})
}

func (h *Handler) handleMultimodalSearch(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	tAll := time.Now()
	trace := fmt.Sprintf("st%x", time.Now().UnixNano())
	var (
		msPrep, msExpand, msEmbed, msSnap, msModules, msFuse, msFilters, msPage int64
	)
	var req struct {
		Query                     string         `json:"query"`
		Limit                     int            `json:"limit"`
		Offset                    int            `json:"offset"`
		Cursor                    string         `json:"cursor"`
		SessionID                 string         `json:"session_id"`
		QueryVectors              map[string]any `json:"query_vectors"`
		IncludeExplanation        bool           `json:"include_explanation"`
		MMCandidateK              *int           `json:"mm_candidate_k"`
		TextCandidateK            *int           `json:"text_candidate_k"`
		SkipAutoVectorize         bool           `json:"skip_auto_vectorize"`
		EmbeddingBaseURL          string         `json:"embedding_base_url"`
		EmbeddingModel            string         `json:"embedding_model"`
		EmbeddingAPIKey           string         `json:"embedding_api_key"`
		ModuleIDs                 []string       `json:"module_ids"`
		RequesterUserID           string         `json:"requester_user_id"`
		RequesterVisibilityTokens []string       `json:"requester_visibility_tokens"`
		Intent                    string         `json:"intent"`
		SearchMode                string         `json:"search_mode"`
		Filters                   map[string]any `json:"filters"`
		FileTypes                 []string       `json:"file_types"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid json"})
		return
	}
	if strings.TrimSpace(req.EmbeddingBaseURL) == "" && strings.TrimSpace(h.DefaultEmbeddingBaseURL) != "" {
		req.EmbeddingBaseURL = h.DefaultEmbeddingBaseURL
	}
	if strings.TrimSpace(req.EmbeddingModel) == "" && strings.TrimSpace(h.DefaultEmbeddingModel) != "" {
		req.EmbeddingModel = h.DefaultEmbeddingModel
	}
	if strings.TrimSpace(req.EmbeddingAPIKey) == "" && strings.TrimSpace(h.DefaultEmbeddingAPIKey) != "" {
		req.EmbeddingAPIKey = h.DefaultEmbeddingAPIKey
	}
	if req.Limit <= 0 {
		req.Limit = 20
	}
	if req.Limit > 100 {
		req.Limit = 100
	}
	if req.Offset < 0 {
		req.Offset = 0
	}
	kFromLimit := candidateKFromLimit(req.Limit)
	mmK := normalizeCandidateK(kFromLimit, defaultMMCandidateK)
	textK := normalizeCandidateK(kFromLimit, defaultTextCandidateK)
	if req.MMCandidateK != nil {
		mmK = normalizeCandidateK(*req.MMCandidateK, defaultMMCandidateK)
	}
	if req.TextCandidateK != nil {
		textK = normalizeCandidateK(*req.TextCandidateK, defaultTextCandidateK)
	}
	msPrep = time.Since(tAll).Milliseconds()
	queryText := strings.TrimSpace(req.Query)
	intent := normalizeSearchIntent(req.Intent)
	searchMode := normalizeGatewaySearchMode(req.SearchMode)
	effectiveFilters := normalizeSearchFilters(req.Filters, req.FileTypes)
	queryIntent := inferUnifiedQueryIntent(queryText, intent, effectiveFilters)
	autoVectorized := false
	autoVectorizeError := ""
	fastTextOnly := searchMode == "fast"
	skipAutoVec := req.SkipAutoVectorize || onlyTextIndexModules(req.ModuleIDs) || fastTextOnly
	var expandedQueries []string
	tExpand := time.Now()
	if queryText != "" {
		expandedQueries = expandQueryVariants(queryText)
	}
	msExpand = time.Since(tExpand).Milliseconds()
	tEmbed := time.Now()
	needParallelEmbedLane := !skipAutoVec && isQueryVectorsEffectivelyEmpty(req.QueryVectors) && queryText != ""
	type embedLaneResult struct {
		vec []float64
		err error
	}
	if needParallelEmbedLane {
		embedSubset := expandedQueries
		embedCap := multimodalEmbedVariantCap()
		if len(embedSubset) > embedCap {
			embedSubset = embedSubset[:embedCap]
		}
		embedCh := make(chan embedLaneResult, 1)
		go func() {
			vec, err := embedAndPoolQueries(r.Context(), req.EmbeddingBaseURL, req.EmbeddingModel, req.EmbeddingAPIKey, embedSubset)
			embedCh <- embedLaneResult{vec: vec, err: err}
		}()
		// Do not run text.search with fts_only in parallel: when FTS misses (common for CJK vs English
		// captions), fusion used only those empty hits and never re-invoked text with query_vectors.
		er := <-embedCh
		msEmbed = time.Since(tEmbed).Milliseconds()
		if er.err != nil {
			autoVectorizeError = er.err.Error()
		} else if len(er.vec) > 0 {
			req.QueryVectors = map[string]any{
				"object":       er.vec,
				"image_global": er.vec,
				"text_summary": er.vec,
				"text_chunk":   er.vec,
			}
			autoVectorized = true
		}
	} else {
		if !skipAutoVec && isQueryVectorsEffectivelyEmpty(req.QueryVectors) && queryText != "" {
			embedSubset := expandedQueries
			embedCap := multimodalEmbedVariantCap()
			if len(embedSubset) > embedCap {
				embedSubset = embedSubset[:embedCap]
			}
			vec, err := embedAndPoolQueries(r.Context(), req.EmbeddingBaseURL, req.EmbeddingModel, req.EmbeddingAPIKey, embedSubset)
			if err != nil {
				autoVectorizeError = err.Error()
			} else if len(vec) > 0 {
				req.QueryVectors = map[string]any{
					"object":       vec,
					"image_global": vec,
					"text_summary": vec,
					"text_chunk":   vec,
				}
				autoVectorized = true
			}
		}
		msEmbed = time.Since(tEmbed).Milliseconds()
	}
	fingerprint := buildSearchFingerprint(req.Query, req.QueryVectors, mmK, textK, autoVectorized, expandedQueries, effectiveFilters, intent, searchMode)
	sessionID := strings.TrimSpace(req.SessionID)
	tSnap := time.Now()
	snapshot, snapshotOK := getSearchSnapshot(sessionID, fingerprint)
	msSnap = time.Since(tSnap).Milliseconds()
	unifiedAll := []map[string]any{}
	moduleHits := map[string][]map[string]any{}
	moduleErrors := map[string]string{}
	queriedModules := []string{}
	if snapshotOK {
		unifiedAll = snapshot.Unified
	} else {
		tMods := time.Now()
		searchMods := h.resolveSearchModules(req.ModuleIDs)
		if fastTextOnly {
			searchMods = onlyTextSearchModules(searchMods)
		}
		if len(searchMods) == 0 {
			writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "no enabled search module"})
			return
		}
		type modResult struct {
			ModuleID string
			Action   string
			Hits     []map[string]any
			Err      string
			Elapsed  time.Duration
		}
		results := make([]modResult, 0, len(searchMods))
		var wg sync.WaitGroup
		var resultMu sync.Mutex
		for _, mod := range searchMods {
			mod := mod
			wg.Add(1)
			go func() {
				defer wg.Done()
				tOne := time.Now()
				action := resolveSearchAction(mod)
				if action == "" {
					resultMu.Lock()
					results = append(results, modResult{ModuleID: mod.ID, Action: action, Err: "search action not found", Elapsed: time.Since(tOne)})
					resultMu.Unlock()
					return
				}
				input := map[string]any{
					"query":                       req.Query,
					"limit":                       mmK,
					"offset":                      0,
					"mode":                        "hybrid",
					"exact_filters":               effectiveFilters,
					"gateway_filters":             effectiveFilters,
					"requester_user_id":           strings.TrimSpace(req.RequesterUserID),
					"requester_visibility_tokens": normalizeStringList(req.RequesterVisibilityTokens),
					"intent":                      intent,
				}
				// Text-index hybrid uses richer in-process query embeddings (phrase variants / CJK bridges)
				// when query_vectors is absent. Gateway's embedAndPoolQueries(expandQueryVariants) alone often
				// misses text Qdrant recall for the same user query, leaving fusion dominated by mm image_global.
				// Omit gateway-injected vectors for text modules unless NAS_MM_GATEWAY_PASS_QUERY_VECTORS_TO_TEXT_INDEX=1.
				isText := strings.Contains(mod.ID, "text") || strings.HasPrefix(action, "text.")
				omitGatewayQVec := autoVectorized && strings.TrimSpace(os.Getenv("NAS_MM_GATEWAY_PASS_QUERY_VECTORS_TO_TEXT_INDEX")) != "1"
				if !(isText && omitGatewayQVec) {
					input["query_vectors"] = req.QueryVectors
				}
				// Text modules generally use textual candidate sizing.
				if isText {
					input["limit"] = textK
					if fastTextOnly {
						input["mode"] = "text"
						input["fts_only"] = true
					}
				}
				if strings.TrimSpace(req.Query) == "" && (strings.Contains(mod.ID, "text") || strings.HasPrefix(action, "text.")) {
					// Empty textual query has little value and some implementations short-circuit anyway.
					resultMu.Lock()
					results = append(results, modResult{ModuleID: mod.ID, Action: action, Hits: []map[string]any{}, Elapsed: time.Since(tOne)})
					resultMu.Unlock()
					return
				}
				callCtx, cancel := context.WithTimeout(r.Context(), time.Duration(max(2000, mod.TimeoutMS))*time.Millisecond)
				defer cancel()
				out, err := modules.InvokeAction(callCtx, mod, action, input)
				if err != nil {
					resultMu.Lock()
					results = append(results, modResult{ModuleID: mod.ID, Action: action, Err: err.Error(), Elapsed: time.Since(tOne)})
					resultMu.Unlock()
					return
				}
				hits := toMapList(out.Output["hits"])
				resultMu.Lock()
				results = append(results, modResult{ModuleID: mod.ID, Action: action, Hits: hits, Elapsed: time.Since(tOne)})
				resultMu.Unlock()
			}()
		}
		wg.Wait()
		msModules = time.Since(tMods).Milliseconds()
		for _, res := range results {
			topAssetID := ""
			topScore := 0.0
			if len(res.Hits) > 0 {
				topAssetID = strings.TrimSpace(toString(res.Hits[0]["asset_id"]))
				topScore = toFloat(res.Hits[0]["score"])
			}
			observability.Debugf("multimodal_search trace=%s module_invoke module_id=%s action=%s ms=%d hits=%d top_asset_id=%s top_score=%.6f err=%q",
				trace, res.ModuleID, res.Action, res.Elapsed.Milliseconds(), len(res.Hits), topAssetID, topScore, res.Err)
			queriedModules = append(queriedModules, res.ModuleID)
			if res.Err == "" {
				moduleHits[res.ModuleID] = res.Hits
			} else {
				moduleErrors[res.ModuleID] = res.Err
			}
		}
		if len(moduleHits) == 0 {
			writeJSON(w, http.StatusBadGateway, map[string]any{
				"error":         "all search modules failed",
				"module_errors": moduleErrors,
			})
			return
		}
		tFuse := time.Now()
		unifiedAll = fuseModuleHits(moduleHits, max(mmK, textK), queryText, expandedQueries, intent, effectiveFilters, queryIntent)
		msFuse = time.Since(tFuse).Milliseconds()
		sessionID = upsertSearchSnapshot(sessionID, fingerprint, unifiedAll)
	}
	tFilters := time.Now()
	unifiedAll = applyUnifiedFilters(unifiedAll, effectiveFilters)
	msFilters = time.Since(tFilters).Milliseconds()

	resp := map[string]any{
		"ok":              true,
		"query":           req.Query,
		"limit":           req.Limit,
		"offset":          req.Offset,
		"auto_vectorized": autoVectorized,
		"session_id":      sessionID,
		"intent":          intent,
		"query_intent":    string(queryIntent),
		"search_mode":     searchMode,
	}
	if skipAutoVec && isQueryVectorsEffectivelyEmpty(req.QueryVectors) && queryText != "" {
		resp["auto_vectorize_skipped"] = true
	}
	if len(effectiveFilters) > 0 {
		resp["filters"] = effectiveFilters
	}
	if len(expandedQueries) > 0 {
		resp["query_expansions"] = expandedQueries
	}
	if autoVectorizeError != "" {
		resp["auto_vectorize_error"] = autoVectorizeError
	}
	tPage := time.Now()
	unifiedPage, unifiedTotal, unifiedNext := paginateMapHitsWithCursor(unifiedAll, req.Offset, req.Limit, req.Cursor, false)
	msPage = time.Since(tPage).Milliseconds()
	resp["unified_total"] = unifiedTotal
	resp["unified_count"] = len(unifiedPage)
	resp["unified_hits"] = unifiedPage
	resp["unified_next_cursor"] = unifiedNext
	if len(queriedModules) > 0 {
		sort.Strings(queriedModules)
		resp["queried_modules"] = queriedModules
	}
	if len(moduleErrors) > 0 {
		resp["module_errors"] = moduleErrors
	}
	if req.IncludeExplanation {
		resp["explanation_skipped"] = "raganything removed"
	}
	qPreview := queryText
	if len([]rune(qPreview)) > 48 {
		qPreview = string([]rune(qPreview)[:48]) + "…"
	}
	observability.Debugf("multimodal_search trace=%s session_id=%s remote=%s query_preview=%q intent=%s query_intent=%s search_mode=%s snapshot_hit=%v skip_auto_vec=%v auto_vectorized=%v mm_k=%d text_k=%d unified_in=%d page_out=%d ms={prep:%d,expand:%d,embed:%d,snapshot:%d,modules_wall:%d,fuse:%d,filters:%d,paginate:%d,total:%d}",
		trace, sessionID, r.RemoteAddr, qPreview, intent, queryIntent, searchMode, snapshotOK, skipAutoVec, autoVectorized, mmK, textK, len(unifiedAll), len(unifiedPage),
		msPrep, msExpand, msEmbed, msSnap, msModules, msFuse, msFilters, msPage, time.Since(tAll).Milliseconds())
	writeJSON(w, http.StatusOK, resp)
}

func normalizeCandidateK(v, def int) int {
	if v <= 0 {
		v = def
	}
	if v > maxCandidateK {
		v = maxCandidateK
	}
	return v
}

// candidateKFromLimit picks a smaller default recall window when the client does not set mm/text K,
// so tiny corpora and UI pages with small limit do not pay for 120-deep module scans.
func candidateKFromLimit(limit int) int {
	if limit <= 0 {
		limit = 20
	}
	k := limit * 4
	if k < 24 {
		k = 24
	}
	capK := 80
	if v := strings.TrimSpace(os.Getenv("NAS_MM_SEARCH_CANDIDATE_K_CAP")); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n >= 16 {
			capK = n
		}
	}
	if k > capK {
		k = capK
	}
	return k
}

func multimodalEmbedVariantCap() int {
	def := multimodalMaxEmbedQueries
	v := strings.TrimSpace(os.Getenv("NAS_MM_SEARCH_EMBED_MAX_VARIANTS"))
	if v == "" {
		return def
	}
	n, err := strconv.Atoi(v)
	if err != nil || n <= 0 {
		return def
	}
	if n > 24 {
		n = 24
	}
	return n
}

func onlyTextIndexModules(moduleIDs []string) bool {
	if len(moduleIDs) == 0 {
		return false
	}
	for _, id := range moduleIDs {
		if strings.TrimSpace(id) != "text-index-module" {
			return false
		}
	}
	return true
}

func onlyTextSearchModules(mods []modules.Module) []modules.Module {
	out := make([]modules.Module, 0, len(mods))
	for _, mod := range mods {
		action := resolveSearchAction(mod)
		if strings.Contains(mod.ID, "text") || strings.HasPrefix(action, "text.") {
			out = append(out, mod)
		}
	}
	return out
}

func buildSearchFingerprint(query string, queryVectors map[string]any, mmK, textK int, auto bool, expansions []string, filters map[string]any, intent string, searchMode string) string {
	omitTextGatewayQVec := auto && strings.TrimSpace(os.Getenv("NAS_MM_GATEWAY_PASS_QUERY_VECTORS_TO_TEXT_INDEX")) != "1"
	payload := map[string]any{
		"query":            strings.TrimSpace(query),
		"query_vectors":    queryVectors,
		"mm_candidate_k":   mmK,
		"text_candidate_k": textK,
		"auto_vectorized":  auto,
		"expansions":       expansions,
		"filters":          filters,
		"intent":           intent,
		"search_mode":      searchMode,
		// Bumps fingerprint when multimodal stops injecting gateway pooled vectors into text-index (see handleMultimodalSearch).
		"omit_gateway_qvec_for_text_index": omitTextGatewayQVec,
	}
	b, _ := json.Marshal(payload)
	sum := sha1.Sum(b)
	return hex.EncodeToString(sum[:])
}

func getSearchSnapshot(sessionID, fingerprint string) (searchSnapshot, bool) {
	searchSessionsMu.Lock()
	defer searchSessionsMu.Unlock()
	cleanupSearchSnapshotsLocked()
	if strings.TrimSpace(sessionID) == "" {
		return searchSnapshot{}, false
	}
	s, ok := searchSessions[sessionID]
	if !ok {
		return searchSnapshot{}, false
	}
	if s.Fingerprint != fingerprint {
		return searchSnapshot{}, false
	}
	return s, true
}

func upsertSearchSnapshot(sessionID, fingerprint string, unified []map[string]any) string {
	searchSessionsMu.Lock()
	defer searchSessionsMu.Unlock()
	cleanupSearchSnapshotsLocked()
	if strings.TrimSpace(sessionID) == "" {
		sessionID = "ss-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	}
	searchSessions[sessionID] = searchSnapshot{
		Fingerprint: fingerprint,
		Unified:     unified,
		CreatedAt:   time.Now(),
	}
	return sessionID
}

func cleanupSearchSnapshotsLocked() {
	now := time.Now()
	ttl := searchSessionTTL()
	for k, v := range searchSessions {
		if now.Sub(v.CreatedAt) > ttl {
			delete(searchSessions, k)
		}
	}
}

func searchSessionTTL() time.Duration {
	raw := strings.TrimSpace(os.Getenv("NAS_MM_SEARCH_SESSION_TTL_MS"))
	if raw == "" {
		raw = strings.TrimSpace(os.Getenv("NAS_MM_SEARCH_SESSION_TTL_SECONDS"))
		if raw != "" {
			n, err := strconv.Atoi(raw)
			if err == nil && n > 0 {
				return time.Duration(n) * time.Second
			}
			return defaultSearchSessionTTL
		}
		return defaultSearchSessionTTL
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n <= 0 {
		return defaultSearchSessionTTL
	}
	return time.Duration(n) * time.Millisecond
}

func clearSearchSnapshots(reason string) int {
	searchSessionsMu.Lock()
	defer searchSessionsMu.Unlock()
	n := len(searchSessions)
	if n == 0 {
		return 0
	}
	searchSessions = map[string]searchSnapshot{}
	observability.Debugf("multimodal_search sessions cleared reason=%s count=%d", strings.TrimSpace(reason), n)
	return n
}

func expandQueryVariants(q string) []string {
	base := strings.TrimSpace(q)
	if base == "" {
		return nil
	}
	seen := map[string]struct{}{}
	out := make([]string, 0, 4)
	push := func(s string) {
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
	push(base)
	push(strings.ToLower(base))
	// Extra pooled phrase: same segmentation as text-index FTS (gse / legacy fallback).
	if aux := querynorm.EmbedAuxPhrase(base); aux != "" {
		push(aux)
	}
	// Short CJK queries align better with English visual/text indexes when pooled with caption-style prompts (multilingual embedding / CLIP-style usage).
	if hasCJK(base) {
		push("A photo depicting " + base)
		push("这是一张关于" + base + "的图片")
	}
	// Optional bridge phrases for multilingual embedding alignment (vector-only).
	for _, br := range querynorm.EmbedBridgePhrases(base) {
		push(br)
	}
	parts := strings.FieldsFunc(base, func(r rune) bool {
		return r == ',' || r == '，' || r == ';' || r == '；' || r == '。' || r == '!' || r == '！' || r == '?' || r == '？' || r == '|' || r == '/' || r == '\n' || r == '\t'
	})
	for _, p := range parts {
		push(p)
	}
	words := strings.Fields(base)
	if len(words) > 2 {
		push(strings.Join(words[:2], " "))
		push(strings.Join(words[len(words)-2:], " "))
	}
	if len(out) > 12 {
		out = out[:12]
	}
	return out
}

func normalizeSearchIntent(v string) string {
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

func normalizeGatewaySearchMode(v string) string {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "fast":
		return "fast"
	default:
		return "auto"
	}
}

func normalizeSearchFilters(filters map[string]any, fileTypes []string) map[string]any {
	out := map[string]any{}
	for k, v := range filters {
		key := strings.TrimSpace(strings.ToLower(k))
		if key == "" {
			continue
		}
		out[key] = v
	}
	if len(fileTypes) > 0 {
		exts := make([]string, 0, len(fileTypes))
		for _, t := range fileTypes {
			x := strings.ToLower(strings.TrimSpace(t))
			if x == "" {
				continue
			}
			if !strings.HasPrefix(x, ".") {
				x = "." + x
			}
			exts = append(exts, x)
		}
		if len(exts) > 0 {
			out["ext"] = exts
		}
	}
	// Optional gateway-wide default score floor via env (disabled by default).
	// This avoids accidental over-filtering for multilingual/weak-score queries.
	if _, ok := out["score_min"]; !ok {
		if v := strings.TrimSpace(os.Getenv("NAS_MM_SEARCH_DEFAULT_SCORE_MIN")); v != "" {
			if f, err := strconv.ParseFloat(v, 64); err == nil && f > 0 {
				out["score_min"] = f
			}
		}
	}
	return out
}

func isQueryVectorsEffectivelyEmpty(v map[string]any) bool {
	if len(v) == 0 {
		return true
	}
	seenNonEmpty := false
	for _, raw := range v {
		vec := toFloat64Slice(raw)
		if len(vec) > 0 {
			seenNonEmpty = true
			break
		}
	}
	return !seenNonEmpty
}

func toFloat64Slice(raw any) []float64 {
	switch arr := raw.(type) {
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
			}
		}
		return out
	default:
		return nil
	}
}

func applyUnifiedFilters(hits []map[string]any, filters map[string]any) []map[string]any {
	if len(filters) == 0 || len(hits) == 0 {
		return hits
	}
	out := make([]map[string]any, 0, len(hits))
	for _, h := range hits {
		if matchUnifiedHitFilters(h, filters) {
			out = append(out, h)
		}
	}
	return out
}

func matchUnifiedHitFilters(hit map[string]any, filters map[string]any) bool {
	ext := strings.ToLower(strings.TrimSpace(filepath.Ext(strings.TrimSpace(toString(hit["path"])))))
	if v, ok := filters["ext"]; ok {
		allowed := normalizeStringFilterValues(v, true)
		if len(allowed) > 0 {
			matched := false
			for _, a := range allowed {
				if ext == a {
					matched = true
					break
				}
			}
			if !matched {
				return false
			}
		}
	}
	if v, ok := filters["path_contains"]; ok {
		path := strings.ToLower(strings.TrimSpace(toString(hit["path"])))
		terms := normalizeStringFilterValues(v, false)
		if len(terms) > 0 {
			matched := false
			for _, t := range terms {
				if strings.Contains(path, t) {
					matched = true
					break
				}
			}
			if !matched {
				return false
			}
		}
	}
	if v, ok := filters["score_min"]; ok {
		if toFloat(hit["unified_score"]) < toFloat(v) {
			return false
		}
	}
	exactFields, _ := hit["exact_fields"].(map[string]any)
	for _, key := range []string{"is_image", "is_video", "is_document", "is_text", "has_animal", "has_person", "is_rag_supported"} {
		if want, ok := filters[key]; ok {
			wantBool, okWant := toBoolAny(want)
			if !okWant {
				continue
			}
			gotBool, okGot := readBoolFromAny(hit[key])
			if !okGot {
				gotBool, okGot = readBoolFromAny(exactFields[key])
			}
			if !okGot || gotBool != wantBool {
				return false
			}
		}
	}
	if v, ok := filters["tags_any"]; ok {
		queryTags := normalizeStringFilterValues(v, false)
		if len(queryTags) > 0 {
			tagSet := map[string]struct{}{}
			if exactFields != nil {
				for _, t := range toStringSliceAny(exactFields["tags"]) {
					tagSet[strings.ToLower(strings.TrimSpace(t))] = struct{}{}
				}
			}
			matched := false
			for _, t := range queryTags {
				if _, ok := tagSet[t]; ok {
					matched = true
					break
				}
			}
			if !matched {
				return false
			}
		}
	}
	return true
}

func normalizeStringFilterValues(v any, isExt bool) []string {
	raw := toStringSliceAny(v)
	out := make([]string, 0, len(raw))
	seen := map[string]struct{}{}
	for _, s := range raw {
		x := strings.ToLower(strings.TrimSpace(s))
		if x == "" {
			continue
		}
		if isExt && !strings.HasPrefix(x, ".") {
			x = "." + x
		}
		if _, ok := seen[x]; ok {
			continue
		}
		seen[x] = struct{}{}
		out = append(out, x)
	}
	return out
}

func toStringSliceAny(v any) []string {
	switch arr := v.(type) {
	case []string:
		return arr
	case []any:
		out := make([]string, 0, len(arr))
		for _, it := range arr {
			s := strings.TrimSpace(toString(it))
			if s != "" {
				out = append(out, s)
			}
		}
		return out
	case string:
		s := strings.TrimSpace(arr)
		if s == "" {
			return nil
		}
		return []string{s}
	default:
		return nil
	}
}

func toBoolAny(v any) (bool, bool) {
	switch b := v.(type) {
	case bool:
		return b, true
	case string:
		s := strings.ToLower(strings.TrimSpace(b))
		if s == "true" || s == "1" {
			return true, true
		}
		if s == "false" || s == "0" {
			return false, true
		}
	case float64:
		return b != 0, true
	case int:
		return b != 0, true
	}
	return false, false
}

func readBoolFromAny(v any) (bool, bool) {
	return toBoolAny(v)
}

func hasCJK(s string) bool { return querynorm.ContainsCJK(s) }

func embedAndPoolQueries(ctx context.Context, baseURL, model, apiKey string, queries []string) ([]float64, error) {
	if len(queries) == 0 {
		return nil, fmt.Errorf("empty query")
	}
	tEmb := time.Now()
	observability.Debugf("embeddings pool_start base_url_effective=%q model=%q variant_count=%d",
		embeddingBaseURL(baseURL), strings.TrimSpace(model), len(queries))
	vecs, err := embedTextsOpenAICompatible(ctx, baseURL, model, apiKey, queries)
	if err != nil {
		observability.Debugf("embeddings pool_fail ms=%d err=%v", time.Since(tEmb).Milliseconds(), err)
		return nil, fmt.Errorf("query embedding failed: %w", err)
	}
	if len(vecs) == 0 {
		observability.Debugf("embeddings pool_empty ms=%d", time.Since(tEmb).Milliseconds())
		return nil, fmt.Errorf("all query embedding attempts failed")
	}
	out := meanPoolVectors(vecs)
	observability.Debugf("embeddings pool_done ms=%d source_vectors=%d out_dim=%d", time.Since(tEmb).Milliseconds(), len(vecs), len(out))
	return out, nil
}

func embeddingSliceFromJSON(raw []any) ([]float64, error) {
	if len(raw) == 0 {
		return nil, fmt.Errorf("empty embedding")
	}
	out := make([]float64, 0, len(raw))
	for _, it := range raw {
		switch n := it.(type) {
		case float64:
			out = append(out, n)
		case float32:
			out = append(out, float64(n))
		case int:
			out = append(out, float64(n))
		}
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("no numeric embedding values")
	}
	return out, nil
}

// embeddingProviderFailure detects async / HF-style error payloads such as
// {"model":"...","state":"FAILURE"} (no OpenAI "data" or Ollama "embedding" field).
func embeddingProviderFailure(m map[string]any) error {
	st := strings.TrimSpace(toString(m["state"]))
	sl := strings.ToLower(st)
	failed := sl == "failure" || sl == "error" || sl == "failed"
	if !failed {
		if s2 := strings.TrimSpace(toString(m["status"])); strings.EqualFold(s2, "failed") {
			failed = true
			st = s2
		}
	}
	if !failed {
		return nil
	}
	var b strings.Builder
	fmt.Fprintf(&b, "embedding provider state=%q", st)
	if v, ok := m["model"]; ok {
		fmt.Fprintf(&b, " model=%v", v)
	}
	for _, k := range []string{"message", "error", "detail", "reason", "exception", "traceback"} {
		if v, ok := m[k]; ok && v != nil {
			s := strings.TrimSpace(fmt.Sprint(v))
			if s != "" && s != "{}" {
				fmt.Fprintf(&b, " %s=%s", k, truncateBody(s, 240))
			}
		}
	}
	observability.Debugf("embeddings provider_failure %s", b.String())
	return errors.New(b.String())
}

// parseEmbeddingsResponseBody supports OpenAI-style {"data":[{"embedding":[...],"index":n}]} and
// Ollama/native {"embedding":[...]} where "data" may be absent or empty.
func parseEmbeddingsResponseBody(body []byte) ([][]float64, error) {
	var parsed map[string]any
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, err
	}
	if err := embeddingProviderFailure(parsed); err != nil {
		return nil, err
	}
	if top, ok := parsed["embedding"].([]any); ok && len(top) > 0 {
		v, err := embeddingSliceFromJSON(top)
		if err != nil {
			return nil, err
		}
		return [][]float64{v}, nil
	}
	data, _ := parsed["data"].([]any)
	if len(data) == 0 {
		return nil, fmt.Errorf("embeddings response has no data")
	}
	type indexed struct {
		idx int
		vec []float64
	}
	var items []indexed
	for _, e := range data {
		m, ok := e.(map[string]any)
		if !ok {
			continue
		}
		idx := 0
		switch n := m["index"].(type) {
		case float64:
			idx = int(n)
		case int:
			idx = n
		}
		rawEmb, _ := m["embedding"].([]any)
		v, err := embeddingSliceFromJSON(rawEmb)
		if err != nil || len(v) == 0 {
			continue
		}
		items = append(items, indexed{idx: idx, vec: v})
	}
	sort.Slice(items, func(i, j int) bool { return items[i].idx < items[j].idx })
	out := make([][]float64, 0, len(items))
	for _, it := range items {
		out = append(out, it.vec)
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("embeddings response missing embedding")
	}
	return out, nil
}

func embeddingBaseURL(baseURL string) string {
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if base == "" {
		return ""
	}
	if !strings.HasSuffix(base, "/v1") {
		base = strings.TrimRight(base, "/") + "/v1"
	}
	return base
}

func describeEmbeddingInput(payload map[string]any) string {
	switch in := payload["input"].(type) {
	case []any:
		return fmt.Sprintf("input_batch_n=%d", len(in))
	case string:
		return fmt.Sprintf("input_string_runes=%d", len([]rune(in)))
	default:
		return "input_other"
	}
}

func dimOfFirstVec(vecs [][]float64) int {
	if len(vecs) == 0 || len(vecs[0]) == 0 {
		return 0
	}
	return len(vecs[0])
}

func postEmbeddings(ctx context.Context, baseURL, model, apiKey string, payload map[string]any, phase string) ([]byte, int, error) {
	epURL := strings.TrimRight(baseURL, "/") + "/embeddings"
	raw, err := json.Marshal(payload)
	if err != nil {
		return nil, 0, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, epURL, bytes.NewReader(raw))
	if err != nil {
		observability.Debugf("embeddings phase=%s url=%s req_err=%v", phase, epURL, err)
		return nil, 0, err
	}
	req.Header.Set("content-type", "application/json")
	hasKey := strings.TrimSpace(apiKey) != ""
	if hasKey {
		req.Header.Set("authorization", "Bearer "+strings.TrimSpace(apiKey))
	}
	observability.Debugf("embeddings phase=%s url=%s model=%q %s req_json_bytes=%d auth=%t",
		phase, epURL, strings.TrimSpace(model), describeEmbeddingInput(payload), len(raw), hasKey)

	client := &http.Client{Timeout: embedHTTPTimeout}
	resp, err := client.Do(req)
	if err != nil {
		observability.Debugf("embeddings phase=%s url=%s http_err=%v", phase, epURL, err)
		return nil, 0, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	st := resp.StatusCode
	observability.Debugf("embeddings phase=%s url=%s status=%d resp_bytes=%d", phase, epURL, st, len(body))
	if st < 200 || st >= 300 || len(body) == 0 {
		observability.Debugf("embeddings phase=%s body_preview=%q", phase, truncateBody(string(body), 512))
	}
	return body, st, nil
}

// embedTextsOpenAICompatible prefers one batch request (OpenAI-compatible input array). If the
// server rejects batch or returns no vectors, falls back to a few parallel single-string calls.
func embedTextsOpenAICompatible(ctx context.Context, baseURL, model, apiKey string, texts []string) ([][]float64, error) {
	base := embeddingBaseURL(baseURL)
	if base == "" {
		return nil, fmt.Errorf("embedding_base_url is required for auto vectorization")
	}
	inputs := make([]any, 0, len(texts))
	for _, t := range texts {
		s := strings.TrimSpace(t)
		if s == "" {
			continue
		}
		inputs = append(inputs, s)
	}
	if len(inputs) == 0 {
		return nil, fmt.Errorf("empty query")
	}
	// Batch path: omit model in JSON so NAS AI gateway can route embed by task (optional logging still uses model arg).
	batchPayload := map[string]any{"input": inputs}
	body, status, err := postEmbeddings(ctx, base, model, apiKey, batchPayload, "batch")
	if err == nil && status >= 200 && status < 300 {
		vecs, perr := parseEmbeddingsResponseBody(body)
		if perr == nil && len(vecs) > 0 {
			observability.Debugf("embeddings batch parsed ok vectors=%d first_dim=%d", len(vecs), dimOfFirstVec(vecs))
			return vecs, nil
		}
		if perr != nil {
			observability.Debugf("embeddings batch parse_err=%v body_preview=%q", perr, truncateBody(string(body), 512))
		} else {
			observability.Debugf("embeddings batch parse got zero vectors body_preview=%q", truncateBody(string(body), 512))
		}
	}
	var batchErr error
	if err != nil {
		batchErr = err
	} else if status < 200 || status >= 300 {
		batchErr = fmt.Errorf("embeddings status=%d body=%s", status, truncateBody(string(body), 200))
	} else {
		batchErr = fmt.Errorf("embeddings batch parse failed")
	}

	// Fallback: parallel single-input (Ollama often accepts only string "input").
	nFull := len(inputs)
	n := nFull
	if n > embedFallbackParallel {
		n = embedFallbackParallel
	}
	observability.Debugf("embeddings batch path failed err=%v inputs_total=%d parallel_fallback_calls=%d", batchErr, nFull, n)
	type embRes struct {
		vec []float64
		err error
	}
	outCh := make(chan embRes, n)
	sem := make(chan struct{}, embedFallbackParallel)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		text := inputs[i].(string)
		phase := fmt.Sprintf("fallback#%d", i)
		wg.Add(1)
		go func(phase, text string) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			pl := map[string]any{"input": text}
			b2, st2, err2 := postEmbeddings(ctx, base, model, apiKey, pl, phase)
			if err2 != nil {
				outCh <- embRes{err: err2}
				return
			}
			if st2 < 200 || st2 >= 300 {
				outCh <- embRes{err: fmt.Errorf("embeddings status=%d body=%s", st2, truncateBody(string(b2), 200))}
				return
			}
			vecs, perr := parseEmbeddingsResponseBody(b2)
			if perr != nil {
				outCh <- embRes{err: perr}
				return
			}
			if len(vecs) == 0 {
				outCh <- embRes{err: fmt.Errorf("empty embedding vectors")}
				return
			}
			outCh <- embRes{vec: vecs[0]}
		}(phase, text)
	}
	go func() {
		wg.Wait()
		close(outCh)
	}()
	var vectors [][]float64
	var lastErr error
	for r := range outCh {
		if r.err != nil {
			if lastErr == nil {
				lastErr = r.err
			}
			continue
		}
		if len(r.vec) > 0 {
			vectors = append(vectors, r.vec)
		}
	}
	if len(vectors) == 0 {
		if lastErr != nil {
			observability.Debugf("embeddings fallback all_failed last_err=%v", lastErr)
			return nil, lastErr
		}
		observability.Debugf("embeddings fallback no_vectors batch_err=%v", batchErr)
		return nil, batchErr
	}
	observability.Debugf("embeddings fallback ok pooled_from=%d first_dim=%d", len(vectors), dimOfFirstVec(vectors))
	return vectors, nil
}

func meanPoolVectors(vs [][]float64) []float64 {
	if len(vs) == 0 {
		return nil
	}
	dim := len(vs[0])
	if dim == 0 {
		return nil
	}
	out := make([]float64, dim)
	count := 0.0
	for _, v := range vs {
		if len(v) != dim {
			continue
		}
		for i := range v {
			out[i] += v[i]
		}
		count += 1
	}
	if count == 0 {
		return nil
	}
	for i := range out {
		out[i] /= count
	}
	// L2 normalize for cosine-distance collections.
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

func truncateBody(s string, max int) string {
	s = strings.TrimSpace(s)
	if max <= 0 || len(s) <= max {
		return s
	}
	return s[:max] + "...(truncated)"
}

func (h *Handler) handleAnimalProfiles(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	limit, _ := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("limit")))
	offset, _ := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("offset")))
	out, err := h.invokeAnimalModule(r.Context(), "animal.profiles.list", map[string]any{"limit": limit, "offset": offset})
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (h *Handler) handleAnimalProfileByID(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	animalID := strings.TrimSpace(strings.TrimPrefix(r.URL.Path, "/v1/animals/profiles/"))
	if animalID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "animal_id required"})
		return
	}
	out, err := h.invokeAnimalModule(r.Context(), "animal.profiles.get", map[string]any{"animal_id": animalID})
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (h *Handler) handleAnimalProfilesRebuild(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	out, err := h.invokeAnimalModule(r.Context(), "animal.profiles.rebuild", map[string]any{})
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (h *Handler) handleAnimalTimelineByID(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	animalID := strings.TrimSpace(strings.TrimPrefix(r.URL.Path, "/v1/animals/timeline/"))
	if animalID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "animal_id required"})
		return
	}
	limit, _ := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("limit")))
	offset, _ := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("offset")))
	out, err := h.invokeAnimalModule(r.Context(), "animal.profiles.timeline", map[string]any{
		"animal_id": animalID,
		"limit":     limit,
		"offset":    offset,
	})
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (h *Handler) invokeAnimalModule(ctx context.Context, action string, input map[string]any) (map[string]any, error) {
	mod, ok := h.Modules.Get("animal-pipeline-module")
	if !ok || !mod.Enabled {
		return nil, fmt.Errorf("animal-pipeline-module unavailable")
	}
	callCtx, cancel := context.WithTimeout(ctx, time.Duration(max(3000, mod.TimeoutMS))*time.Millisecond)
	defer cancel()
	out, err := modules.InvokeAction(callCtx, mod, action, input)
	if err != nil {
		return nil, err
	}
	return out.Output, nil
}

func (h *Handler) handleFaceProfiles(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	limit, _ := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("limit")))
	offset, _ := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("offset")))
	ownerUserID := requestFaceOwnerUserID(r)
	out, err := h.invokeFaceModule(r.Context(), "face.profiles.list", map[string]any{"limit": limit, "offset": offset, "owner_user_id": ownerUserID})
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (h *Handler) handleFaceProfileByID(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodDelete {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	faceID := strings.TrimSpace(strings.TrimPrefix(r.URL.Path, "/v1/faces/profiles/"))
	if faceID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "face_id required"})
		return
	}
	action := "face.profiles.get"
	input := map[string]any{"face_id": faceID, "owner_user_id": requestFaceOwnerUserID(r)}
	if r.Method == http.MethodDelete {
		action = "face.profiles.delete"
	}
	out, err := h.invokeFaceModule(r.Context(), action, input)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (h *Handler) handleFaceProfilesRebuild(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	out, err := h.invokeFaceModule(r.Context(), "face.profiles.rebuild", map[string]any{"owner_user_id": requestFaceOwnerUserID(r)})
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (h *Handler) handleFaceTimelineByID(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	faceID := strings.TrimSpace(strings.TrimPrefix(r.URL.Path, "/v1/faces/timeline/"))
	if faceID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "face_id required"})
		return
	}
	limit, _ := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("limit")))
	offset, _ := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("offset")))
	out, err := h.invokeFaceModule(r.Context(), "face.profiles.timeline", map[string]any{"face_id": faceID, "limit": limit, "offset": offset, "owner_user_id": requestFaceOwnerUserID(r)})
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (h *Handler) handleFaceRename(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	var req struct {
		FaceID      string `json:"face_id"`
		DisplayName string `json:"display_name"`
		OwnerUserID string `json:"owner_user_id"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid json"})
		return
	}
	out, err := h.invokeFaceModule(r.Context(), "face.profiles.rename", map[string]any{"face_id": strings.TrimSpace(req.FaceID), "display_name": strings.TrimSpace(req.DisplayName), "owner_user_id": firstNonEmptyString(requestFaceOwnerUserID(r), req.OwnerUserID)})
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (h *Handler) handleFaceMerge(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	var req struct {
		SourceFaceID string `json:"source_face_id"`
		TargetFaceID string `json:"target_face_id"`
		FromFaceID   string `json:"from_face_id"`
		ToFaceID     string `json:"to_face_id"`
		OwnerUserID  string `json:"owner_user_id"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid json"})
		return
	}
	sourceFaceID := firstNonEmptyString(req.SourceFaceID, req.FromFaceID)
	targetFaceID := firstNonEmptyString(req.TargetFaceID, req.ToFaceID)
	if sourceFaceID == "" || targetFaceID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "source_face_id and target_face_id required"})
		return
	}
	out, err := h.invokeFaceModule(r.Context(), "face.profiles.merge", map[string]any{
		"source_face_id": strings.TrimSpace(sourceFaceID),
		"target_face_id": strings.TrimSpace(targetFaceID),
		"owner_user_id":  firstNonEmptyString(requestFaceOwnerUserID(r), req.OwnerUserID),
	})
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (h *Handler) handleFaceRemoveFromCluster(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	var req struct {
		SegmentID   string `json:"segment_id"`
		OwnerUserID string `json:"owner_user_id"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid json"})
		return
	}
	out, err := h.invokeFaceModule(r.Context(), "face.observations.remove_from_cluster", map[string]any{"segment_id": strings.TrimSpace(req.SegmentID), "owner_user_id": firstNonEmptyString(requestFaceOwnerUserID(r), req.OwnerUserID)})
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (h *Handler) handleFaceObservationsDelete(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodDelete {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	fileID := strings.TrimSpace(r.URL.Query().Get("file_id"))
	segmentID := strings.TrimSpace(r.URL.Query().Get("segment_id"))
	if fileID == "" && segmentID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "file_id or segment_id required"})
		return
	}
	out, err := h.invokeFaceModule(r.Context(), "face.observations.delete", map[string]any{"file_id": fileID, "segment_id": segmentID, "owner_user_id": requestFaceOwnerUserID(r)})
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (h *Handler) handleFaceMoveObservation(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	var req struct {
		SegmentID    string `json:"segment_id"`
		TargetFaceID string `json:"target_face_id"`
		OwnerUserID  string `json:"owner_user_id"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid json"})
		return
	}
	out, err := h.invokeFaceModule(r.Context(), "face.observations.move_to_profile", map[string]any{
		"segment_id":     strings.TrimSpace(req.SegmentID),
		"target_face_id": strings.TrimSpace(req.TargetFaceID),
		"owner_user_id":  firstNonEmptyString(requestFaceOwnerUserID(r), req.OwnerUserID),
	})
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (h *Handler) invokeFaceModule(ctx context.Context, action string, input map[string]any) (map[string]any, error) {
	mod, ok := h.Modules.Get("face-pipeline-module")
	if !ok || !mod.Enabled {
		return nil, fmt.Errorf("face-pipeline-module unavailable")
	}
	callCtx, cancel := context.WithTimeout(ctx, time.Duration(max(3000, mod.TimeoutMS))*time.Millisecond)
	defer cancel()
	out, err := modules.InvokeAction(callCtx, mod, action, input)
	if err != nil {
		return nil, err
	}
	return out.Output, nil
}

func requestFaceOwnerUserID(r *http.Request) string {
	if r == nil {
		return ""
	}
	if v := strings.TrimSpace(r.URL.Query().Get("owner_user_id")); v != "" {
		return v
	}
	if v := strings.TrimSpace(r.URL.Query().Get("requester_user_id")); v != "" {
		return v
	}
	for _, name := range []string{"X-NAS-User-Id", "X-NAS-User-ID", "X-User-Id", "X-User-ID", "x-ng-user-id"} {
		if v := strings.TrimSpace(r.Header.Get(name)); v != "" {
			return v
		}
	}
	return ""
}

func firstNonEmptyString(values ...string) string {
	for _, value := range values {
		if v := strings.TrimSpace(value); v != "" {
			return v
		}
	}
	return ""
}

func toMapList(v any) []map[string]any {
	arr, ok := v.([]any)
	if !ok {
		return []map[string]any{}
	}
	out := make([]map[string]any, 0, len(arr))
	for _, it := range arr {
		if m, ok := it.(map[string]any); ok {
			out = append(out, m)
		}
	}
	return out
}

func fuseByAsset(hits []map[string]any, limit int) []map[string]any {
	type agg struct {
		AssetID     string
		BestScore   float64
		Modalities  map[string]bool
		SegmentID   string
		SupportHits int
	}
	byAsset := map[string]*agg{}
	for _, h := range hits {
		assetID := strings.TrimSpace(toString(h["asset_id"]))
		if assetID == "" {
			continue
		}
		modality := strings.TrimSpace(toString(h["modality"]))
		score := toFloat(h["score"])
		a, ok := byAsset[assetID]
		if !ok {
			a = &agg{
				AssetID:    assetID,
				BestScore:  score,
				Modalities: map[string]bool{},
				SegmentID:  strings.TrimSpace(toString(h["segment_id"])),
			}
			byAsset[assetID] = a
		}
		if score > a.BestScore {
			a.BestScore = score
			a.SegmentID = strings.TrimSpace(toString(h["segment_id"]))
		}
		if modality != "" {
			a.Modalities[modality] = true
		}
		a.SupportHits++
	}
	out := make([]map[string]any, 0, len(byAsset))
	for _, a := range byAsset {
		mods := make([]string, 0, len(a.Modalities))
		for m := range a.Modalities {
			mods = append(mods, m)
		}
		sort.Strings(mods)
		fusedScore := a.BestScore + 0.03*float64(len(mods)-1)
		out = append(out, map[string]any{
			"asset_id":      a.AssetID,
			"segment_id":    a.SegmentID,
			"score":         fusedScore,
			"best_score":    a.BestScore,
			"modalities":    mods,
			"support_count": a.SupportHits,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		si := toFloat(out[i]["score"])
		sj := toFloat(out[j]["score"])
		if si == sj {
			ai := strings.TrimSpace(toString(out[i]["asset_id"]))
			aj := strings.TrimSpace(toString(out[j]["asset_id"]))
			if ai == aj {
				return strings.TrimSpace(toString(out[i]["segment_id"])) < strings.TrimSpace(toString(out[j]["segment_id"]))
			}
			return ai < aj
		}
		return si > sj
	})
	if len(out) > limit {
		out = out[:limit]
	}
	return out
}

func toString(v any) string {
	s, _ := v.(string)
	return s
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

func max(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func paginateMapHitsWithCursor(in []map[string]any, offset, limit int, cursor string, useFusedKey bool) ([]map[string]any, int, string) {
	total := len(in)
	if limit <= 0 {
		limit = 20
	}
	start := 0
	if strings.TrimSpace(cursor) != "" {
		start = nextStartByCursor(in, cursor, useFusedKey)
	} else {
		if offset < 0 {
			offset = 0
		}
		start = offset
	}
	if start >= total {
		return []map[string]any{}, total, ""
	}
	end := start + limit
	if end > total {
		end = total
	}
	page := in[start:end]
	nextCursor := ""
	if end < total && len(page) > 0 {
		nextCursor = makeCursor(page[len(page)-1], useFusedKey)
	}
	return page, total, nextCursor
}

func nextStartByCursor(in []map[string]any, cursor string, useFusedKey bool) int {
	score, id, ok := parseCursor(cursor)
	if !ok {
		return 0
	}
	for i, it := range in {
		if score == itemScore(it, useFusedKey) && id == itemCursorID(it, useFusedKey) {
			return i + 1
		}
	}
	return 0
}

func makeCursor(item map[string]any, useFusedKey bool) string {
	return fmt.Sprintf("%.12f|%s", itemScore(item, useFusedKey), itemCursorID(item, useFusedKey))
}

func parseCursor(cursor string) (float64, string, bool) {
	parts := strings.SplitN(strings.TrimSpace(cursor), "|", 2)
	if len(parts) != 2 {
		return 0, "", false
	}
	s, err := strconv.ParseFloat(strings.TrimSpace(parts[0]), 64)
	if err != nil {
		return 0, "", false
	}
	id := strings.TrimSpace(parts[1])
	if id == "" {
		return 0, "", false
	}
	return s, id, true
}

func itemScore(item map[string]any, useFusedKey bool) float64 {
	if useFusedKey {
		return toFloat(item["score"])
	}
	return toFloat(item["unified_score"])
}

func itemCursorID(item map[string]any, useFusedKey bool) string {
	if useFusedKey {
		id := strings.TrimSpace(toString(item["asset_id"]))
		if id != "" {
			return id
		}
		return strings.TrimSpace(toString(item["segment_id"]))
	}
	id := strings.TrimSpace(toString(item["asset_id"]))
	if id == "" {
		id = strings.TrimSpace(toString(item["file_id"]))
	}
	if id != "" {
		return id
	}
	return strings.TrimSpace(toString(item["path"]))
}

func (h *Handler) resolveSearchModules(moduleIDs []string) []modules.Module {
	all := h.Modules.List()
	byID := map[string]modules.Module{}
	for _, mod := range all {
		if !mod.Enabled {
			continue
		}
		byID[mod.ID] = mod
	}
	if len(moduleIDs) > 0 {
		out := make([]modules.Module, 0, len(moduleIDs))
		seen := map[string]struct{}{}
		for _, id := range moduleIDs {
			id = strings.TrimSpace(id)
			if id == "" {
				continue
			}
			if _, ok := seen[id]; ok {
				continue
			}
			seen[id] = struct{}{}
			if mod, ok := byID[id]; ok {
				out = append(out, mod)
			}
		}
		return out
	}
	out := make([]modules.Module, 0, len(byID))
	for _, mod := range byID {
		if resolveSearchAction(mod) != "" {
			out = append(out, mod)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

func resolveSearchAction(mod modules.Module) string {
	for _, svc := range mod.Services {
		if strings.TrimSpace(svc.Service) == "search" && strings.TrimSpace(svc.Action) != "" {
			return strings.TrimSpace(svc.Action)
		}
	}
	switch mod.ID {
	case "mm-index-module":
		return "mm.search"
	case "text-index-module":
		return "text.search"
	default:
		return ""
	}
}

func fuseModuleHits(moduleHits map[string][]map[string]any, limit int, queryText string, expandedQueries []string, intent string, filters map[string]any, queryIntent unifiedQueryIntent) []map[string]any {
	if limit <= 0 {
		limit = 20
	}
	type agg struct {
		Key         string
		IDType      string
		Score       float64
		BestScore   float64
		FromModules map[string]bool
		Evidence    map[string]bool
		Item        map[string]any
	}
	byKey := map[string]*agg{}
	if len(expandedQueries) == 0 && strings.TrimSpace(queryText) != "" {
		expandedQueries = expandQueryVariants(queryText)
	}
	for modID, hits := range moduleHits {
		for i, h := range hits {
			idType, itemID := detectHitID(h)
			if itemID == "" {
				continue
			}
			rrf := 1.0 / (60.0 + float64(i+1))
			rawScore := toFloat(h["score"])
			moduleWeight := weightedModuleScore(modID, intent)
			lexBoost, lexMatched := lexicalExactBoost(h, expandedQueries)
			if b, ok := toBoolAny(h["lexical_match"]); ok && b {
				lexMatched = true
			}
			tBoost, textMatched := gatewayTextIndexRetrievalBoost(modID, h)
			if textMatched {
				lexMatched = true
			}
			pen := gatewayImageSearchPenalty(modID, h, intent, filters)
			docMult := gatewayOfficeDocScoreMult(intent, filters, h)
			evidence := classifyHitEvidence(modID, h, expandedQueries, queryIntent)
			score := evidence.Multiplier * pen * docMult * (moduleWeight*(0.7*rrf+0.3*rawScore) + lexBoost + tBoost + evidence.Boost)
			k := idType + ":" + itemID
			a := byKey[k]
			if a == nil {
				cp := map[string]any{}
				for kk, vv := range h {
					cp[kk] = vv
				}
				a = &agg{
					Key:         k,
					IDType:      idType,
					Score:       score,
					BestScore:   rawScore,
					FromModules: map[string]bool{modID: true},
					Evidence:    map[string]bool{},
					Item:        cp,
				}
				cp["lexical_match"] = lexMatched
				for _, label := range evidence.Labels {
					a.Evidence[label] = true
				}
				byKey[k] = a
				continue
			}
			a.Score += score
			if rawScore > a.BestScore {
				a.BestScore = rawScore
			}
			a.FromModules[modID] = true
			for _, label := range evidence.Labels {
				a.Evidence[label] = true
			}
			for kk, vv := range h {
				if _, exists := a.Item[kk]; !exists {
					a.Item[kk] = vv
					continue
				}
				switch kk {
				case "from_text", "from_vector", "lexical_match":
					if cur, ok := toBoolAny(a.Item[kk]); ok && cur {
						continue
					}
					if nb, ok := toBoolAny(vv); ok && nb {
						a.Item[kk] = true
					}
				}
			}
			if lexMatched {
				a.Item["lexical_match"] = true
			}
		}
	}
	out := make([]map[string]any, 0, len(byKey))
	for _, a := range byKey {
		mods := make([]string, 0, len(a.FromModules))
		for m := range a.FromModules {
			mods = append(mods, m)
		}
		sort.Strings(mods)
		evidence := make([]string, 0, len(a.Evidence))
		for label := range a.Evidence {
			evidence = append(evidence, label)
		}
		sort.Strings(evidence)
		a.Item["unified_score"] = a.Score
		a.Item["best_score"] = a.BestScore
		a.Item["id_type"] = a.IDType
		a.Item["from_modules"] = mods
		a.Item["support_count"] = len(mods)
		a.Item["from_mm"] = containsModule(mods, "mm-index-module") || containsModule(mods, "mm-index-module:fused")
		a.Item["from_text"] = containsModule(mods, "text-index-module")
		a.Item["evidence"] = evidence
		a.Item["query_intent"] = string(queryIntent)
		a.Item["rank_reason"] = map[string]any{
			"intent":        intent,
			"query_intent":  string(queryIntent),
			"evidence":      evidence,
			"support_count": len(mods),
		}
		out = append(out, a.Item)
	}
	sort.Slice(out, func(i, j int) bool {
		si := toFloat(out[i]["unified_score"])
		sj := toFloat(out[j]["unified_score"])
		if si == sj {
			return itemCursorID(out[i], false) < itemCursorID(out[j], false)
		}
		return si > sj
	})
	if len(out) > limit {
		out = out[:limit]
	}
	return denoiseUnifiedHits(out, queryText, queryIntent)
}

func weightedModuleScore(moduleID, intent string) float64 {
	isText := strings.Contains(moduleID, "text")
	switch intent {
	case "semantic":
		if isText {
			return 0.8
		}
		return 1.2
	case "image":
		if isText {
			return 0.75
		}
		return 1.25
	case "identity":
		if isText {
			return 0.6
		}
		return 1.3
	default:
		// Prefer text-index (FTS / office paths) over raw mm vectors for generic hybrid queries.
		if isText {
			return 1.14
		}
		return 0.93
	}
}

func lexicalExactBoost(hit map[string]any, expandedQueries []string) (float64, bool) {
	if len(expandedQueries) == 0 {
		return 0, false
	}
	name := strings.ToLower(strings.TrimSpace(toString(hit["name"])))
	path := strings.ToLower(strings.TrimSpace(toString(hit["path"])))
	content := strings.ToLower(strings.TrimSpace(toString(hit["content_text"])))
	candidates := []string{name, path, content}
	appendMapText := func(v any) {
		m, ok := v.(map[string]any)
		if !ok {
			return
		}
		if raw, err := json.Marshal(m); err == nil {
			candidates = append(candidates, strings.ToLower(string(raw)))
		}
	}
	appendMapText(hit["ops_meta"])
	appendMapText(hit["exact_fields"])
	seen := make(map[string]struct{}, len(expandedQueries))
	expanded := make([]string, 0, len(expandedQueries))
	for _, q := range expandedQueries {
		q = strings.TrimSpace(q)
		if q == "" {
			continue
		}
		k := strings.ToLower(q)
		if _, ok := seen[k]; ok {
			continue
		}
		seen[k] = struct{}{}
		expanded = append(expanded, q)
	}
	boost := 0.0
	matched := false
	for _, q := range expanded {
		qn := strings.ToLower(strings.TrimSpace(q))
		if qn == "" {
			continue
		}
		for _, c := range candidates {
			if c == "" {
				continue
			}
			if strings.Contains(c, qn) {
				matched = true
				if len([]rune(qn)) >= 3 {
					boost = maxFloat(boost, 0.18)
				} else {
					boost = maxFloat(boost, 0.1)
				}
				break
			}
		}
	}
	return boost, matched
}

func denoiseUnifiedHits(in []map[string]any, queryText string, queryIntent unifiedQueryIntent) []map[string]any {
	if len(in) == 0 || strings.TrimSpace(queryText) == "" {
		return in
	}
	topScore := 0.0
	for _, it := range in {
		topScore = maxFloat(topScore, toFloat(it["unified_score"]))
	}
	relativeFloor := topScore * gatewayFuseEnvFloat("NAS_MM_SEARCH_SINGLE_SOURCE_RELATIVE_FLOOR", 0.28)
	absoluteFloor := gatewayFuseEnvFloat("NAS_MM_SEARCH_SINGLE_SOURCE_ABSOLUTE_FLOOR", 0.035)
	singleSourceFloor := maxFloat(relativeFloor, absoluteFloor)

	out := make([]map[string]any, 0, len(in))
	for _, it := range in {
		score := toFloat(it["unified_score"])
		support := int(toFloat(it["support_count"]))
		fromText, _ := toBoolAny(it["from_text"])
		fromMM, _ := toBoolAny(it["from_mm"])
		lexicalMatch, _ := toBoolAny(it["lexical_match"])
		vk := strings.ToLower(strings.TrimSpace(toString(it["vector_kind"])))
		bestScore := toFloat(it["best_score"])
		evidence := toStringSliceAny(it["evidence"])

		// Drop weak one-lane fallback hits. These originate from LIKE/contains recovery paths
		// in text-index and carry raw scores around 0.001-0.002; if the gateway cannot verify
		// an exact lexical match in the returned metadata, they are usually UI noise.
		if support <= 1 && fromText && !fromMM && !lexicalMatch && (vk == "like" || vk == "contains") && bestScore < 0.01 {
			continue
		}

		// Animal terms are high-precision user intent. A pure image/object vector neighbor
		// without animal/tag/filename evidence is only a weak guess, so require a much
		// stronger raw similarity before it survives the unified interface.
		if queryIntent == unifiedIntentAnimal && support <= 1 && fromMM && !fromText && !lexicalMatch && !hasAnyEvidence(evidence, "animal_species_match", "filename_match", "path_match") {
			minAnimalVectorScore := gatewayFuseEnvFloat("NAS_MM_SEARCH_ANIMAL_VECTOR_ONLY_MIN_RAW", 0.72)
			minAnimalUnifiedScore := gatewayFuseEnvFloat("NAS_MM_SEARCH_ANIMAL_VECTOR_ONLY_MIN_UNIFIED", 0.075)
			if bestScore < minAnimalVectorScore || score < minAnimalUnifiedScore {
				continue
			}
		}

		// Keep exact textual evidence, but require one-lane non-lexical candidates to clear a
		// relative floor. This removes the "tail" of semantically vague vector hits while keeping
		// multi-module agreement and filename/path/FTS matches.
		if support <= 1 && !lexicalMatch && score < singleSourceFloor {
			if fromText && !fromMM && vk == "fts" {
				out = append(out, it)
				continue
			}
			continue
		}

		// Keep strong candidates; drop only obvious weak text-only noise.
		if support <= 1 && fromText && !fromMM && !lexicalMatch && score < 0.02 {
			if vk == "fts" {
				out = append(out, it)
				continue
			}
			continue
		}
		out = append(out, it)
	}
	return out
}

func maxFloat(a, b float64) float64 {
	if a > b {
		return a
	}
	return b
}

func detectHitID(hit map[string]any) (string, string) {
	assetID := strings.TrimSpace(toString(hit["asset_id"]))
	if assetID != "" {
		return "asset_id", assetID
	}
	fileID := strings.TrimSpace(toString(hit["file_id"]))
	if fileID != "" {
		return "file_id", fileID
	}
	path := strings.TrimSpace(toString(hit["path"]))
	if path != "" {
		return "path", path
	}
	segmentID := strings.TrimSpace(toString(hit["segment_id"]))
	if segmentID != "" {
		return "segment_id", segmentID
	}
	return "", ""
}

func containsModule(mods []string, target string) bool {
	for _, m := range mods {
		if strings.TrimSpace(m) == target {
			return true
		}
	}
	return false
}

func normalizeStringList(items []string) []string {
	seen := map[string]struct{}{}
	out := make([]string, 0, len(items))
	for _, item := range items {
		item = strings.TrimSpace(item)
		if item == "" {
			continue
		}
		if _, ok := seen[item]; ok {
			continue
		}
		seen[item] = struct{}{}
		out = append(out, item)
	}
	return out
}

func (h *Handler) handleIndexPolicyVisibilityUpdate(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	var req struct {
		FileID           string   `json:"file_id"`
		AssetID          string   `json:"asset_id"`
		OwnerUserID      string   `json:"owner_user_id"`
		IsPublic         bool     `json:"is_public"`
		VisibilityTokens []string `json:"visibility_tokens"`
		ACLEpoch         int64    `json:"acl_epoch"`
		ModuleIDs        []string `json:"module_ids"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid json"})
		return
	}
	fileID := strings.TrimSpace(req.FileID)
	if fileID == "" {
		fileID = strings.TrimSpace(req.AssetID)
	}
	if fileID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "file_id (or asset_id) required"})
		return
	}
	mods := h.resolveSearchModules(req.ModuleIDs)
	if len(mods) == 0 {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "no enabled search module"})
		return
	}
	updated := map[string]any{}
	errs := map[string]string{}
	for _, mod := range mods {
		action := resolveVisibilityUpdateAction(mod)
		if action == "" {
			continue
		}
		callCtx, cancel := context.WithTimeout(r.Context(), time.Duration(max(2000, mod.TimeoutMS))*time.Millisecond)
		out, err := modules.InvokeAction(callCtx, mod, action, map[string]any{
			"file_id":           fileID,
			"asset_id":          fileID,
			"owner_user_id":     strings.TrimSpace(req.OwnerUserID),
			"is_public":         req.IsPublic,
			"visibility_tokens": normalizeStringList(req.VisibilityTokens),
			"acl_epoch":         req.ACLEpoch,
		})
		cancel()
		if err != nil {
			errs[mod.ID] = err.Error()
			continue
		}
		updated[mod.ID] = out.Output
	}
	if len(updated) == 0 && len(errs) > 0 {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": "visibility update failed", "module_errors": errs})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":                true,
		"file_id":           fileID,
		"owner_user_id":     strings.TrimSpace(req.OwnerUserID),
		"is_public":         req.IsPublic,
		"visibility_tokens": normalizeStringList(req.VisibilityTokens),
		"acl_epoch":         req.ACLEpoch,
		"updated":           updated,
		"module_errors":     errs,
	})
}

func resolveVisibilityUpdateAction(mod modules.Module) string {
	switch mod.ID {
	case "mm-index-module":
		return "mm.index.update_visibility"
	case "text-index-module":
		return "text.index.update_visibility"
	default:
		return ""
	}
}
