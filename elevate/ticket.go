package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"
)

// tokenSkew is the clock skew that the helper allows for the token exp, in seconds.
const tokenSkew = 30

func refuse(format string, a ...any) error {
	return fmt.Errorf("ticket: "+format, a...)
}

type jwtHeader struct {
	Alg  string          `json:"alg"`
	Kid  string          `json:"kid"`
	Crit json.RawMessage `json:"crit"`
}

type jwtClaims struct {
	Iss   string          `json:"iss"`
	Aud   json.RawMessage `json:"aud"`
	Sub   string          `json:"sub"`
	Exp   json.RawMessage `json:"exp"`
	Iat   json.RawMessage `json:"iat"`
	Nonce string          `json:"nonce"`
}

// verifyToken runs checks 1 to 6 of the design, which do not depend on the
// request version, and stops at the first failure. It returns the bytes of the
// nonce, which the caller decodes as a request of its version, and the token
// iat, which the caller needs for check 8.
func verifyToken(token string, cfg Config, now time.Time) (nonce []byte, iat int64, err error) {
	claims, err := verifySignedClaims(token, cfg)
	if err != nil {
		return nil, 0, err
	}

	// 3. Issuer and audience.
	if claims.Iss != cfg.Issuer {
		return nil, 0, refuse("issuer is not %s", cfg.Issuer)
	}
	if !audienceIs(claims.Aud, cfg.ClientID) {
		return nil, 0, refuse("audience is not %s", cfg.ClientID)
	}

	// 4. Token exp, with a skew.
	exp, ok := claimInt(claims.Exp)
	if !ok || now.Unix() > exp+tokenSkew {
		return nil, 0, refuse("token is expired")
	}

	// 5. Approver.
	if claims.Sub == "" || !slices.Contains(cfg.Approvers, claims.Sub) {
		return nil, 0, refuse("subject is not an approver")
	}

	// 6. The nonce holds the canonical request. The caller decodes it.
	nonce, err = base64.RawURLEncoding.Strict().DecodeString(claims.Nonce)
	if err != nil {
		return nil, 0, refuse("nonce is not a canonical request")
	}
	iat, ok = claimInt(claims.Iat)
	if !ok {
		return nil, 0, refuse("token has no iat")
	}
	return nonce, iat, nil
}

// verifySignedClaims runs checks 1 and 2: the header (exactly ES256 and a
// pinned key id) and the signature. It returns the signed claims.
func verifySignedClaims(token string, cfg Config) (jwtClaims, error) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return jwtClaims{}, refuse("token does not have three parts")
	}
	var hdr jwtHeader
	if err := decodePart(parts[0], &hdr); err != nil {
		return jwtClaims{}, refuse("header is not valid")
	}
	if hdr.Alg != "ES256" {
		return jwtClaims{}, refuse("algorithm is not ES256")
	}
	if len(hdr.Crit) != 0 {
		return jwtClaims{}, refuse("header is not accepted: it has crit")
	}
	jwk, ok := findKey(cfg.Keys, hdr.Kid)
	if !ok {
		return jwtClaims{}, refuse("key id is not pinned")
	}

	// 2. Signature, from the raw 64-byte r||s.
	pub, err := jwk.publicKey()
	if err != nil {
		return jwtClaims{}, refuse("pinned key is not valid")
	}
	sig, err := base64.RawURLEncoding.Strict().DecodeString(parts[2])
	if err != nil || len(sig) != 64 {
		return jwtClaims{}, refuse("signature is not valid")
	}
	sum := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	r := new(big.Int).SetBytes(sig[:32])
	s := new(big.Int).SetBytes(sig[32:])
	if !ecdsa.Verify(pub, sum[:], r, s) {
		return jwtClaims{}, refuse("signature is not valid")
	}
	var claims jwtClaims
	if err := decodePart(parts[1], &claims); err != nil {
		return jwtClaims{}, refuse("claims are not valid")
	}
	return claims, nil
}

// CheckTicket runs checks 1 to 9 of the design for a version 1 request, in
// that order, and stops at the first failure. It returns the request that the
// token approves. Check 10 (the used numbers) is UsedStore.Claim. The error
// text starts with "ticket: " and names the failed check.
func CheckTicket(token string, cfg Config, caller Caller, now time.Time) (Request, error) {
	raw, iat, err := verifyToken(token, cfg, now)
	if err != nil {
		return Request{}, err
	}
	req, err := DecodeRequest(raw)
	if err != nil {
		return Request{}, refuse("nonce is not a canonical request: %v", err)
	}

	// 7. Version, node, user, run-as user.
	if req.V != 1 {
		return Request{}, refuse("version is not 1")
	}
	if req.Node != cfg.Node {
		return Request{}, refuse("node is not %s", cfg.Node)
	}
	if caller.User == "" || req.User != caller.User {
		return Request{}, refuse("user is not the sudo user")
	}
	if !slices.Contains(cfg.RunAs, req.Runas) {
		return Request{}, refuse("run-as user is not allowed")
	}

	// 8. Request exp: in the future and at most 600 seconds after the token iat.
	if req.Exp <= now.Unix() {
		return Request{}, refuse("request is expired")
	}
	if req.Exp > iat+maxLifetime {
		return Request{}, refuse("request exp is more than %d seconds after iat", maxLifetime)
	}
	// Validate also bounds exp by now+600, so a token with a far-future iat
	// cannot stretch the life of the request, and it checks argv, cwd and rand.
	if err := req.Validate(now); err != nil {
		return Request{}, refuse("request is not valid: %v", err)
	}

	// 9. The files on this node.
	if fi, err := os.Stat(req.Argv[0]); err != nil || !fi.Mode().IsRegular() || fi.Mode().Perm()&0o111 == 0 {
		return Request{}, refuse("argv[0] is not an executable file")
	}
	if fi, err := os.Stat(req.Cwd); err != nil || !fi.IsDir() {
		return Request{}, refuse("cwd is not a folder")
	}
	return req, nil
}

func decodePart(part string, v any) error {
	b, err := base64.RawURLEncoding.Strict().DecodeString(part)
	if err != nil {
		return err
	}
	dec := json.NewDecoder(strings.NewReader(string(b)))
	dec.UseNumber()
	return dec.Decode(v)
}

func findKey(keys []JWK, kid string) (JWK, bool) {
	if kid == "" {
		return JWK{}, false
	}
	for _, k := range keys {
		if k.Kid == kid {
			return k, true
		}
	}
	return JWK{}, false
}

// publicKey builds the key. The point must be on the P-256 curve.
func (k JWK) publicKey() (*ecdsa.PublicKey, error) {
	if k.Kty != "EC" || k.Crv != "P-256" {
		return nil, errors.New("not a P-256 key")
	}
	x, err := base64.RawURLEncoding.Strict().DecodeString(k.X)
	if err != nil || len(x) != 32 {
		return nil, errors.New("bad x")
	}
	y, err := base64.RawURLEncoding.Strict().DecodeString(k.Y)
	if err != nil || len(y) != 32 {
		return nil, errors.New("bad y")
	}
	point := append([]byte{0x04}, append(x, y...)...)
	return ecdsa.ParseUncompressedPublicKey(elliptic.P256(), point)
}

// audienceIs accepts a string equal to want, or a list with exactly one
// element that equals want.
func audienceIs(raw json.RawMessage, want string) bool {
	if len(raw) == 0 {
		return false
	}
	var one string
	if json.Unmarshal(raw, &one) == nil {
		return one == want
	}
	var many []string
	if json.Unmarshal(raw, &many) == nil {
		return len(many) == 1 && many[0] == want
	}
	return false
}

// claimInt reads a claim that must be a JSON number of whole seconds. A
// string, null, a fraction or a missing claim fails.
func claimInt(raw json.RawMessage) (int64, bool) {
	v, err := strconv.ParseInt(string(raw), 10, 64)
	return v, err == nil
}
