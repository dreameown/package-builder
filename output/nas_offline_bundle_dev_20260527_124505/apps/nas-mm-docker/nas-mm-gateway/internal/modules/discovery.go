package modules

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/nats-io/nats.go"
	"nas-mm-gateway/internal/observability"
)

type Heartbeat struct {
	ModuleID      string              `json:"module_id"`
	ModuleKind    string              `json:"module_kind"`
	SocketPath    string              `json:"socket_path,omitempty"`
	BaseURL       string              `json:"base_url"`
	TimeoutMS     int                 `json:"timeout_ms"`
	SchemaVersion string              `json:"schema_version"`
	TTLSeconds    int                 `json:"ttl_seconds"`
	Services      []ServiceCapability `json:"services"`
	Capabilities  map[string]any      `json:"capabilities,omitempty"`
}

func (h *Heartbeat) UnmarshalJSON(data []byte) error {
	type hbAlias struct {
		ModuleID      string              `json:"module_id"`
		ModuleKind    string              `json:"module_kind"`
		SocketPath    string              `json:"socket_path,omitempty"`
		BaseURL       string              `json:"base_url"`
		TimeoutMS     int                 `json:"timeout_ms"`
		SchemaVersion string              `json:"schema_version"`
		TTLSeconds    int                 `json:"ttl_seconds"`
		Services      []ServiceCapability `json:"services"`
		Capabilities  json.RawMessage     `json:"capabilities,omitempty"`
	}
	var aux hbAlias
	if err := json.Unmarshal(data, &aux); err != nil {
		return err
	}
	h.ModuleID = aux.ModuleID
	h.ModuleKind = aux.ModuleKind
	h.SocketPath = aux.SocketPath
	h.BaseURL = aux.BaseURL
	h.TimeoutMS = aux.TimeoutMS
	h.SchemaVersion = aux.SchemaVersion
	h.TTLSeconds = aux.TTLSeconds
	h.Services = aux.Services
	h.Capabilities = nil
	if len(aux.Capabilities) == 0 || string(aux.Capabilities) == "null" {
		return nil
	}
	var obj map[string]any
	if err := json.Unmarshal(aux.Capabilities, &obj); err == nil {
		h.Capabilities = obj
		return nil
	}
	var arr []any
	if err := json.Unmarshal(aux.Capabilities, &arr); err == nil {
		// Some modules publish list-shaped capabilities; normalize for store compatibility.
		h.Capabilities = map[string]any{"list": arr}
		return nil
	}
	return fmt.Errorf("invalid capabilities shape")
}

func StartHeartbeatWatcher(ctx context.Context, nc *nats.Conn, mgr *Manager, subject string) error {
	if nc == nil || mgr == nil {
		return nil
	}
	subject = strings.TrimSpace(subject)
	if subject == "" {
		subject = "nas.mm.modules.heartbeat.>"
	}
	_, err := nc.Subscribe(subject, func(msg *nats.Msg) {
		var hb Heartbeat
		if err := json.Unmarshal(msg.Data, &hb); err != nil {
			observability.Warnf("modules.discovery heartbeat decode failed subject=%s err=%v", msg.Subject, err)
			return
		}
		mod := Module{
			ID:            strings.TrimSpace(hb.ModuleID),
			Kind:          strings.TrimSpace(hb.ModuleKind),
			SocketPath:    strings.TrimSpace(hb.SocketPath),
			BaseURL:       strings.TrimSpace(hb.BaseURL),
			TimeoutMS:     hb.TimeoutMS,
			SchemaVersion: strings.TrimSpace(hb.SchemaVersion),
			Services:      hb.Services,
			Capabilities:  hb.Capabilities,
			TTLSeconds:    hb.TTLSeconds,
		}
		if mod.ID == "" {
			return
		}
		if _, err := mgr.MarkHeartbeat(mod); err != nil {
			observability.Warnf("modules.discovery heartbeat upsert failed module=%s err=%v", mod.ID, err)
		}
	})
	if err != nil {
		return err
	}
	observability.Infof("modules.discovery watch subject=%s", subject)
	go func() {
		<-ctx.Done()
		_ = nc.Flush()
	}()
	return nil
}

func StartStaleReaper(ctx context.Context, mgr *Manager, staleAfterSec int) {
	if mgr == nil {
		return
	}
	interval := 10 * time.Second
	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				staled, err := mgr.MarkStale(staleAfterSec)
				if err != nil {
					observability.Warnf("modules.discovery stale reaper failed err=%v", err)
					continue
				}
				for _, mod := range staled {
					observability.Warnf("modules.discovery stale module=%s last_seen=%d", mod.ID, mod.LastSeenAt)
				}
			}
		}
	}()
}
