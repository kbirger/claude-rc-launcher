package main

import (
	"fmt"
	"os"
	"os/user"
	"strconv"
	"time"
)

// buildRequest returns the canonical version 1 request for opts.
func buildRequest(cfg Config, opts requestArgs, rnd string) ([]byte, error) {
	runas := opts.runas
	if runas == "" {
		runas = "root"
	}
	prog, err := resolveProgram(opts.argv[0], cfg.Path)
	if err != nil {
		return nil, err
	}
	argv := append([]string{prog}, opts.argv[1:]...)

	self, err := user.LookupId(strconv.Itoa(os.Getuid()))
	if err != nil {
		return nil, fmt.Errorf("cannot find the current user: %v", err)
	}
	req := Request{
		V:     1,
		Node:  cfg.Node,
		User:  self.Username,
		Runas: runas,
		// The command always runs in /. The folder of the session is not used: a session can write it.
		Cwd:  "/",
		Argv: argv,
		Rand: rnd,
		Exp:  time.Now().Unix() + int64(opts.expires),
	}
	if err := req.Validate(time.Now()); err != nil {
		return nil, err
	}
	encoded, err := EncodeRequest(req)
	if err != nil {
		return nil, tooLongText(err)
	}
	return encoded, nil
}
