package gatewaycfg

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"gateway-config-common/configcenter"
)

type Paths struct {
	StateRoot    string
	DataRoot     string
	ArtifactRoot string
}

type ModuleRef struct {
	ID         string
	SocketPath string
	BaseURL    string
	TimeoutMS  int
}

type Warnf func(format string, args ...any)

func EnsureInfoURL(v string) string {
	u := strings.TrimSpace(v)
	if u == "" {
		// Default to configcenter unix socket instead of requiring nas-mm-gateway HTTP port.
		// This avoids depending on 127.0.0.1:8100 at container bootstrap time.
		return "configcenter://nas_mm_gateway"
	}
	return u
}

func FetchPaths(infoURL string, timeoutMS int) (Paths, error) {
	parsed, err := fetchInfo(context.Background(), infoURL, timeoutMS)
	if err != nil {
		return Paths{}, err
	}
	return parsePaths(parsed), nil
}

func FetchLogLevel(infoURL string, timeoutMS int) (string, error) {
	parsed, err := fetchInfo(context.Background(), infoURL, timeoutMS)
	if err != nil {
		return "", err
	}
	level, _ := parsed["log_level"].(string)
	level = strings.TrimSpace(level)
	if level == "" {
		return "", fmt.Errorf("gateway config missing log_level")
	}
	return level, nil
}

func FetchModuleRef(infoURL string, timeoutMS int, moduleID string) (ModuleRef, error) {
	moduleID = strings.TrimSpace(moduleID)
	if moduleID == "" {
		return ModuleRef{}, fmt.Errorf("module id is required")
	}

	// Prefer dynamic component endpoints first, so modules can bootstrap
	// even when nas_mm_gateway config is missing/incomplete.
	if ref, err := fetchModuleRefFromConfigCenter(infoURL, timeoutMS, moduleID); err == nil {
		if strings.TrimSpace(ref.SocketPath) != "" || strings.TrimSpace(ref.BaseURL) != "" {
			return ref, nil
		}
	}

	parsed, err := fetchInfo(context.Background(), infoURL, timeoutMS)
	if err != nil {
		return ModuleRef{}, err
	}

	items, _ := parsed["modules"].([]any)
	for _, item := range items {
		m, _ := item.(map[string]any)
		if m == nil {
			continue
		}
		id, _ := m["id"].(string)
		if strings.TrimSpace(id) != moduleID {
			continue
		}
		ref := ModuleRef{ID: moduleID}
		if v, ok := m["base_url"].(string); ok {
			ref.BaseURL = strings.TrimSpace(v)
		}
		if v, ok := m["socket_path"].(string); ok {
			ref.SocketPath = strings.TrimSpace(v)
		}
		switch v := m["timeout_ms"].(type) {
		case float64:
			ref.TimeoutMS = int(v)
		case int:
			ref.TimeoutMS = v
		case int64:
			ref.TimeoutMS = int(v)
		}
		if ref.BaseURL == "" && ref.SocketPath == "" {
			// Gateway module list entry exists but incomplete; fall back to module-local
			// config from nas-config socket (still pure socket path, no HTTP fallback).
			return fetchModuleRefFromConfigCenter(infoURL, timeoutMS, moduleID)
		}
		return ref, nil
	}
	// Not found in nas_mm_gateway.modules; fall back to module-local config from socket.
	return fetchModuleRefFromConfigCenter(infoURL, timeoutMS, moduleID)
}

func fetchModuleRefFromConfigCenter(infoURL string, timeoutMS int, moduleID string) (ModuleRef, error) {
	socketCandidates := resolveConfigSocketCandidates()
	moduleCandidates := moduleConfigKeyCandidates(moduleID)
	timeout := time.Duration(timeoutMS) * time.Millisecond
	if timeout <= 0 {
		timeout = 5 * time.Second
	}

	var lastErr error
	for _, sp := range socketCandidates {
		// 1) Preferred: dynamic component registry endpoints.
		{
			ctx, cancel := context.WithTimeout(context.Background(), timeout)
			eps, err := configcenter.FetchComponentEndpoints(ctx, sp, moduleID, timeout)
			cancel()
			if err == nil && len(eps) > 0 {
				for _, e := range eps {
					// prefer non-stale endpoints with unix socket
					if e.Stale {
						continue
					}
					ref := ModuleRef{ID: moduleID}
					ref.BaseURL = strings.TrimSpace(e.BaseURL)
					ref.SocketPath = strings.TrimSpace(e.SocketPath)
					ref.TimeoutMS = e.TimeoutMS
					if ref.TimeoutMS <= 0 {
						ref.TimeoutMS = timeoutMS
					}
					if ref.BaseURL != "" || ref.SocketPath != "" {
						return ref, nil
					}
				}
			} else if err != nil {
				lastErr = err
			}
		}

		// 2) Legacy: module-local config blobs (nas_mm_* etc).
		for _, mk := range moduleCandidates {
			ctx, cancel := context.WithTimeout(context.Background(), timeout)
			m, err := configcenter.FetchModuleConfig(ctx, sp, mk, timeout)
			cancel()
			if err != nil {
				lastErr = err
				continue
			}

			ref := ModuleRef{ID: moduleID}
			if v, ok := m["base_url"].(string); ok {
				ref.BaseURL = strings.TrimSpace(v)
			}
			if v, ok := m["listen_unix_socket"].(string); ok {
				ref.SocketPath = strings.TrimSpace(v)
			}
			switch v := m["request_timeout_ms"].(type) {
			case float64:
				ref.TimeoutMS = int(v)
			case int:
				ref.TimeoutMS = v
			case int64:
				ref.TimeoutMS = int(v)
			}
			if ref.BaseURL != "" || ref.SocketPath != "" {
				return ref, nil
			}
		}
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("module %s not found in gateway config", moduleID)
	}
	return ModuleRef{}, lastErr
}

func moduleConfigKeyCandidates(moduleID string) []string {
	id := strings.TrimSpace(moduleID)
	if id == "" {
		return nil
	}
	var out []string
	add := func(v string) {
		v = strings.TrimSpace(v)
		if v == "" {
			return
		}
		for _, e := range out {
			if e == v {
				return
			}
		}
		out = append(out, v)
	}

	// Known explicit keys first.
	switch id {
	case "file-gateway-module":
		add("nas_file_gateway")
	case "playback-control-module":
		add("nas_playback_control")
	}

	normalized := strings.TrimSuffix(id, "-module")
	normalized = strings.ReplaceAll(normalized, "-", "_")
	add("nas_mm_" + normalized)
	add("nas_" + normalized)
	return out
}

func resolveConfigSocketCandidates() []string {
	socket := strings.TrimSpace(os.Getenv("NAS_CONFIG_SOCKET"))
	if socket == "" {
		socket = strings.TrimSpace(os.Getenv("NAS_CONFIG_SOCKET_PATH"))
	}
	if socket == "" {
		socket = "/run/nas/nas-config.sock"
	}
	return []string{socket}
}

func fetchInfo(ctx context.Context, infoURL string, timeoutMS int) (map[string]any, error) {
	infoURL = EnsureInfoURL(infoURL)
	if timeoutMS <= 0 {
		timeoutMS = 5000
	}
	if strings.HasPrefix(infoURL, "configcenter://") {
		return fetchInfoFromConfigCenter(ctx, infoURL, timeoutMS)
	}

	client := &http.Client{Timeout: time.Duration(timeoutMS) * time.Millisecond}
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, infoURL, nil)
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("gateway config status=%d", resp.StatusCode)
	}
	var parsed map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&parsed); err != nil {
		return nil, err
	}
	return parsed, nil
}

func fetchInfoFromConfigCenter(ctx context.Context, infoURL string, timeoutMS int) (map[string]any, error) {
	u, err := url.Parse(infoURL)
	if err != nil {
		return nil, err
	}
	// Module key: configcenter://<module> or configcenter:///path/to/module
	module := strings.TrimSpace(u.Host)
	if module == "" {
		module = strings.Trim(strings.TrimSpace(u.Path), "/")
	}
	if module == "" {
		module = "nas_mm_gateway"
	}

	candidates := resolveConfigSocketCandidates()

	timeout := time.Duration(timeoutMS) * time.Millisecond
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	if ctx == nil {
		ctx = context.Background()
	}
	// Defensive: ensure ctx has a deadline so a broken socket doesn't hang forever.
	if _, ok := ctx.Deadline(); !ok {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, timeout)
		defer cancel()
	}

	var (
		m       map[string]any
		lastErr error
	)
	for _, sp := range candidates {
		sp = strings.TrimSpace(sp)
		if sp == "" {
			continue
		}
		var fetchErr error
		m, fetchErr = configcenter.FetchModuleConfig(ctx, sp, module, timeout)
		if fetchErr == nil {
			break
		}
		lastErr = fetchErr
	}
	if lastErr != nil && m == nil {
		return nil, lastErr
	}

	// Convert nas_mm_gateway module config into the legacy /v1/config/info shape expected by modules.
	// We intentionally keep keys stable: log_level, listen_addr, paths, modules.
	out := map[string]any{}
	if v, ok := m["log_level"]; ok {
		out["log_level"] = v
	}
	if pm, ok := m["paths"]; ok {
		out["paths"] = pm
	}
	if mods, ok := m["modules"]; ok {
		out["modules"] = mods
	}
	// listen_addr lives under http.listen_addr in project config.
	if httpm, ok := m["http"].(map[string]any); ok {
		if la, ok := httpm["listen_addr"]; ok {
			out["listen_addr"] = la
		}
		if ls, ok := httpm["listen_unix_socket"]; ok {
			out["listen_unix_socket"] = ls
		}
	}
	return out, nil
}

func parsePaths(parsed map[string]any) Paths {
	pm, _ := parsed["paths"].(map[string]any)
	if pm == nil {
		return Paths{}
	}
	out := Paths{}
	if v, ok := pm["state_root"].(string); ok {
		out.StateRoot = strings.TrimSpace(v)
	}
	if v, ok := pm["data_root"].(string); ok {
		out.DataRoot = strings.TrimSpace(v)
	}
	if v, ok := pm["artifact_root"].(string); ok {
		out.ArtifactRoot = strings.TrimSpace(v)
	}
	return out
}

// ResolvePaths centralizes best-effort gateway path fetching:
// it normalizes info URL, fetches paths, and optionally logs warning.
func ResolvePaths(infoURL string, timeoutMS int, moduleName string, warn Warnf) (string, Paths, bool) {
	infoURL = EnsureInfoURL(infoURL)
	paths, err := resolvePathsWithRetry(infoURL, timeoutMS)
	if err != nil {
		if warn != nil {
			if strings.TrimSpace(moduleName) == "" {
				moduleName = "module"
			}
			warn("[warn] %s gateway config fetch failed: %v", moduleName, err)
		}
		return infoURL, Paths{}, false
	}
	return infoURL, paths, true
}

func ResolveModuleRef(infoURL string, timeoutMS int, callerModule string, targetModule string, warn Warnf) (string, ModuleRef, bool) {
	infoURL = EnsureInfoURL(infoURL)
	ref, err := resolveModuleRefWithRetry(infoURL, timeoutMS, targetModule)
	if err != nil {
		if warn != nil {
			if strings.TrimSpace(callerModule) == "" {
				callerModule = "module"
			}
			warn("[warn] %s module ref fetch failed target=%s err=%v", callerModule, targetModule, err)
		}
		return infoURL, ModuleRef{}, false
	}
	return infoURL, ref, true
}

func resolvePathsWithRetry(infoURL string, timeoutMS int) (Paths, error) {
	const maxAttempts = 10
	const retryDelay = 500 * time.Millisecond
	var lastErr error
	for i := 1; i <= maxAttempts; i++ {
		paths, err := FetchPaths(infoURL, timeoutMS)
		if err == nil {
			return paths, nil
		}
		lastErr = err
		if i < maxAttempts {
			time.Sleep(retryDelay)
		}
	}
	return Paths{}, lastErr
}

func resolveModuleRefWithRetry(infoURL string, timeoutMS int, moduleID string) (ModuleRef, error) {
	const maxAttempts = 10
	const retryDelay = 500 * time.Millisecond
	var lastErr error
	for i := 1; i <= maxAttempts; i++ {
		ref, err := FetchModuleRef(infoURL, timeoutMS, moduleID)
		if err == nil {
			return ref, nil
		}
		lastErr = err
		if i < maxAttempts {
			time.Sleep(retryDelay)
		}
	}
	return ModuleRef{}, lastErr
}
