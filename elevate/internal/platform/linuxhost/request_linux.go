package linuxhost

import (
	"fmt"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/request"
)

// BuildRequest returns the canonical version 1 request for opts.
func BuildRequest(cfg config.Config, opts request.Args, rnd string) ([]byte, error) {
	runas := opts.Runas
	if runas == "" {
		runas = "root"
	}
	prog, err := resolveProgram(opts.Argv[0], cfg.Path)
	if err != nil {
		return nil, err
	}
	argv := append([]string{prog}, opts.Argv[1:]...)

	self, err := user.LookupId(strconv.Itoa(os.Getuid()))
	if err != nil {
		return nil, fmt.Errorf("cannot find the current user: %v", err)
	}
	req := request.Request{
		V:     1,
		Node:  cfg.Node,
		User:  self.Username,
		Runas: runas,
		// The command always runs in /. The folder of the session is not used: a session can write it.
		Cwd:  "/",
		Argv: argv,
		Rand: rnd,
		Exp:  time.Now().Unix() + int64(opts.Expires),
	}
	if err := req.Validate(time.Now()); err != nil {
		return nil, err
	}
	encoded, err := request.EncodeRequest(req)
	if err != nil {
		return nil, request.TooLongText(err)
	}
	return encoded, nil
}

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
	if found := searchPath(name, path); found != "" {
		return found, nil
	}
	return "", notFound
}

// searchPath gives the first executable file name in the absolute folders of path, or "" when there is none.
func searchPath(name, path string) string {
	for _, dir := range strings.Split(path, ":") {
		if !filepath.IsAbs(dir) {
			continue
		}
		if candidate := filepath.Join(dir, name); isExecutable(candidate) {
			return candidate
		}
	}
	return ""
}

func isExecutable(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular() && info.Mode().Perm()&0o111 != 0
}
