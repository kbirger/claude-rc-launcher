package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"strings"
	"time"
)

// MaxRequestBytes is the largest canonical request, in bytes. The request travels in the authorize URL, because
// authentik 2026.8.4 accepts the authorization request only by GET. A test found the limit: when the owner is not
// signed in, authentik puts the query twice into its login redirect, and Django refuses a redirect of more than 16384
// characters. That allowed about 5900 bytes of request. 5632 bytes (5.5 KiB) leaves a margin for a longer host name.
const MaxRequestBytes = 5632

// maxLifetime is the longest time a request can live, in seconds.
const maxLifetime = 600

// Request names one command to run with elevated rights.
//
// Canonical form: JSON with the keys v, node, user, runas, cwd, argv, rand, exp
// in this order, with no spaces. Strings follow the escape rules of Go's
// encoding/json, except that HTML escaping is off, so "<", ">" and "&" stay as
// they are. The encoder adds a trailing newline and EncodeRequest trims it.
// "rand" is 16 bytes in base64url without padding. "exp" is Unix time in seconds.
//
// The shared test file testdata/vectors.json has this shape:
//
//	{ "now": <unix seconds>,
//	  "vectors": [ { "name", "requestJson", "valid", "error" } ] }
//
// Validate runs against "now". For an invalid vector, "error" is a text that
// the error message must contain. The TypeScript tests read the same file.
type Request struct {
	V     int      `json:"v"`
	Node  string   `json:"node"`
	User  string   `json:"user"`
	Runas string   `json:"runas"`
	Cwd   string   `json:"cwd"`
	Argv  []string `json:"argv"`
	Rand  string   `json:"rand"`
	Exp   int64    `json:"exp"`
}

// EncodeRequest returns the canonical bytes of request. It refuses a request of more than MaxRequestBytes with a
// *requestTooLongError.
func EncodeRequest(request Request) ([]byte, error) {
	encoded, err := canonicalJSON(request)
	if err != nil {
		return nil, err
	}
	if err := limitRequest(encoded); err != nil {
		return nil, err
	}
	return encoded, nil
}

// DecodeRequest parses raw and accepts it only when raw is the canonical form.
func DecodeRequest(raw []byte) (Request, error) {
	return decodeCanonical(raw, EncodeRequest)
}

// header returns the fields that both request versions have.
func (request Request) header() requestHeader {
	return requestHeader{V: request.V, Node: request.Node, User: request.User, Runas: request.Runas,
		Rand: request.Rand, Exp: request.Exp}
}

// Validate checks the fields of request against the time now.
func (request Request) Validate(now time.Time) error {
	if request.V != 1 {
		return fmt.Errorf("unsupported version %d", request.V)
	}
	if len(request.Argv) == 0 {
		return errors.New("argv is empty")
	}
	if !isAbs(request.Argv[0]) {
		return errors.New("argv[0] is not an absolute path")
	}
	if !isAbs(request.Cwd) {
		return errors.New("cwd is not an absolute path")
	}
	return validateRandAndExpiry(request.Rand, request.Exp, now)
}

// auditArgMax is the longest argument that the audit line holds as text. rsyslog cuts a message at 8 KB by default,
// and a script can be 5.5 KB, so a longer argument goes into the line as its SHA-256 and its length. The approval page
// shows the same SHA-256 under each long argument, so the line can be matched with what the owner approved.
const auditArgMax = 256

// auditLine is the text of the syslog line of an approved command.
func (request Request) auditLine(subject string) string {
	args := make([]string, len(request.Argv))
	for index, arg := range request.Argv {
		if len(arg) > auditArgMax {
			sum := sha256.Sum256([]byte(arg))
			arg = fmt.Sprintf("sha256:%s bytes:%d", hex.EncodeToString(sum[:]), len(arg))
		}
		args[index] = arg
	}
	cwd, _ := json.Marshal(request.Cwd)
	argv, _ := json.Marshal(args)
	return fmt.Sprintf("approved by %s: user=%s runas=%s cwd=%s argv=%s rand=%s",
		subject, request.User, request.Runas, cwd, argv, request.Rand)
}

func isAbs(name string) bool {
	return strings.HasPrefix(name, "/") && path.IsAbs(name)
}
