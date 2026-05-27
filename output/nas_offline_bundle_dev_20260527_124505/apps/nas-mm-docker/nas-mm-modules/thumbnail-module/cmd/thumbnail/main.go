package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"image"
	"image/jpeg"
	_ "image/png"
	"io"
	"log"
	"net"
	"net/http"
	neturl "net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"gateway-config-common/configcenter"
	"gateway-config-common/gatewaycfg"
	_ "golang.org/x/image/tiff"
	_ "golang.org/x/image/webp"
)

type Config struct {
	ConfigModule          string `json:"config_module"`
	ListenAddr            string `json:"listen_addr"`
	ListenUnixSocket      string `json:"listen_unix_socket"`
	GatewayConfigURL      string `json:"gateway_config_url"`
	DefaultMaxWidth       int    `json:"default_max_width"`
	DefaultMaxHeight      int    `json:"default_max_height"`
	CompletionCallbackURL string `json:"completion_callback_url"`
	RequestTimeoutMS      int    `json:"request_timeout_ms"`
	// ThumbnailStoreRoot is the host directory for cached JPEGs (default: under mm-index state).
	// Two-level layout: <root>/<sha256[:2]>/<sha256>.jpg keyed by sha256(absolute source path).
	ThumbnailStoreRoot string `json:"thumbnail_store_root"`
	// AsyncDiskWrite runs writeThumbAtomic in a goroutine so HTTP /invoke returns without waiting on fsync.
	// Pointer: omitted in JSON => default true.
	AsyncDiskWrite *bool `json:"async_disk_write"`
	// IncludeBase64InResponse embeds JPEG as base64 in JSON (large). Pointer: omitted => default false.
	IncludeBase64InResponse *bool  `json:"include_base64_in_response"`
	FileGatewayBaseURL      string `json:"file_gateway_base_url"`
	FileGatewaySocket       string `json:"file_gateway_socket"`
	FileGatewayTimeoutMS    int    `json:"file_gateway_timeout_ms"`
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
	if cfg.DefaultMaxWidth <= 0 {
		log.Fatalf("default_max_width must be > 0")
	}
	if cfg.DefaultMaxHeight <= 0 {
		log.Fatalf("default_max_height must be > 0")
	}
	if cfg.RequestTimeoutMS <= 0 {
		log.Fatalf("request_timeout_ms must be > 0")
	}
	if strings.TrimSpace(cfg.ThumbnailStoreRoot) == "" {
		log.Fatalf("thumbnail_store_root is required")
	}
	if cfg.FileGatewayTimeoutMS <= 0 {
		log.Fatalf("file_gateway_timeout_ms must be > 0")
	}
	applyGatewayPaths(&cfg)
	if err := os.MkdirAll(cfg.ThumbnailStoreRoot, 0o755); err != nil {
		log.Printf("warn: mkdir thumbnail_store_root: %v", err)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "service": "thumbnail-module"})
	})
	mux.HandleFunc("/capabilities", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":           true,
			"capabilities": []string{"image.thumbnail", "image.thumbnail.delete", "image.thumbnail.maintenance"},
			"delivery":     []string{"invoke"},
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
		out, err := handleAction(cfg, strings.TrimSpace(req.Action), moduleInput(req.Input))
		if err != nil {
			log.Printf("thumbnail invoke failed action=%s path=%s cache_key_path=%s err=%v",
				strings.TrimSpace(req.Action),
				readString(req.Input, "path"),
				readString(req.Input, "cache_key_path"),
				err,
			)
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
		if strings.TrimSpace(req.Action) != "image.thumbnail" {
			writeInvoke(w, InvokeResponse{OK: false, Error: "unsupported action"})
			return
		}
		taskID := fmt.Sprintf("thumbq-%d", time.Now().UnixNano())
		in := moduleInput(req.Input)
		out, err := handleThumbnail(cfg, in)
		if err != nil {
			writeInvoke(w, InvokeResponse{OK: false, Error: err.Error()})
			return
		}
		runID := readString(req.Input, "run_id")
		nodeID := readString(req.Input, "node_id")
		if runID != "" && nodeID != "" && strings.TrimSpace(cfg.CompletionCallbackURL) != "" {
			go reportCompletion(cfg, runID, nodeID, true, out, "")
		}
		writeInvoke(w, InvokeResponse{OK: true, TaskID: taskID, Output: map[string]any{"enqueued": true, "task_id": taskID, "thumbnail": out}})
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
		log.Fatalf("thumbnail-module listen unix failed: %v", err)
	}
	log.Printf("thumbnail-module listen_unix_socket=%s store_root=%s async_write=%v include_b64=%v",
		sock, cfg.ThumbnailStoreRoot, effectiveAsync(cfg), effectiveIncludeB64(cfg))
	log.Fatal(srv.Serve(ln))
}

func handleAction(cfg Config, action string, input map[string]any) (map[string]any, error) {
	switch action {
	case "image.thumbnail":
		return handleThumbnail(cfg, input)
	case "image.thumbnail.delete":
		return deleteThumbnail(cfg, input)
	case "image.thumbnail.maintenance":
		return maintainThumbnails(cfg, input)
	default:
		return nil, fmt.Errorf("unsupported action")
	}
}

func applyGatewayPaths(cfg *Config) {
	if cfg == nil {
		return
	}
	url, _, ok := gatewaycfg.ResolvePaths(cfg.GatewayConfigURL, cfg.RequestTimeoutMS, "thumbnail", log.Printf)
	cfg.GatewayConfigURL = url
	if _, selfRef, found := gatewaycfg.ResolveModuleRef(cfg.GatewayConfigURL, cfg.RequestTimeoutMS, "thumbnail", "thumbnail-module", log.Printf); found {
		if strings.TrimSpace(selfRef.SocketPath) != "" {
			cfg.ListenUnixSocket = strings.TrimSpace(selfRef.SocketPath)
		}
	}
	if !ok {
		return
	}
	if _, mod, found := gatewaycfg.ResolveModuleRef(cfg.GatewayConfigURL, cfg.RequestTimeoutMS, "thumbnail", "file-gateway-module", log.Printf); found {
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
		log.Fatalf("listen_unix_socket is required (socket-only module: thumbnail-module)")
	}
}

func effectiveAsync(c Config) bool {
	if c.AsyncDiskWrite == nil {
		return false
	}
	return *c.AsyncDiskWrite
}

func effectiveIncludeB64(c Config) bool {
	if c.IncludeBase64InResponse == nil {
		return false
	}
	return *c.IncludeBase64InResponse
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

func thumbnailKeyForAbsPath(abs string) string {
	p := filepath.Clean(strings.TrimSpace(abs))
	if p == "" {
		return ""
	}
	if !filepath.IsAbs(p) {
		if ap, err := filepath.Abs(p); err == nil {
			p = ap
		}
	}
	p = strings.ReplaceAll(p, "\\", "/")
	sum := sha256.Sum256([]byte(p))
	return hex.EncodeToString(sum[:])
}

func thumbnailDiskPath(storeRoot, absSrc string) string {
	key := thumbnailKeyForAbsPath(absSrc)
	if len(key) < 2 {
		return ""
	}
	return filepath.Join(storeRoot, key[:2], key+".jpg")
}

func handleThumbnail(cfg Config, input map[string]any) (map[string]any, error) {
	srcPath := readString(input, "path")
	cacheKeyPath := readString(input, "cache_key_path")
	if cacheKeyPath == "" {
		cacheKeyPath = srcPath
	}
	ownerUserID := readString(input, "owner_user_id")
	storageBucket := readString(input, "storage_bucket")
	if srcPath == "" {
		return nil, os.ErrInvalid
	}
	if ownerUserID != "" {
		if err := validateFileAccessViaGateway(cfg, srcPath, ownerUserID, storageBucket); err != nil {
			// Access pre-check is best-effort only; some gateway deployments reject
			// tiny probe reads but accept normal chunk reads.
			log.Printf("warn: file gateway access precheck failed path=%s err=%v (continue)", srcPath, err)
		}
	}
	jpegBytes, bounds, err := buildJPEGThumbnail(cfg, input, srcPath, ownerUserID, storageBucket)
	if err != nil {
		return nil, err
	}

	out := map[string]any{
		"format":   "jpeg",
		"width":    bounds.Dx(),
		"height":   bounds.Dy(),
		"sha256":   thumbnailKeyForAbsPath(cacheKeyPath),
		"mime_out": "image/jpeg",
	}

	diskPath := thumbnailDiskPath(cfg.ThumbnailStoreRoot, cacheKeyPath)
	if diskPath != "" {
		out["thumbnail_disk_path"] = diskPath
		out["thumbnail_cache_key"] = thumbnailKeyForAbsPath(cacheKeyPath)
	}

	diskEnabled := strings.TrimSpace(cfg.ThumbnailStoreRoot) != "" && diskPath != ""
	if diskEnabled {
		writeFn := func() {
			if err := writeThumbAtomic(diskPath, jpegBytes); err != nil {
				log.Printf("thumbnail async write failed path=%s err=%v", diskPath, err)
			}
		}
		if effectiveAsync(cfg) {
			go writeFn()
		} else {
			if err := writeThumbAtomic(diskPath, jpegBytes); err != nil {
				return nil, err
			}
		}
	}

	includeB64 := effectiveIncludeB64(cfg) || readBool(input, "include_base64_in_response", false)
	if !diskEnabled {
		includeB64 = true
	}
	if includeB64 {
		out["thumbnail_base64"] = base64.StdEncoding.EncodeToString(jpegBytes)
	}

	log.Printf("thumbnail generated path=%s cache_key_path=%s disk_path=%s width=%d height=%d bytes=%d video=%v",
		srcPath,
		cacheKeyPath,
		diskPath,
		bounds.Dx(),
		bounds.Dy(),
		len(jpegBytes),
		isVideoPath(srcPath),
	)
	return out, nil
}

func deleteThumbnail(cfg Config, input map[string]any) (map[string]any, error) {
	srcPath := readString(input, "path")
	cacheKeyPath := readString(input, "cache_key_path")
	if cacheKeyPath == "" {
		cacheKeyPath = srcPath
	}
	if strings.TrimSpace(cacheKeyPath) == "" {
		return nil, fmt.Errorf("path or cache_key_path required")
	}
	diskPath := thumbnailDiskPath(cfg.ThumbnailStoreRoot, cacheKeyPath)
	if diskPath == "" {
		return map[string]any{"deleted": false, "skip_reason": "empty_thumbnail_key"}, nil
	}
	err := os.Remove(diskPath)
	if err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	return map[string]any{
		"deleted":              err == nil,
		"thumbnail_disk_path":  diskPath,
		"thumbnail_cache_key":  thumbnailKeyForAbsPath(cacheKeyPath),
		"thumbnail_store_root": cfg.ThumbnailStoreRoot,
	}, nil
}

func maintainThumbnails(cfg Config, input map[string]any) (map[string]any, error) {
	root := strings.TrimSpace(cfg.ThumbnailStoreRoot)
	if root == "" {
		return nil, fmt.Errorf("thumbnail_store_root is required")
	}
	maxAgeHours := readInt(input, "max_age_hours", 0)
	if maxAgeHours <= 0 {
		maxAgeDays := readInt(input, "max_age_days", 0)
		if maxAgeDays > 0 {
			maxAgeHours = maxAgeDays * 24
		}
	}
	if maxAgeHours <= 0 {
		return map[string]any{
			"mode":        firstNonEmpty(readString(input, "mode"), "auto"),
			"actions":     []string{},
			"skipped":     true,
			"skip_reason": "max_age_hours_required",
		}, nil
	}
	dryRun := readBool(input, "dry_run", false)
	cutoff := time.Now().Add(-time.Duration(maxAgeHours) * time.Hour)
	scanned := 0
	removed := 0
	var bytesRemoved int64
	err := filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		if !strings.EqualFold(filepath.Ext(path), ".jpg") {
			return nil
		}
		scanned++
		info, err := d.Info()
		if err != nil {
			return nil
		}
		if info.ModTime().After(cutoff) {
			return nil
		}
		if dryRun {
			removed++
			bytesRemoved += info.Size()
			return nil
		}
		if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
			return err
		}
		removed++
		bytesRemoved += info.Size()
		return nil
	})
	if err != nil {
		return nil, err
	}
	if !dryRun {
		pruneEmptyThumbnailDirs(root)
	}
	return map[string]any{
		"mode":                 firstNonEmpty(readString(input, "mode"), "age"),
		"actions":              []string{"prune_by_age"},
		"dry_run":              dryRun,
		"max_age_hours":        maxAgeHours,
		"scanned_thumbnails":   scanned,
		"removed_thumbnails":   removed,
		"removed_bytes":        bytesRemoved,
		"thumbnail_store_root": root,
	}, nil
}

func pruneEmptyThumbnailDirs(root string) {
	entries, err := os.ReadDir(root)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		dir := filepath.Join(root, entry.Name())
		children, err := os.ReadDir(dir)
		if err == nil && len(children) == 0 {
			_ = os.Remove(dir)
		}
	}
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
		"limit":  4096,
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

func buildJPEGThumbnail(cfg Config, input map[string]any, srcPath, ownerUserID, storageBucket string) ([]byte, image.Rectangle, error) {
	var src image.Image
	var err error
	if isVideoPath(srcPath) {
		src, err = decodeVideoFrameFromSource(cfg, srcPath, ownerUserID, storageBucket)
	} else {
		src, err = decodeImageFromSource(cfg, srcPath, ownerUserID, storageBucket)
	}
	if err != nil {
		return nil, image.Rectangle{}, err
	}

	maxW := readInt(input, "max_width", cfg.DefaultMaxWidth)
	maxH := readInt(input, "max_height", cfg.DefaultMaxHeight)
	if ts := readInt(input, "target_size", 0); ts > 0 {
		maxW, maxH = ts, ts
	}
	if maxW <= 0 {
		maxW = cfg.DefaultMaxWidth
	}
	if maxH <= 0 {
		maxH = cfg.DefaultMaxHeight
	}
	dst := resizeNearest(src, maxW, maxH)
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, dst, &jpeg.Options{Quality: 68}); err != nil {
		return nil, image.Rectangle{}, err
	}
	return buf.Bytes(), dst.Bounds(), nil
}

func isVideoPath(path string) bool {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".mp4", ".m4v", ".mov", ".webm", ".mkv", ".avi":
		return true
	default:
		return false
	}
}

func decodeImageFromSource(cfg Config, srcPath, ownerUserID, storageBucket string) (image.Image, error) {
	if strings.TrimSpace(ownerUserID) == "" {
		return nil, fmt.Errorf("owner_user_id is required for thumbnail decode (no local fs fallback)")
	}
	raw, err := readFileAllViaGateway(cfg, srcPath, ownerUserID, storageBucket, 32*1024*1024)
	if err != nil {
		return nil, err
	}
	img, _, err := image.Decode(bytes.NewReader(raw))
	if err == nil {
		return img, nil
	}
	return decodeImageWithFFmpeg(raw, srcPath)
}

func decodeVideoFrameFromSource(cfg Config, srcPath, ownerUserID, storageBucket string) (image.Image, error) {
	if strings.TrimSpace(ownerUserID) == "" {
		return nil, fmt.Errorf("owner_user_id is required for video thumbnail decode")
	}
	videoPath, err := prefetchVideoSourceViaGateway(cfg, srcPath, ownerUserID, storageBucket)
	if err != nil {
		return nil, err
	}
	defer os.Remove(videoPath)
	return decodeVideoFrameWithFFmpeg(videoPath)
}

func decodeImageWithFFmpeg(raw []byte, sourcePath string) (image.Image, error) {
	if len(raw) == 0 {
		return nil, fmt.Errorf("empty image")
	}
	ext := strings.ToLower(filepath.Ext(sourcePath))
	if ext == "" {
		ext = ".img"
	}
	dir, err := os.MkdirTemp("", "thumbnail-image-*")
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
		return nil, fmt.Errorf("decode image via ffmpeg failed: %w: %s", err, strings.TrimSpace(string(out)))
	}
	f, err := os.Open(outPath)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	img, _, err := image.Decode(f)
	return img, err
}

func decodeVideoFrameWithFFmpeg(videoPath string) (image.Image, error) {
	dir, err := os.MkdirTemp("", "thumbnail-video-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)

	var firstDecoded image.Image
	var firstErr error
	deadline := time.Now().Add(18 * time.Second)
	for idx, seekAt := range videoThumbnailSeekCandidates(videoPath) {
		timeout := remainingThumbnailDecodeTimeout(deadline, 5*time.Second)
		if timeout <= 0 {
			break
		}
		outPath := filepath.Join(dir, fmt.Sprintf("frame-%02d.jpg", idx))
		img, err := extractVideoFrameWithFFmpeg(videoPath, outPath, seekAt, timeout)
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		if firstDecoded == nil {
			firstDecoded = img
		}
		score := videoFrameQualityScore(img)
		if score >= 0.28 {
			if idx > 0 {
				log.Printf("video thumbnail selected non-black frame path=%s seek=%.2fs score=%.3f", videoPath, seekAt, score)
			}
			return img, nil
		}
	}

	if firstDecoded != nil {
		log.Printf("video thumbnail fallback using first decodable frame path=%s", videoPath)
		return firstDecoded, nil
	}
	if firstErr != nil {
		return nil, firstErr
	}
	return nil, fmt.Errorf("decode video frame via ffmpeg failed: no decodable frames")
}

func extractVideoFrameWithFFmpeg(videoPath, outPath string, seekAt float64, timeout time.Duration) (image.Image, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	args := []string{
		"-hide_banner",
		"-loglevel", "error",
		"-y",
	}
	if seekAt > 0 {
		args = append(args, "-ss", fmt.Sprintf("%.3f", seekAt))
	}
	args = append(args,
		"-i", videoPath,
		"-vf", "thumbnail=30",
		"-frames:v", "1",
		"-f", "image2",
		"-vcodec", "mjpeg",
		outPath,
	)
	cmd := exec.CommandContext(ctx, "ffmpeg", args...)
	if out, err := cmd.CombinedOutput(); err != nil {
		if ctx.Err() != nil {
			return nil, fmt.Errorf("decode video frame via ffmpeg timed out at %.2fs", seekAt)
		}
		return nil, fmt.Errorf("decode video frame via ffmpeg failed at %.2fs: %w: %s", seekAt, err, strings.TrimSpace(string(out)))
	}
	f, err := os.Open(outPath)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	img, _, err := image.Decode(f)
	return img, err
}

func videoThumbnailSeekCandidates(videoPath string) []float64 {
	candidates := []float64{1, 3, 5, 8, 12, 20}
	if duration := probeVideoDurationSeconds(videoPath); duration > 0 {
		for _, ratio := range []float64{0.10, 0.25, 0.50, 0.75} {
			seekAt := duration * ratio
			if seekAt > 0.5 && seekAt < duration-0.5 {
				candidates = append(candidates, seekAt)
			}
		}
	}
	return uniqueSeekCandidates(candidates)
}

func probeVideoDurationSeconds(videoPath string) float64 {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "ffprobe",
		"-v", "error",
		"-show_entries", "format=duration",
		"-of", "default=noprint_wrappers=1:nokey=1",
		videoPath,
	)
	out, err := cmd.Output()
	if err != nil || ctx.Err() != nil {
		return 0
	}
	var duration float64
	if _, err := fmt.Sscanf(strings.TrimSpace(string(out)), "%f", &duration); err != nil {
		return 0
	}
	if duration <= 0 || duration > 24*60*60 {
		return 0
	}
	return duration
}

func remainingThumbnailDecodeTimeout(deadline time.Time, maxPerAttempt time.Duration) time.Duration {
	remaining := time.Until(deadline)
	if remaining <= time.Second {
		return 0
	}
	remaining -= 250 * time.Millisecond
	if remaining < maxPerAttempt {
		return remaining
	}
	return maxPerAttempt
}

func uniqueSeekCandidates(values []float64) []float64 {
	out := make([]float64, 0, len(values))
	seen := map[int]bool{}
	for _, v := range values {
		if v < 0 {
			continue
		}
		key := int(v*10 + 0.5)
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, float64(key)/10)
	}
	return out
}

func videoFrameQualityScore(img image.Image) float64 {
	if img == nil {
		return 0
	}
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()
	if w <= 0 || h <= 0 {
		return 0
	}

	stepX := max(1, w/64)
	stepY := max(1, h/64)
	var count int
	var sum, sumSq, dark, bright float64
	for y := b.Min.Y; y < b.Max.Y; y += stepY {
		for x := b.Min.X; x < b.Max.X; x += stepX {
			r, g, bl, _ := img.At(x, y).RGBA()
			luma := (0.2126*float64(r) + 0.7152*float64(g) + 0.0722*float64(bl)) / 65535.0
			sum += luma
			sumSq += luma * luma
			if luma < 0.04 {
				dark++
			}
			if luma > 0.96 {
				bright++
			}
			count++
		}
	}
	if count == 0 {
		return 0
	}
	n := float64(count)
	mean := sum / n
	variance := sumSq/n - mean*mean
	if variance < 0 {
		variance = 0
	}
	darkRatio := dark / n
	brightRatio := bright / n
	contrastScore := minFloat(1, variance*16)
	brightnessScore := 1 - minFloat(1, absFloat(mean-0.52)*1.8)
	blackPenalty := minFloat(1, darkRatio*1.2)
	whitePenalty := minFloat(1, brightRatio*0.8)
	score := contrastScore*0.55 + brightnessScore*0.45 - blackPenalty - whitePenalty*0.5
	if score < 0 {
		return 0
	}
	return score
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

	callURL := base + "/v1/files/download?path=" + neturl.QueryEscape(filePath)
	if socketPath != "" {
		callURL = "http://unix/v1/files/download?path=" + neturl.QueryEscape(filePath)
	}
	req, err := http.NewRequest(http.MethodGet, callURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("X-NAS-User-Id", strings.TrimSpace(ownerUserID))
	if strings.TrimSpace(storageBucket) != "" {
		req.Header.Set("X-NAS-Storage-Bucket", strings.TrimSpace(storageBucket))
	}
	client := &http.Client{Timeout: time.Duration(max(4000, cfg.FileGatewayTimeoutMS)) * time.Millisecond}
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
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("file gateway download status=%d", resp.StatusCode)
	}
	if resp.ContentLength > int64(maxBytes) {
		return nil, fmt.Errorf("file too large: content_length=%d max=%d", resp.ContentLength, maxBytes)
	}
	limited := &io.LimitedReader{R: resp.Body, N: int64(maxBytes) + 1}
	body, err := io.ReadAll(limited)
	if err != nil {
		return nil, err
	}
	if limited.N <= 0 {
		return nil, fmt.Errorf("file too large: max=%d", maxBytes)
	}
	return body, nil
}

func prefetchVideoSourceViaGateway(cfg Config, filePath, ownerUserID, storageBucket string) (string, error) {
	size, err := fileGatewayFileSize(cfg, filePath, ownerUserID, storageBucket)
	if err != nil {
		return "", fmt.Errorf("get remote size failed: %w", err)
	}
	if size <= 0 {
		return "", fmt.Errorf("invalid remote size=%d", size)
	}
	tmp, err := os.CreateTemp("", "thumbnail-video-src-*"+strings.ToLower(filepath.Ext(filePath)))
	if err != nil {
		return "", err
	}
	defer tmp.Close()
	if err := tmp.Truncate(size); err != nil {
		_ = os.Remove(tmp.Name())
		return "", err
	}

	headLen := int64(64 * 1024 * 1024)
	tailLen := int64(8 * 1024 * 1024)
	if headLen > size {
		headLen = size
	}
	if tailLen > size {
		tailLen = size
	}
	if headLen > 0 {
		if err := fileGatewayDownloadRangeToFile(cfg, filePath, ownerUserID, storageBucket, tmp, 0, 0, headLen-1); err != nil {
			_ = os.Remove(tmp.Name())
			return "", fmt.Errorf("download video head failed: %w", err)
		}
	}
	if tailLen > 0 {
		tailStart := size - tailLen
		if tailStart < 0 {
			tailStart = 0
		}
		if err := fileGatewayDownloadRangeToFile(cfg, filePath, ownerUserID, storageBucket, tmp, tailStart, tailStart, size-1); err != nil {
			_ = os.Remove(tmp.Name())
			return "", fmt.Errorf("download video tail failed: %w", err)
		}
	}
	return tmp.Name(), nil
}

func fileGatewayFileSize(cfg Config, filePath, ownerUserID, storageBucket string) (int64, error) {
	base := strings.TrimRight(strings.TrimSpace(cfg.FileGatewayBaseURL), "/")
	socketPath := strings.TrimSpace(cfg.FileGatewaySocket)
	if base == "" && socketPath == "" {
		return 0, fmt.Errorf("file_gateway_base_url/file_gateway_socket is empty")
	}
	callURL := base + "/v1/files/download?path=" + neturl.QueryEscape(filePath)
	if socketPath != "" {
		callURL = "http://unix/v1/files/download?path=" + neturl.QueryEscape(filePath)
	}
	req, err := http.NewRequest(http.MethodHead, callURL, nil)
	if err != nil {
		return 0, err
	}
	req.Header.Set("X-NAS-User-Id", strings.TrimSpace(ownerUserID))
	if strings.TrimSpace(storageBucket) != "" {
		req.Header.Set("X-NAS-Storage-Bucket", strings.TrimSpace(storageBucket))
	}
	client := fileGatewayHTTPClient(cfg, max(4000, cfg.FileGatewayTimeoutMS))
	resp, err := client.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return 0, fmt.Errorf("file gateway head status=%d", resp.StatusCode)
	}
	return resp.ContentLength, nil
}

func fileGatewayDownloadRangeToFile(cfg Config, filePath, ownerUserID, storageBucket string, f *os.File, destOffset, start, end int64) error {
	if f == nil {
		return fmt.Errorf("nil destination file")
	}
	if start < 0 || end < start {
		return fmt.Errorf("invalid range %d-%d", start, end)
	}
	base := strings.TrimRight(strings.TrimSpace(cfg.FileGatewayBaseURL), "/")
	socketPath := strings.TrimSpace(cfg.FileGatewaySocket)
	if base == "" && socketPath == "" {
		return fmt.Errorf("file_gateway_base_url/file_gateway_socket is empty")
	}
	callURL := base + "/v1/files/download?path=" + neturl.QueryEscape(filePath)
	if socketPath != "" {
		callURL = "http://unix/v1/files/download?path=" + neturl.QueryEscape(filePath)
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
	client := fileGatewayHTTPClient(cfg, max(8000, cfg.FileGatewayTimeoutMS))
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
		return fmt.Errorf("file gateway range status=%d", resp.StatusCode)
	}
	w := io.NewOffsetWriter(f, destOffset)
	_, err = io.Copy(w, resp.Body)
	return err
}

func fileGatewayHTTPClient(cfg Config, timeoutMS int) *http.Client {
	client := &http.Client{Timeout: time.Duration(timeoutMS) * time.Millisecond}
	socketPath := strings.TrimSpace(cfg.FileGatewaySocket)
	if socketPath != "" {
		sp := socketPath
		client.Transport = &http.Transport{
			DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, "unix", sp)
			},
		}
	}
	return client
}

func max(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func minFloat(a, b float64) float64 {
	if a < b {
		return a
	}
	return b
}

func absFloat(v float64) float64 {
	if v < 0 {
		return -v
	}
	return v
}

func resizeNearest(src image.Image, maxW, maxH int) image.Image {
	sb := src.Bounds()
	sw, sh := sb.Dx(), sb.Dy()
	if sw <= maxW && sh <= maxH {
		return src
	}
	rw := float64(maxW) / float64(sw)
	rh := float64(maxH) / float64(sh)
	r := rw
	if rh < rw {
		r = rh
	}
	if r <= 0 {
		r = 1
	}
	dw := int(float64(sw) * r)
	dh := int(float64(sh) * r)
	if dw < 1 {
		dw = 1
	}
	if dh < 1 {
		dh = 1
	}
	dst := image.NewRGBA(image.Rect(0, 0, dw, dh))
	for y := 0; y < dh; y++ {
		for x := 0; x < dw; x++ {
			sx := sb.Min.X + x*sw/dw
			sy := sb.Min.Y + y*sh/dh
			dst.Set(x, y, src.At(sx, sy))
		}
	}
	return dst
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

func writeInvoke(w http.ResponseWriter, resp InvokeResponse) {
	w.Header().Set("content-type", "application/json")
	_ = json.NewEncoder(w).Encode(resp)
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

func readString(m map[string]any, k string) string {
	if m == nil {
		return ""
	}
	v, _ := m[k]
	s, _ := v.(string)
	return strings.TrimSpace(s)
}

func readInt(m map[string]any, k string, dft int) int {
	if m == nil {
		return dft
	}
	v, ok := m[k]
	if !ok {
		return dft
	}
	switch n := v.(type) {
	case float64:
		return int(n)
	case int:
		return n
	default:
		return dft
	}
}

func readBool(m map[string]any, k string, dft bool) bool {
	if m == nil {
		return dft
	}
	v, ok := m[k]
	if !ok {
		return dft
	}
	switch b := v.(type) {
	case bool:
		return b
	case string:
		s := strings.ToLower(strings.TrimSpace(b))
		if s == "1" || s == "true" || s == "yes" || s == "on" {
			return true
		}
		if s == "0" || s == "false" || s == "no" || s == "off" {
			return false
		}
		return dft
	default:
		return dft
	}
}

func firstNonEmpty(a, b string) string {
	if strings.TrimSpace(a) != "" {
		return strings.TrimSpace(a)
	}
	return strings.TrimSpace(b)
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

func init() {
	if _, err := os.Stat("./configs/config.json"); err == nil {
		return
	}
	_ = os.Chdir(filepath.Dir(os.Args[0]))
}
