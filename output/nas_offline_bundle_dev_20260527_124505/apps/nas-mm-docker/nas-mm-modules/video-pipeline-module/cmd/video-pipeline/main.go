package main

import (
	"bytes"
	"context"
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"image"
	_ "image/jpeg"
	"io"
	"log"
	"net"
	"net/http"
	neturl "net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"gateway-config-common/configcenter"
	"gateway-config-common/gatewaycfg"
	"github.com/nats-io/nats.go"
)

type Config struct {
	ConfigModule          string `json:"config_module"`
	ListenAddr            string `json:"listen_addr"`
	ListenUnixSocket      string `json:"listen_unix_socket"`
	GatewayConfigURL      string `json:"gateway_config_url"`
	RequestTimeoutMS      int    `json:"request_timeout_ms"`
	CompletionCallbackURL string `json:"completion_callback_url"`
	NATSURL               string `json:"nats_url"`
	SchemaVersion         string `json:"schema_version"`
	HeartbeatIntervalSec  int    `json:"heartbeat_interval_sec"`
	HeartbeatTTLSeconds   int    `json:"heartbeat_ttl_seconds"`
	HeartbeatSubject      string `json:"heartbeat_subject"`
	FacePipelineURL       string `json:"face_pipeline_url"`
	FacePipelineSocket    string `json:"face_pipeline_socket"`
	AnimalPipelineURL     string `json:"animal_pipeline_url"`
	AnimalPipelineSocket  string `json:"animal_pipeline_socket"`
	FFProbeBin            string `json:"ffprobe_bin"`
	FFMPEGBin             string `json:"ffmpeg_bin"`
	FrameTmpRoot          string `json:"frame_tmp_root"`
	FrameIntervalSec      int    `json:"frame_interval_sec"`
	FrameMaxCount         int    `json:"frame_max_count"`
	ShotStorePath         string `json:"shot_store_path"`
	DoubanTimeoutMS       int    `json:"douban_timeout_ms"`
	CenterGatewayBaseURL  string `json:"center_gateway_base_url"`
	CenterTMDBGuessPath   string `json:"center_tmdb_guess_path"`
	CenterTMDBGuessLang   string `json:"center_tmdb_guess_lang"`
	FileGatewayBaseURL    string `json:"file_gateway_base_url"`
	FileGatewaySocket     string `json:"file_gateway_socket"`
	FileGatewayTimeoutMS  int    `json:"file_gateway_timeout_ms"`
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

type shotStore struct {
	Items map[string][]map[string]any `json:"items"`
}

var (
	shotsMu sync.Mutex
	shots   = shotStore{Items: map[string][]map[string]any{}}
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
	applyDefaults(&cfg)
	if err := loadShotStore(cfg.ShotStorePath); err != nil {
		log.Fatalf("load shot store failed: %v", err)
	}

	startHeartbeat(cfg)

	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "service": "video-pipeline-module"})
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
		taskID := fmt.Sprintf("videoq-%d", time.Now().UnixNano())
		in := moduleInput(req.Input)
		out, err := handleAction(cfg, strings.TrimSpace(req.Action), in)
		if err != nil {
			writeInvoke(w, InvokeResponse{OK: false, Error: err.Error()})
			return
		}
		runID := readString(req.Input, "run_id")
		nodeID := readString(req.Input, "node_id")
		if runID != "" && nodeID != "" && strings.TrimSpace(cfg.CompletionCallbackURL) != "" {
			go reportCompletion(cfg, runID, nodeID, true, out, "")
		}
		writeInvoke(w, InvokeResponse{OK: true, TaskID: taskID, Output: map[string]any{"enqueued": true, "task_id": taskID, "output": out}})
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
		log.Fatalf("video-pipeline-module listen unix failed: %v", err)
	}
	log.Printf("video-pipeline-module listen_unix_socket=%s", sock)
	log.Fatal(srv.Serve(ln))
}

func applyDefaults(cfg *Config) {
	if cfg.RequestTimeoutMS <= 0 {
		log.Fatalf("request_timeout_ms must be > 0")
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
	if strings.TrimSpace(cfg.FFProbeBin) == "" {
		log.Fatalf("ffprobe_bin is required")
	}
	if strings.TrimSpace(cfg.FFMPEGBin) == "" {
		log.Fatalf("ffmpeg_bin is required")
	}
	if strings.TrimSpace(cfg.FrameTmpRoot) == "" {
		log.Fatalf("frame_tmp_root is required")
	}
	if cfg.FrameIntervalSec <= 0 {
		log.Fatalf("frame_interval_sec must be > 0")
	}
	if cfg.FrameMaxCount <= 0 {
		log.Fatalf("frame_max_count must be > 0")
	}
	if strings.TrimSpace(cfg.ShotStorePath) == "" {
		log.Fatalf("shot_store_path is required")
	}
	if cfg.DoubanTimeoutMS <= 0 {
		log.Fatalf("douban_timeout_ms must be > 0")
	}
	cfg.CenterGatewayBaseURL = strings.TrimRight(strings.TrimSpace(cfg.CenterGatewayBaseURL), "/")
	if strings.TrimSpace(cfg.CenterTMDBGuessPath) == "" {
		log.Fatalf("center_tmdb_guess_path is required")
	}
	if !strings.HasPrefix(cfg.CenterTMDBGuessPath, "/") {
		cfg.CenterTMDBGuessPath = "/" + cfg.CenterTMDBGuessPath
	}
	if strings.TrimSpace(cfg.CenterTMDBGuessLang) == "" {
		log.Fatalf("center_tmdb_guess_lang is required")
	}
	if cfg.FileGatewayTimeoutMS <= 0 {
		log.Fatalf("file_gateway_timeout_ms must be > 0")
	}
	applyGatewayPaths(cfg)
	if strings.TrimSpace(cfg.ListenUnixSocket) == "" {
		log.Fatalf("listen_unix_socket is required (socket-only module: video-pipeline-module)")
	}
}

func applyGatewayPaths(cfg *Config) {
	if cfg == nil {
		return
	}
	url, _, ok := gatewaycfg.ResolvePaths(cfg.GatewayConfigURL, cfg.RequestTimeoutMS, "video-pipeline", log.Printf)
	cfg.GatewayConfigURL = url
	if !ok {
		return
	}
	if _, mod, found := gatewaycfg.ResolveModuleRef(cfg.GatewayConfigURL, cfg.RequestTimeoutMS, "video-pipeline", "file-gateway-module", log.Printf); found {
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
	if _, mod, found := gatewaycfg.ResolveModuleRef(cfg.GatewayConfigURL, cfg.RequestTimeoutMS, "video-pipeline", "face-pipeline-module", log.Printf); found {
		cfg.FacePipelineSocket = strings.TrimSpace(mod.SocketPath)
		base := strings.TrimRight(strings.TrimSpace(mod.BaseURL), "/")
		if base != "" {
			cfg.FacePipelineURL = base + "/invoke"
		}
	}
	if _, mod, found := gatewaycfg.ResolveModuleRef(cfg.GatewayConfigURL, cfg.RequestTimeoutMS, "video-pipeline", "animal-pipeline-module", log.Printf); found {
		cfg.AnimalPipelineSocket = strings.TrimSpace(mod.SocketPath)
		base := strings.TrimRight(strings.TrimSpace(mod.BaseURL), "/")
		if base != "" {
			cfg.AnimalPipelineURL = base + "/invoke"
		}
	}
	if _, selfRef, found := gatewaycfg.ResolveModuleRef(cfg.GatewayConfigURL, cfg.RequestTimeoutMS, "video-pipeline", "video-pipeline-module", log.Printf); found {
		if strings.TrimSpace(selfRef.SocketPath) != "" {
			cfg.ListenUnixSocket = strings.TrimSpace(selfRef.SocketPath)
		}
	}
}

func handleAction(cfg Config, action string, input map[string]any) (map[string]any, error) {
	switch action {
	case "video.pipeline.incremental":
		return runVideoPipeline(cfg, input)
	case "mm.sync.ingest":
		return runMMSyncIngest(cfg, input)
	case "video.shots.list":
		return listVideoShots(input), nil
	case "video.batch.bootstrap":
		return batchBootstrap(cfg, input)
	default:
		return nil, fmt.Errorf("unsupported action")
	}
}

func moduleCapabilities(cfg Config) map[string]any {
	return map[string]any{
		"ok":             true,
		"schema_version": cfg.SchemaVersion,
		"module_id":      "video-pipeline-module",
		"module_kind":    "video",
		"ttl_sec":        cfg.HeartbeatTTLSeconds,
		"capabilities": []string{
			"video.pipeline.incremental",
			"mm.sync.ingest",
			"video.shots.list",
			"video.batch.bootstrap",
		},
		"services": []map[string]any{
			{"service": "video", "action": "video.pipeline.incremental", "input_schema": "mm.pipeline.incremental.v1", "output_schema": "mm.pipeline.output.v1"},
			{"service": "mm_sync", "action": "mm.sync.ingest", "input_schema": "mm.sync.ingest.v1", "output_schema": "mm.sync.ingest.output.v1"},
			{"service": "video", "action": "video.shots.list", "input_schema": "mm.video.shots.list.v1", "output_schema": "mm.video.shots.list.output.v1"},
			{"service": "video", "action": "video.batch.bootstrap", "input_schema": "mm.bootstrap.input.v1", "output_schema": "mm.bootstrap.output.v1"},
		},
		"delivery": []string{"invoke", "enqueue"},
	}
}

func runMMSyncIngest(cfg Config, input map[string]any) (map[string]any, error) {
	path := readString(input, "path")
	fileID := firstNonEmpty(readString(input, "file_id"), readString(input, "asset_id"))
	op := strings.ToLower(readString(input, "op"))
	if op == "delete" {
		return map[string]any{
			"service":     "mm_sync",
			"action":      "mm.sync.ingest",
			"accepted":    true,
			"processed":   false,
			"skip_reason": "delete operation",
			"file_id":     fileID,
			"path":        path,
		}, nil
	}
	ctxObj, _ := input["context"].(map[string]any)
	if !readBool(ctxObj, "is_video") {
		return map[string]any{
			"service":     "mm_sync",
			"action":      "mm.sync.ingest",
			"accepted":    true,
			"processed":   false,
			"skip_reason": "context.is_video != true",
			"file_id":     fileID,
			"path":        path,
		}, nil
	}
	out, err := runVideoPipeline(cfg, map[string]any{
		"file_id":           fileID,
		"path":              path,
		"is_cinema_video":   readBool(ctxObj, "is_cinema_video"),
		"is_selfshot_video": readBool(ctxObj, "is_selfshot_video"),
		"video_title":       readString(ctxObj, "video_title"),
	})
	if err != nil {
		return nil, err
	}
	out["service"] = "mm_sync"
	out["action"] = "mm.sync.ingest"
	out["processed"] = true
	return out, nil
}

func runVideoPipeline(cfg Config, input map[string]any) (map[string]any, error) {
	path := readString(input, "path")
	fileID := firstNonEmpty(readString(input, "file_id"), readString(input, "asset_id"))
	ownerUserID := readString(input, "owner_user_id")
	storageBucket := readString(input, "storage_bucket")
	if path == "" {
		return nil, fmt.Errorf("path is required")
	}
	if ownerUserID != "" {
		if err := validateFileAccessViaGateway(cfg, path, ownerUserID, storageBucket); err != nil {
			return nil, fmt.Errorf("file gateway access check failed: %w", err)
		}
	}
	analysisPath := path
	cleanupAnalysis := func() {}
	if strings.TrimSpace(ownerUserID) != "" {
		local, err := prefetchVideoSourceViaGateway(cfg, path, ownerUserID, storageBucket)
		if err != nil {
			return nil, fmt.Errorf("prefetch video source via file-gateway failed: %w", err)
		}
		analysisPath = local
		cleanupAnalysis = func() { _ = os.Remove(local) }
	}
	defer cleanupAnalysis()
	videoTitle := firstNonEmpty(readString(input, "video_title"), normalizeVideoTitle(path))
	isCinema := readBool(input, "is_cinema_video")
	isSelfshot := readBool(input, "is_selfshot_video")
	if !isCinema && !isSelfshot {
		isSelfshot = true
	}

	mediaMeta, _ := probeVideo(cfg, analysisPath)
	out := map[string]any{
		"file_id":           fileID,
		"path":              path,
		"video_title":       videoTitle,
		"is_cinema_video":   isCinema,
		"is_selfshot_video": isSelfshot,
		"media_meta":        mediaMeta,
		"segments":          []any{},
		"detected":          0,
		"pipeline":          "video.pipeline.incremental",
	}

	if isCinema {
		doubanMeta, err := fetchDoubanMeta(cfg, videoTitle)
		if err != nil {
			out["ops_error"] = err.Error()
		} else {
			out["ops_info"] = doubanMeta
			out["text_index_payload"] = map[string]any{
				"content_text": composeOpsText(videoTitle, doubanMeta, mediaMeta),
				"name":         firstNonEmpty(videoTitle, filepath.Base(path)),
			}
		}
		if tmdbMeta, err := fetchTMDBGuessTop1(cfg, firstNonEmpty(filepath.Base(path), videoTitle)); err == nil && tmdbMeta != nil {
			out["tmdb_info"] = tmdbMeta
			out["text_index_payload"] = map[string]any{
				"content_text": composeOpsTextTMDB(videoTitle, doubanMeta, tmdbMeta, mediaMeta),
				"name":         firstNonEmpty(readString(tmdbMeta, "title"), firstNonEmpty(videoTitle, filepath.Base(path))),
				"ops_meta": map[string]any{
					"source": "tmdb_guess_top1",
					"tmdb":   tmdbMeta,
				},
				"exact_fields": map[string]any{
					"tmdb_id":           readInt(tmdbMeta, "id"),
					"title":             readString(tmdbMeta, "title"),
					"original_title":    readString(tmdbMeta, "original_title"),
					"original_language": readString(tmdbMeta, "original_language"),
					"release_date":      readString(tmdbMeta, "release_date"),
					"media_type":        inferTMDBMediaType(tmdbMeta),
				},
			}
		} else if err != nil {
			out["tmdb_error"] = err.Error()
		}
	}

	if isSelfshot {
		frames, err := extractFrames(cfg, analysisPath, fileID)
		if err != nil {
			out["frame_error"] = err.Error()
			return out, nil
		}
		defer cleanupFrames(frames)
		if cover, err := persistVideoCover(cfg, fileID, path, frames); err == nil && cover != nil {
			out["cover"] = cover
		} else if err != nil {
			out["cover_error"] = err.Error()
		}
		segments, frameSummary := runFramePipelines(cfg, fileID, path, frames)
		out["segments"] = segments
		out["detected"] = len(segments)
		out["frame_summary"] = frameSummary
		storeShots(fileID, segments)
		_ = saveShotStore(cfg.ShotStorePath)
	}
	return out, nil
}

func validateFileAccessViaGateway(cfg Config, filePath, ownerUserID, storageBucket string) error {
	base := strings.TrimRight(strings.TrimSpace(cfg.FileGatewayBaseURL), "/")
	socketPath := strings.TrimSpace(cfg.FileGatewaySocket)
	if base == "" && socketPath == "" {
		return fmt.Errorf("file_gateway_base_url/file_gateway_socket is empty")
	}
	url := base + "/v1/files/download?path=" + neturl.QueryEscape(filePath)
	if socketPath != "" {
		url = "http://unix/v1/files/download?path=" + neturl.QueryEscape(filePath)
	}
	req, err := http.NewRequest(http.MethodHead, url, nil)
	if err != nil {
		return err
	}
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

func prefetchVideoSourceViaGateway(cfg Config, filePath, ownerUserID, storageBucket string) (string, error) {
	base := strings.TrimRight(strings.TrimSpace(cfg.FileGatewayBaseURL), "/")
	socketPath := strings.TrimSpace(cfg.FileGatewaySocket)
	if base == "" && socketPath == "" {
		return "", fmt.Errorf("file_gateway_base_url/file_gateway_socket is empty")
	}
	// Keep memory bounded: prefetch only analysis window for ffprobe/frame sampling,
	// but also include head+tail to stabilize container indices (moov/cues).
	windowSec := cfg.FrameIntervalSec*cfg.FrameMaxCount + 10
	if windowSec < 90 {
		windowSec = 90
	}
	if windowSec > 300 {
		windowSec = 300
	}
	// Heuristic bitrate for byte-range estimation; overridable later via config center.
	const sourceBitrateBPS = int64(4_000_000)
	limitBytes := int64(windowSec) * sourceBitrateBPS / 8
	if limitBytes < 16*1024*1024 {
		limitBytes = 16 * 1024 * 1024
	}
	if limitBytes > 256*1024*1024 {
		limitBytes = 256 * 1024 * 1024
	}

	size, err := fileGatewayFileSize(cfg, filePath, ownerUserID, storageBucket)
	if err != nil {
		return "", fmt.Errorf("get remote size failed: %w", err)
	}
	if size <= 0 {
		return "", fmt.Errorf("invalid remote size=%d", size)
	}

	tmp, err := os.CreateTemp("", "video-pipeline-src-*.mp4")
	if err != nil {
		return "", err
	}
	defer tmp.Close()
	if err := tmp.Truncate(size); err != nil {
		_ = os.Remove(tmp.Name())
		return "", err
	}

	headLen := int64(8 * 1024 * 1024)
	tailLen := int64(8 * 1024 * 1024)
	if headLen > size {
		headLen = size
	}
	if tailLen > size {
		tailLen = size
	}
	windowStart := int64(0)
	windowEnd := limitBytes - 1
	if windowEnd < 0 {
		windowEnd = 0
	}
	if windowEnd > size-1 {
		windowEnd = size - 1
	}

	// HEAD
	if headLen > 0 {
		if err := fileGatewayDownloadRangeToFile(cfg, filePath, ownerUserID, storageBucket, tmp, 0, 0, headLen-1); err != nil {
			_ = os.Remove(tmp.Name())
			return "", fmt.Errorf("download head failed: %w", err)
		}
	}
	// WINDOW (from 0)
	if err := fileGatewayDownloadRangeToFile(cfg, filePath, ownerUserID, storageBucket, tmp, windowStart, windowStart, windowEnd); err != nil {
		_ = os.Remove(tmp.Name())
		return "", fmt.Errorf("download window failed: %w", err)
	}
	// TAIL
	if tailLen > 0 {
		tailStart := size - tailLen
		if tailStart < 0 {
			tailStart = 0
		}
		if err := fileGatewayDownloadRangeToFile(cfg, filePath, ownerUserID, storageBucket, tmp, tailStart, tailStart, size-1); err != nil {
			_ = os.Remove(tmp.Name())
			return "", fmt.Errorf("download tail failed: %w", err)
		}
	}
	return tmp.Name(), nil
}

func fileGatewayDownloadRangeToFile(cfg Config, path, ownerUserID, storageBucket string, f *os.File, destOffset, start, end int64) error {
	if f == nil {
		return fmt.Errorf("nil file")
	}
	if start < 0 || end < start {
		return fmt.Errorf("invalid range %d-%d", start, end)
	}
	base := strings.TrimRight(strings.TrimSpace(cfg.FileGatewayBaseURL), "/")
	socketPath := strings.TrimSpace(cfg.FileGatewaySocket)
	if base == "" && socketPath == "" {
		return fmt.Errorf("file_gateway_base_url/file_gateway_socket is empty")
	}
	callURL := base + "/v1/files/download?path=" + neturl.QueryEscape(path)
	if socketPath != "" {
		callURL = "http://unix/v1/files/download?path=" + neturl.QueryEscape(path)
	}
	req, err := http.NewRequest(http.MethodGet, callURL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("X-NAS-User-Id", strings.TrimSpace(ownerUserID))
	if strings.TrimSpace(storageBucket) != "" {
		req.Header.Set("X-NAS-Storage-Bucket", strings.TrimSpace(storageBucket))
	}
	req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", start, end))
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
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
		return fmt.Errorf("file-gateway status=%d", resp.StatusCode)
	}
	w := io.NewOffsetWriter(f, destOffset)
	_, err = io.Copy(w, resp.Body)
	return err
}

func fileGatewayFileSize(cfg Config, path, ownerUserID, storageBucket string) (int64, error) {
	base := strings.TrimRight(strings.TrimSpace(cfg.FileGatewayBaseURL), "/")
	socketPath := strings.TrimSpace(cfg.FileGatewaySocket)
	if base == "" && socketPath == "" {
		return 0, fmt.Errorf("file_gateway_base_url/file_gateway_socket is empty")
	}
	callURL := base + "/v1/files/download?path=" + neturl.QueryEscape(path)
	if socketPath != "" {
		callURL = "http://unix/v1/files/download?path=" + neturl.QueryEscape(path)
	}
	req, err := http.NewRequest(http.MethodHead, callURL, nil)
	if err != nil {
		return 0, err
	}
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
		return 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		if cl := strings.TrimSpace(resp.Header.Get("Content-Length")); cl != "" {
			v, err := strconv.ParseInt(cl, 10, 64)
			if err == nil && v >= 0 {
				return v, nil
			}
		}
	}

	req2, err := http.NewRequest(http.MethodGet, callURL, nil)
	if err != nil {
		return 0, err
	}
	req2.Header.Set("X-NAS-User-Id", strings.TrimSpace(ownerUserID))
	if strings.TrimSpace(storageBucket) != "" {
		req2.Header.Set("X-NAS-Storage-Bucket", strings.TrimSpace(storageBucket))
	}
	req2.Header.Set("Range", "bytes=0-0")
	resp2, err := client.Do(req2)
	if err != nil {
		return 0, err
	}
	defer resp2.Body.Close()
	cr := strings.TrimSpace(resp2.Header.Get("Content-Range"))
	if cr == "" {
		return 0, fmt.Errorf("missing content-range/content-length")
	}
	if sz := parseContentRangeSize(cr); sz > 0 {
		return sz, nil
	}
	return 0, fmt.Errorf("invalid content-range=%q", cr)
}

var contentRangeSizeRe = regexp.MustCompile(`/(\d+)\s*$`)

func parseContentRangeSize(cr string) int64 {
	m := contentRangeSizeRe.FindStringSubmatch(strings.TrimSpace(cr))
	if len(m) != 2 {
		return 0
	}
	v, err := strconv.ParseInt(m[1], 10, 64)
	if err != nil || v <= 0 {
		return 0
	}
	return v
}

func runFramePipelines(cfg Config, fileID, videoPath string, frames []frameInfo) ([]any, map[string]any) {
	segments := make([]any, 0, len(frames)*2)
	faceOK, animalOK := 0, 0
	for _, fr := range frames {
		if strings.TrimSpace(cfg.FacePipelineURL) != "" || strings.TrimSpace(cfg.FacePipelineSocket) != "" {
			out, err := invokeModule(cfg, cfg.FacePipelineURL, cfg.FacePipelineSocket, "face.pipeline.incremental", map[string]any{
				"file_id": fileID,
				"path":    fr.Path,
				"context": map[string]any{"from_video": true, "video_path": videoPath, "frame_index": fr.Index, "offset_sec": fr.OffsetSec},
			})
			if err == nil {
				segments = append(segments, annotateFrame(out["segments"], fr)...)
				faceOK++
			}
		}
		if strings.TrimSpace(cfg.AnimalPipelineURL) != "" || strings.TrimSpace(cfg.AnimalPipelineSocket) != "" {
			out, err := invokeModule(cfg, cfg.AnimalPipelineURL, cfg.AnimalPipelineSocket, "animal.pipeline.incremental", map[string]any{
				"file_id": fileID,
				"path":    fr.Path,
				"context": map[string]any{"from_video": true, "video_path": videoPath, "frame_index": fr.Index, "offset_sec": fr.OffsetSec},
			})
			if err == nil {
				segments = append(segments, annotateFrame(out["segments"], fr)...)
				animalOK++
			}
		}
	}
	return segments, map[string]any{
		"frames_total":     len(frames),
		"face_calls_ok":    faceOK,
		"animal_calls_ok":  animalOK,
		"frame_interval_s": cfg.FrameIntervalSec,
	}
}

func annotateFrame(raw any, frame frameInfo) []any {
	arr, ok := raw.([]any)
	if !ok {
		return nil
	}
	out := make([]any, 0, len(arr))
	for _, item := range arr {
		seg, ok := item.(map[string]any)
		if !ok {
			continue
		}
		seg["frame_index"] = frame.Index
		attrs, _ := seg["attributes"].(map[string]any)
		if attrs == nil {
			attrs = map[string]any{}
		}
		attrs["video_frame_path"] = frame.Path
		attrs["video_offset_sec"] = frame.OffsetSec
		seg["attributes"] = attrs
		out = append(out, seg)
	}
	return out
}

func batchBootstrap(cfg Config, input map[string]any) (map[string]any, error) {
	delayMS := readInt(input, "delay_ms")
	chunkSize := readInt(input, "chunk_size")
	if delayMS < 0 {
		delayMS = 0
	}
	if chunkSize <= 0 {
		chunkSize = 100
	}
	shotsMu.Lock()
	total := len(shots.Items)
	shotsMu.Unlock()
	processed := 0
	for i := 0; i < total; i += chunkSize {
		processed += chunkSize
		if delayMS > 0 {
			time.Sleep(time.Duration(delayMS) * time.Millisecond)
		}
	}
	if processed > total {
		processed = total
	}
	return map[string]any{
		"mode":      "slow_batch_bootstrap",
		"processed": processed,
		"total":     total,
		"delay_ms":  delayMS,
	}, nil
}

func listVideoShots(input map[string]any) map[string]any {
	fileID := readString(input, "file_id")
	shotsMu.Lock()
	defer shotsMu.Unlock()
	if fileID != "" {
		return map[string]any{
			"file_id": fileID,
			"shots":   shots.Items[fileID],
			"count":   len(shots.Items[fileID]),
		}
	}
	return map[string]any{"items": shots.Items, "count": len(shots.Items)}
}

func fetchDoubanMeta(cfg Config, title string) (map[string]any, error) {
	title = strings.TrimSpace(title)
	if title == "" {
		return nil, fmt.Errorf("empty title for douban scraping")
	}
	client := &http.Client{Timeout: time.Duration(cfg.DoubanTimeoutMS) * time.Millisecond}
	reqURL := "https://movie.douban.com/j/subject_suggest?q=" + urlQueryEscape(title)
	req, err := http.NewRequest(http.MethodGet, reqURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("user-agent", "Mozilla/5.0 nas-mm-video-pipeline")
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("douban suggest http=%d", resp.StatusCode)
	}
	var arr []map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&arr); err != nil {
		return nil, err
	}
	if len(arr) == 0 {
		return map[string]any{"title": title, "matched": false}, nil
	}
	first := arr[0]
	return map[string]any{
		"title":      title,
		"matched":    true,
		"id":         readString(first, "id"),
		"sub_title":  readString(first, "sub_title"),
		"year":       readString(first, "year"),
		"img":        readString(first, "img"),
		"url":        readString(first, "url"),
		"episode":    readString(first, "episode"),
		"type":       readString(first, "type"),
		"source":     "douban_subject_suggest",
		"scraped_at": time.Now().UTC().Format(time.RFC3339),
	}, nil
}

func composeOpsText(title string, ops map[string]any, mediaMeta map[string]any) string {
	parts := []string{
		"video title: " + title,
		"douban id: " + readString(ops, "id"),
		"douban subtitle: " + readString(ops, "sub_title"),
		"douban year: " + readString(ops, "year"),
		"douban type: " + readString(ops, "type"),
		"douban episode: " + readString(ops, "episode"),
		"media duration_sec: " + fmt.Sprintf("%.2f", readFloat(mediaMeta, "duration_sec")),
		"media codec: " + readString(mediaMeta, "video_codec"),
		"media width: " + strconv.Itoa(readInt(mediaMeta, "width")),
		"media height: " + strconv.Itoa(readInt(mediaMeta, "height")),
	}
	return strings.TrimSpace(strings.Join(parts, " ; "))
}

func composeOpsTextTMDB(title string, douban map[string]any, tmdb map[string]any, mediaMeta map[string]any) string {
	parts := []string{
		"video title: " + title,
		"tmdb id: " + strconv.Itoa(readInt(tmdb, "id")),
		"tmdb title: " + readString(tmdb, "title"),
		"tmdb original_title: " + readString(tmdb, "original_title"),
		"tmdb overview: " + readString(tmdb, "overview"),
		"tmdb original_language: " + readString(tmdb, "original_language"),
		"tmdb release_date: " + readString(tmdb, "release_date"),
		"tmdb popularity: " + fmt.Sprintf("%.4f", readFloat(tmdb, "popularity")),
		"tmdb vote_average: " + fmt.Sprintf("%.3f", readFloat(tmdb, "vote_average")),
		"tmdb vote_count: " + strconv.Itoa(readInt(tmdb, "vote_count")),
		"tmdb guess_confidence: " + readString(tmdb, "_guessConfidence"),
		"douban id: " + readString(douban, "id"),
		"douban subtitle: " + readString(douban, "sub_title"),
		"douban year: " + readString(douban, "year"),
		"media duration_sec: " + fmt.Sprintf("%.2f", readFloat(mediaMeta, "duration_sec")),
		"media codec: " + readString(mediaMeta, "video_codec"),
		"media width: " + strconv.Itoa(readInt(mediaMeta, "width")),
		"media height: " + strconv.Itoa(readInt(mediaMeta, "height")),
	}
	return strings.TrimSpace(strings.Join(parts, " ; "))
}

func fetchTMDBGuessTop1(cfg Config, filename string) (map[string]any, error) {
	base := strings.TrimSpace(cfg.CenterGatewayBaseURL)
	if base == "" {
		return nil, fmt.Errorf("center_gateway_base_url is empty")
	}
	u := strings.TrimRight(base, "/") + cfg.CenterTMDBGuessPath
	q := neturl.Values{}
	q.Set("filename", strings.TrimSpace(filename))
	q.Set("lang", strings.TrimSpace(cfg.CenterTMDBGuessLang))
	req, err := http.NewRequest(http.MethodGet, u+"?"+q.Encode(), nil)
	if err != nil {
		return nil, err
	}
	client := &http.Client{Timeout: time.Duration(max(2000, cfg.DoubanTimeoutMS)) * time.Millisecond}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("tmdb guess http=%d", resp.StatusCode)
	}
	var out map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return nil, err
	}
	candidates, _ := out["candidates"].([]any)
	if len(candidates) == 0 {
		return nil, nil
	}
	first, _ := candidates[0].(map[string]any)
	if first == nil {
		return nil, nil
	}
	return first, nil
}

func inferTMDBMediaType(tmdb map[string]any) string {
	if tmdb == nil {
		return ""
	}
	mt := strings.TrimSpace(readString(tmdb, "media_type"))
	if mt != "" {
		return mt
	}
	if strings.TrimSpace(readString(tmdb, "release_date")) != "" {
		return "movie"
	}
	if strings.TrimSpace(readString(tmdb, "first_air_date")) != "" {
		return "tv"
	}
	return ""
}

type frameInfo struct {
	Index     int
	Path      string
	OffsetSec int
}

func extractFrames(cfg Config, videoPath, fileID string) ([]frameInfo, error) {
	workDir := filepath.Join(cfg.FrameTmpRoot, sanitizeID(fileID), strconv.FormatInt(time.Now().UnixNano(), 10))
	if err := os.MkdirAll(workDir, 0o755); err != nil {
		return nil, err
	}
	pattern := filepath.Join(workDir, "frame-%05d.jpg")
	fpsExpr := fmt.Sprintf("fps=1/%d", cfg.FrameIntervalSec)
	args := []string{
		"-hide_banner", "-loglevel", "error",
		"-i", videoPath,
		"-vf", fpsExpr,
		"-q:v", "2",
		"-frames:v", strconv.Itoa(cfg.FrameMaxCount),
		pattern,
	}
	ctx, cancel := contextWithTimeoutMS(cfg.RequestTimeoutMS)
	defer cancel()
	cmd := exec.CommandContext(ctx, cfg.FFMPEGBin, args...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return nil, fmt.Errorf("ffmpeg extract frames failed: %v, out=%s", err, strings.TrimSpace(string(out)))
	}
	entries, err := os.ReadDir(workDir)
	if err != nil {
		return nil, err
	}
	frames := make([]frameInfo, 0, len(entries))
	idx := 0
	for _, ent := range entries {
		if ent.IsDir() {
			continue
		}
		name := strings.ToLower(ent.Name())
		if !strings.HasSuffix(name, ".jpg") {
			continue
		}
		idx++
		frames = append(frames, frameInfo{
			Index:     idx,
			Path:      filepath.Join(workDir, ent.Name()),
			OffsetSec: (idx - 1) * cfg.FrameIntervalSec,
		})
	}
	return frames, nil
}

func cleanupFrames(frames []frameInfo) {
	if len(frames) == 0 {
		return
	}
	root := filepath.Dir(frames[0].Path)
	_ = os.RemoveAll(root)
}

func persistVideoCover(cfg Config, fileID, videoPath string, frames []frameInfo) (map[string]any, error) {
	if len(frames) == 0 {
		return nil, nil
	}
	first := frames[0]
	root := videoCoverRoot(cfg)
	if root == "" {
		return nil, nil
	}
	key := videoCoverKey(fileID, videoPath)
	if key == "" {
		return nil, nil
	}
	dst := filepath.Join(root, key[:2], key+".jpg")
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return nil, err
	}
	raw, err := os.ReadFile(first.Path)
	if err != nil {
		return nil, err
	}
	tmp := dst + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o644); err != nil {
		return nil, err
	}
	if err := os.Rename(tmp, dst); err != nil {
		_ = os.Remove(tmp)
		return nil, err
	}
	width, height := jpegDimensions(first.Path)
	return map[string]any{
		"kind":        "video_first_frame",
		"source":      "video-pipeline-module",
		"mime":        "image/jpeg",
		"disk_path":   dst,
		"cache_key":   key,
		"frame_index": first.Index,
		"offset_sec":  first.OffsetSec,
		"width":       width,
		"height":      height,
		"updated_at":  time.Now().UTC().Format(time.RFC3339),
	}, nil
}

func videoCoverRoot(cfg Config) string {
	if p := strings.TrimSpace(cfg.ShotStorePath); p != "" {
		return filepath.Join(filepath.Dir(p), "covers")
	}
	if p := strings.TrimSpace(cfg.FrameTmpRoot); p != "" {
		return filepath.Join(p, "covers")
	}
	return ""
}

func videoCoverKey(fileID, videoPath string) string {
	key := strings.TrimSpace(fileID)
	if key == "" {
		key = strings.TrimSpace(videoPath)
	}
	if key == "" {
		return ""
	}
	sum := sha1.Sum([]byte("video-cover/v1|" + key))
	return hex.EncodeToString(sum[:])
}

func jpegDimensions(path string) (int, int) {
	f, err := os.Open(path)
	if err != nil {
		return 0, 0
	}
	defer f.Close()
	cfg, _, err := image.DecodeConfig(f)
	if err != nil {
		return 0, 0
	}
	return cfg.Width, cfg.Height
}

func probeVideo(cfg Config, path string) (map[string]any, error) {
	args := []string{
		"-v", "quiet",
		"-print_format", "json",
		"-show_format",
		"-show_streams",
		path,
	}
	ctx, cancel := contextWithTimeoutMS(cfg.RequestTimeoutMS)
	defer cancel()
	cmd := exec.CommandContext(ctx, cfg.FFProbeBin, args...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return nil, fmt.Errorf("ffprobe failed: %v", err)
	}
	var parsed map[string]any
	if err := json.Unmarshal(out, &parsed); err != nil {
		return nil, err
	}
	meta := map[string]any{}
	if format, ok := parsed["format"].(map[string]any); ok {
		meta["duration_sec"] = parseFloatString(format["duration"])
		meta["size_bytes"] = parseIntString(format["size"])
		meta["bit_rate"] = parseIntString(format["bit_rate"])
	}
	if streams, ok := parsed["streams"].([]any); ok {
		for _, s := range streams {
			stream, ok := s.(map[string]any)
			if !ok {
				continue
			}
			codecType := readString(stream, "codec_type")
			if codecType == "video" {
				meta["video_codec"] = readString(stream, "codec_name")
				meta["width"] = readInt(stream, "width")
				meta["height"] = readInt(stream, "height")
				meta["fps"] = readString(stream, "r_frame_rate")
				break
			}
		}
	}
	return meta, nil
}

func invokeModule(cfg Config, targetURL, socketPath string, action string, input map[string]any) (map[string]any, error) {
	body := map[string]any{"action": action, "input": input}
	raw, _ := json.Marshal(body)
	callURL := strings.TrimSpace(targetURL)
	if strings.TrimSpace(socketPath) != "" {
		callURL = "http://unix/invoke"
	}
	req, err := http.NewRequest(http.MethodPost, callURL, bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	req.Header.Set("content-type", "application/json")
	client := &http.Client{Timeout: time.Duration(cfg.RequestTimeoutMS) * time.Millisecond}
	if strings.TrimSpace(socketPath) != "" {
		sp := strings.TrimSpace(socketPath)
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
	var parsed InvokeResponse
	if err := json.NewDecoder(resp.Body).Decode(&parsed); err != nil {
		return nil, err
	}
	if !parsed.OK {
		return nil, fmt.Errorf("%s failed: %s", action, parsed.Error)
	}
	return parsed.Output, nil
}

func startHeartbeat(cfg Config) {
	natsURL := strings.TrimSpace(cfg.NATSURL)
	if natsURL == "" {
		log.Printf("[warn] video-pipeline heartbeat disabled: nats_url is empty")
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
				"module_id":         "video-pipeline-module",
				"module_kind":       "video",
				"base_url":          baseURL,
				"socket_path":       cfg.ListenUnixSocket,
				"timeout_ms":        cfg.RequestTimeoutMS,
				"schema_version":    cfg.SchemaVersion,
				"ttl_seconds":       cfg.HeartbeatTTLSeconds,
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

func loadShotStore(path string) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return saveShotStore(path)
		}
		return err
	}
	if len(raw) == 0 {
		return nil
	}
	var tmp shotStore
	if err := json.Unmarshal(raw, &tmp); err != nil {
		return err
	}
	if tmp.Items == nil {
		tmp.Items = map[string][]map[string]any{}
	}
	shots = tmp
	return nil
}

func saveShotStore(path string) error {
	shotsMu.Lock()
	defer shotsMu.Unlock()
	raw, err := json.MarshalIndent(shots, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	return os.WriteFile(path, raw, 0o644)
}

func storeShots(fileID string, segs []any) {
	shotsMu.Lock()
	defer shotsMu.Unlock()
	items := make([]map[string]any, 0, len(segs))
	for _, s := range segs {
		seg, ok := s.(map[string]any)
		if !ok {
			continue
		}
		items = append(items, seg)
	}
	shots.Items[fileID] = items
}

func normalizeVideoTitle(path string) string {
	name := strings.TrimSpace(filepath.Base(path))
	ext := filepath.Ext(name)
	if ext != "" {
		name = strings.TrimSuffix(name, ext)
	}
	clean := regexp.MustCompile(`[\[\]\(\)\._\-]+`).ReplaceAllString(name, " ")
	return strings.TrimSpace(strings.Join(strings.Fields(clean), " "))
}

func sanitizeID(v string) string {
	v = strings.TrimSpace(v)
	if v == "" {
		return "unknown"
	}
	re := regexp.MustCompile(`[^a-zA-Z0-9\-_]+`)
	return re.ReplaceAllString(v, "_")
}

func parseFloatString(v any) float64 {
	s, _ := v.(string)
	f, _ := strconv.ParseFloat(strings.TrimSpace(s), 64)
	return f
}

func parseIntString(v any) int64 {
	s, _ := v.(string)
	n, _ := strconv.ParseInt(strings.TrimSpace(s), 10, 64)
	return n
}

func contextWithTimeoutMS(ms int) (context.Context, func()) {
	if ms <= 0 {
		ms = 120000
	}
	return context.WithTimeout(context.Background(), time.Duration(ms)*time.Millisecond)
}

func urlQueryEscape(v string) string {
	return neturl.QueryEscape(v)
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

func readFloat(m map[string]any, k string) float64 {
	if m == nil {
		return 0
	}
	switch v := m[k].(type) {
	case float64:
		return v
	case int:
		return float64(v)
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
