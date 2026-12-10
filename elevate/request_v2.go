package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

// runasSystem is the only run-as value of a version 2 request.
const runasSystem = "SYSTEM"

// RequestV2 names one command to run as SYSTEM on a Windows node.
//
// Canonical form: JSON with the keys v, node, user, runas, cwd, prog, cmdline, rand, exp in this order, with no
// spaces, and the string rules of Request. "user" is the session account as COMPUTER\name. "cwd" is the System32
// folder. "cmdline" is the whole command line, program first, as the C runtime quotes it. The ticket binds the
// string; the elevate service never joins or splits it again.
type RequestV2 struct {
	V       int    `json:"v"`
	Node    string `json:"node"`
	User    string `json:"user"`
	Runas   string `json:"runas"`
	Cwd     string `json:"cwd"`
	Prog    string `json:"prog"`
	Cmdline string `json:"cmdline"`
	Rand    string `json:"rand"`
	Exp     int64  `json:"exp"`
}

// encodeV2 returns the canonical bytes of r with no size limit.
func encodeV2(r RequestV2) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(r); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

// EncodeRequestV2 returns the canonical bytes of r.
func EncodeRequestV2(r RequestV2) ([]byte, error) {
	b, err := encodeV2(r)
	if err != nil {
		return nil, err
	}
	if len(b) > MaxRequestBytes {
		return nil, fmt.Errorf("request is longer than %d bytes", MaxRequestBytes)
	}
	return b, nil
}

// DecodeRequestV2 parses b and accepts it only when b is the canonical form.
func DecodeRequestV2(b []byte) (RequestV2, error) {
	var r RequestV2
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&r); err != nil {
		return RequestV2{}, err
	}
	again, err := EncodeRequestV2(r)
	if err != nil {
		return RequestV2{}, err
	}
	if !bytes.Equal(again, b) {
		return RequestV2{}, errors.New("request is not in canonical form")
	}
	return r, nil
}

// Validate checks the fields of r against the time now. It does not look at the files of the node: the elevate
// service checks the program and the folder.
func (r RequestV2) Validate(now time.Time) error {
	if r.V != 2 {
		return fmt.Errorf("unsupported version %d", r.V)
	}
	if r.Runas != runasSystem {
		return errors.New("runas is not SYSTEM")
	}
	if err := checkProg(r.Prog); err != nil {
		return err
	}
	if !isWindowsAbs(r.Cwd) {
		return errors.New("cwd is not an absolute path")
	}
	if !cmdlineStartsWith(r.Cmdline, r.Prog) {
		return errors.New("cmdline does not start with prog")
	}
	rnd, err := base64.RawURLEncoding.DecodeString(r.Rand)
	if err != nil || len(rnd) != 16 {
		return errors.New("rand is not 16 bytes in base64url")
	}
	if r.Exp <= now.Unix() {
		return errors.New("request is expired")
	}
	if r.Exp > now.Unix()+maxLifetime {
		return fmt.Errorf("exp is more than %d seconds ahead", maxLifetime)
	}
	return nil
}

// checkProg accepts an absolute path to an .exe file. CreateProcess runs a .bat or .cmd file through cmd.exe without
// saying so, so the owner must see cmd.exe as the program instead.
func checkProg(prog string) error {
	if !isWindowsAbs(prog) {
		return errors.New("prog is not an absolute path")
	}
	lower := strings.ToLower(prog)
	if strings.HasSuffix(lower, ".bat") || strings.HasSuffix(lower, ".cmd") {
		return errors.New("prog is a batch file: name cmd.exe and pass the file with /c")
	}
	if !strings.HasSuffix(lower, ".exe") {
		return errors.New("prog is not an .exe file")
	}
	return nil
}

// isWindowsAbs accepts a path such as C:\Windows\System32: a drive letter, a colon, a backslash, no forward slash and
// no "." or ".." part. Device paths (\\?\, \\.\) and shares (\\server\share) are refused.
func isWindowsAbs(p string) bool {
	if len(p) < 3 || p[1] != ':' || p[2] != '\\' || strings.Contains(p, "/") {
		return false
	}
	drive := p[0] | 0x20 // lower case
	if drive < 'a' || drive > 'z' {
		return false
	}
	for _, part := range strings.Split(p[3:], `\`) {
		if part == "." || part == ".." {
			return false
		}
	}
	return true
}

// cmdlineStartsWith reports whether the first token of cmdline is prog, quoted as the C runtime rules quote a path.
// A Windows path holds no quote and an .exe path does not end in a backslash, so the path is quoted only when it
// holds a space or a tab.
func cmdlineStartsWith(cmdline, prog string) bool {
	first := prog
	if strings.ContainsAny(prog, " \t") {
		first = `"` + prog + `"`
	}
	return cmdline == first || strings.HasPrefix(cmdline, first+" ")
}
