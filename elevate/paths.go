package main

import (
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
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

func osLstat(p string) (fileInfo, error) {
	st, err := os.Lstat(p)
	if err != nil {
		return fileInfo{}, err
	}
	sys, ok := st.Sys().(*syscall.Stat_t)
	if !ok {
		return fileInfo{}, fmt.Errorf("%s: cannot read the owner", p)
	}
	return fileInfo{uid: sys.Uid, mode: st.Mode()}, nil
}

// checkRequestPaths resolves the program and the working folder of the request, with every link resolved, and
// requires both to be reachable only through paths that root alone can write. It returns the two resolved paths. The
// caller must run the resolved program and change to the resolved folder, not the paths of the request: a link in a
// folder that a user can write could point to another target by the time of the exec.
func checkRequestPaths(req Request) (prog, cwd string, err error) {
	if len(req.Argv) == 0 || !filepath.IsAbs(req.Argv[0]) {
		if len(req.Argv) == 0 {
			return "", "", fmt.Errorf("program: argv is empty")
		}
		return "", "", fmt.Errorf("program: %q is not an absolute path", req.Argv[0])
	}
	prog, err = filepath.EvalSymlinks(req.Argv[0])
	if err != nil {
		return "", "", fmt.Errorf("program: %v", err)
	}
	if err := rootOnly(prog, osLstat); err != nil {
		return "", "", fmt.Errorf("program: %v", err)
	}
	cwd, err = filepath.EvalSymlinks(req.Cwd)
	if err != nil {
		return "", "", fmt.Errorf("folder: %v", err)
	}
	if err := rootOnly(cwd, osLstat); err != nil {
		return "", "", fmt.Errorf("folder: %v", err)
	}
	return prog, cwd, nil
}
