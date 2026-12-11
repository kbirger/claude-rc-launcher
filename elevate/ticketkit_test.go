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

	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/request"
)

// The test signer: it makes tokens as authentik signs them. The ticket tests of both platforms use it.

var testNow = time.Unix(1_800_000_000, 0)

const (
	testIssuer   = "https://auth.example.test/application/o/claude-rc-sudo/"
	testClientID = "claude-rc-sudo"
)

func b64(data []byte) string { return base64.RawURLEncoding.EncodeToString(data) }

func newKey(t *testing.T) *ecdsa.PrivateKey {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return key
}

func jwkOf(t *testing.T, kid string, key *ecdsa.PrivateKey) config.JWK {
	t.Helper()
	point, err := key.PublicKey.Bytes()
	if err != nil {
		t.Fatal(err)
	}
	return config.JWK{Kid: kid, Kty: "EC", Crv: "P-256", X: b64(point[1:33]), Y: b64(point[33:65])}
}

// ticketCase holds the parts of a token. A test changes parts, then calls token.
type ticketCase struct {
	key    *ecdsa.PrivateKey
	header map[string]any
	claims map[string]any
	req    request.Request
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
		req: request.Request{
			V: 1, Node: "node1", User: "bob", Runas: "root",
			Cwd: t.TempDir(), Argv: []string{"/bin/sh", "-c", "id"},
			Rand: b64(rnd), Exp: testNow.Unix() + 300,
		},
	}
}

func (ticket *ticketCase) token(t *testing.T) string {
	t.Helper()
	claims := map[string]any{}
	for name, value := range ticket.claims {
		claims[name] = value
	}
	if ticket.nonce != nil {
		claims["nonce"] = *ticket.nonce
	} else {
		enc, err := request.EncodeRequest(ticket.req)
		if err != nil {
			t.Fatal(err)
		}
		claims["nonce"] = b64(enc)
	}
	header, _ := json.Marshal(ticket.header)
	payload, _ := json.Marshal(claims)
	input := b64(header) + "." + b64(payload)
	sum := sha256.Sum256([]byte(input))
	sigR, sigS, err := ecdsa.Sign(rand.Reader, ticket.key, sum[:])
	if err != nil {
		t.Fatal(err)
	}
	sig := append(sigR.FillBytes(make([]byte, 32)), sigS.FillBytes(make([]byte, 32))...)
	return input + "." + b64(sig)
}

func testConfig(t *testing.T, key *ecdsa.PrivateKey) config.Config {
	return config.Config{
		Node: "node1", Issuer: testIssuer, ClientID: testClientID,
		Keys:      []config.JWK{jwkOf(t, "k1", key)},
		Approvers: []string{"alice"}, RunAs: []string{"root", "svc"},
		Path: "/usr/bin:/bin",
	}
}

var testCaller = config.Caller{User: "bob", UID: 1000}
