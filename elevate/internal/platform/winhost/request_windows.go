package winhost

import (
	"errors"
	"fmt"
	"time"

	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/request"
	"golang.org/x/sys/windows"
)

// WindowsRequests builds the requests of a Windows node. It reads the final paths through Files.
type WindowsRequests struct {
	Files win32Files
}

// Build returns the canonical version 2 request for opts. The command runs as SYSTEM in the System32 folder;
// --runas is refused.
func (requests WindowsRequests) Build(cfg config.Config, opts request.Args, rnd string) ([]byte, error) {
	if opts.Runas != "" {
		return nil, errors.New("--runas is not supported on Windows: the command runs as SYSTEM")
	}
	found, err := resolveProgram(opts.Argv[0], cfg.Path)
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
	req := request.RequestV2{
		V:       2,
		Node:    cfg.Node,
		User:    self,
		Runas:   request.RunasSystem,
		Cwd:     cwd,
		Prog:    prog,
		Cmdline: joinCommandLine(prog, opts.Argv[1:]),
		Rand:    rnd,
		Exp:     time.Now().Unix() + int64(opts.Expires),
	}
	if err := req.Validate(time.Now()); err != nil {
		return nil, err
	}
	encoded, err := request.EncodeRequestV2(req)
	if err != nil {
		return nil, request.TooLongText(err)
	}
	return encoded, nil
}

// finalRequestPaths returns the final paths of the program and of the system folder, with links, junctions and short
// names resolved. The service runs only the final path that the owner approved, so the request must name it.
func (requests WindowsRequests) finalRequestPaths(prog string) (string, string, error) {
	finalProg, err := requests.Files.finalPath(prog)
	if err != nil {
		return "", "", fmt.Errorf("program: %w", err)
	}
	systemDir, err := requests.Files.systemFolder()
	if err != nil {
		return "", "", fmt.Errorf("cannot find the System32 folder: %v", err)
	}
	cwd, err := requests.Files.finalPath(systemDir)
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
