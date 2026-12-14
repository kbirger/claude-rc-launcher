// Package tickettest holds the helpers that sign test tickets. Only tests import it.
package tickettest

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

// Now is the clock of the test tickets.
var Now = time.Unix(1_800_000_000, 0)

const (
	// Issuer is the issuer of the test tickets.
	Issuer = "https://auth.example.test/application/o/claude-rc-sudo/"
	// ClientID is the audience of the test tickets.
	ClientID = "claude-rc-sudo"
)

// B64 encodes data as unpadded base64url, as the parts of a token are.
func B64(data []byte) string { return base64.RawURLEncoding.EncodeToString(data) }

// NewKey makes a P-256 signing key.
func NewKey(t *testing.T) *ecdsa.PrivateKey {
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
	return config.JWK{Kid: kid, Kty: "EC", Crv: "P-256", X: B64(point[1:33]), Y: B64(point[33:65])}
}

// Device is the pinned device entry of key, with the kid of the key, for the approver.
func Device(t *testing.T, key *ecdsa.PrivateKey, approver string) config.Device {
	t.Helper()
	jwk := jwkOf(t, "", key)
	devKey := config.DeviceKey{Crv: jwk.Crv, Kty: jwk.Kty, X: jwk.X, Y: jwk.Y}
	return config.Device{Kid: config.DeviceID(devKey), Name: "test device", Approver: approver, Key: devKey}
}

// Case holds the parts of a token. A test changes parts, then calls Token.
type Case struct {
	Key     *ecdsa.PrivateKey
	Header  map[string]any
	Claims  map[string]any
	Request request.Request
	Nonce   *string // when set, replaces the encoded request
}

// NewCase is a valid version 1 ticket at Now, signed with key.
func NewCase(t *testing.T, key *ecdsa.PrivateKey) *Case {
	t.Helper()
	rnd := make([]byte, 16)
	if _, err := rand.Read(rnd); err != nil {
		t.Fatal(err)
	}
	return &Case{
		Key:    key,
		Header: map[string]any{"alg": "ES256", "kid": "k1", "typ": "JWT"},
		Claims: map[string]any{
			"iss": Issuer,
			"aud": ClientID,
			"sub": "alice",
			"iat": Now.Unix(),
			"exp": Now.Unix() + 300,
		},
		Request: request.Request{
			V: 1, Node: "node1", User: "bob", Runas: "root",
			Cwd: t.TempDir(), Argv: []string{"/bin/sh", "-c", "id"},
			Rand: B64(rnd), Exp: Now.Unix() + 300,
		},
	}
}

// Token signs the parts of the case.
func (ticket *Case) Token(t *testing.T) string {
	t.Helper()
	claims := map[string]any{}
	for name, value := range ticket.Claims {
		claims[name] = value
	}
	if ticket.Nonce != nil {
		claims["nonce"] = *ticket.Nonce
	} else {
		enc, err := request.EncodeRequest(ticket.Request)
		if err != nil {
			t.Fatal(err)
		}
		claims["nonce"] = B64(enc)
	}
	header, _ := json.Marshal(ticket.Header)
	payload, _ := json.Marshal(claims)
	input := B64(header) + "." + B64(payload)
	sum := sha256.Sum256([]byte(input))
	sigR, sigS, err := ecdsa.Sign(rand.Reader, ticket.Key, sum[:])
	if err != nil {
		t.Fatal(err)
	}
	sig := append(sigR.FillBytes(make([]byte, 32)), sigS.FillBytes(make([]byte, 32))...)
	return input + "." + B64(sig)
}

// Config is a config that pins key and accepts the tickets of NewCase.
func Config(t *testing.T, key *ecdsa.PrivateKey) config.Config {
	return config.Config{
		Node: "node1", Issuer: Issuer, ClientID: ClientID,
		Keys:      []config.JWK{jwkOf(t, "k1", key)},
		Approvers: []string{"alice"}, RunAs: []string{"root", "svc"},
		Path: "/usr/bin:/bin",
	}
}

// Caller is the sudo user of the tickets of NewCase.
var Caller = config.Caller{User: "bob", UID: 1000}

// MustEncodeV2 encodes a version 2 request in canonical form.
func MustEncodeV2(t *testing.T, req request.RequestV2) []byte {
	t.Helper()
	data, err := request.EncodeRequestV2(req)
	if err != nil {
		t.Fatal(err)
	}
	return data
}
