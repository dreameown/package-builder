package seaweedsub

import (
	"context"
	"encoding/json"
	"fmt"
	"math/rand"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"nas-mm-gateway/internal/events"
	"nas-mm-gateway/internal/observability"

	"github.com/seaweedfs/seaweedfs/weed/pb"
	"github.com/seaweedfs/seaweedfs/weed/pb/filer_pb"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
)

type Config struct {
	FilerAddress       string
	ClientName         string
	PathPrefix         string
	Directories        []string
	DataRoot           string
	SinceNs            int64
	CheckpointPath     string
	InitialBackfillSec int
	FlushIntervalSec   int
	ReconnectDelaySec  int
	MaxVectorFileBytes int64
	AllowedExts        []string
}

type PublishFunc func(context.Context, events.IngestEvent) error

func Start(ctx context.Context, cfg Config, publish PublishFunc) {
	allowedExts := map[string]struct{}{}
	for _, ext := range cfg.AllowedExts {
		e := strings.ToLower(strings.TrimSpace(ext))
		if e == "" {
			continue
		}
		if !strings.HasPrefix(e, ".") {
			e = "." + e
		}
		allowedExts[e] = struct{}{}
	}
	reconnectDelay := time.Duration(maxInt(cfg.ReconnectDelaySec, 3)) * time.Second
	flushEvery := time.Duration(maxInt(cfg.FlushIntervalSec, 1)) * time.Second
	backfill := time.Duration(maxInt(cfg.InitialBackfillSec, 1)) * time.Second

	lastSinceNs := cfg.SinceNs
	if lastSinceNs <= 0 {
		if cp, err := loadCheckpointNs(cfg.CheckpointPath); err == nil && cp > 0 {
			lastSinceNs = cp
			observability.Infof("seaweedsub resume since_ns=%d checkpoint=%s", lastSinceNs, strings.TrimSpace(cfg.CheckpointPath))
		} else {
			lastSinceNs = time.Now().Add(-backfill).UnixNano()
			observability.Warnf("seaweedsub checkpoint missing; start from now-backfill since_ns=%d backfill=%s checkpoint=%s",
				lastSinceNs, backfill, strings.TrimSpace(cfg.CheckpointPath))
		}
	}
	if lastSinceNs <= 0 {
		// Hard safety: never start with 0 to avoid replaying entire history.
		lastSinceNs = time.Now().Add(-backfill).UnixNano()
	}
	lastFlushed := int64(0)
	dirty := false
	nextFlush := time.NewTicker(flushEvery)
	defer nextFlush.Stop()

	flush := func(force bool) {
		if strings.TrimSpace(cfg.CheckpointPath) == "" {
			return
		}
		if !force && !dirty {
			return
		}
		if lastSinceNs <= 0 || lastSinceNs == lastFlushed {
			dirty = false
			return
		}
		if err := saveCheckpointNs(cfg.CheckpointPath, lastSinceNs); err != nil {
			observability.Warnf("seaweedsub checkpoint save failed path=%s err=%v", cfg.CheckpointPath, err)
			return
		}
		lastFlushed = lastSinceNs
		dirty = false
	}

	for ctx.Err() == nil {
		err := pb.WithFilerClient(
			false,
			0,
			pb.ServerAddress(cfg.FilerAddress),
			grpc.WithTransportCredentials(insecure.NewCredentials()),
			func(client filer_pb.SeaweedFilerClient) error {
				req := &filer_pb.SubscribeMetadataRequest{
					ClientName:  cfg.ClientName,
					PathPrefix:  cfg.PathPrefix,
					Directories: cfg.Directories,
					SinceNs:     lastSinceNs,
					ClientId:    rand.Int31(),
				}
				observability.Infof("seaweedsub subscribe start filer=%s client=%s since_ns=%d dirs=%v prefix=%s",
					cfg.FilerAddress, cfg.ClientName, req.SinceNs, req.Directories, req.PathPrefix)
				stream, err := client.SubscribeMetadata(ctx, req)
				if err != nil {
					return err
				}
				for {
					resp, err := stream.Recv()
					if err != nil {
						return err
					}
					evs := toIngestEvents(resp, cfg.DataRoot, allowedExts, cfg.MaxVectorFileBytes)
					logSeaweedSubscribeNotification(resp, evs)
					for _, ev := range evs {
						if err := publish(ctx, ev); err != nil {
							observability.Warnf("seaweedsub publish failed path=%s err=%v", ev.Path, err)
							continue
						}
						observability.Debugf("seaweedsub published op=%s path=%s index_mode=%s", ev.Op, ev.Path, ev.IndexMode)
					}
					if resp.TsNs > 0 && resp.TsNs > lastSinceNs {
						lastSinceNs = resp.TsNs
						dirty = true
					}
					select {
					case <-nextFlush.C:
						flush(false)
					default:
					}
				}
			},
		)
		flush(true)
		if err != nil && ctx.Err() == nil {
			observability.Warnf("seaweedsub disconnected: %v, reconnect in %s", err, reconnectDelay)
		}
		select {
		case <-ctx.Done():
			flush(true)
			return
		case <-time.After(reconnectDelay):
		}
	}
}

// logSeaweedSubscribeNotification records raw Filer SubscribeMetadata shape vs derived ingest events.
// Debug: every notification. Info: only when at least one derived event is delete (default log level helps trace unwanted deletes).
func logSeaweedSubscribeNotification(resp *filer_pb.SubscribeMetadataResponse, evs []events.IngestEvent) {
	if resp == nil || resp.EventNotification == nil {
		return
	}
	en := resp.EventNotification
	dir := strings.TrimSpace(resp.Directory)
	newParent := strings.TrimSpace(en.NewParentPath)
	oldNil := en.OldEntry == nil
	newNil := en.NewEntry == nil
	oldName := ""
	newName := ""
	oldDir := false
	newDir := false
	if en.OldEntry != nil {
		oldName = en.OldEntry.Name
		oldDir = en.OldEntry.IsDirectory
	}
	if en.NewEntry != nil {
		newName = en.NewEntry.Name
		newDir = en.NewEntry.IsDirectory
	}
	var b strings.Builder
	for i, ev := range evs {
		if i > 0 {
			b.WriteString("; ")
		}
		fmt.Fprintf(&b, "%s@%s", ev.Op, ev.Path)
	}
	derived := b.String()
	if derived == "" {
		derived = "(none; dropped e.g. disallowed ext)"
	}
	msg := fmt.Sprintf("dir=%q new_parent=%q old_nil=%v new_nil=%v old_name=%q new_dir=%v new_name=%q new_dir=%v delete_chunks=%v ts_ns=%d -> %s",
		dir, newParent, oldNil, newNil, oldName, oldDir, newName, newDir, en.DeleteChunks, resp.TsNs, derived)
	observability.Debugf("seaweedsub.notify %s", msg)
	for _, ev := range evs {
		if ev.Op == events.OpDelete {
			observability.Infof("seaweedsub.notify delete %s", msg)
			return
		}
	}
}

func toIngestEvents(resp *filer_pb.SubscribeMetadataResponse, dataRoot string, allowedExts map[string]struct{}, maxVectorFileBytes int64) []events.IngestEvent {
	if resp == nil || resp.EventNotification == nil {
		return nil
	}
	en := resp.EventNotification
	newEntry := en.NewEntry
	oldEntry := en.OldEntry
	ts := time.Now().Unix()
	if resp.TsNs > 0 {
		ts = resp.TsNs / int64(time.Second)
	}
	out := make([]events.IngestEvent, 0, 2)

	buildEvent := func(dir string, ent *filer_pb.Entry, op events.FileOp) (events.IngestEvent, bool) {
		if ent == nil {
			return events.IngestEvent{}, false
		}
		p := joinDirAndName(dir, ent.Name)
		p = withDataRoot(dataRoot, p)
		if events.IsTrashPath(p) {
			return events.IngestEvent{}, false
		}
		ext := ""
		if !ent.IsDirectory {
			ext = strings.ToLower(filepath.Ext(p))
		}
		sizeBytes := int64(0)
		if ent.Attributes != nil {
			sizeBytes = int64(ent.Attributes.FileSize)
		}
		fileID := strings.TrimSpace(ent.GetName())
		ev := events.IngestEvent{
			FileID:    events.NormalizeFileID(fileID, p),
			Path:      p,
			Ext:       ext,
			Op:        op,
			Source:    events.SourceSeaweed,
			TS:        ts,
			SizeBytes: sizeBytes,
			IndexMode: "full",
		}
		// Keep directories in index state so folder paths do not disappear from
		// gateway visibility when all children are filtered out by extension.
		if ent.IsDirectory {
			ev.IndexMode = "directory"
			return ev, true
		}
		if op == events.OpDelete {
			return ev, true
		}
		if _, ok := allowedExts[ext]; !ok {
			return events.IngestEvent{}, false
		}
		if maxVectorFileBytes > 0 && sizeBytes > maxVectorFileBytes {
			ev.IndexMode = "meta_only"
		}
		return ev, true
	}

	if oldEntry != nil && newEntry != nil {
		oldDir := strings.TrimSpace(resp.Directory)
		newDir := strings.TrimSpace(en.NewParentPath)
		if newDir == "" {
			newDir = oldDir
		}
		oldPath := joinDirAndName(oldDir, oldEntry.Name)
		newPath := joinDirAndName(newDir, newEntry.Name)
		if oldPath != newPath {
			if ev, ok := buildEvent(oldDir, oldEntry, events.OpDelete); ok {
				out = append(out, ev)
			}
			if ev, ok := buildEvent(newDir, newEntry, events.OpUpsert); ok {
				out = append(out, ev)
			}
			return out
		}
		if ev, ok := buildEvent(newDir, newEntry, events.OpUpsert); ok {
			out = append(out, ev)
		}
		return out
	}
	if oldEntry != nil && newEntry == nil {
		if ev, ok := buildEvent(resp.Directory, oldEntry, events.OpDelete); ok {
			out = append(out, ev)
		}
		return out
	}
	if newEntry != nil {
		if ev, ok := buildEvent(resp.Directory, newEntry, events.OpUpsert); ok {
			out = append(out, ev)
		}
	}
	return out
}

func joinDirAndName(dir string, name string) string {
	d := strings.TrimSpace(dir)
	if d == "" {
		d = "/"
	}
	return path.Clean(path.Join(d, strings.TrimSpace(name)))
}

func withDataRoot(dataRoot string, relPath string) string {
	dr := strings.TrimSpace(dataRoot)
	rp := strings.TrimSpace(relPath)
	if dr == "" || rp == "" {
		return rp
	}
	if !strings.HasPrefix(dr, "/") {
		dr = "/" + dr
	}
	if strings.HasPrefix(rp, dr+"/") || rp == dr {
		return path.Clean(rp)
	}
	return path.Clean(dr + "/" + strings.TrimPrefix(rp, "/"))
}

func maxInt(a int, b int) int {
	if a > b {
		return a
	}
	return b
}

type checkpointFile struct {
	SinceNs   int64  `json:"since_ns"`
	UpdatedAt string `json:"updated_at"`
}

func loadCheckpointNs(p string) (int64, error) {
	p = strings.TrimSpace(p)
	if p == "" {
		return 0, fmt.Errorf("empty checkpoint path")
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		return 0, err
	}
	if len(raw) == 0 {
		return 0, fmt.Errorf("empty checkpoint file")
	}
	var cf checkpointFile
	if err := json.Unmarshal(raw, &cf); err != nil {
		return 0, err
	}
	return cf.SinceNs, nil
}

func saveCheckpointNs(p string, sinceNs int64) error {
	p = strings.TrimSpace(p)
	if p == "" {
		return fmt.Errorf("empty checkpoint path")
	}
	if sinceNs <= 0 {
		return fmt.Errorf("invalid since_ns=%d", sinceNs)
	}
	parent := filepath.Dir(p)
	if err := os.MkdirAll(parent, 0o755); err != nil {
		return err
	}
	tmp := p + ".tmp"
	raw, _ := json.MarshalIndent(checkpointFile{
		SinceNs:   sinceNs,
		UpdatedAt: time.Now().UTC().Format(time.RFC3339Nano),
	}, "", "  ")
	if err := os.WriteFile(tmp, raw, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, p)
}
