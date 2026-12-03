package main

import (
	"bytes"
	"encoding/base64"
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

// EncodeRequest returns the canonical bytes of r.
func EncodeRequest(r Request) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(r); err != nil {
		return nil, err
	}
	b := bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
	if len(b) > MaxRequestBytes {
		return nil, fmt.Errorf("request is longer than %d bytes", MaxRequestBytes)
	}
	return b, nil
}

// DecodeRequest parses b and accepts it only when b is the canonical form.
func DecodeRequest(b []byte) (Request, error) {
	var r Request
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&r); err != nil {
		return Request{}, err
	}
	again, err := EncodeRequest(r)
	if err != nil {
		return Request{}, err
	}
	if !bytes.Equal(again, b) {
		return Request{}, errors.New("request is not in canonical form")
	}
	return r, nil
}

// Validate checks the fields of r against the time now.
func (r Request) Validate(now time.Time) error {
	if r.V != 1 {
		return fmt.Errorf("unsupported version %d", r.V)
	}
	if len(r.Argv) == 0 {
		return errors.New("argv is empty")
	}
	if !isAbs(r.Argv[0]) {
		return errors.New("argv[0] is not an absolute path")
	}
	if !isAbs(r.Cwd) {
		return errors.New("cwd is not an absolute path")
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

func isAbs(p string) bool {
	return strings.HasPrefix(p, "/") && path.IsAbs(p)
}
