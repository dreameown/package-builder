package scheduler

import (
	"encoding/json"
	"os"
	"path/filepath"
)

type deadLetterStore struct {
	path string
}

func newDeadLetterStore(stateRoot string) *deadLetterStore {
	p := filepath.Join(stateRoot, "dead-letter-tasks.json")
	return &deadLetterStore{path: p}
}

func (s *deadLetterStore) load() ([]DeadLetterTask, error) {
	raw, err := os.ReadFile(s.path)
	if err != nil {
		if os.IsNotExist(err) {
			return []DeadLetterTask{}, nil
		}
		return nil, err
	}
	var out []DeadLetterTask
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func (s *deadLetterStore) save(items []DeadLetterTask) error {
	if err := os.MkdirAll(filepath.Dir(s.path), 0o755); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(items, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(s.path, raw, 0o644)
}
