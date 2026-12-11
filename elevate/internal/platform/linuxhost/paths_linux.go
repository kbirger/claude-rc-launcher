package linuxhost

import (
	"fmt"
	"io/fs"
	"path/filepath"

	"github.com/claude-rc-launcher/elevate/internal/request"
	"github.com/claude-rc-launcher/elevate/internal/ticket"
)

// fileInfo is what the path rule needs to know about one path.
type fileInfo struct {
	uid  uint32
	mode fs.FileMode
}

// PosixPathRule is the path rule of a Linux node. It reads the machine through Files.
type PosixPathRule struct {
	Files linuxFiles
}

// check checks that path and every folder above it, up to /, is owned by root and that neither the group nor
// others can write it. path must be absolute and free of links. The sticky bit does not excuse a writable folder:
// in a folder such as /tmp, any user can still put a file next to the program. The check runs from path upward, and
// the first failure is the error, so it names the deepest path that fails.
func (rule PosixPathRule) check(path string) error {
	if !filepath.IsAbs(path) {
		return fmt.Errorf("%s is not an absolute path", path)
	}
	for current := filepath.Clean(path); ; current = filepath.Dir(current) {
		info, err := rule.Files.lstat(current)
		if err != nil {
			return err
		}
		if reason := notRootOnly(info); reason != "" {
			return fmt.Errorf("%s can be written by a user other than root (%s)", current, reason)
		}
		if current == "/" {
			return nil
		}
	}
}

// notRootOnly gives the reason why a user other than root can write the path of info, or "" when only root can.
func notRootOnly(info fileInfo) string {
	switch {
	case info.uid != 0:
		return fmt.Sprintf("owner uid %d", info.uid)
	case info.mode.Perm()&0o002 != 0:
		return "others can write"
	case info.mode.Perm()&0o020 != 0:
		return "group can write"
	}
	return ""
}

// checkRequestFiles is check 9 of the design: the program is an executable file and the folder is a folder on this
// node. It has no effects, and its error texts are those of the ticket checks.
func (rule PosixPathRule) checkRequestFiles(req request.Request) error {
	if info, err := rule.Files.stat(req.Argv[0]); err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0o111 == 0 {
		return ticket.Refuse("argv[0] is not an executable file")
	}
	if info, err := rule.Files.stat(req.Cwd); err != nil || !info.IsDir() {
		return ticket.Refuse("cwd is not a folder")
	}
	return nil
}

// checkProgramArg requires a program in argv, named by an absolute path.
func checkProgramArg(argv []string) error {
	if len(argv) == 0 {
		return fmt.Errorf("program: argv is empty")
	}
	if !filepath.IsAbs(argv[0]) {
		return fmt.Errorf("program: %q is not an absolute path", argv[0])
	}
	return nil
}

// resolveRootOnly resolves every link of path and requires the result to be reachable only through paths that root
// alone can write.
func (rule PosixPathRule) resolveRootOnly(path string) (string, error) {
	resolved, err := rule.Files.evalSymlinks(path)
	if err != nil {
		return "", err
	}
	if err := rule.check(resolved); err != nil {
		return "", err
	}
	return resolved, nil
}

// checkRequestPaths resolves the program and the working folder of the request, with every link resolved, and
// requires both to be reachable only through paths that root alone can write. It returns the two resolved paths. The
// caller must run the resolved program and change to the resolved folder, not the paths of the request: a link in a
// folder that a user can write could point to another target by the time of the exec.
func (rule PosixPathRule) checkRequestPaths(req request.Request) (prog, cwd string, err error) {
	if err := checkProgramArg(req.Argv); err != nil {
		return "", "", err
	}
	if err := rule.checkRequestFiles(req); err != nil {
		return "", "", err
	}
	prog, err = rule.resolveRootOnly(req.Argv[0])
	if err != nil {
		return "", "", fmt.Errorf("program: %v", err)
	}
	cwd, err = rule.resolveRootOnly(req.Cwd)
	if err != nil {
		return "", "", fmt.Errorf("folder: %v", err)
	}
	return prog, cwd, nil
}
