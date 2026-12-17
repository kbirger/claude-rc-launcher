package config

import (
	"crypto/ecdh"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

// coordinateLength is the size of a P-256 coordinate in bytes.
const coordinateLength = 32

// DeviceKey is the public key of a device as a P-256 JWK.
type DeviceKey struct {
	Crv string `json:"crv"`
	Kty string `json:"kty"`
	X   string `json:"x"`
	Y   string `json:"y"`
}

// Device is a signer that an approver enrolled: a phone or a browser with its own key.
type Device struct {
	Kid       string    `json:"kid"`
	Name      string    `json:"name"`
	Approver  string    `json:"approver"`
	Key       DeviceKey `json:"key"`
	AddedAt   int64     `json:"addedAt"`
	ChangedAt int64     `json:"changedAt"`
}

// Removed marks a device that was removed, so a late older change of it does not bring it back.
type Removed struct {
	Kid string `json:"kid"`
	At  int64  `json:"at"`
}

// Fingerprint is the lowercase hex SHA-256 of the RFC 7638 thumbprint input of the key: the members crv, kty, x and y
// in that order, with no spaces.
func Fingerprint(key DeviceKey) string {
	input, err := json.Marshal(key)
	if err != nil {
		// A struct of four strings always marshals.
		panic(err)
	}
	sum := sha256.Sum256(input)
	return hex.EncodeToString(sum[:])
}

// DeviceID is the kid of a device: d- and the first 16 characters of the fingerprint of its key.
func DeviceID(key DeviceKey) string {
	return "d-" + Fingerprint(key)[:16]
}

// ShortFingerprint is the first 16 characters of a fingerprint in four groups of four, for people to compare.
func ShortFingerprint(fingerprint string) string {
	if len(fingerprint) > 16 {
		fingerprint = fingerprint[:16]
	}
	groups := make([]string, 0, 4)
	for start := 0; start < len(fingerprint); start += 4 {
		groups = append(groups, fingerprint[start:min(start+4, len(fingerprint))])
	}
	return strings.Join(groups, " ")
}

// HasAuthentik reports whether the config holds the authentik signer: its fields and at least one approver, because
// without an approver no authentik token can pass.
func (cfg Config) HasAuthentik() bool {
	return cfg.Issuer != "" && cfg.ClientID != "" && len(cfg.Keys) > 0 && len(cfg.Approvers) > 0
}

// FindDevice returns the device with the kid.
func (cfg Config) FindDevice(kid string) (Device, bool) {
	for _, device := range cfg.Devices {
		if device.Kid == kid {
			return device, true
		}
	}
	return Device{}, false
}

// checkSigners refuses a config whose authentik fields are only partly set, a config with no signer, and bad devices.
func checkSigners(cfg Config) error {
	set := 0
	for _, present := range []bool{cfg.Issuer != "", cfg.ClientID != "", len(cfg.Keys) > 0} {
		if present {
			set++
		}
	}
	if set != 0 && set != 3 {
		return errors.New("config: the authentik fields are all or none")
	}
	if set == 0 && len(cfg.Devices) == 0 {
		return errors.New("config: no signer")
	}
	return checkDevices(cfg.Devices)
}

// checkDevices refuses devices with the same kid, a kid that is not the ID of the key, or a key that is not P-256.
func checkDevices(devices []Device) error {
	seen := make(map[string]bool, len(devices))
	for _, device := range devices {
		if seen[device.Kid] {
			return fmt.Errorf("config: two devices have the kid %s", device.Kid)
		}
		seen[device.Kid] = true
		if err := CheckDeviceKey(device.Key); err != nil {
			return fmt.Errorf("config: device %s: %w", device.Kid, err)
		}
		if device.Kid != DeviceID(device.Key) {
			return fmt.Errorf("config: device %s has a kid that is not the ID of its key", device.Kid)
		}
	}
	return nil
}

// CheckDeviceKey refuses a key that is not a public P-256 point of two 32-byte coordinates.
func CheckDeviceKey(key DeviceKey) error {
	if key.Crv != "P-256" || key.Kty != "EC" {
		return errors.New("the key is not P-256")
	}
	point := []byte{4}
	for _, coordinate := range []string{key.X, key.Y} {
		decoded, err := base64.RawURLEncoding.DecodeString(coordinate)
		if err != nil || len(decoded) != coordinateLength {
			return errors.New("the key has a bad coordinate")
		}
		point = append(point, decoded...)
	}
	if _, err := ecdh.P256().NewPublicKey(point); err != nil {
		return errors.New("the key is not a point of P-256")
	}
	return nil
}
