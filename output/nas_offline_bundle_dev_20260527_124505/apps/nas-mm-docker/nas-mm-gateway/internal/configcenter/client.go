package configcenter

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type configKeyResp struct {
	Key    string `json:"key"`
	Value  any    `json:"value"`
	Exists bool   `json:"exists"`
}

func FetchModuleConfig(ctx context.Context, socketPath, module string, timeout time.Duration) (map[string]any, error) {
	if socketPath == "" {
		return nil, fmt.Errorf("socket_path is required")
	}
	if module == "" {
		return nil, fmt.Errorf("module is required")
	}

	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	client := &http.Client{
		Timeout: timeout,
		Transport: &http.Transport{
			DialContext: func(c context.Context, network, addr string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(c, "unix", socketPath)
			},
		},
	}

	// nas-config in this project uses HTTP over unix socket.
	// Try key-specific path, then bulk map as fallback. During boot the socket
	// can exist before handlers are ready, so retry until the caller context
	// expires instead of letting startup order create stale config fallbacks.
	var lastErr error
	attempt := 0
	for {
		attempt++
		if out, err := getByKey(ctx, client, module); err == nil {
			return out, nil
		} else {
			lastErr = err
		}
		if out, err := getByBulkMap(ctx, client, module); err == nil {
			return out, nil
		} else {
			lastErr = err
		}

		select {
		case <-ctx.Done():
			return nil, fmt.Errorf("read module config %s failed from nas-config http socket after %d attempts: %w; last error: %v", module, attempt, ctx.Err(), lastErr)
		case <-time.After(time.Second):
		}
	}
}

func FetchConfigKeyString(ctx context.Context, socketPath, key string, timeout time.Duration) (string, bool, error) {
	if strings.TrimSpace(socketPath) == "" {
		return "", false, fmt.Errorf("socket_path is required")
	}
	key = strings.TrimSpace(key)
	if key == "" {
		return "", false, fmt.Errorf("key is required")
	}
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	client := &http.Client{
		Timeout: timeout,
		Transport: &http.Transport{
			DialContext: func(c context.Context, network, addr string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(c, "unix", socketPath)
			},
		},
	}
	candidates := []string{
		"http://unix/v1/config/" + url.PathEscape(key),
		"http://unix/v1/config?key=" + url.QueryEscape(key),
	}
	for _, u := range candidates {
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
		resp, err := client.Do(req)
		if err != nil {
			continue
		}
		var body configKeyResp
		_ = json.NewDecoder(resp.Body).Decode(&body)
		resp.Body.Close()
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			continue
		}
		if !body.Exists {
			return "", false, nil
		}
		if s, ok := body.Value.(string); ok {
			s = strings.TrimSpace(s)
			if s == "" {
				return "", false, nil
			}
			return s, true, nil
		}
	}
	return "", false, nil
}

func getByKey(ctx context.Context, client *http.Client, module string) (map[string]any, error) {
	enc := url.PathEscape(module)
	candidates := []string{
		"http://unix/v1/config/" + enc,
		"http://unix/v1/config?key=" + url.QueryEscape(module),
	}
	for _, u := range candidates {
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
		resp, err := client.Do(req)
		if err != nil {
			continue
		}
		var body map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&body)
		resp.Body.Close()
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			continue
		}
		if val, ok := body["value"]; ok {
			if out, ok := decodeModuleValue(val); ok {
				return out, nil
			}
		}
		if out, ok := decodeModuleValue(body); ok {
			return out, nil
		}
	}
	return nil, fmt.Errorf("module key not found")
}

func getByBulkMap(ctx context.Context, client *http.Client, module string) (map[string]any, error) {
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, "http://unix/v1/config", nil)
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("status=%d", resp.StatusCode)
	}
	var body map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		return nil, err
	}
	// Common variants:
	// - map[module] = { ... }
	// - map[module] = "{\"k\":\"v\"}"
	// - flat map already equals module config
	if val, ok := body[module]; ok {
		if out, ok := decodeModuleValue(val); ok {
			return out, nil
		}
	}
	if out, ok := decodeModuleValue(body); ok {
		return out, nil
	}
	return nil, fmt.Errorf("module %s not found in bulk map", module)
}

func decodeModuleValue(v any) (map[string]any, bool) {
	switch vv := v.(type) {
	case map[string]any:
		return vv, true
	case string:
		s := strings.TrimSpace(vv)
		if s == "" {
			return nil, false
		}
		var out map[string]any
		if err := json.Unmarshal([]byte(s), &out); err != nil {
			return nil, false
		}
		return out, true
	default:
		return nil, false
	}
}
