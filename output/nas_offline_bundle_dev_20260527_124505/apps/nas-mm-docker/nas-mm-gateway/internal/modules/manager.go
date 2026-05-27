package modules

import (
	"fmt"
	"sort"
	"strings"
	"sync"

	"nas-mm-gateway/internal/config"
	"nas-mm-gateway/internal/observability"
)

type Manager struct {
	mu    sync.RWMutex
	store *FileStore
	byID  map[string]Module
}

func defaultServicesForModule(id string) []ServiceCapability {
	switch strings.TrimSpace(id) {
	case "mm-index-module":
		return []ServiceCapability{{Service: "search", Action: "mm.search"}}
	case "text-index-module":
		return []ServiceCapability{{Service: "search", Action: "text.search"}}
	default:
		return nil
	}
}

func NewManager(storePath string, defaults []config.ModuleRefConfig) (*Manager, error) {
	m := &Manager{
		store: NewFileStore(storePath),
		byID:  map[string]Module{},
	}
	persisted, err := m.store.Load()
	if err != nil {
		return nil, err
	}
	for _, item := range persisted {
		m.byID[item.ID] = item
	}
	for _, d := range defaults {
		id := strings.TrimSpace(d.ID)
		if id == "" {
			continue
		}
		if item, ok := m.byID[id]; ok {
			// Reconcile persisted registry with current gateway config.
			// This prevents stale runtime state from keeping configured modules disabled
			// after config/socket issues are fixed.
			item.ID = id
			item.Kind = strings.TrimSpace(d.Kind)
			item.SocketPath = strings.TrimSpace(d.SocketPath)
			item.BaseURL = strings.TrimSpace(d.BaseURL)
			if d.TimeoutMS > 0 {
				item.TimeoutMS = d.TimeoutMS
			}
			item.Enabled = d.Enabled
			if d.Enabled && (item.State == StateUnloaded || item.State == StateOffline) {
				item.State = StateRegistered
			}
			if len(item.Services) == 0 {
				item.Services = defaultServicesForModule(id)
			}
			item.UpdatedAt = nowUnix()
			m.byID[id] = item
			continue
		}
		m.byID[id] = Module{
			ID:         id,
			Kind:       strings.TrimSpace(d.Kind),
			SocketPath: strings.TrimSpace(d.SocketPath),
			BaseURL:    strings.TrimSpace(d.BaseURL),
			TimeoutMS:  d.TimeoutMS,
			Enabled:    d.Enabled,
			State:      StateRegistered,
			Services:   defaultServicesForModule(id),
			UpdatedAt:  nowUnix(),
		}
	}
	if err := m.persistLocked(); err != nil {
		return nil, err
	}
	return m, nil
}

func (m *Manager) List() []Module {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]Module, 0, len(m.byID))
	for _, item := range m.byID {
		out = append(out, item)
	}
	return out
}

func (m *Manager) Get(id string) (Module, bool) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	item, ok := m.byID[id]
	return item, ok
}

func (m *Manager) Delete(id string) (Module, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	item, ok := m.byID[id]
	if !ok {
		return Module{}, fmt.Errorf("module %s not found", id)
	}
	item.Enabled = false
	item.State = StateUnloaded
	item.UpdatedAt = nowUnix()
	delete(m.byID, id)
	if err := m.persistLocked(); err != nil {
		return Module{}, err
	}
	observability.Infof("module.delete id=%s", id)
	return item, nil
}

func (m *Manager) Upsert(mod Module) (Module, error) {
	id := strings.TrimSpace(mod.ID)
	if id == "" {
		return Module{}, fmt.Errorf("module id is required")
	}
	mod.ID = id
	mod.Kind = strings.TrimSpace(mod.Kind)
	mod.BaseURL = strings.TrimSpace(mod.BaseURL)
	mod.SocketPath = strings.TrimSpace(mod.SocketPath)
	mod.SchemaVersion = strings.TrimSpace(mod.SchemaVersion)
	if mod.TimeoutMS <= 0 {
		mod.TimeoutMS = 2000
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	prev, ok := m.byID[id]
	if !ok {
		mod.State = StateRegistered
	} else {
		mod.State = prev.State
		mod.LastHealthOK = prev.LastHealthOK
		if len(mod.Capabilities) == 0 {
			mod.Capabilities = prev.Capabilities
		}
		if len(mod.Services) == 0 {
			mod.Services = prev.Services
		}
		if mod.SchemaVersion == "" {
			mod.SchemaVersion = prev.SchemaVersion
		}
		if mod.TTLSeconds <= 0 {
			mod.TTLSeconds = prev.TTLSeconds
		}
		if mod.LastSeenAt <= 0 {
			mod.LastSeenAt = prev.LastSeenAt
		}
		mod.AutoDiscovered = mod.AutoDiscovered || prev.AutoDiscovered
	}
	mod.Services = normalizeServices(mod.Services)
	if len(mod.Services) == 0 {
		mod.Services = defaultServicesForModule(mod.ID)
	}
	mod.UpdatedAt = nowUnix()
	m.byID[id] = mod
	if err := m.persistLocked(); err != nil {
		return Module{}, err
	}
	// Heartbeat will upsert periodically; keep this log at debug level to avoid noisy output.
	observability.Debugf("module.upsert id=%s kind=%s enabled=%v base_url=%s", mod.ID, mod.Kind, mod.Enabled, mod.BaseURL)
	return mod, nil
}

func (m *Manager) MarkHeartbeat(mod Module) (Module, error) {
	if strings.TrimSpace(mod.ID) == "" {
		return Module{}, fmt.Errorf("module id is required")
	}
	if mod.TTLSeconds <= 0 {
		mod.TTLSeconds = 30
	}
	mod.ID = strings.TrimSpace(mod.ID)
	mod.Kind = strings.TrimSpace(mod.Kind)
	mod.SocketPath = strings.TrimSpace(mod.SocketPath)
	mod.BaseURL = strings.TrimSpace(mod.BaseURL)
	mod.SchemaVersion = strings.TrimSpace(mod.SchemaVersion)
	mod.ServicesHash = strings.TrimSpace(mod.ServicesHash)
	mod.CapabilitiesHash = strings.TrimSpace(mod.CapabilitiesHash)
	if mod.TimeoutMS <= 0 {
		mod.TimeoutMS = 2000
	}
	mod.Services = normalizeServices(mod.Services)
	if len(mod.Services) == 0 {
		mod.Services = defaultServicesForModule(mod.ID)
	}

	now := nowUnix()
	mod.AutoDiscovered = true
	mod.LastSeenAt = now
	mod.Enabled = true
	mod.State = StateRunning
	mod.UpdatedAt = now

	m.mu.Lock()
	defer m.mu.Unlock()
	prev, ok := m.byID[mod.ID]
	if ok {
		if mod.Kind == "" {
			mod.Kind = prev.Kind
		}
		if mod.SocketPath == "" {
			mod.SocketPath = prev.SocketPath
		}
		if mod.BaseURL == "" {
			mod.BaseURL = prev.BaseURL
		}
		if mod.TimeoutMS <= 0 {
			mod.TimeoutMS = prev.TimeoutMS
		}
		if mod.SchemaVersion == "" {
			mod.SchemaVersion = prev.SchemaVersion
		}
		if mod.TTLSeconds <= 0 {
			mod.TTLSeconds = prev.TTLSeconds
		}
		mod.LastHealthOK = prev.LastHealthOK
		mod.AutoDiscovered = true
		if mod.ServicesHash == "" {
			mod.ServicesHash = prev.ServicesHash
		}
		if mod.CapabilitiesHash == "" {
			mod.CapabilitiesHash = prev.CapabilitiesHash
		}
		servicesChanged := len(mod.Services) > 0 && (len(prev.Services) == 0 || mod.ServicesHash == "" || mod.ServicesHash != prev.ServicesHash)
		if !servicesChanged {
			mod.Services = prev.Services
		}
		capsChanged := len(mod.Capabilities) > 0 && (len(prev.Capabilities) == 0 || mod.CapabilitiesHash == "" || mod.CapabilitiesHash != prev.CapabilitiesHash)
		if !capsChanged {
			mod.Capabilities = prev.Capabilities
		}

		shouldPersist := false
		if prev.State != mod.State || prev.Enabled != mod.Enabled {
			shouldPersist = true
		}
		if prev.Kind != mod.Kind || prev.SocketPath != mod.SocketPath || prev.BaseURL != mod.BaseURL ||
			prev.TimeoutMS != mod.TimeoutMS || prev.SchemaVersion != mod.SchemaVersion || prev.TTLSeconds != mod.TTLSeconds {
			shouldPersist = true
		}
		if prev.ServicesHash != mod.ServicesHash || prev.CapabilitiesHash != mod.CapabilitiesHash {
			shouldPersist = true
		}
		if servicesChanged || capsChanged {
			shouldPersist = true
		}
		if prev.LastError != "" {
			// Persist stale->running recovery once to clear error in store.
			mod.LastError = ""
			shouldPersist = true
		} else {
			mod.LastError = prev.LastError
		}

		m.byID[mod.ID] = mod
		if shouldPersist {
			if err := m.persistLocked(); err != nil {
				return Module{}, err
			}
		}
		return mod, nil
	}

	m.byID[mod.ID] = mod
	if err := m.persistLocked(); err != nil {
		return Module{}, err
	}
	return mod, nil
}

func (m *Manager) MarkStale(staleAfterSec int) ([]Module, error) {
	if staleAfterSec <= 0 {
		staleAfterSec = 90
	}
	// Auto-discovered modules that stay stale for a long time should be
	// evicted from registry to avoid polluting /v1/modules observability.
	// Use a conservative threshold: max(10x stale window, 1 hour).
	purgeAfterSec := staleAfterSec * 10
	if purgeAfterSec < 3600 {
		purgeAfterSec = 3600
	}
	now := nowUnix()
	m.mu.Lock()
	defer m.mu.Unlock()
	changed := []Module{}
	for id, item := range m.byID {
		if !item.AutoDiscovered || item.LastSeenAt <= 0 {
			continue
		}
		if now-item.LastSeenAt <= int64(staleAfterSec) {
			continue
		}
		if item.State == StateOffline && !item.Enabled {
			continue
		}
		item.State = StateOffline
		item.Enabled = false
		item.LastError = "heartbeat stale"
		item.UpdatedAt = now
		m.byID[id] = item
		changed = append(changed, item)

		// Remove only long-stale auto-discovered entries. Static configured
		// modules are kept in registry and reconciled from config at restart.
		if item.AutoDiscovered && item.LastSeenAt > 0 && now-item.LastSeenAt > int64(purgeAfterSec) {
			delete(m.byID, id)
		}
	}
	if len(changed) > 0 {
		if err := m.persistLocked(); err != nil {
			return nil, err
		}
	}
	return changed, nil
}

func (m *Manager) FindByService(service string) []Module {
	service = strings.TrimSpace(service)
	if service == "" {
		return nil
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]Module, 0)
	for _, mod := range m.byID {
		if !mod.Enabled {
			continue
		}
		for _, svc := range mod.Services {
			if svc.Service == service {
				out = append(out, mod)
				break
			}
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

func (m *Manager) ResolveServiceAction(service string, action string) (Module, string, bool) {
	service = strings.TrimSpace(service)
	action = strings.TrimSpace(action)
	if service == "" {
		return Module{}, "", false
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	for _, mod := range m.byID {
		if !mod.Enabled {
			continue
		}
		for _, svc := range mod.Services {
			if svc.Service != service {
				continue
			}
			if action == "" || svc.Action == action {
				resolved := svc.Action
				if action != "" {
					resolved = action
				}
				return mod, resolved, true
			}
		}
	}
	return Module{}, "", false
}

func normalizeServices(in []ServiceCapability) []ServiceCapability {
	if len(in) == 0 {
		return nil
	}
	out := make([]ServiceCapability, 0, len(in))
	seen := map[string]struct{}{}
	for _, svc := range in {
		svc.Service = strings.TrimSpace(svc.Service)
		svc.Action = strings.TrimSpace(svc.Action)
		svc.InputSchema = strings.TrimSpace(svc.InputSchema)
		svc.OutputSchema = strings.TrimSpace(svc.OutputSchema)
		if svc.Service == "" || svc.Action == "" {
			continue
		}
		k := svc.Service + "@" + svc.Action
		if _, ok := seen[k]; ok {
			continue
		}
		seen[k] = struct{}{}
		out = append(out, svc)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Service == out[j].Service {
			return out[i].Action < out[j].Action
		}
		return out[i].Service < out[j].Service
	})
	return out
}

func (m *Manager) Activate(id string) (Module, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	item, ok := m.byID[id]
	if !ok {
		return Module{}, fmt.Errorf("module %s not found", id)
	}
	item.Enabled = true
	item.State = StateRunning
	item.UpdatedAt = nowUnix()
	m.byID[id] = item
	if err := m.persistLocked(); err != nil {
		return Module{}, err
	}
	observability.Infof("module.activate id=%s", id)
	return item, nil
}

func (m *Manager) Deactivate(id string) (Module, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	item, ok := m.byID[id]
	if !ok {
		return Module{}, fmt.Errorf("module %s not found", id)
	}
	item.Enabled = false
	item.State = StateStopped
	item.UpdatedAt = nowUnix()
	m.byID[id] = item
	if err := m.persistLocked(); err != nil {
		return Module{}, err
	}
	observability.Infof("module.deactivate id=%s", id)
	return item, nil
}

func (m *Manager) Refresh(id string) (Module, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	item, ok := m.byID[id]
	if !ok {
		return Module{}, fmt.Errorf("module %s not found", id)
	}
	okHealth, healthErr := func() (bool, string) {
		if strings.TrimSpace(item.SocketPath) != "" {
			return checkHealthUDS(item.SocketPath, item.TimeoutMS)
		}
		return checkHealth(item.BaseURL, item.TimeoutMS)
	}()
	item.LastHealthOK = okHealth
	if !okHealth {
		item.State = StateOffline
		item.LastError = healthErr
	} else {
		item.State = StateRunning
		item.LastError = ""
		caps, err := func() (map[string]any, error) {
			if strings.TrimSpace(item.SocketPath) != "" {
				return fetchCapabilitiesUDS(item.SocketPath, item.TimeoutMS)
			}
			return fetchCapabilities(item.BaseURL, item.TimeoutMS)
		}()
		if err != nil {
			item.State = StateDegraded
			item.LastError = err.Error()
		} else {
			item.Capabilities = caps
			applyDescriptorFields(&item, caps)
		}
	}
	item.UpdatedAt = nowUnix()
	m.byID[id] = item
	if err := m.persistLocked(); err != nil {
		return Module{}, err
	}
	observability.Debugf("module.refresh id=%s state=%s health_ok=%v err=%s", id, item.State, item.LastHealthOK, item.LastError)
	return item, nil
}

func (m *Manager) persistLocked() error {
	items := make([]Module, 0, len(m.byID))
	for _, it := range m.byID {
		items = append(items, it)
	}
	return m.store.Save(items)
}
