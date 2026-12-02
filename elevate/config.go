package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/user"
	"strconv"
	"syscall"
)

// JWK is a pinned public key. Only P-256 keys are accepted.
type JWK struct {
	Kid string `json:"kid"`
	Kty string `json:"kty"`
	Crv string `json:"crv"`
	X   string `json:"x"`
	Y   string `json:"y"`
}

// Config is the node configuration, /etc/claude-rc/elevate.json. It holds no secret.
type Config struct {
	Node      string   `json:"node"`
	Issuer    string   `json:"issuer"`
	ClientID  string   `json:"clientId"`
	Keys      []JWK    `json:"keys"`
	Approvers []string `json:"approvers"`
	RunAs     []string `json:"runAs"`
	Path      string   `json:"path"`
}

// LoadConfig reads the configuration file at path. It refuses a file that is
// not a regular file, that group or others can write, or (when the process
// runs as root) that root does not own.
func LoadConfig(path string) (Config, error) {
	f, err := os.Open(path)
	if err != nil {
		return Config{}, fmt.Errorf("config: %w", err)
	}
	defer f.Close()
	// Check the open file, not the path, so the file cannot change after the check.
	fi, err := f.Stat()
	if err != nil {
		return Config{}, fmt.Errorf("config: %w", err)
	}
	if !fi.Mode().IsRegular() {
		return Config{}, errors.New("config: not a regular file")
	}
	if fi.Mode().Perm()&0o022 != 0 {
		return Config{}, errors.New("config: file is writable by group or others")
	}
	if os.Getuid() == 0 {
		st, ok := fi.Sys().(*syscall.Stat_t)
		if !ok || st.Uid != 0 {
			return Config{}, errors.New("config: file is not owned by root")
		}
	}
	data, err := io.ReadAll(io.LimitReader(f, 1<<20))
	if err != nil {
		return Config{}, fmt.Errorf("config: %w", err)
	}
	var cfg Config
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&cfg); err != nil {
		return Config{}, fmt.Errorf("config: %w", err)
	}
	if dec.More() {
		return Config{}, errors.New("config: data after the JSON object")
	}
	switch {
	case cfg.Node == "":
		return Config{}, errors.New("config: node is empty")
	case cfg.Issuer == "":
		return Config{}, errors.New("config: issuer is empty")
	case cfg.ClientID == "":
		return Config{}, errors.New("config: clientId is empty")
	case len(cfg.Keys) == 0:
		return Config{}, errors.New("config: keys is empty")
	}
	return cfg, nil
}

// Caller is the user that sudo names.
type Caller struct {
	User string
	UID  int
}

// CallerFromEnv reads SUDO_USER and SUDO_UID. It refuses a missing user, a uid
// that is not a plain non-negative number, and a uid that differs from the
// passwd uid of the user.
func CallerFromEnv(getenv func(string) string, lookup func(string) (*user.User, error)) (Caller, error) {
	name := getenv("SUDO_USER")
	if name == "" {
		return Caller{}, errors.New("caller: SUDO_USER is not set")
	}
	uidText := getenv("SUDO_UID")
	uid, err := strconv.ParseUint(uidText, 10, 31)
	if err != nil || strconv.FormatUint(uid, 10) != uidText {
		return Caller{}, errors.New("caller: SUDO_UID is not a number")
	}
	u, err := lookup(name)
	if err != nil {
		return Caller{}, fmt.Errorf("caller: %w", err)
	}
	if u == nil || u.Uid != uidText {
		return Caller{}, errors.New("caller: SUDO_UID does not match the uid of SUDO_USER")
	}
	return Caller{User: name, UID: int(uid)}, nil
}
