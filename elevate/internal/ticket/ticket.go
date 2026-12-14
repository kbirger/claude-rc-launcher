// Package ticket checks the tickets of both request versions: the token that authentik signed, and the request in
// its nonce.
package ticket

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/request"
)

// tokenSkew is the clock skew that the helper allows for the token exp, in seconds.
const tokenSkew = 30

// Refuse is a ticket error: its text starts with "ticket: ".
func Refuse(format string, a ...any) error {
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

// verifiedToken is what checks 1 to 6 give: the bytes of the nonce, which the caller decodes as a request of its
// version, the token iat, which check 8 needs, and the subject that approved, for the audit line.
type verifiedToken struct {
	nonce   []byte
	iat     int64
	subject string
	device  string // the kid of the device that signed, empty for authentik
}

// verifyToken runs checks 1 to 6 of the design, which do not depend on the
// request version, and stops at the first failure.
func verifyToken(token string, cfg config.Config, now time.Time) (verifiedToken, error) {
	return verifyTokenWith(token, cfg, now, checkTokenLife)
}

// verifyTokenWith is verifyToken with the rule for check 4 as a parameter: a version 3 change has its own.
func verifyTokenWith(token string, cfg config.Config, now time.Time, checkLife func(jwtClaims, time.Time) error) (verifiedToken, error) {
	claims, chosen, err := verifySignedClaims(token, cfg)
	if err != nil {
		return verifiedToken{}, err
	}
	if err := checkClaimIdentity(claims, cfg, chosen); err != nil {
		return verifiedToken{}, err
	}
	if err := checkLife(claims, now); err != nil {
		return verifiedToken{}, err
	}

	// 6. The nonce holds the canonical request. The caller decodes it.
	nonce, err := base64.RawURLEncoding.Strict().DecodeString(claims.Nonce)
	if err != nil {
		return verifiedToken{}, Refuse("nonce is not a canonical request")
	}
	iat, ok := claimInt(claims.Iat)
	if !ok {
		return verifiedToken{}, Refuse("token has no iat")
	}
	return verifiedToken{nonce: nonce, iat: iat, subject: claims.Sub, device: chosen.device}, nil
}

// checkClaimIdentity runs the checks 3 and 5 of the design for the signer that verified the token: the issuer, the
// audience and the approver. It does not check the token life (check 4, checkTokenLife), so that a ticket with its own
// life rule can reuse it.
//
// An authentik token has the issuer and client ID of the config, and a subject in the approvers list. A device
// token has the device audience, and the approver of the device that signed it as its subject.
func checkClaimIdentity(claims jwtClaims, cfg config.Config, chosen signer) error {
	// 3. Issuer and audience. The issuer chose the signer, so it is only the audience that can differ here.
	if want := chosen.audience(cfg); !audienceIs(claims.Aud, want) {
		return Refuse("audience is not %s", want)
	}

	// 5. Approver.
	if !chosen.allowsSubject(claims.Sub, cfg) {
		return Refuse("subject is not an approver")
	}
	return nil
}

// checkTokenLife is check 4: the token exp, with a skew.
func checkTokenLife(claims jwtClaims, now time.Time) error {
	exp, ok := claimInt(claims.Exp)
	if !ok || now.Unix() > exp+tokenSkew {
		return Refuse("token is expired")
	}
	return nil
}

// Checker runs the ticket checks for one request version: checks 1 to 6 (verifyToken), then 7 and 8, which
// both versions share and which read the request through request.Approvable.
type Checker[R request.Approvable] struct {
	cfg     config.Config
	version int
	// preDecode runs on the nonce before decode. Version 2 checks v there, so a version 1 request gets "version is
	// not 2" and not a decode error. It is nil for version 1.
	preDecode    func(raw []byte) error
	decode       func(raw []byte) (R, error)
	runasAllowed func(runas string) bool
	runasRefusal string // the text of check 7 for a run-as user that is not allowed, after "ticket: "
}

// Approved is a request whose ticket passed checks 1 to 8, with the subject of the token that approved it.
type Approved[R request.Approvable] struct {
	Request R
	Subject string
	Device  string // the kid of the device that signed the ticket, empty for authentik
}

// Check runs checks 1 to 8 in the order of the design and stops at the first failure. The error text starts with
// "ticket: " and names the failed check.
func (checker Checker[R]) Check(token string, caller config.Caller, now time.Time) (Approved[R], error) {
	verified, err := verifyToken(token, checker.cfg, now)
	if err != nil {
		return Approved[R]{}, err
	}
	request, err := checker.decodeNonce(verified.nonce)
	if err != nil {
		return Approved[R]{}, err
	}
	if err := checker.checkHeader(request.Header(), caller); err != nil {
		return Approved[R]{}, err
	}
	if err := checkRequestExpiry(request, verified.iat, now); err != nil {
		return Approved[R]{}, err
	}
	return Approved[R]{Request: request, Subject: verified.subject, Device: verified.device}, nil
}

// decodeNonce reads the request of the nonce in the canonical form of this version.
func (checker Checker[R]) decodeNonce(raw []byte) (R, error) {
	if checker.preDecode != nil {
		if err := checker.preDecode(raw); err != nil {
			var zero R
			return zero, err
		}
	}
	request, err := checker.decode(raw)
	if err != nil {
		return request, Refuse("nonce is not a canonical request: %v", err)
	}
	return request, nil
}

// checkHeader is check 7: the version, the node, the user and the run-as user.
func (checker Checker[R]) checkHeader(head request.Header, caller config.Caller) error {
	switch {
	case head.V != checker.version:
		return Refuse("version is not %d", checker.version)
	case head.Node != checker.cfg.Node:
		return Refuse("node is not %s", checker.cfg.Node)
	case caller.User == "" || head.User != caller.User:
		return Refuse("user is not the sudo user")
	case !checker.runasAllowed(head.Runas):
		return Refuse("%s", checker.runasRefusal)
	}
	return nil
}

// checkRequestExpiry is check 8: the request exp is in the future and at most 600 seconds after the token iat.
// Validate also bounds exp by now+600, so a token with a far-future iat cannot stretch the life of the request, and
// it checks the other fields of the request.
func checkRequestExpiry(req request.Approvable, iat int64, now time.Time) error {
	exp := req.Header().Exp
	if exp <= now.Unix() {
		return Refuse("request is expired")
	}
	if exp > iat+request.MaxLifetime {
		return Refuse("request exp is more than %d seconds after iat", request.MaxLifetime)
	}
	if err := req.Validate(now); err != nil {
		return Refuse("request is not valid: %v", err)
	}
	return nil
}

// verifySignedClaims runs checks 1 and 2: the header (exactly ES256 and a pinned key id) and the signature. The
// claims are decoded before the key is chosen, but they are not trusted: only the iss claim is read, to choose the key
// set (pickSigner), and the signature then has to verify with a key of that set. It returns the claims, which are
// signed now, and the signer that verified them.
func verifySignedClaims(token string, cfg config.Config) (jwtClaims, signer, error) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return jwtClaims{}, signer{}, Refuse("token does not have three parts")
	}
	hdr, err := checkedHeader(parts[0])
	if err != nil {
		return jwtClaims{}, signer{}, err
	}
	var claims jwtClaims
	if err := decodePart(parts[1], &claims); err != nil {
		return jwtClaims{}, signer{}, Refuse("claims are not valid")
	}
	chosen, err := pickSigner(hdr.Kid, claims.Iss, cfg)
	if err != nil {
		return jwtClaims{}, signer{}, err
	}
	if err := verifySignature(chosen.key, parts); err != nil {
		return jwtClaims{}, signer{}, err
	}
	return claims, chosen, nil
}

// checkedHeader runs check 1 on the header part: exactly ES256 and no crit. The key id is checked by pickSigner.
func checkedHeader(headerPart string) (jwtHeader, error) {
	var hdr jwtHeader
	if err := decodePart(headerPart, &hdr); err != nil {
		return jwtHeader{}, Refuse("header is not valid")
	}
	if hdr.Alg != "ES256" {
		return jwtHeader{}, Refuse("algorithm is not ES256")
	}
	if len(hdr.Crit) != 0 {
		return jwtHeader{}, Refuse("header is not accepted: it has crit")
	}
	return hdr, nil
}

// verifySignature runs check 2: the signature of the three token parts, from the raw 64-byte r||s.
func verifySignature(jwk config.JWK, parts []string) error {
	pub, err := pinnedPublicKey(jwk)
	if err != nil {
		return Refuse("pinned key is not valid")
	}
	sig, err := base64.RawURLEncoding.Strict().DecodeString(parts[2])
	if err != nil || len(sig) != 64 {
		return Refuse("signature is not valid")
	}
	sum := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	sigR := new(big.Int).SetBytes(sig[:32])
	sigS := new(big.Int).SetBytes(sig[32:])
	if !ecdsa.Verify(pub, sum[:], sigR, sigS) {
		return Refuse("signature is not valid")
	}
	return nil
}

// CheckTicket runs checks 1 to 8 of the design for a version 1 request, in
// that order, and stops at the first failure. It returns the request that the
// token approves. It reads no file: check 9 (the files on the node) is
// checkRequestPaths, and check 10 (the used numbers) is usedstore.UsedStore.Claim. The
// error text starts with "ticket: " and names the failed check.
func CheckTicket(token string, cfg config.Config, caller config.Caller, now time.Time) (request.Request, error) {
	result, err := V1Tickets(cfg).Check(token, caller, now)
	return result.Request, err
}

// V1Tickets checks version 1 tickets: the run-as user must be in the runAs list of the config.
func V1Tickets(cfg config.Config) Checker[request.Request] {
	return Checker[request.Request]{
		cfg:          cfg,
		version:      1,
		decode:       request.DecodeRequest,
		runasAllowed: func(runas string) bool { return slices.Contains(cfg.RunAs, runas) },
		runasRefusal: "run-as user is not allowed",
	}
}

func decodePart(part string, target any) error {
	data, err := base64.RawURLEncoding.Strict().DecodeString(part)
	if err != nil {
		return err
	}
	decoder := json.NewDecoder(strings.NewReader(string(data)))
	decoder.UseNumber()
	return decoder.Decode(target)
}

func findKey(keys []config.JWK, kid string) (config.JWK, bool) {
	if kid == "" {
		return config.JWK{}, false
	}
	for _, key := range keys {
		if key.Kid == kid {
			return key, true
		}
	}
	return config.JWK{}, false
}

// pinnedPublicKey builds the key. The point must be on the P-256 curve.
func pinnedPublicKey(key config.JWK) (*ecdsa.PublicKey, error) {
	if key.Kty != "EC" || key.Crv != "P-256" {
		return nil, errors.New("not a P-256 key")
	}
	pointX, err := base64.RawURLEncoding.Strict().DecodeString(key.X)
	if err != nil || len(pointX) != 32 {
		return nil, errors.New("bad x")
	}
	pointY, err := base64.RawURLEncoding.Strict().DecodeString(key.Y)
	if err != nil || len(pointY) != 32 {
		return nil, errors.New("bad y")
	}
	point := append([]byte{0x04}, append(pointX, pointY...)...)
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
	value, err := strconv.ParseInt(string(raw), 10, 64)
	return value, err == nil
}
