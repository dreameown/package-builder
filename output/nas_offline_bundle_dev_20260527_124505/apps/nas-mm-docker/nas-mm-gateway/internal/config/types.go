package config

type BootstrapConfig struct {
	ConfigCenter ConfigCenterBootstrap `json:"config_center"`
	Project      ProjectBootstrap      `json:"project"`
}

type ConfigCenterBootstrap struct {
	SocketPath string `json:"socket_path"`
	Module     string `json:"module"`
	TimeoutMS  int    `json:"timeout_ms"`
}

type ProjectBootstrap struct {
	DefaultConfigFile string `json:"default_config_file"`
	IndexConfigFile   string `json:"index_config_file"`
}

type ProjectConfig struct {
	ServiceName string            `json:"service_name"`
	LogLevel    string            `json:"log_level"`
	HTTP        HTTPConfig        `json:"http"`
	Ingest      IngestConfig      `json:"ingest"`
	Discovery   DiscoveryConfig   `json:"discovery"`
	Paths       PathConfig        `json:"paths"`
	Scheduler   SchedulerConfig   `json:"scheduler"`
	Modules     []ModuleRefConfig `json:"modules"`
}

type HTTPConfig struct {
	ListenAddr       string `json:"listen_addr"`
	ListenUnixSocket string `json:"listen_unix_socket"`
}

type PathConfig struct {
	RunDir        string `json:"run_dir"`
	StateRoot     string `json:"state_root"`
	DataRoot      string `json:"data_root"`
	ArtifactRoot  string `json:"artifact_root"`
	WorkflowRoot  string `json:"workflow_root"`
	PolicyRoot    string `json:"policy_root"`
	RegistryStore string `json:"registry_store"`
}

type SchedulerConfig struct {
	MaxGlobalConcurrency int                  `json:"max_global_concurrency"`
	RunTTLSeconds        int64                `json:"run_ttl_seconds"`
	MaxRunsKeep          int                  `json:"max_runs_keep"`
	DeadLetterMaxKeep    int                  `json:"dead_letter_max_keep"`
	Dispatch             DispatchPolicy       `json:"dispatch"`
	Deadline             DeadlinePolicy       `json:"deadline"`
	Admission            AdmissionPolicy      `json:"admission"`
	CircuitBreaker       CircuitBreakerPolicy `json:"circuit_breaker"`
}

type DispatchPolicy struct {
	PriorityRealtime  int `json:"priority_realtime"`
	PriorityDelayed   int `json:"priority_delayed"`
	PriorityScheduled int `json:"priority_scheduled"`
	AgingFactor       int `json:"aging_factor"`
	RetryBonus        int `json:"retry_bonus"`
	CostPenalty       int `json:"cost_penalty"`
}

type DeadlinePolicy struct {
	RequireProgressForExtension bool `json:"require_progress_for_extension"`
}

type AdmissionPolicy struct {
	Enable          bool `json:"enable"`
	MaxHeavyRunning int  `json:"max_heavy_running"`
	HeavyTimeoutMS  int  `json:"heavy_timeout_ms"`
}

type CircuitBreakerPolicy struct {
	Enable           bool `json:"enable"`
	FailureThreshold int  `json:"failure_threshold"`
	OpenSeconds      int  `json:"open_seconds"`
}

type IngestConfig struct {
	MaxBytes           int64            `json:"max_bytes"`
	MaxEvents          int              `json:"max_events"`
	QueueCapacity      int              `json:"queue_capacity"` // in-memory fallback only
	QueueWorkers       int              `json:"queue_workers"`  // in-memory fallback only
	DefaultPipelineID  string           `json:"default_pipeline_id"`
	MetaOnlyPipelineID string           `json:"meta_only_pipeline_id"`
	NATS               NATSIngestConfig `json:"nats"`
	Completion         NATSIngestConfig `json:"completion"`
	SeaweedSub         SeaweedSubConfig `json:"seaweed_sub"`
}

type NATSIngestConfig struct {
	URL            string `json:"url"`
	Stream         string `json:"stream"`
	Subject        string `json:"subject"`
	Durable        string `json:"durable"`
	AckWaitSec     int    `json:"ack_wait_sec"`
	MaxDeliver     int    `json:"max_deliver"`
	MaxAckPending  int    `json:"max_ack_pending"`
	PullBatch      int    `json:"pull_batch"`
	PullTimeoutSec int    `json:"pull_timeout_sec"`
}

type SeaweedSubConfig struct {
	Enabled            bool     `json:"enabled"`
	FilerAddress       string   `json:"filer_address"`
	ClientName         string   `json:"client_name"`
	PathPrefix         string   `json:"path_prefix"`
	Directories        []string `json:"directories"`
	SinceNs            int64    `json:"since_ns"`
	CheckpointPath     string   `json:"checkpoint_path"`
	InitialBackfillSec int      `json:"initial_backfill_sec"`
	FlushIntervalSec   int      `json:"flush_interval_sec"`
	ReconnectDelaySec  int      `json:"reconnect_delay_sec"`
	MaxVectorFileBytes int64    `json:"max_vector_file_bytes"`
	AllowedExts        []string `json:"allowed_exts"`
}

type DiscoveryConfig struct {
	EnableHeartbeatWatch bool   `json:"enable_heartbeat_watch"`
	HeartbeatSubject     string `json:"heartbeat_subject"`
	StaleAfterSec        int    `json:"stale_after_sec"`
}

type ModuleRefConfig struct {
	ID         string `json:"id"`
	Kind       string `json:"kind"`
	SocketPath string `json:"socket_path"`
	BaseURL    string `json:"base_url"`
	TimeoutMS  int    `json:"timeout_ms"`
	Enabled    bool   `json:"enabled"`
}

type PipelineRunRequest struct {
	PipelineID      string         `json:"pipeline_id"`
	Input           map[string]any `json:"input"`
	ScheduledAtUnix int64          `json:"scheduled_at_unix"`
}
