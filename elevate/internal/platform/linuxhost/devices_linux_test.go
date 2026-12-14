package linuxhost

import (
	"bytes"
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

// recordingAudit keeps the audit lines, or fails when failWith is set.
type recordingAudit struct {
	lines    []string
	failWith error
}

func (audit *recordingAudit) Write(line string) error {
	if audit.failWith != nil {
		return audit.failWith
	}
	audit.lines = append(audit.lines, line)
	return nil
}

// devicesRig is a devices mode on a temp folder, with a config that pins the test authentik key.
type devicesRig struct {
	mode   DevicesMode
	audit  *recordingAudit
	signer *ecdsa.PrivateKey
	key    config.DeviceKey
	kid    string
}

func newDevicesRig(t *testing.T, euid int) *devicesRig {
	t.Helper()
	dir := t.TempDir()
	signer := tickettest.NewKey(t)
	cfg := tickettest.Config(t, signer)
	phone := tickettest.Device(t, tickettest.NewKey(t), "erin")
	rig := &devicesRig{audit: &recordingAudit{}, signer: signer, key: phone.Key, kid: phone.Kid}
	rig.mode = DevicesMode{
		Paths:   config.Paths{Config: filepath.Join(dir, "elevate.json"), Used: filepath.Join(dir, "used")},
		Audit:   rig.audit,
		Geteuid: func() int { return euid },
		Now:     func() time.Time { return tickettest.Now },
	}
	if err := os.Mkdir(rig.mode.Paths.Used, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := config.SaveConfig(rig.mode.Paths.Config, cfg); err != nil {
		t.Fatal(err)
	}
	return rig
}

// token is a ticket of authentik, made at tickettest.Now, for a change of the device of the rig on node1 with the
// given rand. The config of the rig pins the key that signs it.
func (rig *devicesRig) token(t *testing.T, op, rnd string) string {
	t.Helper()
	change := request.Change{
		V: 3, Op: op, Nodes: []string{"node1"},
		Device: request.ChangeDevice{Kid: rig.kid},
		Rand:   rnd, Exp: tickettest.Now.Unix() + 3600,
	}
	if op == request.OpDeviceAdd {
		key := rig.key
		change.Device = request.ChangeDevice{Kid: rig.kid, Name: "phone", Approver: "erin", Key: &key}
	}
	encoded, err := request.EncodeChange(change)
	if err != nil {
		t.Fatal(err)
	}
	nonce := tickettest.B64(encoded)
	ticket := tickettest.NewCase(t, rig.signer)
	ticket.Nonce = &nonce
	return ticket.Token(t)
}

func (rig *devicesRig) run(args ...string) (int, string, string) {
	var stdout, stderr bytes.Buffer
	code := rig.mode.Command(args, &stdout, &stderr)
	return code, stdout.String(), stderr.String()
}

// claim marks the number of a change as used, as an earlier apply of the same ticket would have.
func (rig *devicesRig) claim(t *testing.T, rnd string) {
	t.Helper()
	used := usedstore.UsedStore{Dir: rig.mode.Paths.Used}
	if err := used.Claim(rnd, tickettest.Now.Unix()+3600, tickettest.Now); err != nil {
		t.Fatal(err)
	}
}

func (rig *devicesRig) saved(t *testing.T) config.Config {
	t.Helper()
	cfg, err := config.LoadConfig(rig.mode.Paths.Config)
	if err != nil {
		t.Fatal(err)
	}
	return cfg
}

func TestDevicesApplyPrintsAppliedAndSaves(t *testing.T) {
	rig := newDevicesRig(t, 0)
	code, stdout, stderr := rig.run("apply", rig.token(t, request.OpDeviceAdd, "AAAAAAAAAAAAAAAAAAAAAA"))
	if code != 0 || stdout != "applied\n" || stderr != "" {
		t.Fatalf("got %d %q %q", code, stdout, stderr)
	}
	got := rig.saved(t)
	if len(got.Devices) != 1 || got.Devices[0].Kid != rig.kid || got.Devices[0].ChangedAt != tickettest.Now.Unix() {
		t.Fatalf("saved %+v", got.Devices)
	}
	if len(rig.audit.lines) != 1 || !strings.HasPrefix(rig.audit.lines[0], "device-change op=device-add kid=\""+rig.kid+"\"") {
		t.Fatalf("audit %v", rig.audit.lines)
	}
}

func TestDevicesApplyRemovalOfAbsentKeyPrintsAlready(t *testing.T) {
	rig := newDevicesRig(t, 0)
	code, stdout, stderr := rig.run("apply", rig.token(t, request.OpDeviceRemove, "AAAAAAAAAAAAAAAAAAAAAA"))
	if code != 0 || stdout != "already\n" || stderr != "" {
		t.Fatalf("got %d %q %q", code, stdout, stderr)
	}
	if got := rig.saved(t); len(got.Removed) != 1 || got.Removed[0].Kid != rig.kid {
		t.Fatalf("saved %+v", got.Removed)
	}
}

func TestDevicesApplyReplayIsRefused(t *testing.T) {
	rig := newDevicesRig(t, 0)
	token := rig.token(t, request.OpDeviceAdd, "AAAAAAAAAAAAAAAAAAAAAA")
	if code, _, stderr := rig.run("apply", token); code != 0 {
		t.Fatal(stderr)
	}
	// The second apply of the same ticket: its iat is not newer than the change that it made.
	code, stdout, stderr := rig.run("apply", token)
	if code != 1 || stdout != "" || !strings.Contains(stderr, "a newer change of this device was applied") {
		t.Fatalf("got %d %q %q", code, stdout, stderr)
	}
	if len(rig.audit.lines) != 1 {
		t.Fatalf("audit %v", rig.audit.lines)
	}
}

func TestDevicesApplyUsedNumberIsRefused(t *testing.T) {
	rig := newDevicesRig(t, 0)
	rig.claim(t, "AAAAAAAAAAAAAAAAAAAAAA")
	code, stdout, stderr := rig.run("apply", rig.token(t, request.OpDeviceAdd, "AAAAAAAAAAAAAAAAAAAAAA"))
	if code != 1 || stdout != "" || !strings.Contains(stderr, "already used") {
		t.Fatalf("got %d %q %q", code, stdout, stderr)
	}
	if len(rig.audit.lines) != 0 || len(rig.saved(t).Devices) != 0 {
		t.Fatal("a refused ticket changed something")
	}
}

func TestDevicesNeedsRoot(t *testing.T) {
	rig := newDevicesRig(t, 1000)
	for _, args := range [][]string{{"apply", "x"}, {"list"}, {"remove", "d-x"}} {
		code, stdout, stderr := rig.run(args...)
		if code != 1 || stdout != "" || !strings.Contains(stderr, "devices: needs root") {
			t.Fatalf("%v: got %d %q %q", args, code, stdout, stderr)
		}
	}
	if len(rig.audit.lines) != 0 {
		t.Fatalf("audit %v", rig.audit.lines)
	}
}

func TestDevicesUsage(t *testing.T) {
	rig := newDevicesRig(t, 0)
	for _, args := range [][]string{{}, {"apply"}, {"list", "x"}, {"remove"}, {"nope"}} {
		if code, _, stderr := rig.run(args...); code != 2 || !strings.Contains(stderr, "devices") {
			t.Fatalf("%v: got %d %q", args, code, stderr)
		}
	}
}

func TestDevicesList(t *testing.T) {
	rig := newDevicesRig(t, 0)
	code, stdout, stderr := rig.run("list")
	want := `{"authentik":true,"issuer":"` + tickettest.Issuer + `","devices":[]}` + "\n"
	if code != 0 || stdout != want || stderr != "" {
		t.Fatalf("got %d %q %q", code, stdout, stderr)
	}
}

func TestDevicesRemoveWritesAndAudits(t *testing.T) {
	rig := newDevicesRig(t, 0)
	if code, _, stderr := rig.run("apply", rig.token(t, request.OpDeviceAdd, "AAAAAAAAAAAAAAAAAAAAAA")); code != 0 {
		t.Fatal(stderr)
	}
	code, stdout, stderr := rig.run("remove", rig.kid)
	if code != 0 || stdout != "removed\n" || stderr != "" {
		t.Fatalf("got %d %q %q", code, stdout, stderr)
	}
	got := rig.saved(t)
	if len(got.Devices) != 0 || len(got.Removed) != 1 || got.Removed[0] != (config.Removed{Kid: rig.kid, At: tickettest.Now.Unix()}) {
		t.Fatalf("saved %+v %+v", got.Devices, got.Removed)
	}
	if last := rig.audit.lines[len(rig.audit.lines)-1]; last != `device-remove-local kid="`+rig.kid+`"` {
		t.Fatalf("audit %q", last)
	}
}

func TestDevicesRemoveOfAnUnknownKidIsRefused(t *testing.T) {
	rig := newDevicesRig(t, 0)
	code, stdout, stderr := rig.run("remove", rig.kid)
	if code != 1 || stdout != "" || !strings.Contains(stderr, "no device with the kid") || len(rig.audit.lines) != 0 {
		t.Fatalf("got %d %q %q", code, stdout, stderr)
	}
}

func TestDevicesApplyAuditFailureLeavesTheConfig(t *testing.T) {
	rig := newDevicesRig(t, 0)
	rig.audit.failWith = errors.New("no syslog")
	code, stdout, stderr := rig.run("apply", rig.token(t, request.OpDeviceAdd, "AAAAAAAAAAAAAAAAAAAAAA"))
	if code != 1 || stdout != "" || !strings.Contains(stderr, "no syslog") || len(rig.saved(t).Devices) != 0 {
		t.Fatalf("got %d %q %q", code, stdout, stderr)
	}
}

func TestDevicesApplyBadTokenIsRefused(t *testing.T) {
	rig := newDevicesRig(t, 0)
	code, stdout, stderr := rig.run("apply", "not-a-token")
	if code != 1 || stdout != "" || stderr == "" || len(rig.audit.lines) != 0 {
		t.Fatalf("got %d %q %q", code, stdout, stderr)
	}
}
