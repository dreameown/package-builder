package configcenter

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"path"
	"reflect"
	"strings"
	"time"
)

type ComponentEndpoint struct {
	Name       string `json:"name,omitempty"`
	BaseURL    string `json:"base_url,omitempty"`
	SocketPath string `json:"socket_path,omitempty"`
	TimeoutMS  int    `json:"timeout_ms,omitempty"`
	TTLSeconds int    `json:"ttl_seconds,omitempty"`
	Stale      bool   `json:"stale,omitempty"`
}

type componentEndpointsResp struct {
	ID    string              `json:"id"`
	Items []ComponentEndpoint `json:"items"`
}

// FetchModuleConfig reads a module config from nas-config over HTTP+unix socket.
// It is intended to be called once during process bootstrap.
func FetchModuleConfig(ctx context.Context, socketPath, module string, timeout time.Duration) (map[string]any, error) {
	socketPath = strings.TrimSpace(socketPath)
	module = strings.TrimSpace(module)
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

// FetchComponentEndpoints reads dynamic component endpoints from nas-config:
// GET /v1/components/{id}/endpoints -> { id, items: [...] }.
func FetchComponentEndpoints(ctx context.Context, socketPath, componentID string, timeout time.Duration) ([]ComponentEndpoint, error) {
	socketPath = strings.TrimSpace(socketPath)
	componentID = strings.TrimSpace(componentID)
	if socketPath == "" {
		return nil, fmt.Errorf("socket_path is required")
	}
	if componentID == "" {
		return nil, fmt.Errorf("component id is required")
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
	path := "/v1/components/" + url.PathEscape(componentID) + "/endpoints"
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, "http://unix"+path, nil)
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("status=%d", resp.StatusCode)
	}
	var body componentEndpointsResp
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		return nil, err
	}
	return body.Items, nil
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
		// nas_all_in_one returns { key, value, exists }. Treat exists=false as not found.
		if ex, ok := body["exists"].(bool); ok && !ex {
			continue
		}
		if val, ok := body["value"]; ok {
			if out, ok := decodeModuleValue(val); ok {
				return out, nil
			}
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
	if val, ok := body[module]; ok {
		if out, ok := decodeModuleValue(val); ok {
			return out, nil
		}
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

// MergeConfigMapNonEmpty overlays src into dst, recursively merging nested maps.
// Empty values in src (nil / empty string) do not overwrite dst.
func MergeConfigMapNonEmpty(dst, src map[string]any) {
	for k, v := range src {
		if nested, ok := v.(map[string]any); ok {
			if cur, ok := dst[k].(map[string]any); ok {
				MergeConfigMapNonEmpty(cur, nested)
				continue
			}
		}
		if isEmptyConfigValue(v) {
			continue
		}
		dst[k] = v
	}
}

// FetchMergedModuleConfig loads module configs in order and merges them with non-empty override semantics.
// Later modules override earlier modules on non-empty fields.
func FetchMergedModuleConfig(ctx context.Context, socketPath string, timeout time.Duration, modules ...string) (map[string]any, error) {
	out := map[string]any{}
	for _, module := range modules {
		module = strings.TrimSpace(module)
		if module == "" {
			continue
		}
		m, err := FetchModuleConfig(ctx, socketPath, module, timeout)
		if err != nil {
			return nil, fmt.Errorf("fetch config module %s failed: %w", module, err)
		}
		MergeConfigMapNonEmpty(out, m)
	}
	return out, nil
}

// FetchMergedModuleConfigFromGateway loads merged module config from nas-mm-gateway.
// It retries transient failures (e.g. gateway unix socket not listening yet), matching
// gatewaycfg.resolvePathsWithRetry so compose/startup order need not serialize on the gateway.
func FetchMergedModuleConfigFromGateway(ctx context.Context, gatewayConfigURL, module string, timeout time.Duration) (map[string]any, error) {
	const maxAttempts = 10
	const retryDelay = 500 * time.Millisecond
	var lastErr error
	for i := 1; i <= maxAttempts; i++ {
		m, err := fetchMergedModuleConfigFromGatewayOnce(ctx, gatewayConfigURL, module, timeout)
		if err == nil {
			return m, nil
		}
		lastErr = err
		if i < maxAttempts {
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(retryDelay):
			}
		}
	}
	return nil, lastErr
}

func fetchMergedModuleConfigFromGatewayOnce(ctx context.Context, gatewayConfigURL, module string, timeout time.Duration) (map[string]any, error) {
	module = strings.TrimSpace(module)
	if module == "" {
		return nil, fmt.Errorf("module is required")
	}
	client, baseURL, err := buildGatewayConfigClient(gatewayConfigURL, timeout)
	if err != nil {
		return nil, err
	}
	reqURL := strings.TrimRight(baseURL, "/") + "/v1/config/modules/" + url.PathEscape(module)
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, reqURL, nil)
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("gateway module config status=%d", resp.StatusCode)
	}
	var body map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		return nil, err
	}
	cfg, _ := body["config"]
	out, ok := decodeModuleValue(cfg)
	if !ok {
		return nil, fmt.Errorf("gateway response missing config object")
	}
	return out, nil
}

func buildGatewayConfigClient(gatewayConfigURL string, timeout time.Duration) (*http.Client, string, error) {
	u := strings.TrimSpace(gatewayConfigURL)
	if u == "" {
		u = "http+unix:///run/nas/mm/gateway.sock"
	}
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	if strings.HasPrefix(u, "http+unix://") {
		socketPath, err := parseHTTPUnixSocketURL(u)
		if err != nil {
			return nil, "", err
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
		return client, "http://unix", nil
	}
	parsed, err := url.Parse(u)
	if err != nil {
		return nil, "", err
	}
	if parsed.Scheme == "http" || parsed.Scheme == "https" {
		base := strings.TrimRight(u, "/")
		// Allow callers to pass .../v1/config/info; normalize to host root.
		if strings.HasSuffix(base, "/v1/config/info") {
			base = strings.TrimSuffix(base, "/v1/config/info")
		} else if strings.Contains(parsed.Path, "/v1/") {
			p := strings.TrimSuffix(parsed.Path, "/")
			base = strings.TrimSuffix(base, p)
		}
		if strings.TrimSpace(base) == "" {
			base = parsed.Scheme + "://" + parsed.Host
		}
		return &http.Client{Timeout: timeout}, strings.TrimRight(base, "/"), nil
	}
	if parsed.Scheme == "configcenter" {
		return nil, "", fmt.Errorf("configcenter:// is not a gateway endpoint")
	}
	// Treat raw unix socket path as shorthand.
	if strings.HasPrefix(u, "/") {
		client := &http.Client{
			Timeout: timeout,
			Transport: &http.Transport{
				DialContext: func(c context.Context, network, addr string) (net.Conn, error) {
					var d net.Dialer
					return d.DialContext(c, "unix", path.Clean(u))
				},
			},
		}
		return client, "http://unix", nil
	}
	return nil, "", fmt.Errorf("unsupported gateway_config_url: %s", gatewayConfigURL)
}

func parseHTTPUnixSocketURL(raw string) (string, error) {
	rest := strings.TrimPrefix(strings.TrimSpace(raw), "http+unix://")
	if rest == "" {
		return "", fmt.Errorf("http+unix url missing socket path")
	}
	// Legacy encoded authority form: http+unix://%2Frun%2F...
	if strings.HasPrefix(rest, "%2F") || strings.HasPrefix(rest, "%2f") {
		encodedSocket := rest
		if idx := strings.Index(rest, "/"); idx > 0 {
			encodedSocket = rest[:idx]
		}
		socketPath, err := url.PathUnescape(encodedSocket)
		if err != nil {
			return "", err
		}
		if strings.TrimSpace(socketPath) == "" {
			return "", fmt.Errorf("http+unix url missing socket path")
		}
		return socketPath, nil
	}
	// Preferred path form: http+unix:///run/nas/mm/gateway.sock
	if strings.HasPrefix(rest, "/") {
		socketPath := rest
		if idx := strings.Index(rest, "/v1/"); idx > 0 {
			socketPath = rest[:idx]
		}
		if strings.TrimSpace(socketPath) == "" {
			return "", fmt.Errorf("http+unix url missing socket path")
		}
		return socketPath, nil
	}
	return "", fmt.Errorf("invalid http+unix url: %s", raw)
}

func isEmptyConfigValue(v any) bool {
	switch x := v.(type) {
	case nil:
		return true
	case string:
		return strings.TrimSpace(x) == ""
	}
	// Treat zero-length collections as empty so they cannot erase non-empty
	// values from lower-priority config layers.
	rv := reflect.ValueOf(v)
	switch rv.Kind() {
	case reflect.Slice, reflect.Array, reflect.Map:
		return rv.Len() == 0
	}
	return false
}
