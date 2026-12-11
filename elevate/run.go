package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// The run step of each platform is in run_linux.go and in the Windows files.

// resolveProgram finds name in the directories of path, which is a PATH
// string. A name with a slash must be absolute. Relative and empty PATH
// entries are skipped, so the current folder is never searched.
func resolveProgram(name, path string) (string, error) {
	notFound := fmt.Errorf("program not found: %s", name)
	if name == "" {
		return "", notFound
	}
	if strings.Contains(name, "/") {
		if filepath.IsAbs(name) && isExecutable(name) {
			return name, nil
		}
		return "", notFound
	}
	for _, dir := range strings.Split(path, ":") {
		if !filepath.IsAbs(dir) {
			continue
		}
		if p := filepath.Join(dir, name); isExecutable(p) {
			return p, nil
		}
	}
	return "", notFound
}

func isExecutable(p string) bool {
	fi, err := os.Stat(p)
	return err == nil && fi.Mode().IsRegular() && fi.Mode().Perm()&0o111 != 0
}
