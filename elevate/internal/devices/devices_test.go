package devices

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/request"
	"github.com/claude-rc-launcher/elevate/internal/ticket"
	"github.com/claude-rc-launcher/elevate/internal/ticket/tickettest"
)

const (
	gotValue     = "got %+v"
	gotTwoValues = "got %+v %+v"
	// newerApplied is the reason when a newer change of the same device is already in the config.
	newerApplied = "a newer change of this device was applied"
)

var testNow = tickettest.Now

// at is a time that is a little less than a day before testNow, so Removed entries made at it are not dropped.
func at(offset int64) int64 { return testNow.Unix() - 5000 + offset }

// authentikConfig is a config with the authentik signer and the given devices.
func authentikConfig(devices ...config.Device) config.Config {
	return config.Config{
		Node: "node1", Issuer: tickettest.Issuer, ClientID: tickettest.ClientID, Approvers: []string{"alice"},
		Keys: []config.JWK{{Kid: "k1", Kty: "EC", Crv: "P-256", X: "x", Y: "y"}}, Devices: devices,
	}
}

func newDevice(t *testing.T, approver string) config.Device {
	t.Helper()
	return tickettest.Device(t, tickettest.NewKey(t), approver)
}

// addChange is a device-add of device that was approved at iat.
func addChange(device config.Device, iat int64) ticket.CheckedChange {
	key := device.Key
	return ticket.CheckedChange{
		Change: request.Change{
			V: 3, Op: request.OpDeviceAdd, Nodes: []string{"node1"},
			Device: request.ChangeDevice{Kid: device.Kid, Name: device.Name, Approver: device.Approver, Key: &key},
		},
		Subject: "alice", Iat: iat,
	}
}

func removeChange(kid string, iat int64) ticket.CheckedChange {
	return ticket.CheckedChange{
		Change:  request.Change{V: 3, Op: request.OpDeviceRemove, Nodes: []string{"node1"}, Device: request.ChangeDevice{Kid: kid}},
		Subject: "alice", Iat: iat,
	}
}

func mustApply(t *testing.T, cfg config.Config, checked ticket.CheckedChange, want Result) config.Config {
	t.Helper()
	got, result, err := Apply(cfg, checked, testNow)
	if err != nil || result != want {
		t.Fatalf("got %q, %v; want %q", result, err, want)
	}
	return got
}

func mustRefuse(t *testing.T, cfg config.Config, checked ticket.CheckedChange, text string) {
	t.Helper()
	_, _, err := Apply(cfg, checked, testNow)
	if err == nil || !strings.Contains(err.Error(), text) {
		t.Fatalf("want an error with %q, got %v", text, err)
	}
}

func TestApplyAdd(t *testing.T) {
	phone := newDevice(t, "erin")
	iat := testNow.Unix() - 10
	original := authentikConfig()
	got := mustApply(t, original, addChange(phone, iat), Applied)
	if len(got.Devices) != 1 || got.Devices[0].Kid != phone.Kid || got.Devices[0].AddedAt != iat || got.Devices[0].ChangedAt != iat ||
		got.Devices[0].Approver != "erin" || got.Devices[0].Key != phone.Key {
		t.Fatalf(gotValue, got.Devices)
	}
	if len(original.Devices) != 0 {
		t.Fatal("Apply changed the config that it was given")
	}
}

func TestApplyAddAgainIsAlready(t *testing.T) {
	phone := newDevice(t, "erin")
	first := mustApply(t, authentikConfig(), addChange(phone, at(100)), Applied)
	got := mustApply(t, first, addChange(phone, at(200)), Already)
	if len(got.Devices) != 1 || got.Devices[0].ChangedAt != at(200) || got.Devices[0].AddedAt != at(100) {
		t.Fatalf(gotValue, got.Devices)
	}
}

func TestApplyRemoval(t *testing.T) {
	phone := newDevice(t, "erin")
	cfg := mustApply(t, authentikConfig(), addChange(phone, at(100)), Applied)
	got := mustApply(t, cfg, removeChange(phone.Kid, at(200)), Applied)
	if len(got.Devices) != 0 || len(got.Removed) != 1 || got.Removed[0] != (config.Removed{Kid: phone.Kid, At: at(200)}) {
		t.Fatalf(gotTwoValues, got.Devices, got.Removed)
	}
}

func TestApplyRemovalOfAbsentKeyIsAlready(t *testing.T) {
	got := mustApply(t, authentikConfig(), removeChange("d-0123456789abcdef", at(200)), Already)
	if len(got.Removed) != 1 || got.Removed[0] != (config.Removed{Kid: "d-0123456789abcdef", At: at(200)}) {
		t.Fatalf(gotValue, got.Removed)
	}
}

func TestApplyRemovalBeforeOlderAddRefusesTheAdd(t *testing.T) {
	phone := newDevice(t, "erin")
	cfg := mustApply(t, authentikConfig(), removeChange(phone.Kid, at(200)), Already)
	mustRefuse(t, cfg, addChange(phone, at(100)), newerApplied)
	mustRefuse(t, cfg, addChange(phone, at(200)), newerApplied)
}

func TestApplyOlderChangeOfPresentDeviceIsRefused(t *testing.T) {
	phone := newDevice(t, "erin")
	cfg := mustApply(t, authentikConfig(), addChange(phone, at(200)), Applied)
	mustRefuse(t, cfg, addChange(phone, at(100)), newerApplied)
	mustRefuse(t, cfg, removeChange(phone.Kid, at(199)), newerApplied)
}

func TestApplySameTicketTwiceIsAlready(t *testing.T) {
	phone := newDevice(t, "erin")
	add := addChange(phone, at(200))
	first := mustApply(t, authentikConfig(), add, Applied)
	if !IsRepeat(first, add) {
		t.Fatal("the same add is a repeat")
	}
	again := mustApply(t, first, add, Already)
	if len(again.Devices) != 1 || again.Devices[0].ChangedAt != at(200) {
		t.Fatalf(gotValue, again.Devices)
	}
	removal := removeChange(phone.Kid, at(300))
	removed := mustApply(t, first, removal, Applied)
	if !IsRepeat(removed, removal) || IsRepeat(first, removal) {
		t.Fatal("repeat of a removal")
	}
	mustApply(t, removed, removal, Already)
}

func TestApplyTieRemovalWinsAndAddIsRefused(t *testing.T) {
	phone := newDevice(t, "erin")
	added := mustApply(t, authentikConfig(), addChange(phone, at(200)), Applied)
	got := mustApply(t, added, removeChange(phone.Kid, at(200)), Applied)
	if len(got.Devices) != 0 || len(got.Removed) != 1 {
		t.Fatalf(gotTwoValues, got.Devices, got.Removed)
	}
	mustRefuse(t, got, addChange(phone, at(200)), newerApplied)
}

func TestApplyRefusesABadKeyBeforeAnything(t *testing.T) {
	phone := newDevice(t, "erin")
	bad := addChange(phone, at(200))
	key := phone.Key
	key.Y = key.X // not a point of the curve
	bad.Change.Device.Key = &key
	mustRefuse(t, authentikConfig(), bad, "the key")
	mismatch := addChange(phone, at(200))
	mismatch.Change.Device.Kid = "d-0000000000000000"
	mustRefuse(t, authentikConfig(), mismatch, "kid")
}

func TestApplyReAddAfterRemovalWithNewerIat(t *testing.T) {
	phone := newDevice(t, "erin")
	cfg := mustApply(t, authentikConfig(), removeChange(phone.Kid, at(200)), Already)
	got := mustApply(t, cfg, addChange(phone, at(300)), Applied)
	if len(got.Devices) != 1 || len(got.Removed) != 0 {
		t.Fatalf(gotTwoValues, got.Devices, got.Removed)
	}
}

func TestApplyLastSignerCannotGo(t *testing.T) {
	phone := newDevice(t, "erin")
	cfg := config.Config{Node: "node1", Devices: []config.Device{phone}}
	mustRefuse(t, cfg, removeChange(phone.Kid, at(200)), "the node would have no signer")
	other := newDevice(t, "frank")
	cfg.Devices = append(cfg.Devices, other)
	got := mustApply(t, cfg, removeChange(phone.Kid, at(200)), Applied)
	if len(got.Devices) != 1 || got.Devices[0].Kid != other.Kid {
		t.Fatalf(gotValue, got.Devices)
	}
}

func TestApplyDropsOldRemovedEntries(t *testing.T) {
	phone := newDevice(t, "erin")
	cfg := authentikConfig()
	cfg.Removed = []config.Removed{
		{Kid: "d-old", At: testNow.Unix() - 86401},
		{Kid: "d-edge", At: testNow.Unix() - 86400},
		{Kid: "d-new", At: testNow.Unix() - 10},
	}
	got := mustApply(t, cfg, addChange(phone, testNow.Unix()-5), Applied)
	if len(got.Removed) != 2 || got.Removed[0].Kid != "d-edge" || got.Removed[1].Kid != "d-new" {
		t.Fatalf(gotValue, got.Removed)
	}
}

func TestList(t *testing.T) {
	phone := newDevice(t, "erin")
	signers := List(authentikConfig(phone))
	if signers.Node != "node1" || !signers.Authentik || signers.Issuer != tickettest.Issuer || len(signers.Devices) != 1 {
		t.Fatalf(gotValue, signers)
	}
	want := ListedDevice{Kid: phone.Kid, Name: "test device", Approver: "erin", Fingerprint: config.Fingerprint(phone.Key)}
	if signers.Devices[0] != want {
		t.Fatalf("got %+v, want %+v", signers.Devices[0], want)
	}
}

func TestListJSON(t *testing.T) {
	phone := newDevice(t, "erin")
	only, err := json.Marshal(List(config.Config{Node: "node1", Devices: []config.Device{phone}}))
	if err != nil {
		t.Fatal(err)
	}
	want := `{"node":"node1","authentik":false,"devices":[{"kid":"` + phone.Kid + `","name":"test device","approver":"erin","fingerprint":"` +
		config.Fingerprint(phone.Key) + `"}]}`
	if string(only) != want {
		t.Fatalf("got %s, want %s", only, want)
	}
	empty, _ := json.Marshal(List(authentikConfig()))
	if !strings.HasPrefix(string(empty), `{"node":"node1","authentik":true,"issuer":"`+tickettest.Issuer+`","devices":[]}`) {
		t.Fatalf("got %s", empty)
	}
}

func TestRemove(t *testing.T) {
	phone, other := newDevice(t, "erin"), newDevice(t, "frank")
	cfg := config.Config{Node: "node1", Devices: []config.Device{phone, other}}
	got, err := Remove(cfg, phone.Kid, testNow)
	if err != nil || len(got.Devices) != 1 || got.Devices[0].Kid != other.Kid ||
		len(got.Removed) != 1 || got.Removed[0] != (config.Removed{Kid: phone.Kid, At: testNow.Unix() + 30}) {
		t.Fatalf("got %+v, %v", got, err)
	}
	if _, err := Remove(got, other.Kid, testNow); err == nil || !strings.Contains(err.Error(), "the node would have no signer") {
		t.Fatalf("last signer: %v", err)
	}
}

func TestRemoveRecordsTheTokenSkewAndDropsOldEntries(t *testing.T) {
	phone := newDevice(t, "erin")
	cfg := authentikConfig(phone)
	cfg.Removed = []config.Removed{{Kid: "d-old", At: testNow.Unix() - 86401}}
	got, err := Remove(cfg, phone.Kid, testNow)
	if err != nil || len(got.Removed) != 1 || got.Removed[0].At != testNow.Unix()+30 {
		t.Fatalf("got %+v, %v", got.Removed, err)
	}
	// An add approved just before, with an iat up to the skew ahead of the clock, is a tie or older: refused.
	mustRefuse(t, got, addChange(phone, testNow.Unix()+30), newerApplied)
}

func TestRemoveRefusesAnUnknownKid(t *testing.T) {
	if _, err := Remove(authentikConfig(), "d-unknown", testNow); err == nil || !strings.Contains(err.Error(), "no device with the kid d-unknown") {
		t.Fatalf("unknown kid: %v", err)
	}
}

func TestRemoveLastDeviceWhenAuthentikStays(t *testing.T) {
	phone := newDevice(t, "erin")
	if _, err := Remove(authentikConfig(phone), phone.Kid, testNow.Add(time.Hour)); err != nil {
		t.Fatalf("authentik stays a signer: %v", err)
	}
}
