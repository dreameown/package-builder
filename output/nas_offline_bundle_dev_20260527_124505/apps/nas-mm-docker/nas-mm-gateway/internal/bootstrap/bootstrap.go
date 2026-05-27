package bootstrap

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"time"

	"nas-mm-gateway/internal/config"
	"nas-mm-gateway/internal/configcenter"
)

type App struct {
	Bootstrap      config.BootstrapConfig
	Project        config.ProjectConfig
	IndexModuleMap map[string]map[string]any
	GlobalInfra    map[string]string
}

func (a App) RuntimeInfoJSON() string {
	out := map[string]any{
		"service_name": a.Project.ServiceName,
		"log_level":    a.Project.LogLevel,
		"listen_addr":  a.Project.HTTP.ListenAddr,
		"paths":        a.Project.Paths,
		"scheduler":    a.Project.Scheduler,
		"modules":      a.Project.Modules,
	}
	raw, _ := json.Marshal(out)
	return string(raw)
}

func (a App) MergedModuleConfig(module string) (map[string]any, bool) {
	module = strings.TrimSpace(module)
	if module == "" {
		return nil, false
	}
	base := map[string]any{}
	if common, ok := a.IndexModuleMap["nas_mm_common"]; ok {
		mergeConfigMapNonEmpty(base, cloneMap(common))
	}
	mod, ok := a.IndexModuleMap[module]
	if !ok {
		return nil, false
	}
	mergeConfigMapNonEmpty(base, cloneMap(mod))
	// Inject global infra hints (domain boundary: gateway only reads from root once).
	// Modules must not carry global infra like NATS in index branch configs.
	if v := strings.TrimSpace(a.Project.Ingest.NATS.URL); v != "" && strings.TrimSpace(readStringAny(base["nats_url"])) == "" {
		base["nats_url"] = v
	}
	if v := strings.TrimSpace(a.GlobalInfra["qdrant_url"]); v != "" && strings.TrimSpace(readStringAny(base["qdrant_url"])) == "" {
		base["qdrant_url"] = v
	}
	if v := strings.TrimSpace(a.GlobalInfra["ai_gateway_url"]); v != "" {
		if strings.TrimSpace(readStringAny(base["embeddings_base_url"])) == "" {
			base["embeddings_base_url"] = v
		}
		if strings.TrimSpace(readStringAny(base["llm_chat_url"])) == "" {
			base["llm_chat_url"] = strings.TrimRight(v, "/") + "/chat/completions"
		}
	}
	if module == "nas_mm_video_pipe" {
		if v := strings.TrimSpace(a.GlobalInfra["center_tmdb_base_url"]); v != "" && strings.TrimSpace(readStringAny(base["center_gateway_base_url"])) == "" {
			base["center_gateway_base_url"] = v
		}
	}
	// Single source: nas-config nas_file_gateway.listen_unix_socket (+ NAS_RUN_DIR). Overrides index JSON duplicates.
	if v := strings.TrimSpace(a.GlobalInfra["file_gateway_socket"]); v != "" {
		base["file_gateway_socket"] = v
	}
	return base, true
}

func readStringAny(v any) string {
	s, _ := v.(string)
	return strings.TrimSpace(s)
}

func fetchGlobalInfra(ctx context.Context, socketPath string, timeout time.Duration) map[string]string {
	readFirst := func(keys ...string) string {
		for _, key := range keys {
			key = strings.TrimSpace(key)
			if key == "" {
				continue
			}
			v, ok, err := configcenter.FetchConfigKeyString(ctx, socketPath, key, timeout)
			if err == nil && ok {
				if s := strings.TrimSpace(v); s != "" {
					return s
				}
			}
		}
		return ""
	}
	out := map[string]string{
		"qdrant_url":           readFirst("NAS_QDRANT_URL"),
		"ai_gateway_url":       readFirst("NAS_AI_GATEWAY_URL"),
		"center_tmdb_base_url": readFirst("NAS_CENTER_TMDB_BASE_URL", "CENTER_TMDB_BASE_URL", "CENTER_GATEWAY_TMDB_BASE_URL"),
	}
	return out
}

// fetchResolvedFileGatewaySocket returns the absolute Unix socket path for the NAS file-gateway
// from nas-config module nas_file_gateway (listen_unix_socket) and flat NAS_RUN_DIR.
func fetchResolvedFileGatewaySocket(ctx context.Context, socketPath string, timeout time.Duration) string {
	if strings.TrimSpace(socketPath) == "" {
		return ""
	}
	runDir, ok, err := configcenter.FetchConfigKeyString(ctx, socketPath, "NAS_RUN_DIR", timeout)
	if err != nil || !ok {
		runDir = ""
	}
	runDir = strings.TrimSpace(runDir)
	if runDir == "" {
		runDir = "/run/nas"
	}
	mod, err := configcenter.FetchModuleConfig(ctx, socketPath, "nas_file_gateway", timeout)
	if err != nil || len(mod) == 0 {
		return ""
	}
	raw := strings.TrimSpace(readStringAny(mod["listen_unix_socket"]))
	if raw == "" {
		return ""
	}
	if filepath.IsAbs(raw) {
		return raw
	}
	return filepath.Join(runDir, raw)
}

func Load(ctx context.Context, bootstrapPath string) (App, error) {
	boot, err := loadBootstrapFile(bootstrapPath)
	if err != nil {
		return App{}, err
	}
	if err := validateBootstrap(boot); err != nil {
		return App{}, err
	}

	timeout := time.Duration(boot.ConfigCenter.TimeoutMS) * time.Millisecond
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	project, err := loadProjectConfig(boot.Project.DefaultConfigFile)
	if err != nil {
		return App{}, err
	}
	indexMap, err := loadIndexModuleMap(boot.Project)
	if err != nil {
		return App{}, err
	}
	globalInfra := fetchGlobalInfra(ctx, boot.ConfigCenter.SocketPath, timeout)
	if fgSock := fetchResolvedFileGatewaySocket(ctx, boot.ConfigCenter.SocketPath, timeout); fgSock != "" {
		globalInfra["file_gateway_socket"] = fgSock
	}
	applyGlobalHintsFromNasAllInOne(ctx, &project, boot.ConfigCenter.SocketPath, timeout)
	normalizeProject(&project)
	if err := validateProject(project); err != nil {
		return App{}, err
	}
	return App{
		Bootstrap:      boot,
		Project:        project,
		IndexModuleMap: indexMap,
		GlobalInfra:    globalInfra,
	}, nil
}

func loadBootstrapFile(path string) (config.BootstrapConfig, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return config.BootstrapConfig{}, fmt.Errorf("read bootstrap config failed: %w", err)
	}
	var c config.BootstrapConfig
	if err := json.Unmarshal(raw, &c); err != nil {
		return config.BootstrapConfig{}, fmt.Errorf("decode bootstrap config failed: %w", err)
	}
	return c, nil
}

func loadProjectConfig(path string) (config.ProjectConfig, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return config.ProjectConfig{}, fmt.Errorf("read project config failed: %w", err)
	}
	var c config.ProjectConfig
	if err := json.Unmarshal(raw, &c); err != nil {
		return config.ProjectConfig{}, fmt.Errorf("decode project config failed: %w", err)
	}
	return c, nil
}

func loadIndexModuleMap(c config.ProjectBootstrap) (map[string]map[string]any, error) {
	path := strings.TrimSpace(c.IndexConfigFile)
	if path == "" {
		base := strings.TrimSpace(c.DefaultConfigFile)
		if base == "" {
			return nil, fmt.Errorf("project.default_config_file is required")
		}
		path = filepath.Join(filepath.Dir(base), "index.module-configs.full.json")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read index module config failed: %w", err)
	}
	var parsed map[string]map[string]any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, fmt.Errorf("decode index module config failed: %w", err)
	}
	return parsed, nil
}

func cloneMap(in map[string]any) map[string]any {
	if in == nil {
		return map[string]any{}
	}
	raw, _ := json.Marshal(in)
	var out map[string]any
	_ = json.Unmarshal(raw, &out)
	if out == nil {
		return map[string]any{}
	}
	return out
}

func mergeConfigMapNonEmpty(dst, src map[string]any) {
	for k, v := range src {
		if nested, ok := v.(map[string]any); ok {
			if cur, ok := dst[k].(map[string]any); ok {
				mergeConfigMapNonEmpty(cur, nested)
				continue
			}
		}
		if isEmptyConfigValue(v) {
			continue
		}
		dst[k] = v
	}
}

func isEmptyConfigValue(v any) bool {
	switch x := v.(type) {
	case nil:
		return true
	case string:
		return strings.TrimSpace(x) == ""
	}
	rv := reflect.ValueOf(v)
	switch rv.Kind() {
	case reflect.Slice, reflect.Array, reflect.Map:
		return rv.Len() == 0
	}
	return false
}

func validateBootstrap(c config.BootstrapConfig) error {
	if strings.TrimSpace(c.ConfigCenter.SocketPath) == "" {
		return fmt.Errorf("bootstrap.config_center.socket_path is required")
	}
	if strings.TrimSpace(c.Project.DefaultConfigFile) == "" {
		return fmt.Errorf("bootstrap.project.default_config_file is required")
	}
	return nil
}

func normalizeProject(c *config.ProjectConfig) {
	c.ServiceName = strings.TrimSpace(c.ServiceName)
	c.LogLevel = strings.TrimSpace(c.LogLevel)
	c.Paths.RunDir = strings.TrimSpace(c.Paths.RunDir)

	c.HTTP.ListenAddr = strings.TrimSpace(c.HTTP.ListenAddr)
	c.HTTP.ListenUnixSocket = strings.TrimSpace(c.HTTP.ListenUnixSocket)
	if c.HTTP.ListenUnixSocket != "" && !filepath.IsAbs(c.HTTP.ListenUnixSocket) {
		c.HTTP.ListenUnixSocket = filepath.Join(c.Paths.RunDir, c.HTTP.ListenUnixSocket)
	}
	c.Paths.StateRoot = strings.TrimSpace(c.Paths.StateRoot)
	c.Paths.DataRoot = strings.TrimSpace(c.Paths.DataRoot)
	c.Paths.ArtifactRoot = strings.TrimSpace(c.Paths.ArtifactRoot)
	c.Paths.RegistryStore = strings.TrimSpace(c.Paths.RegistryStore)
	c.Paths.WorkflowRoot = strings.TrimSpace(c.Paths.WorkflowRoot)
	c.Paths.PolicyRoot = strings.TrimSpace(c.Paths.PolicyRoot)
	c.Ingest.DefaultPipelineID = strings.TrimSpace(c.Ingest.DefaultPipelineID)
	c.Ingest.MetaOnlyPipelineID = strings.TrimSpace(c.Ingest.MetaOnlyPipelineID)
	c.Ingest.NATS.URL = strings.TrimSpace(c.Ingest.NATS.URL)
	c.Ingest.NATS.Stream = strings.TrimSpace(c.Ingest.NATS.Stream)
	c.Ingest.NATS.Subject = strings.TrimSpace(c.Ingest.NATS.Subject)
	c.Ingest.NATS.Durable = strings.TrimSpace(c.Ingest.NATS.Durable)
	c.Ingest.Completion.URL = strings.TrimSpace(c.Ingest.Completion.URL)
	c.Ingest.Completion.Stream = strings.TrimSpace(c.Ingest.Completion.Stream)
	c.Ingest.Completion.Subject = strings.TrimSpace(c.Ingest.Completion.Subject)
	c.Ingest.Completion.Durable = strings.TrimSpace(c.Ingest.Completion.Durable)
	c.Ingest.SeaweedSub.FilerAddress = strings.TrimSpace(c.Ingest.SeaweedSub.FilerAddress)
	c.Ingest.SeaweedSub.ClientName = strings.TrimSpace(c.Ingest.SeaweedSub.ClientName)
	c.Ingest.SeaweedSub.PathPrefix = strings.TrimSpace(c.Ingest.SeaweedSub.PathPrefix)
	c.Ingest.SeaweedSub.CheckpointPath = strings.TrimSpace(c.Ingest.SeaweedSub.CheckpointPath)
	for i := range c.Ingest.SeaweedSub.AllowedExts {
		ext := strings.ToLower(strings.TrimSpace(c.Ingest.SeaweedSub.AllowedExts[i]))
		if ext == "" {
			continue
		}
		if !strings.HasPrefix(ext, ".") {
			ext = "." + ext
		}
		c.Ingest.SeaweedSub.AllowedExts[i] = ext
	}
	for i := range c.Ingest.SeaweedSub.Directories {
		d := strings.TrimSpace(c.Ingest.SeaweedSub.Directories[i])
		if d == "" {
			continue
		}
		if !strings.HasPrefix(d, "/") {
			d = "/" + d
		}
		c.Ingest.SeaweedSub.Directories[i] = filepath.Clean(d)
	}
	for i := range c.Modules {
		c.Modules[i].SocketPath = strings.TrimSpace(c.Modules[i].SocketPath)
		if c.Modules[i].SocketPath != "" && !filepath.IsAbs(c.Modules[i].SocketPath) {
			c.Modules[i].SocketPath = filepath.Join(c.Paths.RunDir, c.Modules[i].SocketPath)
		}
	}
	c.Discovery.HeartbeatSubject = strings.TrimSpace(c.Discovery.HeartbeatSubject)
}

func validateProject(c config.ProjectConfig) error {
	var errs []string
	addRequired := func(cond bool, msg string) {
		if cond {
			errs = append(errs, msg)
		}
	}

	addRequired(c.ServiceName == "", "project.service_name is required")
	addRequired(c.LogLevel == "", "project.log_level is required")
	addRequired(strings.TrimSpace(c.HTTP.ListenAddr) == "" && strings.TrimSpace(c.HTTP.ListenUnixSocket) == "", "project.http.listen_addr or project.http.listen_unix_socket is required")
	addRequired(strings.TrimSpace(c.Paths.RunDir) == "", "project.paths.run_dir is required")
	addRequired(strings.TrimSpace(c.Paths.StateRoot) == "", "project.paths.state_root is required")
	addRequired(strings.TrimSpace(c.Paths.DataRoot) == "", "project.paths.data_root is required")
	addRequired(c.Ingest.MaxBytes <= 0, "project.ingest.max_bytes must be > 0")
	addRequired(c.Ingest.MaxEvents <= 0, "project.ingest.max_events must be > 0")
	addRequired(c.Ingest.QueueCapacity <= 0, "project.ingest.queue_capacity must be > 0")
	addRequired(c.Ingest.QueueWorkers <= 0, "project.ingest.queue_workers must be > 0")
	addRequired(strings.TrimSpace(c.Ingest.DefaultPipelineID) == "", "project.ingest.default_pipeline_id is required")
	addRequired(strings.TrimSpace(c.Ingest.MetaOnlyPipelineID) == "", "project.ingest.meta_only_pipeline_id is required")
	addRequired(strings.TrimSpace(c.Ingest.NATS.URL) == "", "project.ingest.nats.url is required")
	addRequired(strings.TrimSpace(c.Ingest.NATS.Stream) == "", "project.ingest.nats.stream is required")
	addRequired(strings.TrimSpace(c.Ingest.NATS.Subject) == "", "project.ingest.nats.subject is required")
	addRequired(strings.TrimSpace(c.Ingest.NATS.Durable) == "", "project.ingest.nats.durable is required")
	addRequired(strings.TrimSpace(c.Ingest.Completion.URL) == "", "project.ingest.completion.url is required")
	addRequired(strings.TrimSpace(c.Ingest.Completion.Stream) == "", "project.ingest.completion.stream is required")
	addRequired(strings.TrimSpace(c.Ingest.Completion.Subject) == "", "project.ingest.completion.subject is required")
	addRequired(strings.TrimSpace(c.Ingest.Completion.Durable) == "", "project.ingest.completion.durable is required")
	addRequired(strings.TrimSpace(c.Paths.WorkflowRoot) == "", "project.paths.workflow_root is required")
	addRequired(strings.TrimSpace(c.Paths.PolicyRoot) == "", "project.paths.policy_root is required")
	addRequired(strings.TrimSpace(c.Paths.RegistryStore) == "", "project.paths.registry_store is required")
	addRequired(len(c.Modules) == 0, "project.modules is required")
	addRequired(strings.TrimSpace(c.Discovery.HeartbeatSubject) == "", "project.discovery.heartbeat_subject is required")
	addRequired(c.Discovery.StaleAfterSec <= 0, "project.discovery.stale_after_sec must be > 0")

	if c.Ingest.SeaweedSub.Enabled {
		addRequired(strings.TrimSpace(c.Ingest.SeaweedSub.FilerAddress) == "", "project.ingest.seaweed_sub.filer_address is required when enabled")
		addRequired(strings.TrimSpace(c.Ingest.SeaweedSub.ClientName) == "", "project.ingest.seaweed_sub.client_name is required when enabled")
		addRequired(strings.TrimSpace(c.Ingest.SeaweedSub.PathPrefix) == "", "project.ingest.seaweed_sub.path_prefix is required when enabled")
		addRequired(len(c.Ingest.SeaweedSub.Directories) == 0, "project.ingest.seaweed_sub.directories is required when enabled")
		addRequired(strings.TrimSpace(c.Ingest.SeaweedSub.CheckpointPath) == "", "project.ingest.seaweed_sub.checkpoint_path is required when enabled")
		addRequired(c.Ingest.SeaweedSub.InitialBackfillSec <= 0, "project.ingest.seaweed_sub.initial_backfill_sec must be > 0 when enabled")
		addRequired(c.Ingest.SeaweedSub.FlushIntervalSec <= 0, "project.ingest.seaweed_sub.flush_interval_sec must be > 0 when enabled")
		addRequired(c.Ingest.SeaweedSub.ReconnectDelaySec <= 0, "project.ingest.seaweed_sub.reconnect_delay_sec must be > 0 when enabled")
		addRequired(c.Ingest.SeaweedSub.MaxVectorFileBytes <= 0, "project.ingest.seaweed_sub.max_vector_file_bytes must be > 0 when enabled")
		addRequired(len(c.Ingest.SeaweedSub.AllowedExts) == 0, "project.ingest.seaweed_sub.allowed_exts is required when enabled")
	}

	if len(errs) > 0 {
		return fmt.Errorf("project config invalid: %s", strings.Join(errs, "; "))
	}
	return nil
}

func applyGlobalHintsFromNasAllInOne(ctx context.Context, c *config.ProjectConfig, socketPath string, timeout time.Duration) {
	if c == nil {
		return
	}
	// whitelist global keys from nas_all_in_one (single bootstrap relationship)
	readFirst := func(keys ...string) string {
		for _, key := range keys {
			key = strings.TrimSpace(key)
			if key == "" {
				continue
			}
			v, ok, err := configcenter.FetchConfigKeyString(ctx, socketPath, key, timeout)
			if err == nil && ok {
				if s := strings.TrimSpace(v); s != "" {
					return s
				}
			}
		}
		return ""
	}
	applyGlobalHintsFromMap(c, map[string]string{
		// Prefer standardized NAS_* keys from root config center.
		"nas_run_dir":   readFirst("NAS_RUN_DIR", "nas_run_dir"),
		"nas_state_dir": readFirst("NAS_STATE_DIR", "nas_state_dir"),
		// Data root and artifacts root are global storage concepts; keep backward-compatible
		// lowercase keys if they exist in older deployments.
		"nas_weed_mount_host":      readFirst("NAS_DOCKER_DATA_DISK_MOUNT_TARGET", "nas_weed_mount_host"),
		"nas_index_artifacts_root": readFirst("NAS_STATE_DIR", "nas_index_artifacts_root"),
		"nas_nats_url":             readFirst("NAS_NATS_URL", "nas_nats_url"),
		"nas_seaweedfs_filer_url":  readFirst("NAS_SEAWEEDFS_FILER_URL"),
	})
}

func applyGlobalHintsFromMap(c *config.ProjectConfig, hints map[string]string) {
	if c == nil {
		return
	}
	if v := strings.TrimSpace(hints["nas_run_dir"]); v != "" && strings.TrimSpace(c.Paths.RunDir) == "" {
		c.Paths.RunDir = v
	}
	if v := strings.TrimSpace(hints["nas_state_dir"]); v != "" && strings.TrimSpace(c.Paths.StateRoot) == "" {
		c.Paths.StateRoot = v + "/mm-gateway"
	}
	if v := strings.TrimSpace(hints["nas_weed_mount_host"]); v != "" && strings.TrimSpace(c.Paths.DataRoot) == "" {
		c.Paths.DataRoot = v
	}
	if v := strings.TrimSpace(hints["nas_index_artifacts_root"]); v != "" && strings.TrimSpace(c.Paths.ArtifactRoot) == "" {
		c.Paths.ArtifactRoot = v + "/mm-gateway"
	}
	if v := strings.TrimSpace(hints["nas_nats_url"]); v != "" && strings.TrimSpace(c.Ingest.NATS.URL) == "" {
		c.Ingest.NATS.URL = v
		if strings.TrimSpace(c.Ingest.Completion.URL) == "" {
			c.Ingest.Completion.URL = v
		}
	}
	if c.Ingest.SeaweedSub.Enabled && strings.TrimSpace(c.Ingest.SeaweedSub.FilerAddress) == "" {
		if raw := strings.TrimSpace(hints["nas_seaweedfs_filer_url"]); raw != "" {
			c.Ingest.SeaweedSub.FilerAddress = normalizeSeaweedFilerAddress(raw)
		}
	}
}

func normalizeSeaweedFilerAddress(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	u, err := url.Parse(raw)
	if err == nil && u.Host != "" {
		return strings.TrimSpace(u.Host)
	}
	// Accept already-normalized host:port.
	raw = strings.TrimPrefix(raw, "http://")
	raw = strings.TrimPrefix(raw, "https://")
	return strings.TrimSpace(raw)
}
