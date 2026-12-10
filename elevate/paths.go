package main

import (
	"fmt"
	"io/fs"
	"path/filepath"
)

// fileInfo is what rootOnly needs to know about one path.
type fileInfo struct {
	uid  uint32
	mode fs.FileMode
}

// rootOnly checks that path and every folder above it, up to /, is owned by root and that neither the group nor
// others can write it. path must be absolute and free of links. The sticky bit does not excuse a writable folder:
// in a folder such as /tmp, any user can still put a file next to the program. The check runs from path upward, and
// the first failure is the error, so it names the deepest path that fails.
func rootOnly(path string, lstat func(string) (fileInfo, error)) error {
	if !filepath.IsAbs(path) {
		return fmt.Errorf("%s is not an absolute path", path)
	}
	for p := filepath.Clean(path); ; p = filepath.Dir(p) {
		fi, err := lstat(p)
		if err != nil {
			return err
		}
		reason := ""
		switch {
		case fi.uid != 0:
			reason = fmt.Sprintf("owner uid %d", fi.uid)
		case fi.mode.Perm()&0o002 != 0:
			reason = "others can write"
		case fi.mode.Perm()&0o020 != 0:
			reason = "group can write"
		}
		if reason != "" {
			return fmt.Errorf("%s can be written by a user other than root (%s)", p, reason)
		}
		if p == "/" {
			return nil
		}
	}
}

// osLstat is in owner_linux.go, and checkRequestPaths in run_linux.go.
