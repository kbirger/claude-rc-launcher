package devices

import (
	"crypto/ecdsa"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/request"
	"github.com/claude-rc-launcher/elevate/internal/ticket/tickettest"
	"github.com/claude-rc-launcher/elevate/internal/usedstore"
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

func TestStoreApplyLeavesTheTicketUnclaimedWhenTheSaveFails(t *testing.T) {
	rig := newStoreRig(t)
	failed := errors.New("disk full")
	rig.store.Save = func(string, config.Config) error { return failed }
	token := rig.addToken(t)
	_, err := rig.store.Apply(token)
	if !errors.Is(err, failed) || IsRefusal(err) {
		t.Fatalf("a failed save must be an error that is not a refusal, got %v", err)
	}
	// The ticket was not claimed: the same ticket applies once the save works.
	rig.store.Save = config.SaveConfig
	if result, err := rig.store.Apply(token); err != nil || result != Applied {
		t.Fatalf("retry: %q %v", result, err)
	}
	if result, err := rig.store.Apply(token); err != nil || result != Already {
		t.Fatalf("repeat: %q %v", result, err)
	}
}

func TestStoreApplyMarksTheRefusalsOfTheTicket(t *testing.T) {
	rig := newStoreRig(t)
	if _, err := rig.store.Apply("not-a-ticket"); err == nil || !IsRefusal(err) {
		t.Fatalf("a bad ticket must be a refusal, got %v", err)
	}
	other := rig.addToken(t)
	rig.store.Now = func() time.Time { return tickettest.Now.Add(48 * time.Hour) }
	if _, err := rig.store.Apply(other); err == nil || !IsRefusal(err) {
		t.Fatalf("an expired ticket must be a refusal, got %v", err)
	}
}

func TestStoreApplyMarksADecisionAboutTheChangeAsARefusal(t *testing.T) {
	rig := newStoreRig(t)
	cfg, err := config.LoadConfig(rig.store.Paths.Config)
	if err != nil {
		t.Fatal(err)
	}
	// The node remembers a removal of the device after the change was made: the change is older.
	cfg.Removed = []config.Removed{{Kid: rig.device.Kid, At: tickettest.Now.Unix() + 10}}
	if err := config.SaveConfig(rig.store.Paths.Config, cfg); err != nil {
		t.Fatal(err)
	}
	if _, err := rig.store.Apply(rig.addToken(t)); err == nil || !IsRefusal(err) || !strings.Contains(err.Error(), "newer change") {
		t.Fatalf("an older change must be a refusal, got %v", err)
	}
}

func TestStoreApplyALoadFailureIsNotARefusal(t *testing.T) {
	rig := newStoreRig(t)
	token := rig.addToken(t)
	rig.store.Paths.Config = filepath.Join(t.TempDir(), "missing.json")
	if _, err := rig.store.Apply(token); err == nil || IsRefusal(err) {
		t.Fatalf("a missing config must be an error that is not a refusal, got %v", err)
	}
}

func TestStoreApplyAClaimFailureAfterTheSaveIsNotARefusal(t *testing.T) {
	rig := newStoreRig(t)
	used := usedstore.UsedStore{Dir: rig.store.Paths.Used}
	if err := used.Claim(storeRand, tickettest.Now.Unix()+3600, tickettest.Now); err != nil {
		t.Fatal(err)
	}
	token := rig.addToken(t)
	// An older helper claimed the number and then failed to save. The change is saved now; the claim fails after it.
	if _, err := rig.store.Apply(token); err == nil || IsRefusal(err) {
		t.Fatalf("a claim failure after the save must not be a refusal, got %v", err)
	}
	if result, err := rig.store.Apply(token); err != nil || result != Already {
		t.Fatalf("retry: %q %v", result, err)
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
