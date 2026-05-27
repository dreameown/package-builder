package modules

import "time"

type State string

const (
	StateRegistered State = "registered"
	StateRunning    State = "running"
	StateStopped    State = "stopped"
	StateDegraded   State = "degraded"
	StateOffline    State = "offline"
	StateUnloaded   State = "unloaded"
)

type Module struct {
	ID             string              `json:"id"`
	Kind           string              `json:"kind"`
	SocketPath     string              `json:"socket_path,omitempty"`
	BaseURL        string              `json:"base_url"`
	TimeoutMS      int                 `json:"timeout_ms"`
	Enabled        bool                `json:"enabled"`
	State          State               `json:"state"`
	SchemaVersion  string              `json:"schema_version,omitempty"`
	Services       []ServiceCapability `json:"services,omitempty"`
	ServicesHash   string              `json:"services_hash,omitempty"`
	Capabilities   map[string]any      `json:"capabilities,omitempty"`
	CapabilitiesHash string            `json:"capabilities_hash,omitempty"`
	LastHealthOK   bool                `json:"last_health_ok"`
	LastError      string              `json:"last_error,omitempty"`
	AutoDiscovered bool                `json:"auto_discovered,omitempty"`
	TTLSeconds     int                 `json:"ttl_seconds,omitempty"`
	LastSeenAt     int64               `json:"last_seen_at,omitempty"`
	UpdatedAt      int64               `json:"updated_at"`
}

type StorePayload struct {
	Modules   []Module `json:"modules"`
	UpdatedAt int64    `json:"updated_at"`
}

type ServiceCapability struct {
	Service      string `json:"service"`
	Action       string `json:"action"`
	InputSchema  string `json:"input_schema,omitempty"`
	OutputSchema string `json:"output_schema,omitempty"`
}

func nowUnix() int64 { return time.Now().Unix() }
