package indexstate

import (
	"encoding/json"
	"strings"
	"time"

	"nas-mm-gateway/internal/events"
	"nas-mm-gateway/internal/observability"
	"nas-mm-gateway/internal/scheduler"
)

type Syncer struct {
	store      *Store
	scheduler  *scheduler.Engine
	lastDigest map[string]string
}

func NewSyncer(st *Store, sch *scheduler.Engine) *Syncer {
	return &Syncer{
		store:      st,
		scheduler:  sch,
		lastDigest: map[string]string{},
	}
}

func (s *Syncer) Start(stop <-chan struct{}) {
	go func() {
		t := time.NewTicker(2 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-stop:
				return
			case <-t.C:
				s.syncOnce()
			}
		}
	}()
}

func (s *Syncer) syncOnce() {
	runs := s.scheduler.ListRuns()
	for _, run := range runs {
		if run == nil {
			continue
		}
		fileID, hintPath, ok := readRunFileKey(run.Input)
		if !ok {
			continue
		}
		_ = s.store.EnsurePathHint(fileID, hintPath)
		_ = s.store.AddRunID(fileID, run.ID)
		for _, task := range run.Tasks {
			if task == nil {
				continue
			}
			st := NodeState{
				NodeID:         task.NodeID,
				Status:         task.Status,
				Attempts:       task.Attempts,
				Error:          task.Error,
				SkipReason:     task.SkipReason,
				StartedAtUnix:  task.StartedAtUnix,
				FinishedAtUnix: task.FinishedAtUnix,
				Output:         toStringAnyMap(task.Output),
			}
			key := run.ID + ":" + task.NodeID
			digest := digestNode(st)
			if s.lastDigest[key] == digest {
				continue
			}
			s.lastDigest[key] = digest
			if err := s.store.UpsertNodeState(fileID, st); err != nil {
				observability.Warnf("indexstate.sync node upsert failed file_id=%s run=%s node=%s err=%v", fileID, run.ID, task.NodeID, err)
			}
		}
	}
}

func readRunFileKey(input map[string]any) (fileID string, storagePath string, ok bool) {
	file, _ := input["file"].(map[string]any)
	if file == nil {
		return "", "", false
	}
	logical, _ := file["path"].(string)
	abs, _ := file["abs_path"].(string)
	storagePath = strings.TrimSpace(abs)
	if storagePath == "" {
		storagePath = strings.TrimSpace(logical)
	}
	id, _ := file["id"].(string)
	id = events.NormalizeFileID(id, storagePath)
	if strings.TrimSpace(id) == "" {
		return "", "", false
	}
	return id, storagePath, true
}

func toStringAnyMap(in map[string]any) map[string]interface{} {
	if in == nil {
		return nil
	}
	out := make(map[string]interface{}, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

func digestNode(st NodeState) string {
	raw, _ := json.Marshal(st)
	return string(raw)
}
