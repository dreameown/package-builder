package main

import (
	"context"
	"encoding/json"
	"flag"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"example.com/nas-mm/querynorm"
	"github.com/nats-io/nats.go"

	"nas-mm-gateway/internal/bootstrap"
	"nas-mm-gateway/internal/events"
	"nas-mm-gateway/internal/httpapi"
	"nas-mm-gateway/internal/indexstate"
	"nas-mm-gateway/internal/ingestqueue"
	"nas-mm-gateway/internal/jetstream"
	"nas-mm-gateway/internal/modules"
	"nas-mm-gateway/internal/observability"
	"nas-mm-gateway/internal/scheduler"
	"nas-mm-gateway/internal/seaweedsub"
)

func mergedSearchEmbedDefaults(app bootstrap.App) (baseURL, model, apiKey string) {
	mc, ok := app.MergedModuleConfig("nas_mm_common")
	if !ok {
		return "", "", ""
	}
	s := func(k string) string {
		v, ok := mc[k].(string)
		if !ok {
			return ""
		}
		return strings.TrimSpace(v)
	}
	baseURL = s("embeddings_base_url")
	model = s("embeddings_model")
	apiKey = s("ai_gateway_api_key")
	if apiKey == "" {
		apiKey = s("llm_api_key")
	}
	return baseURL, model, apiKey
}

func main() {
	var bootstrapPath string
	flag.StringVar(&bootstrapPath, "bootstrap", "./configs/bootstrap.json", "path to bootstrap config json")
	flag.Parse()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	app, err := bootstrap.Load(ctx, bootstrapPath)
	if err != nil {
		log.Fatalf("bootstrap failed: %v", err)
	}
	observability.SetLevel(app.Project.LogLevel)
	observability.Infof("log_level=%s", app.Project.LogLevel)
	querynorm.Warmup()
	modMgr, err := modules.NewManager(app.Project.Paths.RegistryStore, app.Project.Modules)
	if err != nil {
		log.Fatalf("init module manager failed: %v", err)
	}
	loader := scheduler.NewLoader(app.Project.Paths.WorkflowRoot)
	sch := scheduler.NewEngine(loader, modMgr, app.Project.Scheduler, app.Project.Paths.StateRoot)
	stopScheduler := make(chan struct{})
	go sch.Start(stopScheduler)
	idxStore, err := indexstate.Open(app.Project.Paths.StateRoot + "/index_state.json")
	if err != nil {
		log.Fatalf("init index state store failed: %v", err)
	}
	indexstate.NewSyncer(idxStore, sch).Start(stopScheduler)
	// Preferred: JetStream ingest queue (NATS)
	jsCfg := jetstream.IngestConfig{
		URL:            app.Project.Ingest.NATS.URL,
		Stream:         app.Project.Ingest.NATS.Stream,
		Subject:        app.Project.Ingest.NATS.Subject,
		Durable:        app.Project.Ingest.NATS.Durable,
		AckWaitSec:     app.Project.Ingest.NATS.AckWaitSec,
		MaxDeliver:     app.Project.Ingest.NATS.MaxDeliver,
		MaxAckPending:  app.Project.Ingest.NATS.MaxAckPending,
		PullBatch:      app.Project.Ingest.NATS.PullBatch,
		PullTimeoutSec: app.Project.Ingest.NATS.PullTimeoutSec,
	}
	jsConnectCtx, cancelJSConnect := context.WithTimeout(context.Background(), 2*time.Minute)
	jsClient, err := jetstream.ConnectWithRetry(jsConnectCtx, jsCfg, 2*time.Second)
	cancelJSConnect()
	if err != nil {
		log.Fatalf("nats/jetstream connect failed: %v", err)
	}
	defer jsClient.Close()
	if err := jsClient.Ensure(context.Background()); err != nil {
		log.Fatalf("nats/jetstream ensure failed: %v", err)
	}
	consumer, err := jetstream.NewConsumer(jsClient, sch, app.Project.Ingest.DefaultPipelineID, app.Project.Ingest.MetaOnlyPipelineID)
	if err != nil {
		log.Fatalf("jetstream consumer init failed: %v", err)
	}
	consumer.Start(context.Background())
	if app.Project.Ingest.SeaweedSub.Enabled {
		observability.Infof("seaweedsub config enabled=true filer=%s prefix=%s dirs=%v since_ns=%d checkpoint=%s backfill_sec=%d flush_sec=%d",
			app.Project.Ingest.SeaweedSub.FilerAddress,
			app.Project.Ingest.SeaweedSub.PathPrefix,
			app.Project.Ingest.SeaweedSub.Directories,
			app.Project.Ingest.SeaweedSub.SinceNs,
			app.Project.Ingest.SeaweedSub.CheckpointPath,
			app.Project.Ingest.SeaweedSub.InitialBackfillSec,
			app.Project.Ingest.SeaweedSub.FlushIntervalSec)
		go seaweedsub.Start(context.Background(), seaweedsub.Config{
			FilerAddress:       app.Project.Ingest.SeaweedSub.FilerAddress,
			ClientName:         app.Project.Ingest.SeaweedSub.ClientName,
			PathPrefix:         app.Project.Ingest.SeaweedSub.PathPrefix,
			Directories:        app.Project.Ingest.SeaweedSub.Directories,
			DataRoot:           app.Project.Paths.DataRoot,
			SinceNs:            app.Project.Ingest.SeaweedSub.SinceNs,
			CheckpointPath:     app.Project.Ingest.SeaweedSub.CheckpointPath,
			InitialBackfillSec: app.Project.Ingest.SeaweedSub.InitialBackfillSec,
			FlushIntervalSec:   app.Project.Ingest.SeaweedSub.FlushIntervalSec,
			ReconnectDelaySec:  app.Project.Ingest.SeaweedSub.ReconnectDelaySec,
			MaxVectorFileBytes: app.Project.Ingest.SeaweedSub.MaxVectorFileBytes,
			AllowedExts:        app.Project.Ingest.SeaweedSub.AllowedExts,
		}, func(ctx context.Context, ev events.IngestEvent) error {
			return jsClient.PublishJSON(ctx, ev)
		})
		observability.Infof("seaweedsub enabled filer=%s dirs=%v", app.Project.Ingest.SeaweedSub.FilerAddress, app.Project.Ingest.SeaweedSub.Directories)
	} else {
		observability.Warnf("seaweedsub disabled: set ingest.seaweed_sub.enabled=true to enable grpc metadata subscription")
	}
	if app.Project.Discovery.EnableHeartbeatWatch {
		if err := modules.StartHeartbeatWatcher(context.Background(), jsClient.Conn(), modMgr, app.Project.Discovery.HeartbeatSubject); err != nil {
			log.Fatalf("start module heartbeat watcher failed: %v", err)
		}
		modules.StartStaleReaper(context.Background(), modMgr, app.Project.Discovery.StaleAfterSec)
	}

	completionCfg := jetstream.IngestConfig{
		URL:            app.Project.Ingest.Completion.URL,
		Stream:         app.Project.Ingest.Completion.Stream,
		Subject:        app.Project.Ingest.Completion.Subject,
		Durable:        app.Project.Ingest.Completion.Durable,
		AckWaitSec:     app.Project.Ingest.Completion.AckWaitSec,
		MaxDeliver:     app.Project.Ingest.Completion.MaxDeliver,
		MaxAckPending:  app.Project.Ingest.Completion.MaxAckPending,
		PullBatch:      app.Project.Ingest.Completion.PullBatch,
		PullTimeoutSec: app.Project.Ingest.Completion.PullTimeoutSec,
	}
	completionConnectCtx, cancelCompletionConnect := context.WithTimeout(context.Background(), 2*time.Minute)
	completionJS, err := jetstream.ConnectWithRetry(completionConnectCtx, completionCfg, 2*time.Second)
	cancelCompletionConnect()
	if err != nil {
		log.Fatalf("completion nats/jetstream connect failed: %v", err)
	}
	defer completionJS.Close()
	if err := completionJS.Ensure(context.Background()); err != nil {
		log.Fatalf("completion nats/jetstream ensure failed: %v", err)
	}
	completionConsumer, err := jetstream.NewCompletionConsumer(completionJS, sch)
	if err != nil {
		log.Fatalf("completion consumer init failed: %v", err)
	}
	completionConsumer.Start(context.Background())

	// Optional fallback: in-memory queue (kept for local debug)
	ingestQ := ingestqueue.New(app.Project.Ingest.QueueCapacity, app.Project.Ingest.QueueWorkers, app.Project.Ingest.DefaultPipelineID, sch)
	ingestQ.Start(stopScheduler)

	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("content-type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"service":"nas-mm-gateway"}`))
	})
	mux.HandleFunc("/v1/config/info", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("content-type", "application/json")
		_, _ = w.Write([]byte(app.RuntimeInfoJSON()))
	})
	mux.HandleFunc("/v1/config/modules/", func(w http.ResponseWriter, r *http.Request) {
		module := strings.TrimSpace(strings.TrimPrefix(r.URL.Path, "/v1/config/modules/"))
		if module == "" {
			http.Error(w, "module is required", http.StatusBadRequest)
			return
		}
		cfg, ok := app.MergedModuleConfig(module)
		if !ok {
			http.Error(w, "module config not found", http.StatusNotFound)
			return
		}
		w.Header().Set("content-type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"module": module,
			"config": cfg,
		})
	})
	embBase, embModel, embKey := mergedSearchEmbedDefaults(app)
	httpapi.NewHandler(modMgr, sch, ingestQ, jsClient, idxStore, app.Project.Ingest.DefaultPipelineID, app.Project.Ingest.MaxBytes, app.Project.Ingest.MaxEvents, app.Project.Paths.DataRoot, embBase, embModel, embKey).Register(mux)
	startFilePolicySubscriber(jsClient.Conn(), modMgr)

	srv := &http.Server{
		Addr:              app.Project.HTTP.ListenAddr,
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
	}
	if sock := strings.TrimSpace(app.Project.HTTP.ListenUnixSocket); sock != "" {
		_ = os.MkdirAll(filepath.Dir(sock), 0o755)
		_ = os.Remove(sock)
		ln, err := net.Listen("unix", sock)
		if err != nil {
			log.Fatalf("nas-mm-gateway listen unix failed: %v", err)
		}
		log.Printf("nas-mm-gateway listen_unix_socket=%s module=%s", sock, app.Bootstrap.ConfigCenter.Module)
		log.Fatal(srv.Serve(ln))
		return
	}
	log.Printf("nas-mm-gateway listen=%s module=%s", app.Project.HTTP.ListenAddr, app.Bootstrap.ConfigCenter.Module)
	log.Fatal(srv.ListenAndServe())
}

func startFilePolicySubscriber(nc *nats.Conn, modMgr *modules.Manager) {
	if nc == nil || modMgr == nil {
		return
	}
	subject := strings.TrimSpace(os.Getenv("NAS_FILE_POLICY_EVENT_SUBJECT"))
	if subject == "" {
		subject = "nas.policy.file_visibility.updated"
	}
	type event struct {
		EventType   string `json:"event_type"`
		FileID      string `json:"file_id"`
		OwnerUserID string `json:"owner_user_id"`
		IsPublic    bool   `json:"is_public"`
	}
	_, err := nc.Subscribe(subject, func(msg *nats.Msg) {
		var evt event
		if err := json.Unmarshal(msg.Data, &evt); err != nil {
			return
		}
		fileID := strings.TrimSpace(evt.FileID)
		if fileID == "" {
			return
		}
		for _, mod := range modMgr.List() {
			if !mod.Enabled {
				continue
			}
			action := ""
			switch mod.ID {
			case "mm-index-module":
				action = "mm.index.update_visibility"
			case "text-index-module":
				action = "text.index.update_visibility"
			}
			if action == "" {
				continue
			}
			ctx, cancel := context.WithTimeout(context.Background(), time.Duration(max(2000, mod.TimeoutMS))*time.Millisecond)
			_, _ = modules.InvokeAction(ctx, mod, action, map[string]any{
				"file_id":       fileID,
				"asset_id":      fileID,
				"owner_user_id": strings.TrimSpace(evt.OwnerUserID),
				"is_public":     evt.IsPublic,
			})
			cancel()
		}
	})
	if err != nil {
		log.Printf("policy subscriber disabled: %v", err)
		return
	}
	log.Printf("policy subscriber enabled subject=%s", subject)
}

func max(a, b int) int {
	if a > b {
		return a
	}
	return b
}
