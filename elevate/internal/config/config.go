// Package config reads the configuration file of the helper and checks its owner. It also holds the caller, the admin
// SIDs of Windows and the fixed paths of the helper on a node.
package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/user"
	"regexp"
	"strconv"
)

// configError wraps an error of the file system or of the JSON decoder.
const configError = "config: %w"

// JWK is a pinned public key. Only P-256 keys are accepted.
type JWK struct {
	Kid string `json:"kid"`
	Kty string `json:"kty"`
	Crv string `json:"crv"`
	X   string `json:"x"`
	Y   string `json:"y"`
}

// Account is a session account of a Windows node: the accounts whose sessions may ask the elevate service.
type Account struct {
	Name string `json:"name"`
	SID  string `json:"sid"`
}

// Config is the node configuration, /etc/claude-rc/elevate.json on Linux and
// C:\ProgramData\claude-rc-elevate\elevate.json on Windows. It holds no secret.
type Config struct {
	Node      string    `json:"node"`
	Issuer    string    `json:"issuer"`
	ClientID  string    `json:"clientId"`
	Keys      []JWK     `json:"keys"`
	Approvers []string  `json:"approvers"`
	RunAs     []string  `json:"runAs"`
	Path      string    `json:"path"`
	Accounts  []Account `json:"accounts,omitempty"`
}

// LoadConfig reads the configuration file at path. It refuses a file that is
// not a regular file, that group or others can write, or (when the process
// runs as root) that root does not own.
func LoadConfig(path string) (Config, error) {
	file, err := os.Open(path)
	if err != nil {
		return Config{}, fmt.Errorf(configError, err)
	}
	defer func() { _ = file.Close() }()
	// Check the open file, not the path, so the file cannot change after the check.
	info, err := file.Stat()
	if err != nil {
		return Config{}, fmt.Errorf(configError, err)
	}
	if !info.Mode().IsRegular() {
		return Config{}, errors.New("config: not a regular file")
	}
	if err := checkConfigOwner(file, info); err != nil {
		return Config{}, err
	}
	data, err := io.ReadAll(io.LimitReader(file, 1<<20))
	if err != nil {
		return Config{}, fmt.Errorf(configError, err)
	}
	return parseConfig(data)
}

// parseConfig reads the JSON of the configuration and checks its fields.
func parseConfig(data []byte) (Config, error) {
	var cfg Config
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&cfg); err != nil {
		return Config{}, fmt.Errorf(configError, err)
	}
	if decoder.More() {
		return Config{}, errors.New("config: data after the JSON object")
	}
	if err := checkRequiredFields(cfg); err != nil {
		return Config{}, err
	}
	if err := checkAccounts(cfg.Accounts); err != nil {
		return Config{}, err
	}
	return cfg, nil
}

// checkRequiredFields refuses a configuration without a node, an issuer, a client ID or keys.
func checkRequiredFields(cfg Config) error {
	switch {
	case cfg.Node == "":
		return errors.New("config: node is empty")
	case cfg.Issuer == "":
		return errors.New("config: issuer is empty")
	case cfg.ClientID == "":
		return errors.New("config: clientId is empty")
	case len(cfg.Keys) == 0:
		return errors.New("config: keys is empty")
	}
	return nil
}

// sidForm is the text form of a SID: S-1, the authority, then one or more sub-authorities.
var sidForm = regexp.MustCompile(`^S-1-[0-9]+(-[0-9]+)+$`)

// checkAccounts refuses an account without a name or with a SID that is missing or of a bad form.
func checkAccounts(accounts []Account) error {
	for _, account := range accounts {
		switch {
		case account.Name == "":
			return errors.New("config: an account has no name")
		case account.SID == "":
			return fmt.Errorf("config: account %s has no SID", account.Name)
		case !sidForm.MatchString(account.SID):
			return fmt.Errorf("config: account %s has a SID of a bad form", account.Name)
		}
	}
	return nil
}

// Caller is the user that asks: on Linux the user that sudo names, on Windows the session account of the pipe client.
type Caller struct {
	User string
	UID  int
	// SID is the account SID of a Windows caller. It is empty on Linux.
	SID string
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
	account, err := lookup(name)
	if err != nil {
		return Caller{}, fmt.Errorf("caller: %w", err)
	}
	if account == nil || account.Uid != uidText {
		return Caller{}, errors.New("caller: SUDO_UID does not match the uid of SUDO_USER")
	}
	return Caller{User: name, UID: int(uid)}, nil
}
