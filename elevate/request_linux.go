package main

import (
	"bytes"
	"encoding/json"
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
	b, err := EncodeRequest(req)
	if err != nil {
		return nil, fmt.Errorf("the command is too long: the request is %d bytes, the limit is %d", encodedSize(req), MaxRequestBytes)
	}
	return b, nil
}

// encodedSize is the length of the canonical form of r, for the error message.
func encodedSize(r Request) int {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(r); err != nil {
		return 0
	}
	return buf.Len() - 1
}
