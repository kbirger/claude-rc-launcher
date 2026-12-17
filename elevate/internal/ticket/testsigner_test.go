package ticket

import (
	"crypto/ecdsa"
	"testing"

	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/ticket/tickettest"
)

// deviceApprover is the approver that the test device belongs to.
const deviceApprover = "dora"

// testDevice is a pinned device with its private key.
type testDevice struct {
	key    *ecdsa.PrivateKey
	device config.Device
}

// newTestDevice makes a P-256 key and the device entry that pins its public half, with the kid of the key.
func newTestDevice(t *testing.T, approver string) testDevice {
	t.Helper()
	key := tickettest.NewKey(t)
	point, err := key.PublicKey.Bytes()
	if err != nil {
		t.Fatal(err)
	}
	devKey := config.DeviceKey{Crv: "P-256", Kty: "EC", X: tickettest.B64(point[1:33]), Y: tickettest.B64(point[33:65])}
	return testDevice{key: key, device: config.Device{Kid: config.DeviceID(devKey), Name: "test phone", Approver: approver, Key: devKey}}
}

// deviceCase is a valid version 1 ticket that the device signed, and a device-only config that pins the device.
func deviceCase(t *testing.T) (*tickettest.Case, config.Config, testDevice) {
	t.Helper()
	device := newTestDevice(t, deviceApprover)
	ticket := tickettest.NewCase(t, device.key)
	ticket.Header["kid"] = device.device.Kid
	ticket.Claims["iss"] = DeviceIssuer
	ticket.Claims["aud"] = DeviceAudience
	ticket.Claims["sub"] = deviceApprover
	cfg := config.Config{
		Node: "node1", RunAs: []string{"root", "svc"}, Path: "/usr/bin:/bin",
		Devices: []config.Device{device.device},
	}
	return ticket, cfg, device
}
