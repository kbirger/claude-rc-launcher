package request

import (
	"encoding/base64"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/claude-rc-launcher/elevate/internal/config"
)

const (
	// MaxChangeLifetime is the longest time a version 3 change can live, in seconds: a node that is offline gets it
	// when it comes back.
	MaxChangeLifetime = 86400
	// MaxChangeBytes is the largest canonical version 3 change. A change names its nodes, so it has its own limit and
	// not MaxRequestBytes, which is for a command in an authorize URL.
	MaxChangeBytes = 16384

	// OpDeviceAdd and OpDeviceRemove are the two operations of a change.
	OpDeviceAdd    = "device-add"
	OpDeviceRemove = "device-remove"
)

// ChangeDevice is the device of a change. A removal holds only Kid, so the other fields are left out of its JSON.
type ChangeDevice struct {
	Kid      string            `json:"kid"`
	Name     string            `json:"name,omitempty"`
	Approver string            `json:"approver,omitempty"`
	Key      *config.DeviceKey `json:"key,omitempty"`
}

// Change asks the helper of each node in Nodes to add or remove one pinned device key.
//
// Canonical form: JSON with the keys v, op, nodes, device, rand, exp in this order, with no spaces, and the string
// rules of Request. The keys of device are kid, name, approver and key (crv, kty, x, y); a removal has only kid.
type Change struct {
	V      int          `json:"v"`
	Op     string       `json:"op"`
	Nodes  []string     `json:"nodes"`
	Device ChangeDevice `json:"device"`
	Rand   string       `json:"rand"`
	Exp    int64        `json:"exp"`
}

// EncodeChange returns the canonical bytes of change. It refuses more than MaxChangeBytes.
func EncodeChange(change Change) ([]byte, error) {
	encoded, err := CanonicalJSON(change)
	if err != nil {
		return nil, err
	}
	if len(encoded) > MaxChangeBytes {
		return nil, fmt.Errorf("change is longer than %d bytes", MaxChangeBytes)
	}
	return encoded, nil
}

// DecodeChange parses raw and accepts it only when raw is the canonical form.
func DecodeChange(raw []byte) (Change, error) {
	return decodeCanonical(raw, EncodeChange)
}

// Validate checks the fields of change against the time now.
func (change Change) Validate(now time.Time) error {
	if change.V != 3 {
		return fmt.Errorf("unsupported version %d", change.V)
	}
	if err := change.validateNodes(); err != nil {
		return err
	}
	if err := change.validateDevice(); err != nil {
		return err
	}
	return validateRandAndLife(change.Rand, change.Exp, now, MaxChangeLifetime)
}

// validateDevice checks op and the device that goes with it.
func (change Change) validateDevice() error {
	switch change.Op {
	case OpDeviceAdd:
		return change.validateAdd()
	case OpDeviceRemove:
		return change.validateRemoval()
	}
	return fmt.Errorf("op is not %s or %s", OpDeviceAdd, OpDeviceRemove)
}

func (change Change) validateNodes() error {
	if len(change.Nodes) == 0 {
		return errors.New("nodes is empty")
	}
	for index, node := range change.Nodes {
		if node == "" {
			return errors.New("a node name is empty")
		}
		if slices.Contains(change.Nodes[:index], node) {
			return fmt.Errorf("node %s is in the list twice", node)
		}
	}
	return nil
}

func (change Change) validateAdd() error {
	device := change.Device
	switch {
	case device.Name == "":
		return errors.New("an add has no name")
	case device.Approver == "":
		return errors.New("an add has no approver")
	case device.Key == nil:
		return errors.New("an add has no key")
	}
	if err := validateKey(*device.Key); err != nil {
		return err
	}
	if device.Kid != config.DeviceID(*device.Key) {
		return errors.New("kid is not the id of the key")
	}
	return nil
}

// validateKey accepts a P-256 key with x and y of 32 bytes in base64url. It does not check that the point is on the
// curve: the helper does that when it pins the key.
func validateKey(key config.DeviceKey) error {
	if key.Kty != "EC" || key.Crv != "P-256" {
		return errors.New("key is not a P-256 key")
	}
	for label, coordinate := range map[string]string{"x": key.X, "y": key.Y} {
		decoded, err := base64.RawURLEncoding.Strict().DecodeString(coordinate)
		if err != nil || len(decoded) != 32 {
			return fmt.Errorf("key %s is not 32 bytes in base64url", label)
		}
	}
	return nil
}

func (change Change) validateRemoval() error {
	device := change.Device
	if device.Name != "" || device.Approver != "" || device.Key != nil {
		return errors.New("a removal holds only a kid")
	}
	if device.Kid == "" {
		return errors.New("a removal has no kid")
	}
	return nil
}

// AuditLine is the audit record of an approved change. Strings that a person chose are JSON quoted, so a quote or a
// line break in a name cannot fake another field. subject is the approver of the token, device the kid of the device
// that signed it (empty for authentik).
func (change Change) AuditLine(subject, device string) string {
	nodes, _ := CanonicalJSON(change.Nodes) // a list of strings always encodes
	line := fmt.Sprintf("device-change op=%s kid=%s", change.Op, quoteJSON(change.Device.Kid))
	if change.Op == OpDeviceAdd {
		line += " name=" + quoteJSON(change.Device.Name)
	}
	line += fmt.Sprintf(" nodes=%s approver=%s", nodes, quoteJSON(subject))
	if device != "" {
		line += " device=" + quoteJSON(device)
	}
	return line
}
