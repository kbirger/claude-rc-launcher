package main

import (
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

// EncodeRequestV2 returns the canonical bytes of request. It refuses a request of more than MaxRequestBytes with a
// *requestTooLongError.
func EncodeRequestV2(request RequestV2) ([]byte, error) {
	encoded, err := canonicalJSON(request)
	if err != nil {
		return nil, err
	}
	if err := limitRequest(encoded); err != nil {
		return nil, err
	}
	return encoded, nil
}

// DecodeRequestV2 parses raw and accepts it only when raw is the canonical form.
func DecodeRequestV2(raw []byte) (RequestV2, error) {
	return decodeCanonical(raw, EncodeRequestV2)
}

// header returns the fields that both request versions have.
func (request RequestV2) header() requestHeader {
	return requestHeader{V: request.V, Node: request.Node, User: request.User, Runas: request.Runas,
		Rand: request.Rand, Exp: request.Exp}
}

// Validate checks the fields of request against the time now. It does not look at the files of the node: the
// elevate service checks the program and the folder.
func (request RequestV2) Validate(now time.Time) error {
	if request.V != 2 {
		return fmt.Errorf("unsupported version %d", request.V)
	}
	if request.Runas != runasSystem {
		return errors.New("runas is not SYSTEM")
	}
	if err := checkProg(request.Prog); err != nil {
		return err
	}
	if !isWindowsAbs(request.Cwd) {
		return errors.New("cwd is not an absolute path")
	}
	if !cmdlineStartsWith(request.Cmdline, request.Prog) {
		return errors.New("cmdline does not start with prog")
	}
	return validateRandAndExpiry(request.Rand, request.Exp, now)
}

// auditLine is the audit record of an approved Windows request. The strings are JSON quoted, so a quote or a line
// break in the command line cannot fake another field. The Event Log takes a string of about 31 000 characters, and a
// request is at most 5632 bytes, so the command line stays whole.
func (request RequestV2) auditLine(subject string) string {
	return fmt.Sprintf("approved by %s: user=%s runas=%s cwd=%s prog=%s cmdline=%s rand=%s",
		subject, quoteJSON(request.User), request.Runas, quoteJSON(request.Cwd), quoteJSON(request.Prog),
		quoteJSON(request.Cmdline), request.Rand)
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
func isWindowsAbs(path string) bool {
	if !hasDriveRoot(path) || strings.Contains(path, "/") {
		return false
	}
	for _, part := range strings.Split(path[3:], `\`) {
		if part == "." || part == ".." {
			return false
		}
	}
	return true
}

// hasDriveRoot reports whether path starts with a drive letter, a colon and a backslash.
func hasDriveRoot(path string) bool {
	if len(path) < 3 || path[1] != ':' || path[2] != '\\' {
		return false
	}
	drive := path[0] | 0x20 // lower case
	return drive >= 'a' && drive <= 'z'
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
