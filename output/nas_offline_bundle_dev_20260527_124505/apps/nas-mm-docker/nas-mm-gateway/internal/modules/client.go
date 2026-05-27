package modules

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"strings"
	"time"
)

func resolveHTTPTimeout(ctx context.Context, moduleTimeoutMS int) time.Duration {
	if dl, ok := ctx.Deadline(); ok {
		remaining := time.Until(dl)
		// Prefer scheduler/node deadline when present so per-node timeout
		// always wins over module default/heartbeat timeout.
		if remaining > 0 {
			return remaining
		}
		// Let request fail fast with expired context.
		return 1 * time.Millisecond
	}
	if moduleTimeoutMS <= 0 {
		moduleTimeoutMS = 2000
	}
	return time.Duration(moduleTimeoutMS) * time.Millisecond
}

func applyDescriptorFields(mod *Module, caps map[string]any) {
	if mod == nil || caps == nil {
		return
	}
	if v, ok := caps["schema_version"].(string); ok {
		mod.SchemaVersion = strings.TrimSpace(v)
	}
	if ttl, ok := toInt(caps["ttl_sec"]); ok && ttl > 0 {
		mod.TTLSeconds = ttl
	}
	if mod.Kind == "" {
		if v, ok := caps["module_kind"].(string); ok {
			mod.Kind = strings.TrimSpace(v)
		}
	}
	services := parseServices(caps)
	if len(services) > 0 {
		mod.Services = services
	}
}

func parseServices(caps map[string]any) []ServiceCapability {
	if raw, ok := caps["services"].([]any); ok {
		out := make([]ServiceCapability, 0, len(raw))
		for _, it := range raw {
			m, ok := it.(map[string]any)
			if !ok {
				continue
			}
			out = append(out, ServiceCapability{
				Service:      strings.TrimSpace(toStringAny(m["service"])),
				Action:       strings.TrimSpace(toStringAny(m["action"])),
				InputSchema:  strings.TrimSpace(toStringAny(m["input_schema"])),
				OutputSchema: strings.TrimSpace(toStringAny(m["output_schema"])),
			})
		}
		return normalizeServices(out)
	}
	if raw, ok := caps["capabilities"].([]any); ok {
		out := make([]ServiceCapability, 0, len(raw))
		for _, it := range raw {
			action := strings.TrimSpace(toStringAny(it))
			if action == "" {
				continue
			}
			service := strings.TrimSpace(strings.Split(action, ".")[0])
			if service == "" {
				continue
			}
			out = append(out, ServiceCapability{Service: service, Action: action})
		}
		return normalizeServices(out)
	}
	return nil
}

func toStringAny(v any) string {
	s, _ := v.(string)
	return s
}

func toInt(v any) (int, bool) {
	switch n := v.(type) {
	case float64:
		return int(n), true
	case int:
		return n, true
	case int64:
		return int(n), true
	default:
		return 0, false
	}
}

func checkHealth(baseURL string, timeoutMS int) (bool, string) {
	u := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if u == "" {
		return false, "empty base_url"
	}
	if timeoutMS <= 0 {
		timeoutMS = 2000
	}
	client := &http.Client{Timeout: time.Duration(timeoutMS) * time.Millisecond}
	resp, err := client.Get(u + "/health")
	if err != nil {
		return false, err.Error()
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return true, ""
	}
	return false, fmt.Sprintf("health status=%d", resp.StatusCode)
}

func checkHealthUDS(socketPath string, timeoutMS int) (bool, string) {
	socketPath = strings.TrimSpace(socketPath)
	if socketPath == "" {
		return false, "empty socket_path"
	}
	if timeoutMS <= 0 {
		timeoutMS = 2000
	}
	client := &http.Client{
		Timeout: time.Duration(timeoutMS) * time.Millisecond,
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, "unix", socketPath)
			},
		},
	}
	resp, err := client.Get("http://unix/health")
	if err != nil {
		return false, err.Error()
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return true, ""
	}
	return false, fmt.Sprintf("health status=%d", resp.StatusCode)
}

func fetchCapabilities(baseURL string, timeoutMS int) (map[string]any, error) {
	u := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if u == "" {
		return nil, fmt.Errorf("empty base_url")
	}
	if timeoutMS <= 0 {
		timeoutMS = 2000
	}
	client := &http.Client{Timeout: time.Duration(timeoutMS) * time.Millisecond}
	resp, err := client.Get(u + "/capabilities")
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("capabilities status=%d", resp.StatusCode)
	}
	out := map[string]any{}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return nil, err
	}
	return out, nil
}

func fetchCapabilitiesUDS(socketPath string, timeoutMS int) (map[string]any, error) {
	socketPath = strings.TrimSpace(socketPath)
	if socketPath == "" {
		return nil, fmt.Errorf("empty socket_path")
	}
	if timeoutMS <= 0 {
		timeoutMS = 2000
	}
	client := &http.Client{
		Timeout: time.Duration(timeoutMS) * time.Millisecond,
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, "unix", socketPath)
			},
		},
	}
	resp, err := client.Get("http://unix/capabilities")
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("capabilities status=%d", resp.StatusCode)
	}
	out := map[string]any{}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return nil, err
	}
	return out, nil
}

type InvokeRequest struct {
	Action string         `json:"action"`
	Input  map[string]any `json:"input"`
}

type InvokeResponse struct {
	OK      bool           `json:"ok"`
	Output  map[string]any `json:"output,omitempty"`
	Error   string         `json:"error,omitempty"`
	Partial bool           `json:"partial,omitempty"`
}

func InvokeAction(ctx context.Context, mod Module, action string, input map[string]any) (InvokeResponse, error) {
	if input == nil {
		input = map[string]any{}
	}
	reqBody := InvokeRequest{
		Action: strings.TrimSpace(action),
		Input:  input,
	}
	raw, err := json.Marshal(reqBody)
	if err != nil {
		return InvokeResponse{}, err
	}
	resp, err := doModuleRequest(ctx, mod, "/invoke", raw)
	if err != nil {
		return InvokeResponse{}, err
	}
	defer resp.Body.Close()
	out := InvokeResponse{}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return InvokeResponse{}, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		if strings.TrimSpace(out.Error) == "" {
			out.Error = fmt.Sprintf("invoke status=%d", resp.StatusCode)
		}
		return out, errors.New(out.Error)
	}
	if !out.OK && strings.TrimSpace(out.Error) != "" {
		return out, errors.New(out.Error)
	}
	return out, nil
}

func doModuleRequest(ctx context.Context, mod Module, path string, body []byte) (*http.Response, error) {
	timeout := resolveHTTPTimeout(ctx, mod.TimeoutMS)

	if strings.TrimSpace(mod.SocketPath) != "" {
		client := &http.Client{
			Timeout: timeout,
			Transport: &http.Transport{
				DialContext: func(c context.Context, network, addr string) (net.Conn, error) {
					var d net.Dialer
					return d.DialContext(c, "unix", strings.TrimSpace(mod.SocketPath))
				},
			},
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://unix"+path, bytes.NewReader(body))
		if err != nil {
			return nil, err
		}
		req.Header.Set("content-type", "application/json")
		return client.Do(req)
	}

	if strings.TrimSpace(mod.BaseURL) == "" {
		return nil, fmt.Errorf("module %s base_url and socket_path are empty", mod.ID)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(mod.BaseURL, "/")+path, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("content-type", "application/json")
	client := &http.Client{Timeout: timeout}
	return client.Do(req)
}

type EnqueueResponse struct {
	OK     bool           `json:"ok"`
	TaskID string         `json:"task_id,omitempty"`
	Error  string         `json:"error,omitempty"`
	Output map[string]any `json:"output,omitempty"`
}

func EnqueueAction(ctx context.Context, mod Module, action string, input map[string]any) (EnqueueResponse, error) {
	if input == nil {
		input = map[string]any{}
	}
	reqBody := InvokeRequest{
		Action: strings.TrimSpace(action),
		Input:  input,
	}
	raw, err := json.Marshal(reqBody)
	if err != nil {
		return EnqueueResponse{}, err
	}
	resp, err := doModuleRequest(ctx, mod, "/enqueue", raw)
	if err != nil {
		return EnqueueResponse{}, err
	}
	defer resp.Body.Close()
	out := EnqueueResponse{}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return EnqueueResponse{}, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		if strings.TrimSpace(out.Error) == "" {
			out.Error = fmt.Sprintf("enqueue status=%d", resp.StatusCode)
		}
		return out, errors.New(out.Error)
	}
	if !out.OK && strings.TrimSpace(out.Error) != "" {
		return out, errors.New(out.Error)
	}
	if strings.TrimSpace(out.TaskID) == "" && out.Output != nil {
		if v, ok := out.Output["task_id"].(string); ok {
			out.TaskID = strings.TrimSpace(v)
		}
	}
	return out, nil
}
