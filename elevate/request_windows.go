package main

import (
	"errors"
	"fmt"
	"time"

	"golang.org/x/sys/windows"
)

// windowsRequests builds the requests of a Windows node. It reads the final paths through files.
type windowsRequests struct {
	files win32Files
}

// build returns the canonical version 2 request for opts. The command runs as SYSTEM in the System32 folder;
// --runas is refused.
func (requests windowsRequests) build(cfg Config, opts requestArgs, rnd string) ([]byte, error) {
	if opts.runas != "" {
		return nil, errors.New("--runas is not supported on Windows: the command runs as SYSTEM")
	}
	found, err := resolveProgramWindows(opts.argv[0], cfg.Path)
	if err != nil {
		return nil, err
	}
	prog, cwd, err := requests.finalRequestPaths(found)
	if err != nil {
		return nil, err
	}
	self, err := currentAccount()
	if err != nil {
		return nil, fmt.Errorf("cannot find the current user: %v", err)
	}
	req := RequestV2{
		V:       2,
		Node:    cfg.Node,
		User:    self,
		Runas:   runasSystem,
		Cwd:     cwd,
		Prog:    prog,
		Cmdline: joinCommandLine(prog, opts.argv[1:]),
		Rand:    rnd,
		Exp:     time.Now().Unix() + int64(opts.expires),
	}
	if err := req.Validate(time.Now()); err != nil {
		return nil, err
	}
	encoded, err := EncodeRequestV2(req)
	if err != nil {
		return nil, tooLongText(err)
	}
	return encoded, nil
}

// finalRequestPaths returns the final paths of the program and of the system folder, with links, junctions and short
// names resolved. The service runs only the final path that the owner approved, so the request must name it.
func (requests windowsRequests) finalRequestPaths(prog string) (string, string, error) {
	finalProg, err := requests.files.finalPath(prog)
	if err != nil {
		return "", "", fmt.Errorf("program: %w", err)
	}
	systemDir, err := requests.files.systemFolder()
	if err != nil {
		return "", "", fmt.Errorf("cannot find the System32 folder: %v", err)
	}
	cwd, err := requests.files.finalPath(systemDir)
	if err != nil {
		return "", "", fmt.Errorf("cannot find the System32 folder: %v", err)
	}
	return finalProg, cwd, nil
}

// currentAccount is the account of the process token as DOMAIN\name. For a local account, the domain is the
// computer name.
func currentAccount() (string, error) {
	tokenUser, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return "", err
	}
	name, domain, _, err := tokenUser.User.Sid.LookupAccount("")
	if err != nil {
		return "", err
	}
	return domain + `\` + name, nil
}
