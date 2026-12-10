package main

import (
	"errors"
	"fmt"
	"time"

	"golang.org/x/sys/windows"
)

// buildRequest returns the canonical version 2 request for opts. The command runs as SYSTEM in the System32 folder;
// --runas is refused.
func buildRequest(cfg Config, opts requestArgs, rnd string) ([]byte, error) {
	if opts.runas != "" {
		return nil, errors.New("--runas is not supported on Windows: the command runs as SYSTEM")
	}
	prog, err := resolveProgramWindows(opts.argv[0], cfg.Path)
	if err != nil {
		return nil, err
	}
	self, err := currentAccount()
	if err != nil {
		return nil, fmt.Errorf("cannot find the current user: %v", err)
	}
	cwd, err := windows.GetSystemDirectory()
	if err != nil {
		return nil, fmt.Errorf("cannot find the System32 folder: %v", err)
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
	b, err := EncodeRequestV2(req)
	if err != nil {
		size := 0
		if all, err := encodeV2(req); err == nil {
			size = len(all)
		}
		return nil, fmt.Errorf("the command is too long: the request is %d bytes, the limit is %d", size, MaxRequestBytes)
	}
	return b, nil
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
