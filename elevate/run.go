package main

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// The run step of each platform is in run_linux.go and in the Windows files.

// auditArgMax is the longest argument that the audit line holds as text. rsyslog cuts a message at 8 KB by default,
// and a script can be 5.5 KB, so a longer argument goes into the line as its SHA-256 and its length. The approval page
// shows the same SHA-256 under each long argument, so the line can be matched with what the owner approved.
const auditArgMax = 256

// auditLine is the text of the syslog line of an approved command.
func auditLine(sub string, req Request) string {
	args := make([]string, len(req.Argv))
	for i, arg := range req.Argv {
		if len(arg) > auditArgMax {
			sum := sha256.Sum256([]byte(arg))
			arg = fmt.Sprintf("sha256:%s bytes:%d", hex.EncodeToString(sum[:]), len(arg))
		}
		args[i] = arg
	}
	cwd, _ := json.Marshal(req.Cwd)
	argv, _ := json.Marshal(args)
	return fmt.Sprintf("approved by %s: user=%s runas=%s cwd=%s argv=%s rand=%s",
		sub, req.User, req.Runas, cwd, argv, req.Rand)
}

// auditLineV2 is the audit record of an approved Windows request. The strings are JSON quoted, so a quote or a line
// break in the command line cannot fake another field. The Event Log takes a string of about 31 000 characters, and a
// request is at most 5632 bytes, so the command line stays whole.
func auditLineV2(sub string, req RequestV2) string {
	return fmt.Sprintf("approved by %s: user=%s runas=%s cwd=%s prog=%s cmdline=%s rand=%s",
		sub, quoteJSON(req.User), req.Runas, quoteJSON(req.Cwd), quoteJSON(req.Prog), quoteJSON(req.Cmdline), req.Rand)
}

// quoteJSON is s as a JSON string, with <, > and & kept as they are, because a command line often holds them.
func quoteJSON(s string) string {
	var buf strings.Builder
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(s) // a string always encodes
	return strings.TrimSuffix(buf.String(), "\n")
}

// tokenSubject reads sub from a token that CheckTicket has already verified.
func tokenSubject(token string) string {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return ""
	}
	b, err := base64.RawURLEncoding.Strict().DecodeString(parts[1])
	if err != nil {
		return ""
	}
	var c struct {
		Sub string `json:"sub"`
	}
	if json.Unmarshal(b, &c) != nil {
		return ""
	}
	return c.Sub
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
	for _, dir := range strings.Split(path, ":") {
		if !filepath.IsAbs(dir) {
			continue
		}
		if p := filepath.Join(dir, name); isExecutable(p) {
			return p, nil
		}
	}
	return "", notFound
}

func isExecutable(p string) bool {
	fi, err := os.Stat(p)
	return err == nil && fi.Mode().IsRegular() && fi.Mode().Perm()&0o111 != 0
}
