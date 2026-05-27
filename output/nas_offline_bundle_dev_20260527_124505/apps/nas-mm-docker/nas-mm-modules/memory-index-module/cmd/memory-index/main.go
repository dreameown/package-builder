package main

import (
	"database/sql"
	"flag"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

type server struct {
	cfg Config
	db  *sql.DB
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
	applyDefaults(&cfg)
	if cfg.Backend != "sqlite" && cfg.Backend != "graphiti" {
		log.Fatalf("unsupported backend=%q", cfg.Backend)
	}
	applyGatewayPaths(&cfg)
	if strings.TrimSpace(cfg.ListenUnixSocket) == "" {
		log.Fatalf("listen_unix_socket is required (socket-only module: memory-index-module)")
	}
	if strings.TrimSpace(cfg.DBPath) == "" {
		log.Fatalf("db_path is required")
	}
	if err := os.MkdirAll(filepath.Dir(cfg.DBPath), 0o755); err != nil {
		log.Fatalf("mkdir db parent failed: %v", err)
	}
	db, err := sql.Open("sqlite", cfg.DBPath)
	if err != nil {
		log.Fatalf("open sqlite failed: %v", err)
	}
	if err := initSchema(db); err != nil {
		log.Fatalf("init schema failed: %v", err)
	}

	s := &server{cfg: cfg, db: db}
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, map[string]any{"ok": true, "service": "memory-index-module"})
	})
	mux.HandleFunc("/capabilities", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, map[string]any{
			"ok": true,
			"capabilities": []string{
				"memory.index.upsert",
				"memory.index.delete",
				"memory.index.gc",
				"memory.chat.upsert",
				"memory.chat.summarize",
				"memory.index.attach_index",
				"memory.search",
				"memory.overview",
				"memory.diagnostics",
			},
			"backend": cfg.Backend,
		})
	})
	mux.HandleFunc("/invoke", s.handleInvoke)

	srv := &http.Server{Addr: "", Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	sock := strings.TrimSpace(cfg.ListenUnixSocket)
	_ = os.MkdirAll(filepath.Dir(sock), 0o755)
	_ = os.Remove(sock)
	ln, err := net.Listen("unix", sock)
	if err != nil {
		log.Fatalf("memory-index-module listen unix failed: %v", err)
	}
	log.Printf("memory-index-module listen_unix_socket=%s db=%s backend=%s", sock, cfg.DBPath, cfg.Backend)
	log.Fatal(srv.Serve(ln))
}
