// Package naspath holds canonical NAS runtime paths shared across services.
// File-gateway defaults live here; project.default.json must use the same basename (see project_default_guard_test.go).
package naspath

import (
	"path/filepath"
	"strings"
)

const (
	// DefaultRunDir is used when NAS_RUN_DIR is unset.
	DefaultRunDir = "/run/nas"
	// FileGatewaySocketBaseName is the unix socket filename under run_dir (not under mm/).
	FileGatewaySocketBaseName = "file-gateway.sock"
)

// FileGatewayListenUnixSocket returns the absolute path for nas-file-gateway's listen socket.
func FileGatewayListenUnixSocket(runDir string) string {
	if strings.TrimSpace(runDir) == "" {
		runDir = DefaultRunDir
	}
	return filepath.Join(strings.TrimSpace(runDir), FileGatewaySocketBaseName)
}
