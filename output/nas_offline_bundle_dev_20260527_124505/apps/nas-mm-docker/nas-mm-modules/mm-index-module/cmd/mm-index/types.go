package main

type Config struct {
	ConfigModule           string `json:"config_module"`
	ListenAddr             string `json:"listen_addr"`
	ListenUnixSocket       string `json:"listen_unix_socket"`
	DBPath                 string `json:"db_path"`
	GatewayConfigURL       string `json:"gateway_config_url"`
	RequestTimeoutMS       int    `json:"request_timeout_ms"`
	StorageBackend         string `json:"storage_backend"`
	QdrantURL              string `json:"qdrant_url"`
	QdrantAPIKey           string `json:"qdrant_api_key"`
	QdrantCollectionPrefix string `json:"qdrant_collection_prefix"`
	EmbeddingDim           int    `json:"embedding_dim"`
	SoftDeleteGraceSeconds int    `json:"soft_delete_grace_seconds"`
	AuditLogPath           string `json:"audit_log_path"`
	// Optional: same OpenAI-compatible /v1/embeddings as text-index / multimodal gateway (text input).
	EmbeddingsBaseURL string `json:"embeddings_base_url"`
	EmbeddingsAPIKey  string `json:"embeddings_api_key"`
	EmbeddingsModel   string `json:"embeddings_model"`
}

type InvokeRequest struct {
	Action string         `json:"action"`
	Input  map[string]any `json:"input"`
}

type InvokeResponse struct {
	OK     bool           `json:"ok"`
	Output map[string]any `json:"output,omitempty"`
	Error  string         `json:"error,omitempty"`
}

type Embedding struct {
	EmbeddingID  string    `json:"embedding_id"`
	SegmentID    string    `json:"segment_id"`
	AssetID      string    `json:"asset_id"`
	Collection   string    `json:"collection"`
	ModelVersion string    `json:"model_version"`
	Vector       []float64 `json:"vector"`
	ScoreHint    float64   `json:"score_hint"`
}

type qdrantUpsertItem struct {
	Embedding        Embedding
	OwnerUserID      string
	IsPublic         bool
	VisibilityTokens []string
	ACLEpoch         int64
	Cover            any
}

type Store struct {
	Assets         map[string]map[string]any `json:"assets"`
	Segments       map[string]map[string]any `json:"segments"`
	Embeddings     map[string]Embedding      `json:"embeddings"`
	ClusterMembers map[string][]string       `json:"cluster_members"`
	DeletedAssets  map[string]int64          `json:"deleted_assets"`
}

type storeResult struct {
	value any
	err   error
}

type storeCommand struct {
	mutate bool
	fn     func(*Store) (any, error)
	resp   chan storeResult
}
