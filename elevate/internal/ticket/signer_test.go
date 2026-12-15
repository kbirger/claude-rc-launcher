package ticket

import (
	"strings"
	"testing"

	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/ticket/tickettest"
)

// signerGotError is the failure text of a test that got the wrong error. ticket_test.go has its own, for Linux only.
const (
	signerGotError = "got %v"
	signerExpired  = "token is expired"
	notPinned      = "key id is not pinned"
)

func TestDeviceTicketV1Passes(t *testing.T) {
	ticket, cfg, device := deviceCase(t)
	got, err := V1Tickets(cfg).Check(ticket.Token(t), tickettest.Caller, tickettest.Now)
	if err != nil {
		t.Fatal(err)
	}
	if got.Subject != deviceApprover || got.Device != device.device.Kid || got.Request.Rand != ticket.Request.Rand {
		t.Fatalf("got subject %q, device %q, request %+v", got.Subject, got.Device, got.Request)
	}
}

func TestDeviceTicketV2Passes(t *testing.T) {
	device := newTestDevice(t, deviceApprover)
	ticket := tickettest.NewCase(t, device.key)
	nonce := tickettest.B64(tickettest.MustEncodeV2(t, validRequestV2(t)))
	ticket.Nonce = &nonce
	ticket.Header["kid"] = device.device.Kid
	ticket.Claims["iss"], ticket.Claims["aud"], ticket.Claims["sub"] = DeviceIssuer, DeviceAudience, deviceApprover
	cfg := config.Config{Node: "node1", Devices: []config.Device{device.device}}
	got, err := V2Tickets(cfg).Check(ticket.Token(t), testCallerV2, tickettest.Now)
	if err != nil {
		t.Fatal(err)
	}
	if got.Device != device.device.Kid || got.Subject != deviceApprover {
		t.Fatalf("got subject %q, device %q", got.Subject, got.Device)
	}
}

func TestAuthentikTicketHasNoDevice(t *testing.T) {
	key := tickettest.NewKey(t)
	got, err := V1Tickets(tickettest.Config(t, key)).Check(tickettest.NewCase(t, key).Token(t), tickettest.Caller, tickettest.Now)
	if err != nil {
		t.Fatal(err)
	}
	if got.Device != "" {
		t.Fatalf("device %q", got.Device)
	}
}

func TestDeviceTicketRefuses(t *testing.T) {
	other := newTestDevice(t, deviceApprover)
	cases := []struct {
		name   string
		change func(ticket *tickettest.Case, cfg *config.Config)
		want   string
	}{
		{"kid not pinned", func(ticket *tickettest.Case, _ *config.Config) { ticket.Header["kid"] = other.device.Kid }, notPinned},
		{"empty kid", func(ticket *tickettest.Case, _ *config.Config) { ticket.Header["kid"] = "" }, notPinned},
		{"wrong audience", func(ticket *tickettest.Case, _ *config.Config) { ticket.Claims["aud"] = tickettest.ClientID }, "audience is not " + DeviceAudience},
		{"no audience", func(ticket *tickettest.Case, _ *config.Config) { delete(ticket.Claims, "aud") }, "audience is not " + DeviceAudience},
		{"subject is not the approver of the device", func(ticket *tickettest.Case, _ *config.Config) { ticket.Claims["sub"] = "mallory" }, "subject is not an approver"},
		{"subject is an approver of the config but not of the device", func(ticket *tickettest.Case, cfg *config.Config) {
			cfg.Approvers = []string{"alice"}
			ticket.Claims["sub"] = "alice"
		}, "subject is not an approver"},
		{"expired", func(ticket *tickettest.Case, _ *config.Config) { ticket.Claims["exp"] = tickettest.Now.Unix() - 31 }, signerExpired},
		{"authentik issuer with a device kid", func(ticket *tickettest.Case, cfg *config.Config) {
			ticket.Claims["iss"] = tickettest.Issuer
			cfg.Issuer, cfg.ClientID, cfg.Approvers = tickettest.Issuer, tickettest.ClientID, []string{"alice"}
			cfg.Keys = []config.JWK{{Kid: "k1", Kty: "EC", Crv: "P-256", X: "x", Y: "y"}}
		}, notPinned},
		{"unknown issuer", func(ticket *tickettest.Case, _ *config.Config) { ticket.Claims["iss"] = "someone" }, "issuer is not accepted"},
		{"no devices on the node", func(_ *tickettest.Case, cfg *config.Config) {
			cfg.Devices = nil
			cfg.Issuer, cfg.ClientID = tickettest.Issuer, tickettest.ClientID
			cfg.Keys = []config.JWK{{Kid: "k1", Kty: "EC", Crv: "P-256", X: "x", Y: "y"}}
		}, notPinned},
		{"wrong key", func(ticket *tickettest.Case, _ *config.Config) { ticket.Key = other.key }, "signature is not valid"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ticket, cfg, _ := deviceCase(t)
			tc.change(ticket, &cfg)
			_, err := V1Tickets(cfg).Check(ticket.Token(t), tickettest.Caller, tickettest.Now)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("want %q, got %v", tc.want, err)
			}
		})
	}
}

func TestDeviceTicketOnADeviceOnlyNodeWithoutThatDevice(t *testing.T) {
	ticket, cfg, _ := deviceCase(t)
	cfg.Devices = []config.Device{newTestDevice(t, deviceApprover).device}
	_, err := V1Tickets(cfg).Check(ticket.Token(t), tickettest.Caller, tickettest.Now)
	if err == nil || !strings.Contains(err.Error(), notPinned) {
		t.Fatalf(signerGotError, err)
	}
}

func TestAuthentikTicketOnADeviceOnlyNodeIsRefused(t *testing.T) {
	key := tickettest.NewKey(t)
	ticket := tickettest.NewCase(t, key)
	_, cfg, _ := deviceCase(t)
	_, err := V1Tickets(cfg).Check(ticket.Token(t), tickettest.Caller, tickettest.Now)
	if err == nil || !strings.Contains(err.Error(), "issuer is not accepted") {
		t.Fatalf(signerGotError, err)
	}
}

// An authentik token that names a device kid is checked against the authentik keys only, even when the device key
// signed it.
func TestAuthentikTokenWithADeviceKidIsRefused(t *testing.T) {
	device := newTestDevice(t, "alice")
	ticket := tickettest.NewCase(t, device.key) // iss and aud of authentik
	ticket.Header["kid"] = device.device.Kid
	cfg := tickettest.Config(t, tickettest.NewKey(t))
	cfg.Devices = []config.Device{device.device}
	_, err := V1Tickets(cfg).Check(ticket.Token(t), tickettest.Caller, tickettest.Now)
	if err == nil || !strings.Contains(err.Error(), notPinned) {
		t.Fatalf(signerGotError, err)
	}
}

// A device ticket that names an authentik kid is checked against the devices only, even when the authentik key
// signed it.
func TestDeviceTokenWithAnAuthentikKidIsRefused(t *testing.T) {
	ticket, cfg, _ := deviceCase(t)
	authentik := tickettest.NewKey(t)
	authCfg := tickettest.Config(t, authentik)
	cfg.Issuer, cfg.ClientID, cfg.Keys = authCfg.Issuer, authCfg.ClientID, authCfg.Keys
	ticket.Key = authentik
	ticket.Header["kid"] = "k1"
	_, err := V1Tickets(cfg).Check(ticket.Token(t), tickettest.Caller, tickettest.Now)
	if err == nil || !strings.Contains(err.Error(), notPinned) {
		t.Fatalf(signerGotError, err)
	}
}

func TestBothSignersWorkOnOneNode(t *testing.T) {
	key := tickettest.NewKey(t)
	ticket, deviceCfg, _ := deviceCase(t)
	cfg := tickettest.Config(t, key)
	cfg.Devices = deviceCfg.Devices
	if _, err := V1Tickets(cfg).Check(ticket.Token(t), tickettest.Caller, tickettest.Now); err != nil {
		t.Fatalf("device: %v", err)
	}
	if _, err := V1Tickets(cfg).Check(tickettest.NewCase(t, key).Token(t), tickettest.Caller, tickettest.Now); err != nil {
		t.Fatalf("authentik: %v", err)
	}
}

func TestPickSigner(t *testing.T) {
	_, cfg, device := deviceCase(t)
	got, err := pickSigner(device.device.Kid, DeviceIssuer, cfg)
	if err != nil || got.device != device.device.Kid || got.key.X != device.device.Key.X {
		t.Fatalf("got %+v, %v", got, err)
	}
	if _, err := pickSigner(device.device.Kid, "other", cfg); err == nil {
		t.Fatal("an unknown issuer was accepted")
	}
}
