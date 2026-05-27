package localfs

import (
	"os"
	"path/filepath"
	"strings"
)

func PathWithinRoot(root, name string) (string, bool) {
	root = strings.TrimSpace(root)
	name = strings.TrimSpace(name)
	if root == "" || name == "" {
		return "", false
	}
	rootAbs, err := filepath.Abs(root)
	if err != nil {
		return "", false
	}
	var full string
	if filepath.IsAbs(name) {
		full = name
	} else {
		full = filepath.Join(rootAbs, filepath.FromSlash(name))
	}
	fullAbs, err := filepath.Abs(full)
	if err != nil {
		return "", false
	}
	rel, err := filepath.Rel(rootAbs, fullAbs)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", false
	}
	return fullAbs, true
}

func RemoveWithinRoot(root, name string) bool {
	full, ok := PathWithinRoot(root, name)
	if !ok {
		return false
	}
	return os.Remove(full) == nil
}
