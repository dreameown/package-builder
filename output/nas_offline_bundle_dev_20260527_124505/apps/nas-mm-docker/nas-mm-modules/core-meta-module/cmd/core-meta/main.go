package main

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"gateway-config-common/configcenter"
)

type Config struct {
	ListenAddr            string `json:"listen_addr"`
	ListenUnixSocket      string `json:"listen_unix_socket"`
	CompletionCallbackURL string `json:"completion_callback_url"`
	RequestTimeoutMS      int    `json:"request_timeout_ms"`
	GatewayConfigURL      string `json:"gateway_config_url"`
	ConfigModule          string `json:"config_module"`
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
	cfg.RequestTimeoutMS = maxInt(cfg.RequestTimeoutMS, 1)
	if strings.TrimSpace(cfg.ConfigModule) == "" {
		cfg.ConfigModule = "nas_mm_core_meta"
	}
	if err := applyModuleConfig(&cfg); err != nil {
		log.Fatalf("config center fetch failed: %v", err)
	}
	if strings.TrimSpace(cfg.ListenUnixSocket) == "" {
		log.Fatal("listen_unix_socket is required (socket-only module: nas_mm_core_meta)")
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "service": "core-meta-module"})
	})
	mux.HandleFunc("/capabilities", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok": true,
			"capabilities": []string{
				"meta.extract.basic",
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
		if strings.TrimSpace(req.Action) != "meta.extract.basic" {
			writeInvoke(w, InvokeResponse{OK: false, Error: "unsupported action"})
			return
		}
		in := moduleInput(req.Input)
		writeInvoke(w, InvokeResponse{OK: true, Output: buildMetaOutput(in)})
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
		if strings.TrimSpace(req.Action) != "meta.extract.basic" {
			writeInvoke(w, InvokeResponse{OK: false, Error: "unsupported action"})
			return
		}
		taskID := fmt.Sprintf("metaq-%d", time.Now().UnixNano())
		in := moduleInput(req.Input)
		out := buildMetaOutput(in)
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
		log.Fatalf("core-meta-module listen unix failed: %v", err)
	}
	log.Printf("core-meta-module listen_unix_socket=%s", sock)
	log.Fatal(srv.Serve(ln))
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

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func buildMetaOutput(in map[string]any) map[string]any {
	path := readString(in, "path")
	ext := strings.ToLower(readString(in, "ext"))
	if ext == "" && path != "" {
		ext = strings.ToLower(filepath.Ext(path))
	}
	return map[string]any{
		"path":       path,
		"ext":        ext,
		"mime":       readString(in, "mime"),
		"size_bytes": readNumber(in, "size_bytes"),
		"source":     readString(in, "source"),
		"op":         strings.ToLower(readString(in, "op")),
	}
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

func readString(m map[string]any, k string) string {
	if m == nil {
		return ""
	}
	v, _ := m[k]
	s, _ := v.(string)
	return strings.TrimSpace(s)
}

func readNumber(m map[string]any, k string) float64 {
	if m == nil {
		return 0
	}
	v, _ := m[k]
	switch n := v.(type) {
	case float64:
		return n
	case int:
		return float64(n)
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

func init() {
	if _, err := os.Stat("./configs/config.json"); err == nil {
		return
	}
	_ = os.Chdir(filepath.Dir(os.Args[0]))
}
