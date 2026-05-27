package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// embedOpenAICompatible calls an OpenAI-compatible POST /v1/embeddings (same contract as text-index-module).
func embedOpenAICompatible(ctx context.Context, cfg Config, text string) ([]float64, error) {
	base := strings.TrimRight(strings.TrimSpace(cfg.EmbeddingsBaseURL), "/")
	if base == "" {
		return nil, fmt.Errorf("embeddings_base_url is required")
	}
	text = strings.TrimSpace(text)
	if text == "" {
		return nil, fmt.Errorf("empty embedding input")
	}
	endpoint := strings.TrimSuffix(base, "/v1")
	url := strings.TrimRight(endpoint, "/") + "/v1/embeddings"
	payload := map[string]any{"input": text}
	raw, _ := json.Marshal(payload)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	req.Header.Set("content-type", "application/json")
	if strings.TrimSpace(cfg.EmbeddingsAPIKey) != "" {
		req.Header.Set("authorization", "Bearer "+strings.TrimSpace(cfg.EmbeddingsAPIKey))
	}
	timeoutMS := cfg.RequestTimeoutMS
	if timeoutMS < 3000 {
		timeoutMS = 3000
	}
	client := &http.Client{Timeout: time.Duration(timeoutMS) * time.Millisecond}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("embeddings http %d: %s", resp.StatusCode, truncateEmbErr(string(body), 400))
	}
	var parsed map[string]any
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, err
	}
	var emb []any
	if data, _ := parsed["data"].([]any); len(data) > 0 {
		item, _ := data[0].(map[string]any)
		emb, _ = item["embedding"].([]any)
	}
	if len(emb) == 0 {
		emb, _ = parsed["embedding"].([]any)
	}
	if len(emb) == 0 {
		return nil, fmt.Errorf("embeddings: empty data")
	}
	out := make([]float64, 0, len(emb))
	for _, it := range emb {
		switch n := it.(type) {
		case float64:
			out = append(out, n)
		case int:
			out = append(out, float64(n))
		case int64:
			out = append(out, float64(n))
		}
	}
	return out, nil
}

func truncateEmbErr(s string, max int) string {
	s = strings.TrimSpace(s)
	if len(s) <= max {
		return s
	}
	return s[:max] + "…"
}
