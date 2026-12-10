package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"testing"
	"time"
)

// The test signer: it makes tokens as authentik signs them. The ticket tests of both platforms use it.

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
