package sqlitemaint

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"strings"
)

type Options struct {
	Mode                   string
	WALThresholdBytes      int64
	ReclaimThresholdBytes  int64
	FreelistRatioThreshold float64
	ForceCheckpoint        bool
	ForceVacuum            bool
	OptimizeFTS            bool
	FTSOptimizeSQL         string
}

type Stats struct {
	DBBytes         int64   `json:"db_bytes"`
	WALBytes        int64   `json:"wal_bytes"`
	SHMBytes        int64   `json:"shm_bytes"`
	PageSize        int64   `json:"page_size"`
	PageCount       int64   `json:"page_count"`
	FreelistCount   int64   `json:"freelist_count"`
	FreelistRatio   float64 `json:"freelist_ratio"`
	ReclaimableByte int64   `json:"reclaimable_bytes"`
}

type Result struct {
	Mode       string         `json:"mode"`
	Actions    []string       `json:"actions"`
	Before     Stats          `json:"before"`
	After      Stats          `json:"after"`
	Thresholds map[string]any `json:"thresholds"`
	Skipped    bool           `json:"skipped,omitempty"`
	SkipReason string         `json:"skip_reason,omitempty"`
}

func (r Result) Map() map[string]any {
	out := map[string]any{
		"mode":       r.Mode,
		"actions":    r.Actions,
		"before":     r.Before,
		"after":      r.After,
		"thresholds": r.Thresholds,
	}
	if r.Skipped {
		out["skipped"] = true
		out["skip_reason"] = r.SkipReason
	}
	return out
}

func Run(ctx context.Context, db *sql.DB, dbPath string, opts Options) (Result, error) {
	if db == nil {
		return Result{}, fmt.Errorf("sqlite db is not initialized")
	}
	mode := strings.ToLower(strings.TrimSpace(opts.Mode))
	if mode == "" {
		mode = "auto"
	}
	if mode != "auto" && mode != "light" && mode != "full" {
		return Result{}, fmt.Errorf("unsupported maintenance mode %q", mode)
	}
	if opts.WALThresholdBytes <= 0 {
		opts.WALThresholdBytes = 256 * 1024 * 1024
	}
	if opts.ReclaimThresholdBytes <= 0 {
		opts.ReclaimThresholdBytes = 200 * 1024 * 1024
	}
	if opts.FreelistRatioThreshold <= 0 {
		opts.FreelistRatioThreshold = 0.20
	}

	before := Collect(ctx, db, dbPath)
	runCheckpoint := mode != "auto" || before.WALBytes >= opts.WALThresholdBytes || opts.ForceCheckpoint
	runVacuum := mode == "full" || opts.ForceVacuum
	if mode == "auto" && before.FreelistRatio >= opts.FreelistRatioThreshold && before.ReclaimableByte >= opts.ReclaimThresholdBytes {
		runVacuum = true
	}
	runFTSOptimize := (mode == "full" || opts.OptimizeFTS) && strings.TrimSpace(opts.FTSOptimizeSQL) != ""

	actions := []string{}
	if runCheckpoint {
		if _, err := db.ExecContext(ctx, `PRAGMA wal_checkpoint(TRUNCATE)`); err != nil {
			return Result{}, fmt.Errorf("wal checkpoint failed: %w", err)
		}
		actions = append(actions, "wal_checkpoint_truncate")
	}
	if runFTSOptimize {
		if _, err := db.ExecContext(ctx, opts.FTSOptimizeSQL); err != nil {
			return Result{}, fmt.Errorf("fts optimize failed: %w", err)
		}
		actions = append(actions, "fts_optimize")
	}
	if runVacuum {
		if _, err := db.ExecContext(ctx, `VACUUM`); err != nil {
			return Result{}, fmt.Errorf("vacuum failed: %w", err)
		}
		actions = append(actions, "vacuum")
	}

	res := Result{
		Mode:    mode,
		Actions: actions,
		Before:  before,
		After:   Collect(ctx, db, dbPath),
		Thresholds: map[string]any{
			"wal_bytes":         opts.WALThresholdBytes,
			"reclaim_bytes":     opts.ReclaimThresholdBytes,
			"freelist_ratio":    opts.FreelistRatioThreshold,
			"external_cadence":  "Call this action on a low-frequency timer; auto mode decides whether work is needed.",
			"heavy_work_policy": "VACUUM runs only in full mode or when auto thresholds show meaningful reclaimable space.",
		},
	}
	if len(actions) == 0 {
		res.Skipped = true
		res.SkipReason = "below_thresholds"
	}
	return res, nil
}

func Collect(ctx context.Context, db *sql.DB, dbPath string) Stats {
	st := Stats{
		DBBytes:  fileSize(dbPath),
		WALBytes: fileSize(dbPath + "-wal"),
		SHMBytes: fileSize(dbPath + "-shm"),
	}
	_ = db.QueryRowContext(ctx, `PRAGMA page_size`).Scan(&st.PageSize)
	_ = db.QueryRowContext(ctx, `PRAGMA page_count`).Scan(&st.PageCount)
	_ = db.QueryRowContext(ctx, `PRAGMA freelist_count`).Scan(&st.FreelistCount)
	if st.PageCount > 0 {
		st.FreelistRatio = float64(st.FreelistCount) / float64(st.PageCount)
	}
	if st.PageSize > 0 && st.FreelistCount > 0 {
		st.ReclaimableByte = st.PageSize * st.FreelistCount
	}
	return st
}

func fileSize(path string) int64 {
	info, err := os.Stat(path)
	if err != nil {
		return 0
	}
	return info.Size()
}
