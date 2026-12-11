//go:build linux

// The version 1 ticket and config checks are Linux only. The test signer is in ticketkit_test.go.

package main

import (
	"errors"
	"os"
	"os/user"
	"path/filepath"
	"strings"
	"testing"

	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/request"
)

func TestCheckTicketValid(t *testing.T) {
	key := newKey(t)
	ticket := newCase(t, key)
	got, err := CheckTicket(ticket.token(t), testConfig(t, key), testCaller, testNow)
	if err != nil {
		t.Fatal(err)
	}
	if got.Rand != ticket.req.Rand || got.Runas != "root" || got.Argv[0] != "/bin/sh" {
		t.Fatalf("wrong request: %+v", got)
	}
}

func TestTicketCheckerGivesTheSubject(t *testing.T) {
	key := newKey(t)
	ticket := newCase(t, key)
	ticket.claims["sub"] = "carol"
	cfg := testConfig(t, key)
	cfg.Approvers = append(cfg.Approvers, "carol")
	got, err := v1Tickets(cfg).check(ticket.token(t), testCaller, testNow)
	if err != nil {
		t.Fatal(err)
	}
	if got.subject != "carol" || got.request.Rand != ticket.req.Rand {
		t.Fatalf("got subject %q and request %+v", got.subject, got.request)
	}
}

func TestCheckTicketAudList(t *testing.T) {
	key := newKey(t)
	ticket := newCase(t, key)
	ticket.claims["aud"] = []string{testClientID}
	if _, err := CheckTicket(ticket.token(t), testConfig(t, key), testCaller, testNow); err != nil {
		t.Fatal(err)
	}
}

func TestCheckTicketSkew(t *testing.T) {
	key := newKey(t)
	ticket := newCase(t, key)
	ticket.claims["exp"] = testNow.Unix() - 20
	if _, err := CheckTicket(ticket.token(t), testConfig(t, key), testCaller, testNow); err != nil {
		t.Fatal(err)
	}
}

// The refusals that several cases of TestCheckTicketRefuses expect.
const (
	refusedAlgorithm    = "algorithm is not ES256"
	refusedAudience     = "audience is not " + testClientID
	refusedExpiredToken = "token is expired"
	refusedNonce        = "nonce is not a canonical request"
)

func TestCheckTicketRefuses(t *testing.T) {
	key := newKey(t)
	other := newKey(t)
	nonCanonical := func(ticket *ticketCase) {
		enc, _ := request.EncodeRequest(ticket.req)
		nonce := b64([]byte(strings.Replace(string(enc), `"v":1,`, `"v": 1,`, 1)))
		ticket.nonce = &nonce
	}
	cases := []struct {
		name   string
		mutate func(*ticketCase)
		want   string
	}{
		{"alg HS256", func(ticket *ticketCase) { ticket.header["alg"] = "HS256" }, refusedAlgorithm},
		{"alg none", func(ticket *ticketCase) { ticket.header["alg"] = "none" }, refusedAlgorithm},
		{"alg lower case", func(ticket *ticketCase) { ticket.header["alg"] = "es256" }, refusedAlgorithm},
		{"alg missing", func(ticket *ticketCase) { delete(ticket.header, "alg") }, refusedAlgorithm},
		{"crit header", func(ticket *ticketCase) { ticket.header["crit"] = []string{"x"} }, "header is not accepted"},
		{"unknown kid", func(ticket *ticketCase) { ticket.header["kid"] = "other" }, "key id is not pinned"},
		{"missing kid", func(ticket *ticketCase) { delete(ticket.header, "kid") }, "key id is not pinned"},
		{"bad signature", func(ticket *ticketCase) { ticket.key = other }, "signature is not valid"},
		{"wrong iss", func(ticket *ticketCase) { ticket.claims["iss"] = "https://evil.test/" }, "issuer is not " + testIssuer},
		{"missing iss", func(ticket *ticketCase) { delete(ticket.claims, "iss") }, "issuer is not " + testIssuer},
		{"aud other", func(ticket *ticketCase) { ticket.claims["aud"] = "other-app" }, refusedAudience},
		{"aud missing", func(ticket *ticketCase) { delete(ticket.claims, "aud") }, refusedAudience},
		{"aud list with two ids", func(ticket *ticketCase) { ticket.claims["aud"] = []string{testClientID, "other"} }, refusedAudience},
		{"aud empty list", func(ticket *ticketCase) { ticket.claims["aud"] = []string{} }, refusedAudience},
		{"aud number", func(ticket *ticketCase) { ticket.claims["aud"] = 5 }, refusedAudience},
		{"token exp 31 s ago", func(ticket *ticketCase) { ticket.claims["exp"] = testNow.Unix() - 31 }, refusedExpiredToken},
		{"token exp missing", func(ticket *ticketCase) { delete(ticket.claims, "exp") }, refusedExpiredToken},
		{"token exp not a number", func(ticket *ticketCase) { ticket.claims["exp"] = "soon" }, refusedExpiredToken},
		{"token exp quoted number", func(ticket *ticketCase) { ticket.claims["exp"] = "9999999999" }, refusedExpiredToken},
		{"iat quoted number", func(ticket *ticketCase) { ticket.claims["iat"] = "1800000000" }, "token has no iat"},
		{"sub not approver", func(ticket *ticketCase) { ticket.claims["sub"] = "mallory" }, "subject is not an approver"},
		{"sub missing", func(ticket *ticketCase) { delete(ticket.claims, "sub") }, "subject is not an approver"},
		{"nonce missing", func(ticket *ticketCase) { nonce := ""; ticket.nonce = &nonce }, refusedNonce},
		{"nonce not base64", func(ticket *ticketCase) { nonce := "!!!"; ticket.nonce = &nonce }, refusedNonce},
		{"nonce not canonical", nonCanonical, refusedNonce},
		{"version 2", func(ticket *ticketCase) { ticket.req.V = 2 }, "version is not 1"},
		{"node other", func(ticket *ticketCase) { ticket.req.Node = "node2" }, "node is not node1"},
		{"user other", func(ticket *ticketCase) { ticket.req.User = "carol" }, "user is not the sudo user"},
		{"runas not allowed", func(ticket *ticketCase) { ticket.req.Runas = "daemon" }, "run-as user is not allowed"},
		{"iat missing", func(ticket *ticketCase) { delete(ticket.claims, "iat") }, "token has no iat"},
		{"request exp > iat+600", func(ticket *ticketCase) {
			ticket.claims["iat"] = testNow.Unix() - 60
			ticket.req.Exp = testNow.Unix() - 60 + 601
		}, "request exp is more than 600 seconds after iat"},
		{"request exp far in the future", func(ticket *ticketCase) {
			ticket.claims["iat"] = testNow.Unix() + 5000
			ticket.req.Exp = testNow.Unix() + 5300
		}, "request is not valid"},
		{"request expired", func(ticket *ticketCase) { ticket.req.Exp = testNow.Unix() - 1 }, "request is expired"},
		{"argv empty", func(ticket *ticketCase) { ticket.req.Argv = []string{} }, "request is not valid"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ticket := newCase(t, key)
			tc.mutate(ticket)
			got, err := CheckTicket(ticket.token(t), testConfig(t, key), testCaller, testNow)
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
	key := newKey(t)
	cfg := testConfig(t, key)
	good := newCase(t, key).token(t)
	for name, tok := range map[string]string{
		"empty":       "",
		"one part":    "abc",
		"two parts":   strings.Join(strings.Split(good, ".")[:2], "."),
		"four parts":  good + ".x",
		"empty sig":   strings.Join(strings.Split(good, ".")[:2], ".") + ".",
		"short sig":   strings.Join(strings.Split(good, ".")[:2], ".") + "." + b64(make([]byte, 63)),
		"long sig":    strings.Join(strings.Split(good, ".")[:2], ".") + "." + b64(make([]byte, 65)),
		"zero sig":    strings.Join(strings.Split(good, ".")[:2], ".") + "." + b64(make([]byte, 64)),
		"bad header":  "!!!." + strings.Join(strings.Split(good, ".")[1:], "."),
		"json header": b64([]byte("[]")) + "." + strings.Join(strings.Split(good, ".")[1:], "."),
	} {
		t.Run(name, func(t *testing.T) {
			_, err := CheckTicket(tok, cfg, testCaller, testNow)
			if err == nil || !strings.HasPrefix(err.Error(), "ticket: ") {
				t.Fatalf("got %v", err)
			}
		})
	}
	t.Run("three parts text", func(t *testing.T) {
		_, err := CheckTicket("a.b.c.d", cfg, testCaller, testNow)
		if err == nil || !strings.Contains(err.Error(), "three parts") {
			t.Fatalf("got %v", err)
		}
	})
}

func TestCheckTicketPinnedKeyMustBeOnCurve(t *testing.T) {
	key := newKey(t)
	cfg := testConfig(t, key)
	cfg.Keys[0].Y = b64(make([]byte, 32)) // the point (x, 0) is not on P-256
	_, err := CheckTicket(newCase(t, key).token(t), cfg, testCaller, testNow)
	if err == nil || !strings.Contains(err.Error(), "pinned key is not valid") {
		t.Fatalf("got %v", err)
	}
	cfg = testConfig(t, key)
	cfg.Keys[0].Crv = "P-384"
	_, err = CheckTicket(newCase(t, key).token(t), cfg, testCaller, testNow)
	if err == nil || !strings.Contains(err.Error(), "pinned key is not valid") {
		t.Fatalf("got %v", err)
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
				t.Fatalf("got %v", err)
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
		t.Fatalf("got %v", err)
	}
}
