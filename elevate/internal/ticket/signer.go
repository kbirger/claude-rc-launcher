package ticket

import (
	"slices"

	"github.com/claude-rc-launcher/elevate/internal/config"
)

const (
	// DeviceIssuer is the iss claim of a ticket that a pinned device signed.
	DeviceIssuer = "claude-rc-device"
	// DeviceAudience is the aud claim of a ticket that a pinned device signed.
	DeviceAudience = "claude-rc-elevate"
)

// signer is the pinned key that checks one token: a key of the authentik set (device is empty), or the key of a
// device, whose approver is then the only subject that the token may have.
type signer struct {
	key      config.JWK
	device   string
	approver string
}

// pickSigner chooses the key set by the iss claim and the key in it by the kid of the header. The iss claim is not
// trusted yet: it only chooses the set, and the signature must then verify with a key of that set alone, so a token
// is never checked against the other set. A device kid in a token of the authentik issuer finds no key, and so does
// an authentik kid in a device token.
func pickSigner(headerKid, iss string, cfg config.Config) (signer, error) {
	switch {
	case iss == DeviceIssuer:
		return deviceSigner(headerKid, cfg)
	case cfg.HasAuthentik() && iss == cfg.Issuer:
		return authentikSigner(headerKid, cfg)
	case cfg.HasAuthentik():
		return signer{}, Refuse("issuer is not %s", cfg.Issuer)
	}
	return signer{}, Refuse("issuer is not accepted")
}

// deviceSigner finds the device with the kid, in the devices of the config only.
func deviceSigner(kid string, cfg config.Config) (signer, error) {
	device, ok := cfg.FindDevice(kid)
	if !ok || kid == "" {
		return signer{}, Refuse("key id is not pinned")
	}
	key := device.Key
	jwk := config.JWK{Kid: device.Kid, Kty: key.Kty, Crv: key.Crv, X: key.X, Y: key.Y}
	return signer{key: jwk, device: device.Kid, approver: device.Approver}, nil
}

// authentikSigner finds the key with the kid, in the authentik keys of the config only.
func authentikSigner(kid string, cfg config.Config) (signer, error) {
	key, ok := findKey(cfg.Keys, kid)
	if !ok {
		return signer{}, Refuse("key id is not pinned")
	}
	return signer{key: key}, nil
}

// audience is the aud claim that this signer's tokens must have.
func (chosen signer) audience(cfg config.Config) string {
	if chosen.device != "" {
		return DeviceAudience
	}
	return cfg.ClientID
}

// allowsSubject reports whether a token of this signer may have the subject: the approver of the device, or one of
// the approvers of the config for authentik.
func (chosen signer) allowsSubject(subject string, cfg config.Config) bool {
	if subject == "" {
		return false
	}
	if chosen.device != "" {
		return subject == chosen.approver
	}
	return slices.Contains(cfg.Approvers, subject)
}
