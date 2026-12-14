package devices

import (
	"crypto/ecdsa"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/request"
	"github.com/claude-rc-launcher/elevate/internal/ticket/tickettest"
)

const storeRand = "AAAAAAAAAAAAAAAAAAAAAA"

type lineAudit struct{ lines []string }

func (audit *lineAudit) Write(line string) error {
	audit.lines = append(audit.lines, line)
	return nil
}

type storeRig struct {
	store  Store
	audit  *lineAudit
	signer *ecdsa.PrivateKey
	device config.Device
}

func newStoreRig(t *testing.T) *storeRig {
	t.Helper()
	dir := t.TempDir()
	signer := tickettest.NewKey(t)
	rig := &storeRig{audit: &lineAudit{}, signer: signer, device: tickettest.Device(t, tickettest.NewKey(t), "erin")}
	rig.store = Store{
		Paths: config.Paths{Config: filepath.Join(dir, "elevate.json"), Used: filepath.Join(dir, "used")},
		Audit: rig.audit,
		Now:   func() time.Time { return tickettest.Now },
		Save:  config.SaveConfig,
	}
	if err := os.Mkdir(rig.store.Paths.Used, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := config.SaveConfig(rig.store.Paths.Config, tickettest.Config(t, signer)); err != nil {
		t.Fatal(err)
	}
	return rig
}

// addToken is a ticket that adds the device of the rig.
func (rig *storeRig) addToken(t *testing.T) string {
	t.Helper()
	key := rig.device.Key
	encoded, err := request.EncodeChange(request.Change{
		V: 3, Op: request.OpDeviceAdd, Nodes: []string{"node1"}, Rand: storeRand, Exp: tickettest.Now.Unix() + 3600,
		Device: request.ChangeDevice{Kid: rig.device.Kid, Name: "phone", Approver: "erin", Key: &key},
	})
	if err != nil {
		t.Fatal(err)
	}
	nonce := tickettest.B64(encoded)
	ticket := tickettest.NewCase(t, rig.signer)
	ticket.Nonce = &nonce
	return ticket.Token(t)
}

func TestStoreApplyThenRepeatWritesOneAuditLine(t *testing.T) {
	rig := newStoreRig(t)
	token := rig.addToken(t)
	if result, err := rig.store.Apply(token); err != nil || result != Applied {
		t.Fatalf("first: %q %v", result, err)
	}
	if result, err := rig.store.Apply(token); err != nil || result != Already {
		t.Fatalf("second: %q %v", result, err)
	}
	if len(rig.audit.lines) != 1 {
		t.Fatalf("audit %v", rig.audit.lines)
	}
	if listed, err := rig.store.List(); err != nil || len(listed.Devices) != 1 {
		t.Fatalf("list %+v %v", listed, err)
	}
}

func TestStoreApplyKeepsTheClaimWhenTheSaveFails(t *testing.T) {
	rig := newStoreRig(t)
	failed := errors.New("disk full")
	rig.store.Save = func(string, config.Config) error { return failed }
	token := rig.addToken(t)
	if _, err := rig.store.Apply(token); !errors.Is(err, failed) {
		t.Fatalf("got %v", err)
	}
	rig.store.Save = config.SaveConfig
	if _, err := rig.store.Apply(token); err == nil {
		t.Fatal("the number was claimed, so the same ticket must be refused")
	}
}

func TestStoreRemoveLocalWritesTheAuditLineAndRecordsTheRemoval(t *testing.T) {
	rig := newStoreRig(t)
	if _, err := rig.store.Apply(rig.addToken(t)); err != nil {
		t.Fatal(err)
	}
	if err := rig.store.RemoveLocal(rig.device.Kid); err != nil {
		t.Fatal(err)
	}
	if last := rig.audit.lines[len(rig.audit.lines)-1]; last != `device-remove-local kid="`+rig.device.Kid+`"` {
		t.Fatalf("audit %q", last)
	}
	if listed, err := rig.store.List(); err != nil || len(listed.Devices) != 0 {
		t.Fatalf("list %+v %v", listed, err)
	}
	if err := rig.store.RemoveLocal("nope"); err == nil {
		t.Fatal("an unknown kid must be refused")
	}
}
