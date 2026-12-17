package ticket

import (
	"crypto/ecdsa"
	"strings"
	"testing"
	"time"

	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/request"
	"github.com/claude-rc-launcher/elevate/internal/ticket/tickettest"
)

// changedDevice is the key of a new device that a change adds.
func changedDevice(t *testing.T) *config.DeviceKey {
	t.Helper()
	enrolled := newTestDevice(t, "erin")
	key := enrolled.device.Key
	return &key
}

// validChange is a device-add of a new device for node1 and node2, made at tickettest.Now and valid for 1 hour.
func validChange(t *testing.T) request.Change {
	t.Helper()
	key := changedDevice(t)
	return request.Change{
		V: 3, Op: request.OpDeviceAdd, Nodes: []string{"node1", "node2"},
		Device: request.ChangeDevice{Kid: config.DeviceID(*key), Name: "new phone", Approver: "erin", Key: key},
		Rand:   "AAAAAAAAAAAAAAAAAAAAAA", Exp: tickettest.Now.Unix() + 3600,
	}
}

// changeCase is a token of authentik that carries change as its nonce, and the config that pins the authentik key.
func changeCase(t *testing.T, change request.Change) (*tickettest.Case, config.Config, *ecdsa.PrivateKey) {
	t.Helper()
	key := tickettest.NewKey(t)
	ticket := tickettest.NewCase(t, key)
	setNonce(t, ticket, change)
	return ticket, tickettest.Config(t, key), key
}

func setNonce(t *testing.T, ticket *tickettest.Case, change request.Change) {
	t.Helper()
	encoded, err := request.EncodeChange(change)
	if err != nil {
		t.Fatal(err)
	}
	nonce := tickettest.B64(encoded)
	ticket.Nonce = &nonce
}

func TestCheckChangeAuthentik(t *testing.T) {
	change := validChange(t)
	ticket, cfg, _ := changeCase(t, change)
	got, err := CheckChange(ticket.Token(t), cfg, tickettest.Now)
	if err != nil {
		t.Fatal(err)
	}
	if got.Subject != "alice" || got.Device != "" || got.Iat != tickettest.Now.Unix() || got.Change.Device.Kid != change.Device.Kid {
		t.Fatalf("got %+v", got)
	}
}

func TestCheckChangeSixHoursAfterTokenExp(t *testing.T) {
	later := tickettest.Now.Add(300*time.Second + 6*time.Hour)
	change := validChange(t)
	change.Exp = later.Unix() + 60 // still within 24 hours of the token iat
	ticket, cfg, _ := changeCase(t, change)
	if _, err := CheckChange(ticket.Token(t), cfg, later); err != nil {
		t.Fatalf("an authentik change 6 hours after the token exp was refused: %v", err)
	}
}

func TestCheckChangeDevice(t *testing.T) {
	approver := newTestDevice(t, deviceApprover)
	ticket := tickettest.NewCase(t, approver.key)
	setNonce(t, ticket, validChange(t))
	ticket.Header["kid"] = approver.device.Kid
	ticket.Claims["iss"], ticket.Claims["aud"], ticket.Claims["sub"] = DeviceIssuer, DeviceAudience, deviceApprover
	cfg := config.Config{Node: "node1", Devices: []config.Device{approver.device}}
	got, err := CheckChange(ticket.Token(t), cfg, tickettest.Now)
	if err != nil {
		t.Fatal(err)
	}
	if got.Device != approver.device.Kid || got.Subject != deviceApprover {
		t.Fatalf("got %+v", got)
	}
}

func TestCheckChangeRefuses(t *testing.T) {
	now := tickettest.Now.Unix()
	cases := []struct {
		name   string
		mutate func(ticket *tickettest.Case, change *request.Change, cfg *config.Config)
		want   string
	}{
		{"iat 24 hours and 31 seconds ago", func(ticket *tickettest.Case, change *request.Change, _ *config.Config) {
			ticket.Claims["iat"] = now - 86400 - 31
			change.Exp = now + 60
		}, "token is too old"},
		{"no iat", func(ticket *tickettest.Case, _ *request.Change, _ *config.Config) { delete(ticket.Claims, "iat") }, "token has no iat"},
		{"request exp past", func(_ *tickettest.Case, change *request.Change, _ *config.Config) { change.Exp = now - 1 }, "request is expired"},
		{"request exp over 86400 after iat", func(ticket *tickettest.Case, change *request.Change, _ *config.Config) {
			ticket.Claims["iat"] = now - 3600
			change.Exp = now + 86400 - 3600 + 1
		}, "after iat"},
		{"node not in the change", func(_ *tickettest.Case, change *request.Change, _ *config.Config) { change.Nodes = []string{"node2"} }, "node is not in the change"},
		{"not valid", func(_ *tickettest.Case, change *request.Change, _ *config.Config) { change.Device.Name = "" }, "request is not valid"},
		{"subject not an approver", func(ticket *tickettest.Case, _ *request.Change, _ *config.Config) { ticket.Claims["sub"] = "mallory" }, "subject is not an approver"},
	}
	for _, one := range cases {
		t.Run(one.name, func(t *testing.T) {
			change := validChange(t)
			ticket, cfg, _ := changeCase(t, change)
			one.mutate(ticket, &change, &cfg)
			setNonce(t, ticket, change)
			got, err := CheckChange(ticket.Token(t), cfg, tickettest.Now)
			if err == nil {
				t.Fatalf("accepted: %+v", got)
			}
			if !strings.HasPrefix(err.Error(), "ticket: ") || !strings.Contains(err.Error(), one.want) {
				t.Fatalf("error %q does not contain %q", err, one.want)
			}
		})
	}
}

// The iat window of a change is 86400 seconds back and 30 seconds of skew on both sides.
func TestCheckChangeIatBoundaries(t *testing.T) {
	now := tickettest.Now.Unix()
	cases := []struct {
		name string
		iat  int64
		want string // empty: accepted
	}{
		// Past the token rule; the request exp then cannot be both in the future and within 24 hours of this iat.
		{"24 hours and 29 seconds ago", now - 86400 - 29, "after iat"},
		{"24 hours and 31 seconds ago", now - 86400 - 31, "token is too old"},
		{"29 seconds ahead", now + 29, ""},
		{"31 seconds ahead", now + 31, "token iat is in the future"},
		{"a day ahead", now + 86000, "token iat is in the future"},
	}
	for _, one := range cases {
		t.Run(one.name, func(t *testing.T) {
			change := validChange(t)
			change.Exp = now + 60
			ticket, cfg, _ := changeCase(t, change)
			ticket.Claims["iat"] = one.iat
			_, err := CheckChange(ticket.Token(t), cfg, tickettest.Now)
			if one.want == "" && err != nil {
				t.Fatalf("refused: %v", err)
			}
			if one.want != "" && (err == nil || !strings.Contains(err.Error(), one.want)) {
				t.Fatalf("got %v, want %q", err, one.want)
			}
		})
	}
}

func TestCheckChangeKeepsTokenChecks(t *testing.T) {
	ticket, cfg, _ := changeCase(t, validChange(t))
	cfg.Keys = nil
	if _, err := CheckChange(ticket.Token(t), cfg, tickettest.Now); err == nil {
		t.Fatal("a token of an unpinned key was accepted")
	}
}

func TestCheckChangeRefusesOtherVersions(t *testing.T) {
	ticket, cfg, _ := changeCase(t, validChange(t))
	ticket.Nonce = nil // the request of a Case is a version 1 request
	if _, err := CheckChange(ticket.Token(t), cfg, tickettest.Now); err == nil || !strings.Contains(err.Error(), "version is not 3") {
		t.Errorf("version 1: got %v", err)
	}
	v2 := tickettest.B64(tickettest.MustEncodeV2(t, validRequestV2(t)))
	ticket.Nonce = &v2
	if _, err := CheckChange(ticket.Token(t), cfg, tickettest.Now); err == nil || !strings.Contains(err.Error(), "version is not 3") {
		t.Errorf("version 2: got %v", err)
	}
}

func TestVersionCheckersRefuseAChange(t *testing.T) {
	ticket, cfg, _ := changeCase(t, validChange(t))
	token := ticket.Token(t)
	if _, err := V1Tickets(cfg).Check(token, tickettest.Caller, tickettest.Now); err == nil || !strings.Contains(err.Error(), "nonce is not a canonical request") {
		t.Errorf("a version 1 checker: got %v", err)
	}
	if _, err := V2Tickets(cfg).Check(token, testCallerV2, tickettest.Now); err == nil || !strings.Contains(err.Error(), "version is not 2") {
		t.Errorf("a version 2 checker: got %v", err)
	}
}

func TestVersion2TicketKeepsCheck4(t *testing.T) {
	ticket, cfg := v2Case(t, validRequestV2(t))
	later := tickettest.Now.Add(300*time.Second + 6*time.Minute)
	_, err := V2Tickets(cfg).Check(ticket.Token(t), testCallerV2, later)
	if err == nil || !strings.Contains(err.Error(), "token is expired") {
		t.Fatalf("got %v", err)
	}
}
