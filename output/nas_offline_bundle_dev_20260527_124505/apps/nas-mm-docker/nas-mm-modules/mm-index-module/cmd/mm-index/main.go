package main

import (
	"flag"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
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
	cfg.StorageBackend = strings.ToLower(strings.TrimSpace(cfg.StorageBackend))
	if cfg.StorageBackend == "" {
		log.Fatalf("storage_backend is required")
	}
	if cfg.StorageBackend != "qdrant" {
		log.Fatalf("unsupported storage_backend=%q: only \"qdrant\" is allowed", cfg.StorageBackend)
	}
	if cfg.EmbeddingDim <= 0 {
		log.Fatalf("embedding_dim must be > 0")
	}
	if cfg.SoftDeleteGraceSeconds <= 0 {
		log.Fatalf("soft_delete_grace_seconds must be > 0")
	}
	if strings.TrimSpace(cfg.QdrantURL) == "" {
		log.Fatalf("qdrant_url is required")
	}
	cfgGlobal = cfg
	applyGatewayPaths(&cfgGlobal)
	if strings.TrimSpace(cfgGlobal.ListenUnixSocket) == "" {
		log.Fatalf("listen_unix_socket is required (socket-only module: mm-index-module)")
	}

	// Use the resolved runtime config after gateway/config-center hydration.
	cfg = cfgGlobal

	if strings.TrimSpace(cfg.DBPath) == "" {
		log.Fatalf("db_path is required")
	}
	if strings.TrimSpace(cfg.AuditLogPath) == "" {
		log.Fatalf("audit_log_path is required")
	}

	if err := os.MkdirAll(filepath.Dir(cfg.DBPath), 0o755); err != nil {
		log.Fatalf("mkdir db parent failed: %v", err)
	}
	storePath = cfg.DBPath
	initialStore, err := loadStore(storePath)
	if err != nil {
		log.Fatalf("load store failed: %v", err)
	}
	storeSvc = NewStoreService(initialStore)
	if err := ensureQdrantCollections(cfg); err != nil {
		log.Fatalf("qdrant init failed (qdrant-only mode): %v", err)
	}
	go backfillQdrantVisibilityPayloads(cfg)

	mux := http.NewServeMux()
	mountRoutes(mux)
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
		log.Fatalf("mm-index-module listen unix failed: %v", err)
	}
	log.Printf("mm-index-module listen_unix_socket=%s db=%s", sock, cfg.DBPath)
	log.Fatal(srv.Serve(ln))
}
