//go:build linux

// The version 1 ticket and config checks are Linux only. The test signer is in package tickettest.

package ticket

import (
	"errors"
	"os"
	"os/user"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/request"
	"github.com/claude-rc-launcher/elevate/internal/ticket/tickettest"
)

func TestCheckTicketValid(t *testing.T) {
	key := tickettest.NewKey(t)
	ticket := tickettest.NewCase(t, key)
	got, err := CheckTicket(ticket.Token(t), tickettest.Config(t, key), tickettest.Caller, tickettest.Now)
	if err != nil {
		t.Fatal(err)
	}
	if got.Rand != ticket.Request.Rand || got.Runas != "root" || got.Argv[0] != "/bin/sh" {
		t.Fatalf("wrong request: %+v", got)
	}
}

func TestTicketCheckerGivesTheSubject(t *testing.T) {
	key := tickettest.NewKey(t)
	ticket := tickettest.NewCase(t, key)
	ticket.Claims["sub"] = "carol"
	cfg := tickettest.Config(t, key)
	cfg.Approvers = append(cfg.Approvers, "carol")
	got, err := V1Tickets(cfg).Check(ticket.Token(t), tickettest.Caller, tickettest.Now)
	if err != nil {
		t.Fatal(err)
	}
	if got.Subject != "carol" || got.Request.Rand != ticket.Request.Rand {
		t.Fatalf("got subject %q and request %+v", got.Subject, got.Request)
	}
}

func TestCheckTicketAudList(t *testing.T) {
	key := tickettest.NewKey(t)
	ticket := tickettest.NewCase(t, key)
	ticket.Claims["aud"] = []string{tickettest.ClientID}
	if _, err := CheckTicket(ticket.Token(t), tickettest.Config(t, key), tickettest.Caller, tickettest.Now); err != nil {
		t.Fatal(err)
	}
}

func TestCheckTicketSkew(t *testing.T) {
	key := tickettest.NewKey(t)
	ticket := tickettest.NewCase(t, key)
	ticket.Claims["exp"] = tickettest.Now.Unix() - 20
	if _, err := CheckTicket(ticket.Token(t), tickettest.Config(t, key), tickettest.Caller, tickettest.Now); err != nil {
		t.Fatal(err)
	}
}

// The 24-hour token rule is for a version 3 change only: a version 1 ticket 6 minutes after its token exp is refused.
func TestCheckTicketV1KeepsCheck4(t *testing.T) {
	key := tickettest.NewKey(t)
	ticket := tickettest.NewCase(t, key)
	later := tickettest.Now.Add(300*time.Second + 6*time.Minute)
	_, err := CheckTicket(ticket.Token(t), tickettest.Config(t, key), tickettest.Caller, later)
	if err == nil || !strings.Contains(err.Error(), "token is expired") {
		t.Fatalf("got %v", err)
	}
}

// gotError is the failure text of a test that got the wrong error.
const gotError = "got %v"

// The refusals that several cases of TestCheckTicketRefuses expect.
const (
	refusedAlgorithm    = "algorithm is not ES256"
	refusedAudience     = "audience is not " + tickettest.ClientID
	refusedExpiredToken = "token is expired"
	refusedNonce        = "nonce is not a canonical request"
)

func TestCheckTicketRefuses(t *testing.T) {
	key := tickettest.NewKey(t)
	other := tickettest.NewKey(t)
	nonCanonical := func(ticket *tickettest.Case) {
		enc, _ := request.EncodeRequest(ticket.Request)
		nonce := tickettest.B64([]byte(strings.Replace(string(enc), `"v":1,`, `"v": 1,`, 1)))
		ticket.Nonce = &nonce
	}
	cases := []struct {
		name   string
		mutate func(*tickettest.Case)
		want   string
	}{
		{"alg HS256", func(ticket *tickettest.Case) { ticket.Header["alg"] = "HS256" }, refusedAlgorithm},
		{"alg none", func(ticket *tickettest.Case) { ticket.Header["alg"] = "none" }, refusedAlgorithm},
		{"alg lower case", func(ticket *tickettest.Case) { ticket.Header["alg"] = "es256" }, refusedAlgorithm},
		{"alg missing", func(ticket *tickettest.Case) { delete(ticket.Header, "alg") }, refusedAlgorithm},
		{"crit header", func(ticket *tickettest.Case) { ticket.Header["crit"] = []string{"x"} }, "header is not accepted"},
		{"unknown kid", func(ticket *tickettest.Case) { ticket.Header["kid"] = "other" }, "key id is not pinned"},
		{"missing kid", func(ticket *tickettest.Case) { delete(ticket.Header, "kid") }, "key id is not pinned"},
		{"bad signature", func(ticket *tickettest.Case) { ticket.Key = other }, "signature is not valid"},
		{"wrong iss", func(ticket *tickettest.Case) { ticket.Claims["iss"] = "https://evil.test/" }, "issuer is not " + tickettest.Issuer},
		{"missing iss", func(ticket *tickettest.Case) { delete(ticket.Claims, "iss") }, "issuer is not " + tickettest.Issuer},
		{"aud other", func(ticket *tickettest.Case) { ticket.Claims["aud"] = "other-app" }, refusedAudience},
		{"aud missing", func(ticket *tickettest.Case) { delete(ticket.Claims, "aud") }, refusedAudience},
		{"aud list with two ids", func(ticket *tickettest.Case) { ticket.Claims["aud"] = []string{tickettest.ClientID, "other"} }, refusedAudience},
		{"aud empty list", func(ticket *tickettest.Case) { ticket.Claims["aud"] = []string{} }, refusedAudience},
		{"aud number", func(ticket *tickettest.Case) { ticket.Claims["aud"] = 5 }, refusedAudience},
		{"token exp 31 s ago", func(ticket *tickettest.Case) { ticket.Claims["exp"] = tickettest.Now.Unix() - 31 }, refusedExpiredToken},
		{"token exp missing", func(ticket *tickettest.Case) { delete(ticket.Claims, "exp") }, refusedExpiredToken},
		{"token exp not a number", func(ticket *tickettest.Case) { ticket.Claims["exp"] = "soon" }, refusedExpiredToken},
		{"token exp quoted number", func(ticket *tickettest.Case) { ticket.Claims["exp"] = "9999999999" }, refusedExpiredToken},
		{"iat quoted number", func(ticket *tickettest.Case) { ticket.Claims["iat"] = "1800000000" }, "token has no iat"},
		{"sub not approver", func(ticket *tickettest.Case) { ticket.Claims["sub"] = "mallory" }, "subject is not an approver"},
		{"sub missing", func(ticket *tickettest.Case) { delete(ticket.Claims, "sub") }, "subject is not an approver"},
		{"nonce missing", func(ticket *tickettest.Case) { nonce := ""; ticket.Nonce = &nonce }, refusedNonce},
		{"nonce not base64", func(ticket *tickettest.Case) { nonce := "!!!"; ticket.Nonce = &nonce }, refusedNonce},
		{"nonce not canonical", nonCanonical, refusedNonce},
		{"version 2", func(ticket *tickettest.Case) { ticket.Request.V = 2 }, "version is not 1"},
		{"node other", func(ticket *tickettest.Case) { ticket.Request.Node = "node2" }, "node is not node1"},
		{"user other", func(ticket *tickettest.Case) { ticket.Request.User = "carol" }, "user is not the sudo user"},
		{"runas not allowed", func(ticket *tickettest.Case) { ticket.Request.Runas = "daemon" }, "run-as user is not allowed"},
		{"iat missing", func(ticket *tickettest.Case) { delete(ticket.Claims, "iat") }, "token has no iat"},
		{"request exp > iat+600", func(ticket *tickettest.Case) {
			ticket.Claims["iat"] = tickettest.Now.Unix() - 60
			ticket.Request.Exp = tickettest.Now.Unix() - 60 + 601
		}, "request exp is more than 600 seconds after iat"},
		{"request exp far in the future", func(ticket *tickettest.Case) {
			ticket.Claims["iat"] = tickettest.Now.Unix() + 5000
			ticket.Request.Exp = tickettest.Now.Unix() + 5300
		}, "request is not valid"},
		{"request expired", func(ticket *tickettest.Case) { ticket.Request.Exp = tickettest.Now.Unix() - 1 }, "request is expired"},
		{"argv empty", func(ticket *tickettest.Case) { ticket.Request.Argv = []string{} }, "request is not valid"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ticket := tickettest.NewCase(t, key)
			tc.mutate(ticket)
			got, err := CheckTicket(ticket.Token(t), tickettest.Config(t, key), tickettest.Caller, tickettest.Now)
			if err == nil {
				t.Fatalf("accepted: %+v", got)
			}
			if !strings.HasPrefix(err.Error(), "ticket: ") || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("error %q does not contain %q", err, tc.want)
			}
			if got.Argv != nil || got.Rand != "" {
				t.Fatalf("a refusal returned a request: %+v", got)
			}
		})
	}
}

func TestCheckTicketShape(t *testing.T) {
	key := tickettest.NewKey(t)
	cfg := tickettest.Config(t, key)
	good := tickettest.NewCase(t, key).Token(t)
	for name, tok := range map[string]string{
		"empty":       "",
		"one part":    "abc",
		"two parts":   strings.Join(strings.Split(good, ".")[:2], "."),
		"four parts":  good + ".x",
		"empty sig":   strings.Join(strings.Split(good, ".")[:2], ".") + ".",
		"short sig":   strings.Join(strings.Split(good, ".")[:2], ".") + "." + tickettest.B64(make([]byte, 63)),
		"long sig":    strings.Join(strings.Split(good, ".")[:2], ".") + "." + tickettest.B64(make([]byte, 65)),
		"zero sig":    strings.Join(strings.Split(good, ".")[:2], ".") + "." + tickettest.B64(make([]byte, 64)),
		"bad header":  "!!!." + strings.Join(strings.Split(good, ".")[1:], "."),
		"json header": tickettest.B64([]byte("[]")) + "." + strings.Join(strings.Split(good, ".")[1:], "."),
	} {
		t.Run(name, func(t *testing.T) {
			_, err := CheckTicket(tok, cfg, tickettest.Caller, tickettest.Now)
			if err == nil || !strings.HasPrefix(err.Error(), "ticket: ") {
				t.Fatalf(gotError, err)
			}
		})
	}
	t.Run("three parts text", func(t *testing.T) {
		_, err := CheckTicket("a.b.c.d", cfg, tickettest.Caller, tickettest.Now)
		if err == nil || !strings.Contains(err.Error(), "three parts") {
			t.Fatalf(gotError, err)
		}
	})
}

func TestCheckTicketPinnedKeyMustBeOnCurve(t *testing.T) {
	key := tickettest.NewKey(t)
	cfg := tickettest.Config(t, key)
	cfg.Keys[0].Y = tickettest.B64(make([]byte, 32)) // the point (x, 0) is not on P-256
	_, err := CheckTicket(tickettest.NewCase(t, key).Token(t), cfg, tickettest.Caller, tickettest.Now)
	if err == nil || !strings.Contains(err.Error(), "pinned key is not valid") {
		t.Fatalf(gotError, err)
	}
	cfg = tickettest.Config(t, key)
	cfg.Keys[0].Crv = "P-384"
	_, err = CheckTicket(tickettest.NewCase(t, key).Token(t), cfg, tickettest.Caller, tickettest.Now)
	if err == nil || !strings.Contains(err.Error(), "pinned key is not valid") {
		t.Fatalf(gotError, err)
	}
}

func TestCallerFromEnv(t *testing.T) {
	lookup := func(name string) (*user.User, error) {
		if name == "bob" {
			return &user.User{Username: "bob", Uid: "1000"}, nil
		}
		return nil, user.UnknownUserError(name)
	}
	env := func(values map[string]string) func(string) string {
		return func(key string) string { return values[key] }
	}
	got, err := config.CallerFromEnv(env(map[string]string{"SUDO_USER": "bob", "SUDO_UID": "1000"}), lookup)
	if err != nil || got != (config.Caller{User: "bob", UID: 1000}) {
		t.Fatalf("got %+v, %v", got, err)
	}
	for name, values := range map[string]map[string]string{
		"missing SUDO_USER": {"SUDO_UID": "1000"},
		"missing SUDO_UID":  {"SUDO_USER": "bob"},
		"SUDO_UID abc":      {"SUDO_USER": "bob", "SUDO_UID": "abc"},
		"SUDO_UID negative": {"SUDO_USER": "bob", "SUDO_UID": "-1"},
		"SUDO_UID padded":   {"SUDO_USER": "bob", "SUDO_UID": " 1000"},
		"uid mismatch":      {"SUDO_USER": "bob", "SUDO_UID": "1001"},
		"unknown user":      {"SUDO_USER": "eve", "SUDO_UID": "1000"},
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := config.CallerFromEnv(env(values), lookup); err == nil {
				t.Fatal("accepted")
			}
		})
	}
	t.Run("lookup error", func(t *testing.T) {
		_, err := config.CallerFromEnv(env(map[string]string{"SUDO_USER": "bob", "SUDO_UID": "1000"}),
			func(string) (*user.User, error) { return nil, errors.New("boom") })
		if err == nil {
			t.Fatal("accepted")
		}
	})
}

func writeConfigFile(t *testing.T, dir string, mode os.FileMode, body string) string {
	t.Helper()
	path := filepath.Join(dir, "elevate.json")
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, mode); err != nil {
		t.Fatal(err)
	}
	return path
}

const goodConfigJSON = `{"node":"node1","issuer":"https://a.test/","clientId":"claude-rc-sudo",
"keys":[{"kid":"k1","kty":"EC","crv":"P-256","x":"AAAA","y":"BBBB"}],
"approvers":["alice"],"runAs":["root"],"path":"/usr/bin:/bin"}`

func TestLoadConfig(t *testing.T) {
	dir := t.TempDir()
	cfg, err := config.LoadConfig(writeConfigFile(t, dir, 0o644, goodConfigJSON))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Node != "node1" || cfg.ClientID != "claude-rc-sudo" || cfg.Keys[0].Kid != "k1" ||
		cfg.Approvers[0] != "alice" || cfg.RunAs[0] != "root" || cfg.Path != "/usr/bin:/bin" {
		t.Fatalf("wrong config: %+v", cfg)
	}
}

func TestLoadConfigRefuses(t *testing.T) {
	for name, mode := range map[string]os.FileMode{
		"group writable": 0o664, "other writable": 0o646, "world writable": 0o666,
	} {
		t.Run(name, func(t *testing.T) {
			_, err := config.LoadConfig(writeConfigFile(t, t.TempDir(), mode, goodConfigJSON))
			if err == nil || !strings.Contains(err.Error(), "writable") {
				t.Fatalf(gotError, err)
			}
		})
	}
	for name, body := range map[string]string{
		"not json":      "{",
		"unknown key":   strings.Replace(goodConfigJSON, `"path"`, `"extra":1,"path"`, 1),
		"trailing data": goodConfigJSON + "{}",
		"no node":       strings.Replace(goodConfigJSON, `"node":"node1",`, "", 1),
		"no issuer":     strings.Replace(goodConfigJSON, `"issuer":"https://a.test/",`, "", 1),
		"no client id":  strings.Replace(goodConfigJSON, `"clientId":"claude-rc-sudo",`, "", 1),
		"no keys":       strings.Replace(goodConfigJSON, `"keys":[{"kid":"k1","kty":"EC","crv":"P-256","x":"AAAA","y":"BBBB"}],`, "", 1),
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := config.LoadConfig(writeConfigFile(t, t.TempDir(), 0o644, body)); err == nil {
				t.Fatal("accepted")
			}
		})
	}
	t.Run("missing file", func(t *testing.T) {
		if _, err := config.LoadConfig(filepath.Join(t.TempDir(), "none.json")); err == nil {
			t.Fatal("accepted")
		}
	})
	t.Run("folder", func(t *testing.T) {
		if _, err := config.LoadConfig(t.TempDir()); err == nil {
			t.Fatal("accepted")
		}
	})
}

func TestLoadConfigOwner(t *testing.T) {
	if os.Getuid() != 0 {
		t.Skip("the owner check runs only as root")
	}
	path := writeConfigFile(t, t.TempDir(), 0o644, goodConfigJSON)
	if err := os.Chown(path, 12345, 0); err != nil {
		t.Skipf("cannot chown: %v", err)
	}
	if _, err := config.LoadConfig(path); err == nil || !strings.Contains(err.Error(), "owned by root") {
		t.Fatalf(gotError, err)
	}
}
