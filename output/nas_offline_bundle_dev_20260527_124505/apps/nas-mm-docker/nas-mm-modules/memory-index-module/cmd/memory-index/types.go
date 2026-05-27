package main

type Config struct {
	ConfigModule           string   `json:"config_module"`
	ListenAddr             string   `json:"listen_addr"`
	ListenUnixSocket       string   `json:"listen_unix_socket"`
	GatewayConfigURL       string   `json:"gateway_config_url"`
	DBPath                 string   `json:"db_path"`
	RequestTimeoutMS       int      `json:"request_timeout_ms"`
	Backend                string   `json:"backend"`
	GraphitiBaseURL        string   `json:"graphiti_base_url"`
	GraphitiAPIKey         string   `json:"graphiti_api_key"`
	LLMChatURL             string   `json:"llm_chat_url"`
	LLMAPIKey              string   `json:"llm_api_key"`
	LLMChatModel           string   `json:"llm_chat_model"`
	ChatSummaryMaxMessages int      `json:"chat_summary_max_messages"`
	MaxEpisodeTextBytes    int      `json:"max_episode_text_bytes"`
	MaxSummaryBytes        int      `json:"max_summary_bytes"`
	SoftDeleteGraceSeconds int      `json:"soft_delete_grace_seconds"`
	HardDeleteBatchSize    int      `json:"hard_delete_batch_size"`
	ProcessChatEvents      bool     `json:"process_chat_events"`
	ProcessDocumentEvents  bool     `json:"process_document_events"`
	ProcessImageEvents     bool     `json:"process_image_events"`
	ProcessVideoEvents     bool     `json:"process_video_events"`
	DiscardLowValue        bool     `json:"discard_low_value"`
	MinTextChars           int      `json:"min_text_chars"`
	MaxFileSizeBytes       int64    `json:"max_file_size_bytes"`
	AllowedExts            []string `json:"allowed_exts"`
	DropPathKeywords       []string `json:"drop_path_keywords"`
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

type Decision struct {
	Process bool   `json:"process"`
	Reason  string `json:"reason"`
	Tier    string `json:"tier"`
	Kind    string `json:"kind"`
}
