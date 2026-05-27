package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"

	"gateway-config-common/configcenter"
	"gateway-config-common/gatewaycfg"
)

func loadConfig(path string) (Config, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return Config{}, err
	}
	var cfg Config
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return Config{}, err
	}
	return cfg, nil
}

func applyGatewayPaths(cfg *Config) {
	if cfg == nil {
		return
	}
	url, _, _ := gatewaycfg.ResolvePaths(cfg.GatewayConfigURL, cfg.RequestTimeoutMS, "memory-index", log.Printf)
	cfg.GatewayConfigURL = url
	if _, selfRef, found := gatewaycfg.ResolveModuleRef(cfg.GatewayConfigURL, cfg.RequestTimeoutMS, "memory-index", "memory-index-module", log.Printf); found {
		if strings.TrimSpace(selfRef.SocketPath) != "" {
			cfg.ListenUnixSocket = normalizeRuntimeSocketPath(strings.TrimSpace(selfRef.SocketPath))
		}
	}
}

func normalizeRuntimeSocketPath(socketPath string) string {
	if strings.TrimSpace(socketPath) == "" || filepath.IsAbs(socketPath) {
		return strings.TrimSpace(socketPath)
	}
	runDir := strings.TrimSpace(os.Getenv("NAS_RUN_DIR"))
	if runDir == "" {
		runDir = "/run/nas"
	}
	return filepath.Join(runDir, socketPath)
}

func applyModuleConfig(cfg *Config) error {
	if cfg == nil || strings.TrimSpace(cfg.ConfigModule) == "" {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	m, err := configcenter.FetchMergedModuleConfigFromGateway(ctx, cfg.GatewayConfigURL, cfg.ConfigModule, 5*time.Second)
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
	if strings.TrimSpace(merged.ListenUnixSocket) != "" && !filepath.IsAbs(merged.ListenUnixSocket) {
		return fmt.Errorf("listen_unix_socket must be absolute")
	}
	if strings.TrimSpace(merged.ConfigModule) == "" {
		merged.ConfigModule = cfg.ConfigModule
	}
	*cfg = merged
	return nil
}

func applyDefaults(cfg *Config) {
	if cfg.RequestTimeoutMS <= 0 {
		cfg.RequestTimeoutMS = 10000
	}
	cfg.Backend = strings.ToLower(strings.TrimSpace(cfg.Backend))
	if cfg.Backend == "" {
		cfg.Backend = "sqlite"
	}
	if cfg.MaxEpisodeTextBytes <= 0 {
		cfg.MaxEpisodeTextBytes = 8192
	}
	if cfg.MaxSummaryBytes <= 0 {
		cfg.MaxSummaryBytes = 2048
	}
	if cfg.ChatSummaryMaxMessages <= 0 {
		cfg.ChatSummaryMaxMessages = 30
	}
	if cfg.SoftDeleteGraceSeconds <= 0 {
		cfg.SoftDeleteGraceSeconds = 7 * 86400
	}
	if cfg.HardDeleteBatchSize <= 0 {
		cfg.HardDeleteBatchSize = 500
	}
	if cfg.MinTextChars <= 0 {
		cfg.MinTextChars = 24
	}
	if cfg.MaxFileSizeBytes <= 0 {
		cfg.MaxFileSizeBytes = 100 * 1024 * 1024
	}
	if len(cfg.AllowedExts) == 0 {
		cfg.AllowedExts = []string{".txt", ".md", ".pdf", ".doc", ".docx", ".csv", ".json", ".jpg", ".jpeg", ".png", ".webp"}
	}
}
