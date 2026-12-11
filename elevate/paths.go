//go:build linux

package main

import (
	"fmt"
	"io/fs"
	"path/filepath"
)

// fileInfo is what the path rule needs to know about one path.
type fileInfo struct {
	uid  uint32
	mode fs.FileMode
}

// posixPathRule is the path rule of a Linux node. It reads the machine through files.
type posixPathRule struct {
	files linuxFiles
}

// check checks that path and every folder above it, up to /, is owned by root and that neither the group nor
// others can write it. path must be absolute and free of links. The sticky bit does not excuse a writable folder:
// in a folder such as /tmp, any user can still put a file next to the program. The check runs from path upward, and
// the first failure is the error, so it names the deepest path that fails.
func (rule posixPathRule) check(path string) error {
	if !filepath.IsAbs(path) {
		return fmt.Errorf("%s is not an absolute path", path)
	}
	for p := filepath.Clean(path); ; p = filepath.Dir(p) {
		fi, err := rule.files.lstat(p)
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

// checkRequestFiles is check 9 of the design: the program is an executable file and the folder is a folder on this
// node. It has no effects, and its error texts are those of the ticket checks.
func (rule posixPathRule) checkRequestFiles(req Request) error {
	if fi, err := rule.files.stat(req.Argv[0]); err != nil || !fi.Mode().IsRegular() || fi.Mode().Perm()&0o111 == 0 {
		return refuse("argv[0] is not an executable file")
	}
	if fi, err := rule.files.stat(req.Cwd); err != nil || !fi.IsDir() {
		return refuse("cwd is not a folder")
	}
	return nil
}

// checkRequestPaths resolves the program and the working folder of the request, with every link resolved, and
// requires both to be reachable only through paths that root alone can write. It returns the two resolved paths. The
// caller must run the resolved program and change to the resolved folder, not the paths of the request: a link in a
// folder that a user can write could point to another target by the time of the exec.
func (rule posixPathRule) checkRequestPaths(req Request) (prog, cwd string, err error) {
	if len(req.Argv) == 0 || !filepath.IsAbs(req.Argv[0]) {
		if len(req.Argv) == 0 {
			return "", "", fmt.Errorf("program: argv is empty")
		}
		return "", "", fmt.Errorf("program: %q is not an absolute path", req.Argv[0])
	}
	if err := rule.checkRequestFiles(req); err != nil {
		return "", "", err
	}
	prog, err = rule.files.evalSymlinks(req.Argv[0])
	if err != nil {
		return "", "", fmt.Errorf("program: %v", err)
	}
	if err := rule.check(prog); err != nil {
		return "", "", fmt.Errorf("program: %v", err)
	}
	cwd, err = rule.files.evalSymlinks(req.Cwd)
	if err != nil {
		return "", "", fmt.Errorf("folder: %v", err)
	}
	if err := rule.check(cwd); err != nil {
		return "", "", fmt.Errorf("folder: %v", err)
	}
	return prog, cwd, nil
}
