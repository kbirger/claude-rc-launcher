package request

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"

	"github.com/claude-rc-launcher/elevate/internal/config"
)

// changeKey is the key of the test vectors. The bytes are not a point on the curve: the request does not check that,
// the ticket checks only the signer keys.
var changeKey = config.DeviceKey{
	Crv: "P-256", Kty: "EC",
	X: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE",
	Y: "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI",
}

const (
	testRand = "AAAAAAAAAAAAAAAAAAAAAA"
	gotWant  = "got  %s\nwant %s"
)

// validAdd is a valid device-add change at testNow.
func validAdd() Change {
	key := changeKey
	return Change{
		V: 3, Op: OpDeviceAdd, Nodes: []string{"node1", "node2"},
		Device: ChangeDevice{Kid: config.DeviceID(key), Name: "Kir's phone", Approver: "alice", Key: &key},
		Rand:   testRand, Exp: testNow.Unix() + 3600,
	}
}

func validRemove() Change {
	return Change{
		V: 3, Op: OpDeviceRemove, Nodes: []string{"node1"},
		Device: ChangeDevice{Kid: config.DeviceID(changeKey)}, Rand: testRand, Exp: testNow.Unix() + 3600,
	}
}

// changeVector is one entry of testdata/change-vectors.json.
type changeVector struct {
	Name      string `json:"name"`
	Change    Change `json:"change"`
	Canonical string `json:"canonical"`
	Nonce     string `json:"nonce"`
}

func readVectors(t *testing.T) []changeVector {
	t.Helper()
	raw, err := os.ReadFile("testdata/change-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var vectors []changeVector
	if err := json.Unmarshal(raw, &vectors); err != nil {
		t.Fatal(err)
	}
	return vectors
}

func TestChangeVectors(t *testing.T) {
	vectors := readVectors(t)
	ops := map[string]bool{}
	for _, one := range vectors {
		t.Run(one.Name, func(t *testing.T) {
			ops[one.Change.Op] = true
			checkChangeVector(t, one)
		})
	}
	if !ops[OpDeviceAdd] || !ops[OpDeviceRemove] {
		t.Fatalf("the vectors need an add and a removal, got %v", ops)
	}
}

// checkChangeVector checks that a vector encodes to its canonical form and nonce, and that the canonical form decodes
// to a valid change.
func checkChangeVector(t *testing.T, one changeVector) {
	t.Helper()
	got, err := EncodeChange(one.Change)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != one.Canonical {
		t.Fatalf(gotWant, got, one.Canonical)
	}
	if nonce := b64(got); nonce != one.Nonce {
		t.Fatalf("nonce %s, want %s", nonce, one.Nonce)
	}
	back, err := DecodeChange([]byte(one.Canonical))
	if err != nil {
		t.Fatal(err)
	}
	if err := back.Validate(testNow); err != nil {
		t.Fatal(err)
	}
}

func TestChangeCanonicalPins(t *testing.T) {
	add, err := EncodeChange(validAdd())
	if err != nil {
		t.Fatal(err)
	}
	wantAdd := fmt.Sprintf(`{"v":3,"op":"device-add","nodes":["node1","node2"],"device":{"kid":%q,"name":"Kir's phone",`+
		`"approver":"alice","key":{"crv":"P-256","kty":"EC","x":%q,"y":%q}},"rand":%q,"exp":1800003600}`,
		config.DeviceID(changeKey), changeKey.X, changeKey.Y, testRand)
	if string(add) != wantAdd {
		t.Fatalf(gotWant, add, wantAdd)
	}
	remove, err := EncodeChange(validRemove())
	if err != nil {
		t.Fatal(err)
	}
	wantRemove := fmt.Sprintf(`{"v":3,"op":"device-remove","nodes":["node1"],"device":{"kid":%q},"rand":%q,"exp":1800003600}`,
		config.DeviceID(changeKey), testRand)
	if string(remove) != wantRemove {
		t.Fatalf(gotWant, remove, wantRemove)
	}
}

func TestChangeValidates(t *testing.T) {
	for name, change := range map[string]Change{"add": validAdd(), "remove": validRemove()} {
		if err := change.Validate(testNow); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestChangeRefuses(t *testing.T) {
	cases := []struct {
		name   string
		mutate func(change *Change)
		want   string
	}{
		{"version 2", func(change *Change) { change.V = 2 }, "unsupported version"},
		{"unknown op", func(change *Change) { change.Op = "device-rename" }, "op is not"},
		{"no nodes", func(change *Change) { change.Nodes = nil }, "nodes is empty"},
		{"empty node name", func(change *Change) { change.Nodes = []string{"node1", ""} }, "node name is empty"},
		{"duplicate node", func(change *Change) { change.Nodes = []string{"node1", "node1"} }, "twice"},
		{"kid is not the key", func(change *Change) { change.Device.Kid = "d-0000000000000000" }, "kid is not"},
		{"add without name", func(change *Change) { change.Device.Name = "" }, "name"},
		{"add without approver", func(change *Change) { change.Device.Approver = "" }, "approver"},
		{"add without key", func(change *Change) { change.Device.Key = nil }, "key"},
		{"add with a P-384 key", func(change *Change) {
			key := *change.Device.Key
			key.Crv = "P-384"
			change.Device.Key = &key
			change.Device.Kid = config.DeviceID(key)
		}, "P-256"},
		{"add with a short x", func(change *Change) {
			key := *change.Device.Key
			key.X = "AQ"
			change.Device.Key = &key
			change.Device.Kid = config.DeviceID(key)
		}, "x"},
		{"bad rand", func(change *Change) { change.Rand = "AAAA" }, "rand"},
		{"expired", func(change *Change) { change.Exp = testNow.Unix() }, "expired"},
		{"over 24 hours", func(change *Change) { change.Exp = testNow.Unix() + MaxChangeLifetime + 1 }, "ahead"},
	}
	for _, one := range cases {
		t.Run(one.name, func(t *testing.T) {
			change := validAdd()
			one.mutate(&change)
			err := change.Validate(testNow)
			if err == nil || !strings.Contains(err.Error(), one.want) {
				t.Fatalf("got %v, want %q", err, one.want)
			}
		})
	}
}

func TestChangeRemovalRefusesDeviceDetails(t *testing.T) {
	cases := map[string]func(change *Change){
		"name":     func(change *Change) { change.Device.Name = "phone" },
		"approver": func(change *Change) { change.Device.Approver = "alice" },
		"key":      func(change *Change) { key := changeKey; change.Device.Key = &key },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			change := validRemove()
			mutate(&change)
			err := change.Validate(testNow)
			if err == nil || !strings.Contains(err.Error(), "removal") {
				t.Fatalf("got %v", err)
			}
		})
	}
}

func TestDecodeChangeRefusesAnUnknownDeviceKey(t *testing.T) {
	raw := `{"v":3,"op":"device-remove","nodes":["node1"],"device":{"kid":"d-1","extra":1},"rand":"` + testRand + `","exp":1800003600}`
	if _, err := DecodeChange([]byte(raw)); err == nil {
		t.Fatal("an unknown key was accepted")
	}
}

func TestChangeAcceptsFiftyNodes(t *testing.T) {
	change := validAdd()
	change.Nodes = nil
	for index := range 50 {
		change.Nodes = append(change.Nodes, fmt.Sprintf("node-%02d-%s", index, strings.Repeat("n", 100)))
	}
	encoded, err := EncodeChange(change)
	if err != nil {
		t.Fatal(err)
	}
	if len(encoded) <= MaxRequestBytes {
		t.Fatalf("the test change is only %d bytes: it does not show that the v1 limit is off", len(encoded))
	}
	back, err := DecodeChange(encoded)
	if err != nil {
		t.Fatal(err)
	}
	if err := back.Validate(testNow); err != nil {
		t.Fatal(err)
	}
}

func TestChangeHasItsOwnLimit(t *testing.T) {
	change := validAdd()
	change.Nodes = []string{strings.Repeat("n", MaxChangeBytes)}
	if _, err := EncodeChange(change); err == nil {
		t.Fatal("a change over the limit encoded")
	}
}

func TestDecodeChangeRefusesOtherForms(t *testing.T) {
	good, err := EncodeChange(validAdd())
	if err != nil {
		t.Fatal(err)
	}
	cases := map[string]string{
		"space":        strings.Replace(string(good), `"v":3,`, `"v": 3,`, 1),
		"version 2":    validV2,
		"trailing key": strings.Replace(string(good), `"exp"`, `"extra":1,"exp"`, 1),
	}
	for name, raw := range cases {
		if _, err := DecodeChange([]byte(raw)); err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
}

func TestChangeAuditLine(t *testing.T) {
	add := validAdd()
	line := add.AuditLine("alice", "")
	want := fmt.Sprintf(`device-change op=device-add kid="%s" name="Kir's phone" nodes=["node1","node2"] approver="alice"`,
		config.DeviceID(changeKey))
	if line != want {
		t.Fatalf(gotWant, line, want)
	}
	withDevice := add.AuditLine("alice", "d-abc")
	if withDevice != want+` device="d-abc"` {
		t.Fatalf("got %s", withDevice)
	}
	removal := validRemove().AuditLine("alice", "")
	if !strings.HasPrefix(removal, `device-change op=device-remove kid="`) || strings.Contains(removal, "name=") {
		t.Fatalf("got %s", removal)
	}
}

func TestChangeAuditLineQuotesTheName(t *testing.T) {
	add := validAdd()
	add.Device.Name = "x\"\napprover=eve"
	line := add.AuditLine("alice", "")
	if strings.Contains(line, "\n") {
		t.Fatalf("a line break got into the audit line: %q", line)
	}
}

func b64(data []byte) string { return base64.RawURLEncoding.EncodeToString(data) }
