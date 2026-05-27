package main

import (
	"bytes"
	"context"
	"crypto/sha1"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"image"
	"image/draw"
	_ "image/gif"
	"image/jpeg"
	_ "image/jpeg"
	_ "image/png"
	"log"
	"math"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"gateway-config-common/configcenter"
	"gateway-config-common/gatewaycfg"
	"gateway-config-common/localfs"
	"gateway-config-common/sqlitemaint"
	"github.com/nats-io/nats.go"
	_ "modernc.org/sqlite"
)

type Config struct {
	ConfigModule          string  `json:"config_module"`
	ListenAddr            string  `json:"listen_addr"`
	ListenUnixSocket      string  `json:"listen_unix_socket"`
	GatewayConfigURL      string  `json:"gateway_config_url"`
	RequestTimeoutMS      int     `json:"request_timeout_ms"`
	CompletionCallbackURL string  `json:"completion_callback_url"`
	MMIndexURL            string  `json:"mm_index_url"`
	MMIndexSocket         string  `json:"mm_index_socket"`
	ModelServiceURL       string  `json:"model_service_url"`
	ProfileDBPath         string  `json:"profile_db_path"`
	AvatarRoot            string  `json:"avatar_root"`
	SimilarityThreshold   float64 `json:"similarity_threshold"`
	MaxAvatarsPerProfile  int     `json:"max_avatars_per_profile"`
	MaxMembersPerProfile  int     `json:"max_members_per_profile"`
	EmbeddingBackend      string  `json:"embedding_backend"`
	EmbeddingModel        string  `json:"embedding_model"`
	EmbeddingDevice       string  `json:"embedding_device"`
	EmbeddingLocalOnly    bool    `json:"embedding_local_files_only"`
	EmbeddingStrict       bool    `json:"embedding_strict"`
	EmbeddingDim          int     `json:"embedding_dim"`
	SchemaVersion         string  `json:"schema_version"`
	HeartbeatIntervalSec  int     `json:"heartbeat_interval_sec"`
	HeartbeatTTLSeconds   int     `json:"heartbeat_ttl_seconds"`
	HeartbeatSubject      string  `json:"heartbeat_subject"`
	NATSURL               string  `json:"nats_url"`
	FileGatewayBaseURL    string  `json:"file_gateway_base_url"`
	FileGatewaySocket     string  `json:"file_gateway_socket"`
	FileGatewayTimeoutMS  int     `json:"file_gateway_timeout_ms"`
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

type AnimalProfile struct {
	AnimalID         string         `json:"animal_id"`
	Label            string         `json:"label"`
	PrimaryAvatar    string         `json:"primary_avatar"`
	Avatars          []string       `json:"avatars"`
	Embedding        []float64      `json:"embedding"`
	EmbeddingCount   int            `json:"embedding_count"`
	ObservationCount int            `json:"observation_count"`
	CreatedAt        string         `json:"created_at"`
	UpdatedAt        string         `json:"updated_at"`
	LastAssetID      string         `json:"last_asset_id"`
	LastPath         string         `json:"last_path"`
	Members          []AnimalMember `json:"members"`
}

type AnimalMember struct {
	FileID     string         `json:"file_id"`
	Path       string         `json:"path"`
	SegmentID  string         `json:"segment_id"`
	AvatarPath string         `json:"avatar_path"`
	Label      string         `json:"label"`
	Confidence float64        `json:"confidence"`
	BBox       map[string]any `json:"bbox"`
	Attributes map[string]any `json:"attributes,omitempty"`
	SeenAt     string         `json:"seen_at"`
}

type AnimalState struct {
	NextID   int                       `json:"next_id"`
	Profiles map[string]*AnimalProfile `json:"profiles"`
}

var (
	stateMu  sync.Mutex
	animalDB *sql.DB
	state    = AnimalState{Profiles: map[string]*AnimalProfile{}}
)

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
	if strings.TrimSpace(cfg.ProfileDBPath) == "" {
		log.Fatalf("profile_db_path is required")
	}
	if strings.TrimSpace(cfg.AvatarRoot) == "" {
		log.Fatalf("avatar_root is required")
	}
	if cfg.SimilarityThreshold <= 0 {
		log.Fatalf("similarity_threshold must be > 0")
	}
	if cfg.MaxAvatarsPerProfile <= 0 {
		log.Fatalf("max_avatars_per_profile must be > 0")
	}
	if cfg.MaxMembersPerProfile <= 0 {
		cfg.MaxMembersPerProfile = 32
	}
	if strings.TrimSpace(cfg.EmbeddingBackend) == "" {
		cfg.EmbeddingBackend = "simple"
	}
	if cfg.EmbeddingDim <= 0 {
		cfg.EmbeddingDim = 1024
	}
	if strings.TrimSpace(cfg.SchemaVersion) == "" {
		log.Fatalf("schema_version is required")
	}
	if cfg.HeartbeatIntervalSec <= 0 {
		log.Fatalf("heartbeat_interval_sec must be > 0")
	}
	if cfg.HeartbeatTTLSeconds <= 0 {
		log.Fatalf("heartbeat_ttl_seconds must be > 0")
	}
	if strings.TrimSpace(cfg.HeartbeatSubject) == "" {
		log.Fatalf("heartbeat_subject is required")
	}
	if strings.TrimSpace(cfg.NATSURL) == "" {
		log.Fatalf("nats_url is required")
	}
	if cfg.FileGatewayTimeoutMS <= 0 {
		log.Fatalf("file_gateway_timeout_ms must be > 0")
	}
	applyGatewayPaths(&cfg)
	if strings.TrimSpace(cfg.ModelServiceURL) == "" {
		log.Printf("[warn] animal-pipeline model_service_url is empty; invoke may fail until config center provides it")
	}
	if strings.TrimSpace(cfg.MMIndexURL) == "" && strings.TrimSpace(cfg.MMIndexSocket) == "" {
		log.Fatalf("mm_index_url or mm_index_socket is required")
	}
	if strings.TrimSpace(cfg.ListenUnixSocket) == "" {
		log.Fatalf("listen_unix_socket is required (socket-only module: animal-pipeline-module)")
	}
	if err := loadState(cfg.ProfileDBPath); err != nil {
		log.Fatalf("load animal state failed: %v", err)
	}

	startHeartbeat(cfg)

	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "service": "animal-pipeline-module"})
	})
	mux.HandleFunc("/capabilities", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(moduleCapabilities(cfg))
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
		out, err := handleAction(cfg, strings.TrimSpace(req.Action), moduleInput(req.Input))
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
		if strings.TrimSpace(req.Action) != "animal.pipeline.incremental" {
			writeInvoke(w, InvokeResponse{OK: false, Error: "unsupported action"})
			return
		}
		taskID := fmt.Sprintf("animalq-%d", time.Now().UnixNano())
		in := moduleInput(req.Input)
		out, err := handleAction(cfg, "animal.pipeline.incremental", in)
		if err != nil {
			writeInvoke(w, InvokeResponse{OK: false, Error: err.Error()})
			return
		}
		runID := readString(req.Input, "run_id")
		nodeID := readString(req.Input, "node_id")
		if runID != "" && nodeID != "" && strings.TrimSpace(cfg.CompletionCallbackURL) != "" {
			go reportCompletion(cfg, runID, nodeID, true, out, "")
		}
		writeInvoke(w, InvokeResponse{
			OK:     true,
			TaskID: taskID,
			Output: map[string]any{"enqueued": true, "task_id": taskID, "status": "queued"},
		})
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
		log.Fatalf("animal-pipeline-module listen unix failed: %v", err)
	}
	log.Printf("animal-pipeline-module listen_unix_socket=%s", sock)
	log.Fatal(srv.Serve(ln))
}

func handleAction(cfg Config, action string, input map[string]any) (map[string]any, error) {
	switch action {
	case "animal.pipeline.incremental":
		return runAnimalPipeline(cfg, input)
	case "mm.sync.ingest":
		return runMMSyncIngest(cfg, input)
	case "animal.profiles.list":
		return listProfiles(input), nil
	case "animal.profiles.get":
		return getProfile(input)
	case "animal.profiles.timeline":
		return getProfileTimeline(input)
	case "animal.profiles.rebuild":
		return rebuildProfiles(cfg)
	case "animal.profiles.maintenance":
		return runProfileMaintenance(cfg, input)
	case "animal.observations.delete":
		return deleteObservation(cfg, input)
	case "animal.batch.bootstrap":
		return batchBootstrap(cfg, input)
	default:
		return nil, fmt.Errorf("unsupported action")
	}
}

func moduleCapabilities(cfg Config) map[string]any {
	return map[string]any{
		"ok":             true,
		"schema_version": cfg.SchemaVersion,
		"module_id":      "animal-pipeline-module",
		"module_kind":    "animal",
		"ttl_sec":        cfg.HeartbeatTTLSeconds,
		"capabilities": []string{
			"animal.pipeline.incremental",
			"mm.sync.ingest",
			"animal.profiles.list",
			"animal.profiles.get",
			"animal.profiles.timeline",
			"animal.profiles.rebuild",
			"animal.profiles.maintenance",
			"animal.observations.delete",
			"animal.batch.bootstrap",
		},
		"services": []map[string]any{
			{"service": "animal", "action": "animal.pipeline.incremental", "input_schema": "mm.pipeline.incremental.v1", "output_schema": "mm.pipeline.output.v1"},
			{"service": "mm_sync", "action": "mm.sync.ingest", "input_schema": "mm.sync.ingest.v1", "output_schema": "mm.sync.ingest.output.v1"},
			{"service": "animal", "action": "animal.profiles.list", "input_schema": "mm.profiles.list.v1", "output_schema": "mm.profiles.list.output.v1"},
			{"service": "animal", "action": "animal.profiles.get", "input_schema": "mm.profile.get.v1", "output_schema": "mm.profile.get.output.v1"},
			{"service": "animal", "action": "animal.profiles.timeline", "input_schema": "mm.timeline.get.v1", "output_schema": "mm.timeline.output.v1"},
			{"service": "animal", "action": "animal.profiles.rebuild", "input_schema": "mm.rebuild.input.v1", "output_schema": "mm.rebuild.output.v1"},
			{"service": "animal", "action": "animal.profiles.maintenance", "input_schema": "sqlite.maintenance.v1", "output_schema": "sqlite.maintenance.output.v1"},
			{"service": "animal", "action": "animal.observations.delete", "input_schema": "mm.observations.delete.v1", "output_schema": "mm.observations.delete.output.v1"},
			{"service": "animal", "action": "animal.batch.bootstrap", "input_schema": "mm.bootstrap.input.v1", "output_schema": "mm.bootstrap.output.v1"},
		},
		"delivery": []string{"invoke", "enqueue"},
	}
}

func runMMSyncIngest(cfg Config, input map[string]any) (map[string]any, error) {
	path := readString(input, "path")
	fileID := firstNonEmpty(readString(input, "file_id"), readString(input, "asset_id"))
	op := strings.ToLower(readString(input, "op"))
	if op == "delete" {
		out, err := deleteObservation(cfg, map[string]any{"file_id": fileID, "path": path})
		if err != nil {
			return nil, err
		}
		out["service"] = "mm_sync"
		out["action"] = "mm.sync.ingest"
		out["accepted"] = true
		out["processed"] = true
		out["file_id"] = fileID
		out["path"] = path
		return out, nil
	}
	ctxObj, _ := input["context"].(map[string]any)
	if !readBool(ctxObj, "has_animal") {
		return map[string]any{
			"service":     "mm_sync",
			"action":      "mm.sync.ingest",
			"accepted":    true,
			"processed":   false,
			"skip_reason": "context.has_animal != true",
			"file_id":     fileID,
			"path":        path,
		}, nil
	}
	out, err := runAnimalPipeline(cfg, map[string]any{
		"file_id": fileID,
		"path":    path,
		"context": ctxObj,
	})
	if err != nil {
		return nil, err
	}
	segments, _ := out["segments"].([]any)
	if len(segments) > 0 {
		if err := invokeMMIndexUpsert(cfg, fileID, path, segments); err != nil {
			return nil, err
		}
	}
	out["service"] = "mm_sync"
	out["action"] = "mm.sync.ingest"
	out["processed"] = true
	return out, nil
}

func invokeMMIndexUpsert(cfg Config, fileID, path string, segments []any) error {
	body := map[string]any{
		"action": "mm.index.upsert",
		"input": map[string]any{
			"asset_id": fileID,
			"path":     path,
			"segments": segments,
		},
	}
	raw, _ := json.Marshal(body)
	callURL := strings.TrimSpace(cfg.MMIndexURL)
	if strings.TrimSpace(cfg.MMIndexSocket) != "" {
		callURL = "http://unix/invoke"
	}
	if callURL == "" {
		return fmt.Errorf("mm-index endpoint is not configured")
	}
	req, err := http.NewRequest(http.MethodPost, callURL, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("content-type", "application/json")
	client := &http.Client{Timeout: time.Duration(cfg.RequestTimeoutMS) * time.Millisecond}
	if strings.TrimSpace(cfg.MMIndexSocket) != "" {
		sp := strings.TrimSpace(cfg.MMIndexSocket)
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
	var result InvokeResponse
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return err
	}
	if !result.OK {
		return fmt.Errorf("mm index upsert failed: %s", result.Error)
	}
	return nil
}

func batchBootstrap(cfg Config, input map[string]any) (map[string]any, error) {
	delayMS := readInt(input, "delay_ms")
	if delayMS < 0 {
		delayMS = 0
	}
	chunkSize := readInt(input, "chunk_size")
	if chunkSize <= 0 {
		chunkSize = 200
	}
	stateMu.Lock()
	profiles := make([]*AnimalProfile, 0, len(state.Profiles))
	for _, p := range state.Profiles {
		profiles = append(profiles, p)
	}
	stateMu.Unlock()

	processed := 0
	chunks := 0
	for start := 0; start < len(profiles); start += chunkSize {
		end := start + chunkSize
		if end > len(profiles) {
			end = len(profiles)
		}
		chunk := profiles[start:end]
		for _, p := range chunk {
			sort.Slice(p.Members, func(i, j int) bool { return p.Members[i].SeenAt > p.Members[j].SeenAt })
			if p.PrimaryAvatar == "" && len(p.Avatars) > 0 {
				p.PrimaryAvatar = p.Avatars[0]
			}
			processed++
		}
		chunks++
		if delayMS > 0 {
			time.Sleep(time.Duration(delayMS) * time.Millisecond)
		}
	}
	if err := saveState(cfg.ProfileDBPath); err != nil {
		return nil, err
	}
	return map[string]any{
		"mode":       "slow_batch_bootstrap",
		"processed":  processed,
		"chunks":     chunks,
		"chunk_size": chunkSize,
		"delay_ms":   delayMS,
	}, nil
}

func startHeartbeat(cfg Config) {
	natsURL := strings.TrimSpace(cfg.NATSURL)
	if natsURL == "" {
		log.Printf("[warn] animal-pipeline heartbeat disabled: nats_url is empty")
		return
	}
	nc, err := nats.Connect(natsURL)
	if err != nil {
		log.Printf("heartbeat nats connect failed: %v", err)
		return
	}
	go func() {
		ticker := time.NewTicker(time.Duration(cfg.HeartbeatIntervalSec) * time.Second)
		defer ticker.Stop()
		defer nc.Drain()
		beatSeq := 0
		send := func() {
			beatSeq++
			baseURL := ""
			if strings.TrimSpace(cfg.ListenAddr) != "" {
				baseURL = "http://" + cfg.ListenAddr
			}
			caps := moduleCapabilities(cfg)
			services := caps["services"]
			capabilities := caps["capabilities"]
			payload := map[string]any{
				"module_id":      "animal-pipeline-module",
				"module_kind":    "animal",
				"base_url":       baseURL,
				"socket_path":    cfg.ListenUnixSocket,
				"timeout_ms":     cfg.RequestTimeoutMS,
				"schema_version": cfg.SchemaVersion,
				"ttl_seconds":    cfg.HeartbeatTTLSeconds,
				// Keep heartbeat lightweight; full capabilities are sent periodically
				// and on initial publish for gateway bootstrap.
				"services_hash":     stablePayloadHash(services),
				"capabilities_hash": stablePayloadHash(capabilities),
			}
			if beatSeq == 1 || beatSeq%10 == 0 {
				payload["services"] = services
				payload["capabilities"] = capabilities
			}
			raw, _ := json.Marshal(payload)
			if err := nc.Publish(cfg.HeartbeatSubject, raw); err != nil {
				log.Printf("heartbeat publish failed: %v", err)
			}
		}
		send()
		for range ticker.C {
			send()
		}
	}()
}

func stablePayloadHash(v any) string {
	raw, err := json.Marshal(v)
	if err != nil {
		return ""
	}
	sum := sha1.Sum(raw)
	return hex.EncodeToString(sum[:])
}

func runAnimalPipeline(cfg Config, input map[string]any) (map[string]any, error) {
	path := readString(input, "path")
	fileID := firstNonEmpty(readString(input, "file_id"), readString(input, "asset_id"))
	ownerUserID := readString(input, "owner_user_id")
	storageBucket := readString(input, "storage_bucket")
	if path == "" {
		return nil, fmt.Errorf("path is required")
	}
	if isTrashPath(path) {
		stateMu.Lock()
		deleted, _, _, err := deleteObservationsForRefsLocked(cfg, map[string]bool{normalizeRef(path): true}, "")
		stateMu.Unlock()
		if err != nil {
			return nil, err
		}
		return map[string]any{"file_id": fileID, "path": path, "segments": []any{}, "detected": 0, "deleted_observations": deleted, "pipeline": "animal.pipeline.incremental", "skipped": "trash_path"}, nil
	}
	if ownerUserID != "" {
		if err := validateFileAccessViaGateway(cfg, path, ownerUserID, storageBucket); err != nil {
			return nil, fmt.Errorf("file gateway access check failed: %w", err)
		}
	}
	ctxObj, _ := input["context"].(map[string]any)
	rawImage, err := readFileAllViaGateway(cfg, path, ownerUserID, storageBucket, 32*1024*1024)
	if err != nil {
		return nil, err
	}
	img, _, err := image.Decode(bytes.NewReader(rawImage))
	if err != nil {
		return nil, err
	}
	modelOut, err := invokeModelService(cfg, path, fileID, ctxObj, rawImage)
	if err != nil {
		return nil, err
	}
	segments, _ := modelOut["segments"].([]any)
	if len(segments) == 0 {
		return map[string]any{
			"file_id":  fileID,
			"path":     path,
			"segments": []any{},
			"detected": 0,
			"pipeline": "animal.pipeline.incremental",
		}, nil
	}
	now := time.Now().UTC().Format(time.RFC3339)
	enriched := make([]any, 0, len(segments))
	animalIDs := make([]string, 0, len(segments))
	changedProfiles := map[string]*AnimalProfile{}
	stateMu.Lock()
	defer stateMu.Unlock()
	for _, segAny := range segments {
		seg, ok := segAny.(map[string]any)
		if !ok {
			continue
		}
		label := "animal"
		if attrs, ok := seg["attributes"].(map[string]any); ok {
			if v := readString(attrs, "label"); v != "" {
				label = v
			}
			if isGenericAnimalLabel(label) {
				if v := readString(attrs, "context_species"); v != "" {
					label = v
				}
			}
		}
		objectVec := readObjectEmbedding(seg)
		if len(objectVec) == 0 {
			continue
		}
		profile := matchOrCreateProfileLocked(cfg, label, objectVec, fileID, path, now)
		segmentID := readString(seg, "segment_id")
		avatarPath, avatarRel, err := saveAvatar(cfg, profile.AnimalID, segmentID, img, seg["bbox"])
		if err == nil && avatarRel != "" {
			profile.PrimaryAvatar = firstNonEmpty(profile.PrimaryAvatar, avatarRel)
			profile.Avatars = appendAvatarWithPrune(cfg, profile.Avatars, avatarRel, cfg.MaxAvatarsPerProfile)
		}
		confidence := 0.0
		attrs, _ := seg["attributes"].(map[string]any)
		if attrs == nil {
			attrs = map[string]any{}
		}
		if raw, ok := attrs["confidence"].(float64); ok {
			confidence = raw
		}
		member := AnimalMember{
			FileID:     fileID,
			Path:       path,
			SegmentID:  segmentID,
			AvatarPath: firstNonEmpty(avatarRel, avatarPath),
			Label:      label,
			Confidence: confidence,
			BBox:       asMap(seg["bbox"]),
			Attributes: attrs,
			SeenAt:     now,
		}
		profile.Members = append(profile.Members, member)
		normalizeAnimalProfileForRetentionLocked(cfg, profile)
		profile.LastAssetID = fileID
		profile.LastPath = path
		profile.UpdatedAt = now
		changedProfiles[profile.AnimalID] = profile

		attrs["animal_id"] = profile.AnimalID
		attrs["avatar_path"] = firstNonEmpty(avatarRel, avatarPath)
		attrs["profile_observations"] = profile.ObservationCount
		seg["attributes"] = attrs
		enriched = append(enriched, seg)
		animalIDs = append(animalIDs, profile.AnimalID)
	}
	toPersist := make([]*AnimalProfile, 0, len(changedProfiles))
	for _, p := range changedProfiles {
		toPersist = append(toPersist, p)
	}
	if err := persistAnimalProfilesLocked(toPersist...); err != nil {
		return nil, err
	}
	return map[string]any{
		"file_id":       fileID,
		"path":          path,
		"segments":      enriched,
		"detected":      len(enriched),
		"animal_ids":    animalIDs,
		"pipeline":      "animal.pipeline.incremental",
		"model_ver":     readString(modelOut, "model_version"),
		"model_service": readString(modelOut, "model_service"),
	}, nil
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

func invokeModelService(cfg Config, path, fileID string, context map[string]any, imageBytes []byte) (map[string]any, error) {
	input := map[string]any{
		"path":    path,
		"file_id": fileID,
		"embedding": map[string]any{
			"backend":          strings.TrimSpace(cfg.EmbeddingBackend),
			"model":            strings.TrimSpace(cfg.EmbeddingModel),
			"device":           strings.TrimSpace(cfg.EmbeddingDevice),
			"local_files_only": cfg.EmbeddingLocalOnly,
			"strict":           cfg.EmbeddingStrict,
			"dim":              cfg.EmbeddingDim,
		},
	}
	if len(context) > 0 {
		input["context"] = context
	}
	if len(imageBytes) > 0 {
		input["image_base64"] = base64.StdEncoding.EncodeToString(imageBytes)
		input["image_ext"] = strings.ToLower(filepath.Ext(path))
	}
	body := map[string]any{
		"action": "animal.model.detect_embed",
		"input":  input,
	}
	raw, _ := json.Marshal(body)
	req, err := http.NewRequest(http.MethodPost, cfg.ModelServiceURL, bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	req.Header.Set("content-type", "application/json")
	client := &http.Client{Timeout: time.Duration(cfg.RequestTimeoutMS) * time.Millisecond}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	var result InvokeResponse
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return nil, err
	}
	if !result.OK {
		return nil, fmt.Errorf("animal model service error: %s", result.Error)
	}
	return result.Output, nil
}

func readFileAllViaGateway(cfg Config, filePath, ownerUserID, storageBucket string, maxBytes int) ([]byte, error) {
	if strings.TrimSpace(ownerUserID) == "" {
		return nil, fmt.Errorf("owner_user_id is required for animal-pipeline image decode (no local fs fallback)")
	}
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
		client := &http.Client{Timeout: time.Duration(maxInt(4000, cfg.FileGatewayTimeoutMS)) * time.Millisecond}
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
			return nil, fmt.Errorf("file gateway read status=%d", resp.StatusCode)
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

func readObjectEmbedding(seg map[string]any) []float64 {
	embs, _ := seg["embeddings"].([]any)
	for _, embAny := range embs {
		emb, ok := embAny.(map[string]any)
		if !ok {
			continue
		}
		if readString(emb, "collection") == "object" {
			return toFloatSlice(emb["vector"])
		}
	}
	return nil
}

func matchOrCreateProfileLocked(cfg Config, label string, vec []float64, fileID, path, now string) *AnimalProfile {
	label = normalizeAnimalLabel(label)
	var best *AnimalProfile
	bestScore := -1.0
	for _, p := range state.Profiles {
		if len(p.Embedding) == 0 {
			continue
		}
		if !animalLabelsCompatible(label, p.Label) {
			continue
		}
		score := cosine(vec, p.Embedding)
		if score > bestScore {
			bestScore = score
			best = p
		}
	}
	if best != nil && bestScore >= cfg.SimilarityThreshold {
		best.Embedding = mergeEmbedding(best.Embedding, vec, best.EmbeddingCount)
		best.EmbeddingCount++
		best.UpdatedAt = now
		best.LastAssetID = fileID
		best.LastPath = path
		if isGenericAnimalLabel(best.Label) && !isGenericAnimalLabel(label) {
			best.Label = label
		}
		return best
	}
	state.NextID++
	animalID := fmt.Sprintf("animal-%06d", state.NextID)
	profile := &AnimalProfile{
		AnimalID:         animalID,
		Label:            label,
		Embedding:        vec,
		EmbeddingCount:   1,
		ObservationCount: 0,
		CreatedAt:        now,
		UpdatedAt:        now,
		LastAssetID:      fileID,
		LastPath:         path,
		Avatars:          []string{},
		Members:          []AnimalMember{},
	}
	state.Profiles[animalID] = profile
	return profile
}

func normalizeAnimalLabel(label string) string {
	label = strings.ToLower(strings.TrimSpace(label))
	if label == "" {
		return "animal"
	}
	switch label {
	case "animal_or_object", "unknown", "object":
		return "animal"
	default:
		return label
	}
}

func isGenericAnimalLabel(label string) bool {
	switch normalizeAnimalLabel(label) {
	case "", "animal":
		return true
	default:
		return false
	}
}

func animalLabelsCompatible(a, b string) bool {
	a = normalizeAnimalLabel(a)
	b = normalizeAnimalLabel(b)
	return a == b || isGenericAnimalLabel(a) || isGenericAnimalLabel(b)
}

func mergeEmbedding(oldVec, newVec []float64, count int) []float64 {
	if len(oldVec) == 0 {
		return newVec
	}
	n := len(oldVec)
	if len(newVec) < n {
		n = len(newVec)
	}
	out := make([]float64, n)
	divisor := float64(count + 1)
	for i := 0; i < n; i++ {
		out[i] = (oldVec[i]*float64(count) + newVec[i]) / divisor
	}
	return normalize(out)
}

func normalize(vec []float64) []float64 {
	var norm float64
	for _, v := range vec {
		norm += v * v
	}
	if norm <= 0 {
		return vec
	}
	norm = math.Sqrt(norm)
	out := make([]float64, len(vec))
	for i := range vec {
		out[i] = vec[i] / norm
	}
	return out
}

func saveAvatar(cfg Config, animalID, segmentID string, img image.Image, bboxAny any) (string, string, error) {
	bbox := asMap(bboxAny)
	x := clampInt(readNumberAsInt(bbox["x"]), 0, img.Bounds().Dx()-1)
	y := clampInt(readNumberAsInt(bbox["y"]), 0, img.Bounds().Dy()-1)
	w := clampInt(readNumberAsInt(bbox["w"]), 1, img.Bounds().Dx()-x)
	h := clampInt(readNumberAsInt(bbox["h"]), 1, img.Bounds().Dy()-y)
	rect := image.Rect(x, y, x+w, y+h).Intersect(img.Bounds())
	if rect.Empty() {
		return "", "", fmt.Errorf("empty bbox")
	}
	dst := image.NewRGBA(image.Rect(0, 0, rect.Dx(), rect.Dy()))
	draw.Draw(dst, dst.Bounds(), img, rect.Min, draw.Src)
	dir := filepath.Join(cfg.AvatarRoot, animalID)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", "", err
	}
	filename := segmentID + ".jpg"
	full := filepath.Join(dir, filename)
	out, err := os.Create(full)
	if err != nil {
		return "", "", err
	}
	defer out.Close()
	if err := jpeg.Encode(out, dst, &jpeg.Options{Quality: 88}); err != nil {
		return "", "", err
	}
	rel := filepath.ToSlash(filepath.Join(animalID, filename))
	return full, rel, nil
}

func appendAvatar(arr []string, avatar string, limit int) []string {
	if strings.TrimSpace(avatar) == "" {
		return arr
	}
	for _, it := range arr {
		if it == avatar {
			return arr
		}
	}
	arr = append([]string{avatar}, arr...)
	if limit > 0 && len(arr) > limit {
		arr = arr[:limit]
	}
	return arr
}

func appendAvatarWithPrune(cfg Config, arr []string, avatar string, limit int) []string {
	before := append([]string(nil), arr...)
	after := appendAvatar(arr, avatar, limit)
	kept := map[string]bool{}
	for _, it := range after {
		kept[it] = true
	}
	for _, it := range before {
		if strings.TrimSpace(it) != "" && !kept[it] {
			removeAnimalAvatarFile(cfg, it)
		}
	}
	return after
}

func normalizeAnimalProfileForRetentionLocked(cfg Config, p *AnimalProfile) {
	if p == nil {
		return
	}
	sort.SliceStable(p.Members, func(i, j int) bool {
		return p.Members[i].SeenAt > p.Members[j].SeenAt
	})
	if cfg.MaxMembersPerProfile > 0 && len(p.Members) > cfg.MaxMembersPerProfile {
		for _, m := range p.Members[cfg.MaxMembersPerProfile:] {
			removeAnimalAvatarFile(cfg, m.AvatarPath)
		}
		p.Members = p.Members[:cfg.MaxMembersPerProfile]
	}
	sort.SliceStable(p.Members, func(i, j int) bool { return p.Members[i].SeenAt < p.Members[j].SeenAt })
	p.ObservationCount = len(p.Members)

	kept := map[string]bool{}
	avatars := make([]string, 0, len(p.Avatars))
	add := func(avatar string) {
		avatar = strings.TrimSpace(avatar)
		if avatar == "" || kept[avatar] {
			return
		}
		kept[avatar] = true
		avatars = append(avatars, avatar)
	}
	add(p.PrimaryAvatar)
	for i := len(p.Members) - 1; i >= 0; i-- {
		add(p.Members[i].AvatarPath)
	}
	for _, avatar := range p.Avatars {
		add(avatar)
	}
	if cfg.MaxAvatarsPerProfile > 0 && len(avatars) > cfg.MaxAvatarsPerProfile {
		for _, avatar := range avatars[cfg.MaxAvatarsPerProfile:] {
			removeAnimalAvatarFile(cfg, avatar)
			delete(kept, avatar)
		}
		avatars = avatars[:cfg.MaxAvatarsPerProfile]
	}
	p.Avatars = avatars
	if len(p.Avatars) > 0 {
		p.PrimaryAvatar = p.Avatars[0]
	} else {
		p.PrimaryAvatar = ""
	}
	for i := range p.Members {
		if strings.TrimSpace(p.Members[i].AvatarPath) != "" && !kept[p.Members[i].AvatarPath] {
			p.Members[i].AvatarPath = ""
		}
	}
}

func removeAnimalAvatarFile(cfg Config, avatar string) {
	localfs.RemoveWithinRoot(cfg.AvatarRoot, avatar)
}

func deleteObservation(cfg Config, input map[string]any) (map[string]any, error) {
	fileID := readString(input, "file_id")
	filePath := readString(input, "path")
	segmentID := readString(input, "segment_id")
	stateMu.Lock()
	defer stateMu.Unlock()
	refs := buildFileRefs(fileID, filePath)
	for _, ref := range readStringList(input, "file_refs") {
		normalized := normalizeRef(ref)
		if normalized != "" {
			refs[normalized] = true
		}
	}
	deleted, affected, deletedEmpty, err := deleteObservationsForRefsLocked(cfg, refs, segmentID)
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"deleted_observations":   deleted,
		"affected_profiles":      affected,
		"deleted_empty_profiles": deletedEmpty,
	}, nil
}

func deleteObservationsForRefsLocked(cfg Config, fileRefs map[string]bool, segmentID string) (int, []string, int, error) {
	deleted := 0
	affected := map[string]bool{}
	deletedProfileIDs := []string{}
	remaining := []*AnimalProfile{}
	for animalID, p := range state.Profiles {
		nextMembers := make([]AnimalMember, 0, len(p.Members))
		for _, m := range p.Members {
			matchFile := len(fileRefs) > 0 && (fileRefs[normalizeRef(m.FileID)] || fileRefs[normalizeRef(m.Path)])
			matchSeg := segmentID != "" && m.SegmentID == segmentID
			if matchFile || matchSeg {
				deleted++
				affected[animalID] = true
				removeAnimalAvatarFile(cfg, m.AvatarPath)
				continue
			}
			nextMembers = append(nextMembers, m)
		}
		if !affected[animalID] {
			continue
		}
		p.Members = nextMembers
		normalizeAnimalProfileForRetentionLocked(cfg, p)
		if p.ObservationCount == 0 {
			deletedProfileIDs = append(deletedProfileIDs, animalID)
			for _, avatar := range p.Avatars {
				removeAnimalAvatarFile(cfg, avatar)
			}
			delete(state.Profiles, animalID)
		} else {
			p.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
			remaining = append(remaining, p)
		}
	}
	if len(deletedProfileIDs) > 0 {
		if err := deleteAnimalProfilesLocked(deletedProfileIDs...); err != nil {
			return 0, nil, 0, err
		}
	}
	if len(remaining) > 0 {
		if err := persistAnimalProfilesLocked(remaining...); err != nil {
			return 0, nil, 0, err
		}
	}
	if animalDB != nil && segmentID != "" {
		if _, err := animalDB.Exec(`DELETE FROM animal_members WHERE segment_id=?`, segmentID); err != nil {
			return 0, nil, 0, err
		}
	}
	if animalDB != nil && len(fileRefs) > 0 {
		for ref := range fileRefs {
			if _, err := animalDB.Exec(`DELETE FROM animal_members WHERE file_id=? OR path=?`, ref, ref); err != nil {
				return 0, nil, 0, err
			}
		}
	}
	if deleted > 0 {
		if err := persistNextIDLocked(); err != nil {
			return 0, nil, 0, err
		}
	}
	ids := make([]string, 0, len(affected))
	for id := range affected {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return deleted, ids, len(deletedProfileIDs), nil
}

func buildFileRefs(values ...string) map[string]bool {
	refs := map[string]bool{}
	for _, value := range values {
		normalized := normalizeRef(value)
		if normalized != "" {
			refs[normalized] = true
		}
	}
	return refs
}

func normalizeRef(value string) string {
	return strings.Trim(strings.TrimSpace(strings.ReplaceAll(value, "\\", "/")), "/")
}

func isTrashPath(value string) bool {
	for _, part := range strings.Split(normalizeRef(value), "/") {
		if part == ".trash" {
			return true
		}
	}
	return false
}

func runProfileMaintenance(cfg Config, input map[string]any) (map[string]any, error) {
	result, err := sqlitemaint.Run(context.Background(), animalDB, sqliteStatePath(cfg.ProfileDBPath), sqlitemaint.Options{
		Mode:                   readString(input, "mode"),
		WALThresholdBytes:      int64(readInt(input, "wal_threshold_bytes")),
		ReclaimThresholdBytes:  int64(readInt(input, "reclaim_threshold_bytes")),
		FreelistRatioThreshold: readFloat(input, "freelist_ratio_threshold"),
		ForceCheckpoint:        readBool(input, "force_checkpoint"),
		ForceVacuum:            readBool(input, "force_vacuum"),
	})
	if err != nil {
		return nil, err
	}
	return result.Map(), nil
}

func listProfiles(input map[string]any) map[string]any {
	limit := readInt(input, "limit")
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	offset := readInt(input, "offset")
	if offset < 0 {
		offset = 0
	}
	stateMu.Lock()
	defer stateMu.Unlock()
	items := make([]*AnimalProfile, 0, len(state.Profiles))
	for _, p := range state.Profiles {
		items = append(items, p)
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].ObservationCount == items[j].ObservationCount {
			return items[i].UpdatedAt > items[j].UpdatedAt
		}
		return items[i].ObservationCount > items[j].ObservationCount
	})
	total := len(items)
	if offset > total {
		offset = total
	}
	end := offset + limit
	if end > total {
		end = total
	}
	page := items[offset:end]
	out := make([]map[string]any, 0, len(page))
	for _, p := range page {
		out = append(out, map[string]any{
			"animal_id":         p.AnimalID,
			"label":             p.Label,
			"primary_avatar":    p.PrimaryAvatar,
			"avatars":           p.Avatars,
			"observation_count": p.ObservationCount,
			"embedding_count":   p.EmbeddingCount,
			"updated_at":        p.UpdatedAt,
			"last_asset_id":     p.LastAssetID,
			"last_path":         p.LastPath,
		})
	}
	return map[string]any{
		"profiles": out,
		"count":    len(out),
		"total":    total,
		"limit":    limit,
		"offset":   offset,
		"has_more": end < total,
	}
}

func getProfile(input map[string]any) (map[string]any, error) {
	animalID := readString(input, "animal_id")
	if animalID == "" {
		return nil, fmt.Errorf("animal_id required")
	}
	stateMu.Lock()
	defer stateMu.Unlock()
	p, ok := state.Profiles[animalID]
	if !ok {
		return nil, fmt.Errorf("animal profile not found")
	}
	return map[string]any{"profile": p}, nil
}

func getProfileTimeline(input map[string]any) (map[string]any, error) {
	animalID := readString(input, "animal_id")
	if animalID == "" {
		return nil, fmt.Errorf("animal_id required")
	}
	limit := readInt(input, "limit")
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	offset := readInt(input, "offset")
	if offset < 0 {
		offset = 0
	}
	stateMu.Lock()
	defer stateMu.Unlock()
	p, ok := state.Profiles[animalID]
	if !ok {
		return nil, fmt.Errorf("animal profile not found")
	}
	items := append([]AnimalMember(nil), p.Members...)
	sort.Slice(items, func(i, j int) bool {
		return items[i].SeenAt > items[j].SeenAt
	})
	total := len(items)
	if offset > total {
		offset = total
	}
	end := offset + limit
	if end > total {
		end = total
	}
	page := items[offset:end]
	return map[string]any{
		"animal_id": animalID,
		"timeline":  page,
		"count":     len(page),
		"total":     total,
		"limit":     limit,
		"offset":    offset,
		"has_more":  end < total,
	}, nil
}

func rebuildProfiles(cfg Config) (map[string]any, error) {
	stateMu.Lock()
	defer stateMu.Unlock()
	count := len(state.Profiles)
	for _, p := range state.Profiles {
		sort.Slice(p.Members, func(i, j int) bool {
			return p.Members[i].SeenAt > p.Members[j].SeenAt
		})
		if p.PrimaryAvatar == "" && len(p.Avatars) > 0 {
			p.PrimaryAvatar = p.Avatars[0]
		}
	}
	if err := saveState(cfg.ProfileDBPath); err != nil {
		return nil, err
	}
	return map[string]any{"profiles": count, "mode": "state_reindex"}, nil
}

func loadState(path string) error {
	dbPath := sqliteStatePath(path)
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o755); err != nil {
		return err
	}
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return err
	}
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000`); err != nil {
		_ = db.Close()
		return err
	}
	if err := initAnimalDB(db); err != nil {
		_ = db.Close()
		return err
	}
	animalDB = db
	return loadAnimalStateFromDB(db)
}

func saveState(path string) error {
	return persistAllAnimalStateLocked()
}

func initAnimalDB(db *sql.DB) error {
	stmts := []string{
		`CREATE TABLE IF NOT EXISTS animal_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS animal_profiles (
			animal_id TEXT PRIMARY KEY,
			label TEXT NOT NULL,
			primary_avatar TEXT NOT NULL DEFAULT '',
			avatars_json TEXT NOT NULL DEFAULT '[]',
			embedding_json TEXT NOT NULL DEFAULT '[]',
			embedding_count INTEGER NOT NULL DEFAULT 0,
			observation_count INTEGER NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL DEFAULT '',
			updated_at TEXT NOT NULL DEFAULT '',
			last_asset_id TEXT NOT NULL DEFAULT '',
			last_path TEXT NOT NULL DEFAULT ''
		)`,
		`CREATE TABLE IF NOT EXISTS animal_members (
			segment_id TEXT PRIMARY KEY,
			animal_id TEXT NOT NULL,
			file_id TEXT NOT NULL DEFAULT '',
			path TEXT NOT NULL DEFAULT '',
			avatar_path TEXT NOT NULL DEFAULT '',
			label TEXT NOT NULL DEFAULT '',
			confidence REAL NOT NULL DEFAULT 0,
			bbox_json TEXT NOT NULL DEFAULT '{}',
			attributes_json TEXT NOT NULL DEFAULT '{}',
			seen_at TEXT NOT NULL DEFAULT '',
			FOREIGN KEY(animal_id) REFERENCES animal_profiles(animal_id) ON DELETE CASCADE
		)`,
		`CREATE INDEX IF NOT EXISTS idx_animal_members_animal_seen ON animal_members(animal_id, seen_at DESC)`,
		`CREATE INDEX IF NOT EXISTS idx_animal_members_file_id ON animal_members(file_id)`,
		`CREATE INDEX IF NOT EXISTS idx_animal_members_path ON animal_members(path)`,
	}
	for _, stmt := range stmts {
		if _, err := db.Exec(stmt); err != nil {
			return err
		}
	}
	return nil
}

func loadAnimalStateFromDB(db *sql.DB) error {
	nextID := 0
	var nextIDText string
	if err := db.QueryRow(`SELECT value FROM animal_meta WHERE key='next_id'`).Scan(&nextIDText); err == nil {
		_, _ = fmt.Sscanf(nextIDText, "%d", &nextID)
	}
	next := AnimalState{NextID: nextID, Profiles: map[string]*AnimalProfile{}}
	rows, err := db.Query(`SELECT animal_id, label, primary_avatar, avatars_json, embedding_json, embedding_count, observation_count, created_at, updated_at, last_asset_id, last_path FROM animal_profiles`)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		p := &AnimalProfile{}
		var avatarsJSON, embeddingJSON string
		if err := rows.Scan(&p.AnimalID, &p.Label, &p.PrimaryAvatar, &avatarsJSON, &embeddingJSON, &p.EmbeddingCount, &p.ObservationCount, &p.CreatedAt, &p.UpdatedAt, &p.LastAssetID, &p.LastPath); err != nil {
			return err
		}
		_ = json.Unmarshal([]byte(avatarsJSON), &p.Avatars)
		_ = json.Unmarshal([]byte(embeddingJSON), &p.Embedding)
		if p.Avatars == nil {
			p.Avatars = []string{}
		}
		next.Profiles[p.AnimalID] = p
	}
	if err := rows.Err(); err != nil {
		return err
	}
	memberRows, err := db.Query(`SELECT animal_id, file_id, path, segment_id, avatar_path, label, confidence, bbox_json, attributes_json, seen_at FROM animal_members ORDER BY seen_at ASC`)
	if err != nil {
		return err
	}
	defer memberRows.Close()
	for memberRows.Next() {
		var animalID, bboxJSON, attrsJSON string
		m := AnimalMember{}
		if err := memberRows.Scan(&animalID, &m.FileID, &m.Path, &m.SegmentID, &m.AvatarPath, &m.Label, &m.Confidence, &bboxJSON, &attrsJSON, &m.SeenAt); err != nil {
			return err
		}
		_ = json.Unmarshal([]byte(bboxJSON), &m.BBox)
		_ = json.Unmarshal([]byte(attrsJSON), &m.Attributes)
		if m.BBox == nil {
			m.BBox = map[string]any{}
		}
		if m.Attributes == nil {
			m.Attributes = map[string]any{}
		}
		if p := next.Profiles[animalID]; p != nil {
			p.Members = append(p.Members, m)
		}
	}
	if err := memberRows.Err(); err != nil {
		return err
	}
	state = next
	return nil
}

func persistAllAnimalStateLocked() error {
	if animalDB == nil {
		return nil
	}
	tx, err := animalDB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`DELETE FROM animal_members`); err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM animal_profiles`); err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM animal_meta`); err != nil {
		return err
	}
	if _, err := tx.Exec(`INSERT INTO animal_meta(key, value) VALUES('next_id', ?)`, fmt.Sprintf("%d", state.NextID)); err != nil {
		return err
	}
	for _, p := range state.Profiles {
		if err := upsertAnimalProfileTx(tx, p); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func persistAnimalProfilesLocked(profiles ...*AnimalProfile) error {
	if animalDB == nil {
		return nil
	}
	tx, err := animalDB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`INSERT INTO animal_meta(key, value) VALUES('next_id', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, fmt.Sprintf("%d", state.NextID)); err != nil {
		return err
	}
	for _, p := range profiles {
		if p == nil {
			continue
		}
		if err := upsertAnimalProfileTx(tx, p); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func persistNextIDLocked() error {
	if animalDB == nil {
		return nil
	}
	_, err := animalDB.Exec(`INSERT INTO animal_meta(key, value) VALUES('next_id', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, fmt.Sprintf("%d", state.NextID))
	return err
}

func deleteAnimalProfilesLocked(animalIDs ...string) error {
	if animalDB == nil {
		return nil
	}
	tx, err := animalDB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, animalID := range animalIDs {
		if _, err := tx.Exec(`DELETE FROM animal_profiles WHERE animal_id=?`, animalID); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func upsertAnimalProfileTx(tx *sql.Tx, p *AnimalProfile) error {
	avatarsJSON := mustJSON(p.Avatars)
	embeddingJSON := mustJSON(p.Embedding)
	if _, err := tx.Exec(`INSERT INTO animal_profiles(animal_id, label, primary_avatar, avatars_json, embedding_json, embedding_count, observation_count, created_at, updated_at, last_asset_id, last_path)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(animal_id) DO UPDATE SET
			label=excluded.label,
			primary_avatar=excluded.primary_avatar,
			avatars_json=excluded.avatars_json,
			embedding_json=excluded.embedding_json,
			embedding_count=excluded.embedding_count,
			observation_count=excluded.observation_count,
			created_at=excluded.created_at,
			updated_at=excluded.updated_at,
			last_asset_id=excluded.last_asset_id,
			last_path=excluded.last_path`,
		p.AnimalID, p.Label, p.PrimaryAvatar, avatarsJSON, embeddingJSON, p.EmbeddingCount, p.ObservationCount, p.CreatedAt, p.UpdatedAt, p.LastAssetID, p.LastPath); err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM animal_members WHERE animal_id=?`, p.AnimalID); err != nil {
		return err
	}
	for _, m := range p.Members {
		if _, err := tx.Exec(`INSERT OR REPLACE INTO animal_members(segment_id, animal_id, file_id, path, avatar_path, label, confidence, bbox_json, attributes_json, seen_at)
			VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, m.SegmentID, p.AnimalID, m.FileID, m.Path, m.AvatarPath, m.Label, m.Confidence, mustJSON(m.BBox), mustJSON(m.Attributes), m.SeenAt); err != nil {
			return err
		}
	}
	return nil
}

func sqliteStatePath(path string) string {
	p := strings.TrimSpace(path)
	ext := filepath.Ext(p)
	if strings.EqualFold(ext, ".sqlite") || strings.EqualFold(ext, ".sqlite3") {
		return p
	}
	if ext == "" {
		return p + ".sqlite"
	}
	return strings.TrimSuffix(p, ext) + ".sqlite"
}

func mustJSON(v any) string {
	raw, err := json.Marshal(v)
	if err != nil {
		return "null"
	}
	return string(raw)
}

func cosine(a, b []float64) float64 {
	n := len(a)
	if len(b) < n {
		n = len(b)
	}
	if n == 0 {
		return 0
	}
	var dot, na, nb float64
	for i := 0; i < n; i++ {
		dot += a[i] * b[i]
		na += a[i] * a[i]
		nb += b[i] * b[i]
	}
	if na == 0 || nb == 0 {
		return 0
	}
	return dot / (math.Sqrt(na) * math.Sqrt(nb))
}

func toFloatSlice(v any) []float64 {
	arr, ok := v.([]any)
	if !ok {
		if direct, ok := v.([]float64); ok {
			return direct
		}
		return nil
	}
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
}

func asMap(v any) map[string]any {
	m, _ := v.(map[string]any)
	if m == nil {
		return map[string]any{}
	}
	return m
}

func readNumberAsInt(v any) int {
	switch n := v.(type) {
	case int:
		return n
	case int64:
		return int(n)
	case float64:
		return int(n)
	default:
		return 0
	}
}

func clampInt(v, low, high int) int {
	if v < low {
		return low
	}
	if v > high {
		return high
	}
	return v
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
	url, _, ok := gatewaycfg.ResolvePaths(cfg.GatewayConfigURL, cfg.RequestTimeoutMS, "animal-pipeline", log.Printf)
	cfg.GatewayConfigURL = url
	if !ok {
		return
	}
	if _, mod, found := gatewaycfg.ResolveModuleRef(cfg.GatewayConfigURL, cfg.RequestTimeoutMS, "animal-pipeline", "file-gateway-module", log.Printf); found {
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
	if _, mod, found := gatewaycfg.ResolveModuleRef(cfg.GatewayConfigURL, cfg.RequestTimeoutMS, "animal-pipeline", "mm-index-module", log.Printf); found {
		cfg.MMIndexSocket = strings.TrimSpace(mod.SocketPath)
		base := strings.TrimRight(strings.TrimSpace(mod.BaseURL), "/")
		if base != "" {
			cfg.MMIndexURL = base + "/invoke"
		}
	}
	if _, selfRef, found := gatewaycfg.ResolveModuleRef(cfg.GatewayConfigURL, cfg.RequestTimeoutMS, "animal-pipeline", "animal-pipeline-module", log.Printf); found {
		if strings.TrimSpace(selfRef.SocketPath) != "" {
			cfg.ListenUnixSocket = strings.TrimSpace(selfRef.SocketPath)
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

func readStringList(m map[string]any, k string) []string {
	if m == nil {
		return nil
	}
	raw, ok := m[k]
	if !ok || raw == nil {
		return nil
	}
	switch v := raw.(type) {
	case []string:
		return v
	case []any:
		out := make([]string, 0, len(v))
		for _, item := range v {
			if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
				out = append(out, strings.TrimSpace(s))
			}
		}
		return out
	default:
		return nil
	}
}

func readBool(m map[string]any, k string) bool {
	if m == nil {
		return false
	}
	v, ok := m[k]
	if !ok {
		return false
	}
	b, _ := v.(bool)
	return b
}

func readFloat(m map[string]any, k string) float64 {
	if m == nil {
		return 0
	}
	switch v := m[k].(type) {
	case float64:
		return v
	case int:
		return float64(v)
	case int64:
		return float64(v)
	case json.Number:
		n, _ := v.Float64()
		return n
	default:
		return 0
	}
}

func readInt(m map[string]any, k string) int {
	if m == nil {
		return 0
	}
	switch v := m[k].(type) {
	case int:
		return v
	case int64:
		return int(v)
	case float64:
		return int(v)
	default:
		return 0
	}
}

func firstNonEmpty(a, b string) string {
	if strings.TrimSpace(a) != "" {
		return strings.TrimSpace(a)
	}
	return strings.TrimSpace(b)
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
