package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"os/user"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

var testNow = time.Unix(1_800_000_000, 0)

const (
	testIssuer   = "https://auth.example.test/application/o/claude-rc-sudo/"
	testClientID = "claude-rc-sudo"
)

func b64(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

func newKey(t *testing.T) *ecdsa.PrivateKey {
	t.Helper()
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func jwkOf(t *testing.T, kid string, k *ecdsa.PrivateKey) JWK {
	t.Helper()
	pt, err := k.PublicKey.Bytes()
	if err != nil {
		t.Fatal(err)
	}
	return JWK{Kid: kid, Kty: "EC", Crv: "P-256", X: b64(pt[1:33]), Y: b64(pt[33:65])}
}

// ticketCase holds the parts of a token. A test changes parts, then calls token.
type ticketCase struct {
	key    *ecdsa.PrivateKey
	header map[string]any
	claims map[string]any
	req    Request
	nonce  *string // when set, replaces the encoded request
}

func newCase(t *testing.T, key *ecdsa.PrivateKey) *ticketCase {
	t.Helper()
	rnd := make([]byte, 16)
	if _, err := rand.Read(rnd); err != nil {
		t.Fatal(err)
	}
	return &ticketCase{
		key:    key,
		header: map[string]any{"alg": "ES256", "kid": "k1", "typ": "JWT"},
		claims: map[string]any{
			"iss": testIssuer,
			"aud": testClientID,
			"sub": "alice",
			"iat": testNow.Unix(),
			"exp": testNow.Unix() + 300,
		},
		req: Request{
			V: 1, Node: "node1", User: "bob", Runas: "root",
			Cwd: t.TempDir(), Argv: []string{"/bin/sh", "-c", "id"},
			Rand: b64(rnd), Exp: testNow.Unix() + 300,
		},
	}
}

func (c *ticketCase) token(t *testing.T) string {
	t.Helper()
	claims := map[string]any{}
	for k, v := range c.claims {
		claims[k] = v
	}
	if c.nonce != nil {
		claims["nonce"] = *c.nonce
	} else {
		enc, err := EncodeRequest(c.req)
		if err != nil {
			t.Fatal(err)
		}
		claims["nonce"] = b64(enc)
	}
	h, _ := json.Marshal(c.header)
	p, _ := json.Marshal(claims)
	input := b64(h) + "." + b64(p)
	sum := sha256.Sum256([]byte(input))
	r, s, err := ecdsa.Sign(rand.Reader, c.key, sum[:])
	if err != nil {
		t.Fatal(err)
	}
	sig := append(r.FillBytes(make([]byte, 32)), s.FillBytes(make([]byte, 32))...)
	return input + "." + b64(sig)
}

func testConfig(t *testing.T, key *ecdsa.PrivateKey) Config {
	return Config{
		Node: "node1", Issuer: testIssuer, ClientID: testClientID,
		Keys:      []JWK{jwkOf(t, "k1", key)},
		Approvers: []string{"alice"}, RunAs: []string{"root", "svc"},
		Path: "/usr/bin:/bin",
	}
}

var testCaller = Caller{User: "bob", UID: 1000}

func TestCheckTicketValid(t *testing.T) {
	key := newKey(t)
	c := newCase(t, key)
	got, err := CheckTicket(c.token(t), testConfig(t, key), testCaller, testNow)
	if err != nil {
		t.Fatal(err)
	}
	if got.Rand != c.req.Rand || got.Runas != "root" || got.Argv[0] != "/bin/sh" {
		t.Fatalf("wrong request: %+v", got)
	}
}

func TestCheckTicketAudList(t *testing.T) {
	key := newKey(t)
	c := newCase(t, key)
	c.claims["aud"] = []string{testClientID}
	if _, err := CheckTicket(c.token(t), testConfig(t, key), testCaller, testNow); err != nil {
		t.Fatal(err)
	}
}

func TestCheckTicketSkew(t *testing.T) {
	key := newKey(t)
	c := newCase(t, key)
	c.claims["exp"] = testNow.Unix() - 20
	if _, err := CheckTicket(c.token(t), testConfig(t, key), testCaller, testNow); err != nil {
		t.Fatal(err)
	}
}

func TestCheckTicketRefuses(t *testing.T) {
	key := newKey(t)
	other := newKey(t)
	nonCanonical := func(c *ticketCase) {
		enc, _ := EncodeRequest(c.req)
		s := b64([]byte(strings.Replace(string(enc), `"v":1,`, `"v": 1,`, 1)))
		c.nonce = &s
	}
	cases := []struct {
		name   string
		mutate func(*ticketCase)
		want   string
	}{
		{"alg HS256", func(c *ticketCase) { c.header["alg"] = "HS256" }, "algorithm is not ES256"},
		{"alg none", func(c *ticketCase) { c.header["alg"] = "none" }, "algorithm is not ES256"},
		{"alg lower case", func(c *ticketCase) { c.header["alg"] = "es256" }, "algorithm is not ES256"},
		{"alg missing", func(c *ticketCase) { delete(c.header, "alg") }, "algorithm is not ES256"},
		{"crit header", func(c *ticketCase) { c.header["crit"] = []string{"x"} }, "header is not accepted"},
		{"unknown kid", func(c *ticketCase) { c.header["kid"] = "other" }, "key id is not pinned"},
		{"missing kid", func(c *ticketCase) { delete(c.header, "kid") }, "key id is not pinned"},
		{"bad signature", func(c *ticketCase) { c.key = other }, "signature is not valid"},
		{"wrong iss", func(c *ticketCase) { c.claims["iss"] = "https://evil.test/" }, "issuer is not " + testIssuer},
		{"missing iss", func(c *ticketCase) { delete(c.claims, "iss") }, "issuer is not " + testIssuer},
		{"aud other", func(c *ticketCase) { c.claims["aud"] = "other-app" }, "audience is not " + testClientID},
		{"aud missing", func(c *ticketCase) { delete(c.claims, "aud") }, "audience is not " + testClientID},
		{"aud list with two ids", func(c *ticketCase) { c.claims["aud"] = []string{testClientID, "other"} }, "audience is not " + testClientID},
		{"aud empty list", func(c *ticketCase) { c.claims["aud"] = []string{} }, "audience is not " + testClientID},
		{"aud number", func(c *ticketCase) { c.claims["aud"] = 5 }, "audience is not " + testClientID},
		{"token exp 31 s ago", func(c *ticketCase) { c.claims["exp"] = testNow.Unix() - 31 }, "token is expired"},
		{"token exp missing", func(c *ticketCase) { delete(c.claims, "exp") }, "token is expired"},
		{"token exp not a number", func(c *ticketCase) { c.claims["exp"] = "soon" }, "token is expired"},
		{"token exp quoted number", func(c *ticketCase) { c.claims["exp"] = "9999999999" }, "token is expired"},
		{"iat quoted number", func(c *ticketCase) { c.claims["iat"] = "1800000000" }, "token has no iat"},
		{"sub not approver", func(c *ticketCase) { c.claims["sub"] = "mallory" }, "subject is not an approver"},
		{"sub missing", func(c *ticketCase) { delete(c.claims, "sub") }, "subject is not an approver"},
		{"nonce missing", func(c *ticketCase) { s := ""; c.nonce = &s }, "nonce is not a canonical request"},
		{"nonce not base64", func(c *ticketCase) { s := "!!!"; c.nonce = &s }, "nonce is not a canonical request"},
		{"nonce not canonical", nonCanonical, "nonce is not a canonical request"},
		{"version 2", func(c *ticketCase) { c.req.V = 2 }, "version is not 1"},
		{"node other", func(c *ticketCase) { c.req.Node = "node2" }, "node is not node1"},
		{"user other", func(c *ticketCase) { c.req.User = "carol" }, "user is not the sudo user"},
		{"runas not allowed", func(c *ticketCase) { c.req.Runas = "daemon" }, "run-as user is not allowed"},
		{"iat missing", func(c *ticketCase) { delete(c.claims, "iat") }, "token has no iat"},
		{"request exp > iat+600", func(c *ticketCase) {
			c.claims["iat"] = testNow.Unix() - 60
			c.req.Exp = testNow.Unix() - 60 + 601
		}, "request exp is more than 600 seconds after iat"},
		{"request exp far in the future", func(c *ticketCase) {
			c.claims["iat"] = testNow.Unix() + 5000
			c.req.Exp = testNow.Unix() + 5300
		}, "request is not valid"},
		{"request expired", func(c *ticketCase) { c.req.Exp = testNow.Unix() - 1 }, "request is expired"},
		{"argv empty", func(c *ticketCase) { c.req.Argv = []string{} }, "request is not valid"},
		{"argv0 missing file", func(c *ticketCase) { c.req.Argv = []string{"/nonexistent/prog"} }, "argv[0] is not an executable file"},
		{"argv0 folder", func(c *ticketCase) { c.req.Argv = []string{"/tmp"} }, "argv[0] is not an executable file"},
		{"argv0 not executable", func(c *ticketCase) { c.req.Argv = []string{"/etc/hostname"} }, "argv[0] is not an executable file"},
		{"cwd missing", func(c *ticketCase) { c.req.Cwd = "/nonexistent/dir" }, "cwd is not a folder"},
		{"cwd is a file", func(c *ticketCase) { c.req.Cwd = "/bin/sh" }, "cwd is not a folder"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c := newCase(t, key)
			tc.mutate(c)
			got, err := CheckTicket(c.token(t), testConfig(t, key), testCaller, testNow)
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
	env := func(m map[string]string) func(string) string {
		return func(k string) string { return m[k] }
	}
	got, err := CallerFromEnv(env(map[string]string{"SUDO_USER": "bob", "SUDO_UID": "1000"}), lookup)
	if err != nil || got != (Caller{User: "bob", UID: 1000}) {
		t.Fatalf("got %+v, %v", got, err)
	}
	for name, m := range map[string]map[string]string{
		"missing SUDO_USER": {"SUDO_UID": "1000"},
		"missing SUDO_UID":  {"SUDO_USER": "bob"},
		"SUDO_UID abc":      {"SUDO_USER": "bob", "SUDO_UID": "abc"},
		"SUDO_UID negative": {"SUDO_USER": "bob", "SUDO_UID": "-1"},
		"SUDO_UID padded":   {"SUDO_USER": "bob", "SUDO_UID": " 1000"},
		"uid mismatch":      {"SUDO_USER": "bob", "SUDO_UID": "1001"},
		"unknown user":      {"SUDO_USER": "eve", "SUDO_UID": "1000"},
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := CallerFromEnv(env(m), lookup); err == nil {
				t.Fatal("accepted")
			}
		})
	}
	t.Run("lookup error", func(t *testing.T) {
		_, err := CallerFromEnv(env(map[string]string{"SUDO_USER": "bob", "SUDO_UID": "1000"}),
			func(string) (*user.User, error) { return nil, errors.New("boom") })
		if err == nil {
			t.Fatal("accepted")
		}
	})
}

func writeConfigFile(t *testing.T, dir string, mode os.FileMode, body string) string {
	t.Helper()
	p := filepath.Join(dir, "elevate.json")
	if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(p, mode); err != nil {
		t.Fatal(err)
	}
	return p
}

const goodConfigJSON = `{"node":"node1","issuer":"https://a.test/","clientId":"claude-rc-sudo",
"keys":[{"kid":"k1","kty":"EC","crv":"P-256","x":"AAAA","y":"BBBB"}],
"approvers":["alice"],"runAs":["root"],"path":"/usr/bin:/bin"}`

func TestLoadConfig(t *testing.T) {
	dir := t.TempDir()
	cfg, err := LoadConfig(writeConfigFile(t, dir, 0o644, goodConfigJSON))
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
			_, err := LoadConfig(writeConfigFile(t, t.TempDir(), mode, goodConfigJSON))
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
			if _, err := LoadConfig(writeConfigFile(t, t.TempDir(), 0o644, body)); err == nil {
				t.Fatal("accepted")
			}
		})
	}
	t.Run("missing file", func(t *testing.T) {
		if _, err := LoadConfig(filepath.Join(t.TempDir(), "none.json")); err == nil {
			t.Fatal("accepted")
		}
	})
	t.Run("folder", func(t *testing.T) {
		if _, err := LoadConfig(t.TempDir()); err == nil {
			t.Fatal("accepted")
		}
	})
}

func TestLoadConfigOwner(t *testing.T) {
	if os.Getuid() != 0 {
		t.Skip("the owner check runs only as root")
	}
	p := writeConfigFile(t, t.TempDir(), 0o644, goodConfigJSON)
	if err := os.Chown(p, 12345, 0); err != nil {
		t.Skipf("cannot chown: %v", err)
	}
	if _, err := LoadConfig(p); err == nil || !strings.Contains(err.Error(), "owned by root") {
		t.Fatalf("got %v", err)
	}
}
