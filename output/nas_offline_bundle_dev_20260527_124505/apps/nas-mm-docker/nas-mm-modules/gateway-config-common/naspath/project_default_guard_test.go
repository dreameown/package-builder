package naspath

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

// Ensures nas-mm-gateway project.default.json stays aligned with FileGatewaySocketBaseName (single source: naspath).
func TestProjectDefaultJSON_FileGatewayModuleUsesCanonicalBasename(t *testing.T) {
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	// .../nas-mm-modules/gateway-config-common/naspath -> server-data-service
	serverDataService := filepath.Clean(filepath.Join(filepath.Dir(thisFile), "..", "..", ".."))
	projectDefault := filepath.Join(serverDataService, "nas-mm-gateway", "configs", "project.default.json")
	raw, err := os.ReadFile(projectDefault)
	if err != nil {
		t.Skipf("skip: project.default.json not found (%s): %v", projectDefault, err)
	}
	var doc struct {
		Modules []struct {
			ID         string `json:"id"`
			SocketPath string `json:"socket_path"`
		} `json:"modules"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("decode project.default.json: %v", err)
	}
	for _, m := range doc.Modules {
		if m.ID == "file-gateway-module" {
			if m.SocketPath != FileGatewaySocketBaseName {
				t.Fatalf("file-gateway-module.socket_path=%q must equal naspath.FileGatewaySocketBaseName=%q (join with paths.run_dir)",
					m.SocketPath, FileGatewaySocketBaseName)
			}
			return
		}
	}
	t.Fatal("file-gateway-module not found in project.default.json")
}
