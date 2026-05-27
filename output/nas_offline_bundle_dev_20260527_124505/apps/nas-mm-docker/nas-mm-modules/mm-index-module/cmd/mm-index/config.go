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
	var c Config
	if err := json.Unmarshal(raw, &c); err != nil {
		return Config{}, err
	}
	return c, nil
}

func applyGatewayPaths(cfg *Config) {
	if cfg == nil {
		return
	}
	url, _, _ := gatewaycfg.ResolvePaths(cfg.GatewayConfigURL, cfg.RequestTimeoutMS, "mm-index", log.Printf)
	cfg.GatewayConfigURL = url
	if _, selfRef, found := gatewaycfg.ResolveModuleRef(cfg.GatewayConfigURL, cfg.RequestTimeoutMS, "mm-index", "mm-index-module", log.Printf); found {
		if strings.TrimSpace(selfRef.SocketPath) != "" {
			cfg.ListenUnixSocket = strings.TrimSpace(selfRef.SocketPath)
		}
	}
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
	if strings.TrimSpace(merged.ListenUnixSocket) != "" && !filepath.IsAbs(merged.ListenUnixSocket) {
		return fmt.Errorf("listen_unix_socket must be absolute")
	}
	if strings.TrimSpace(merged.ConfigModule) == "" {
		merged.ConfigModule = cfg.ConfigModule
	}
	*cfg = merged
	return nil
}
