package linuxhost

import (
	"bytes"
	"crypto/ecdsa"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/request"
	"github.com/claude-rc-launcher/elevate/internal/ticket/tickettest"
	"github.com/claude-rc-launcher/elevate/internal/usedstore"
)

const (
	// appliedOutput and alreadyOutput are what apply prints for a new change and for one that was applied before.
	appliedOutput = "applied\n"
	alreadyOutput = "already\n"
	// gotResult and gotAudit are the failure messages for the exit code, the output and the audit lines.
	gotResult = "got %d %q %q"
	gotAudit  = "audit %v"
)

// recordingAudit keeps the audit lines, or fails when failWith is set.
type recordingAudit struct {
	mutex    sync.Mutex
	lines    []string
	failWith error
}

func (audit *recordingAudit) Write(line string) error {
	audit.mutex.Lock()
	defer audit.mutex.Unlock()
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
		Save:    config.SaveConfig,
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
	return rig.tokenAt(t, op, rnd, tickettest.Now.Unix())
}

// tokenAt is token with the given iat.
func (rig *devicesRig) tokenAt(t *testing.T, op, rnd string, iat int64) string {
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
	ticket.Claims["iat"] = iat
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
	if code != 0 || stdout != appliedOutput || stderr != "" {
		t.Fatalf(gotResult, code, stdout, stderr)
	}
	got := rig.saved(t)
	if len(got.Devices) != 1 || got.Devices[0].Kid != rig.kid || got.Devices[0].ChangedAt != tickettest.Now.Unix() {
		t.Fatalf("saved %+v", got.Devices)
	}
	if len(rig.audit.lines) != 1 || !strings.HasPrefix(rig.audit.lines[0], "device-change op=device-add kid=\""+rig.kid+"\"") {
		t.Fatalf(gotAudit, rig.audit.lines)
	}
}

func TestDevicesApplyRemovalOfAbsentKeyPrintsAlready(t *testing.T) {
	rig := newDevicesRig(t, 0)
	code, stdout, stderr := rig.run("apply", rig.token(t, request.OpDeviceRemove, "AAAAAAAAAAAAAAAAAAAAAA"))
	if code != 0 || stdout != alreadyOutput || stderr != "" {
		t.Fatalf(gotResult, code, stdout, stderr)
	}
	if got := rig.saved(t); len(got.Removed) != 1 || got.Removed[0].Kid != rig.kid {
		t.Fatalf("saved %+v", got.Removed)
	}
}

func TestDevicesApplySameTicketTwiceIsIdempotent(t *testing.T) {
	rig := newDevicesRig(t, 0)
	token := rig.token(t, request.OpDeviceAdd, "AAAAAAAAAAAAAAAAAAAAAA")
	if code, stdout, stderr := rig.run("apply", token); code != 0 || stdout != appliedOutput {
		t.Fatalf("first: %d %q %q", code, stdout, stderr)
	}
	// A hub that lost the answer sends the same ticket again: the state already matches, so it is answered `already`.
	code, stdout, stderr := rig.run("apply", token)
	if code != 0 || stdout != alreadyOutput || stderr != "" {
		t.Fatalf("second: %d %q %q", code, stdout, stderr)
	}
	if len(rig.audit.lines) != 1 || len(rig.saved(t).Devices) != 1 {
		t.Fatalf(gotAudit, rig.audit.lines)
	}
}

func TestDevicesApplyOlderChangeIsRefused(t *testing.T) {
	rig := newDevicesRig(t, 0)
	now := tickettest.Now.Unix()
	if code, _, stderr := rig.run("apply", rig.tokenAt(t, request.OpDeviceAdd, "AAAAAAAAAAAAAAAAAAAAAA", now)); code != 0 {
		t.Fatal(stderr)
	}
	code, stdout, stderr := rig.run("apply", rig.tokenAt(t, request.OpDeviceRemove, "BBBBBBBBBBBBBBBBBBBBBB", now-60))
	if code != exitRefused || stdout != "" || !strings.Contains(stderr, "a newer change of this device was applied") {
		t.Fatalf(gotResult, code, stdout, stderr)
	}
}

// TestDevicesConcurrentAddAndRemovalKeepsTheRemoval runs an add and a later removal of the same device at the same
// moment. The lock around load, change and save makes the removal win whatever the order of arrival.
func TestDevicesConcurrentAddAndRemovalKeepsTheRemoval(t *testing.T) {
	for round := range 20 {
		rig := newDevicesRig(t, 0)
		now := tickettest.Now.Unix()
		add := rig.tokenAt(t, request.OpDeviceAdd, "AAAAAAAAAAAAAAAAAAAAAA", now-100)
		removal := rig.tokenAt(t, request.OpDeviceRemove, "BBBBBBBBBBBBBBBBBBBBBB", now-50)
		start := make(chan struct{})
		var group sync.WaitGroup
		for _, token := range []string{add, removal} {
			group.Add(1)
			go func() {
				defer group.Done()
				<-start
				rig.run("apply", token)
			}()
		}
		close(start)
		group.Wait()
		if got := rig.saved(t); len(got.Devices) != 0 || len(got.Removed) != 1 || got.Removed[0].At != now-50 {
			t.Fatalf("round %d: saved %+v %+v", round, got.Devices, got.Removed)
		}
	}
}

func TestDevicesApplySaveFailureLeavesTheTicketUnclaimed(t *testing.T) {
	rig := newDevicesRig(t, 0)
	rig.mode.Save = func(string, config.Config) error { return errors.New("disk full") }
	token := rig.token(t, request.OpDeviceAdd, "AAAAAAAAAAAAAAAAAAAAAA")
	code, stdout, stderr := rig.run("apply", token)
	if code != 1 || stdout != "" || !strings.Contains(stderr, "disk full") || len(rig.saved(t).Devices) != 0 {
		t.Fatalf(gotResult, code, stdout, stderr)
	}
	// A failed save is not a refusal (exit 1, not exitRefused), and the number is not used: the hub sends the same
	// ticket again, and it applies.
	rig.mode.Save = config.SaveConfig
	if code, stdout, stderr := rig.run("apply", token); code != 0 || stdout != appliedOutput {
		t.Fatalf("retry: %d %q %q", code, stdout, stderr)
	}
}

// TestDevicesApplyUsedNumberAfterTheSave is the state that an older helper left: it claimed the number, then its save
// failed. The change is saved now; the claim after the save fails, which is not a refusal, and a retry is `already`.
func TestDevicesApplyUsedNumberAfterTheSave(t *testing.T) {
	rig := newDevicesRig(t, 0)
	rig.claim(t, "AAAAAAAAAAAAAAAAAAAAAA")
	token := rig.token(t, request.OpDeviceAdd, "AAAAAAAAAAAAAAAAAAAAAA")
	code, stdout, stderr := rig.run("apply", token)
	if code != 1 || stdout != "" || !strings.Contains(stderr, "already used") {
		t.Fatalf(gotResult, code, stdout, stderr)
	}
	if code, stdout, _ := rig.run("apply", token); code != 0 || stdout != alreadyOutput {
		t.Fatalf("retry: %d %q", code, stdout)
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
		t.Fatalf(gotAudit, rig.audit.lines)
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
	want := `{"node":"node1","authentik":true,"issuer":"` + tickettest.Issuer + `","devices":[]}` + "\n"
	if code != 0 || stdout != want || stderr != "" {
		t.Fatalf(gotResult, code, stdout, stderr)
	}
}

func TestDevicesRemoveWritesAndAudits(t *testing.T) {
	rig := newDevicesRig(t, 0)
	if code, _, stderr := rig.run("apply", rig.token(t, request.OpDeviceAdd, "AAAAAAAAAAAAAAAAAAAAAA")); code != 0 {
		t.Fatal(stderr)
	}
	code, stdout, stderr := rig.run("remove", rig.kid)
	if code != 0 || stdout != "removed\n" || stderr != "" {
		t.Fatalf(gotResult, code, stdout, stderr)
	}
	got := rig.saved(t)
	if len(got.Devices) != 0 || len(got.Removed) != 1 || got.Removed[0] != (config.Removed{Kid: rig.kid, At: tickettest.Now.Unix() + 30}) {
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
		t.Fatalf(gotResult, code, stdout, stderr)
	}
}

func TestDevicesApplyAuditFailureLeavesTheConfig(t *testing.T) {
	rig := newDevicesRig(t, 0)
	rig.audit.failWith = errors.New("no syslog")
	code, stdout, stderr := rig.run("apply", rig.token(t, request.OpDeviceAdd, "AAAAAAAAAAAAAAAAAAAAAA"))
	if code != 1 || stdout != "" || !strings.Contains(stderr, "no syslog") || len(rig.saved(t).Devices) != 0 {
		t.Fatalf(gotResult, code, stdout, stderr)
	}
}

func TestDevicesApplyBadTokenIsRefused(t *testing.T) {
	rig := newDevicesRig(t, 0)
	code, stdout, stderr := rig.run("apply", "not-a-token")
	if code != exitRefused || stdout != "" || stderr == "" || len(rig.audit.lines) != 0 {
		t.Fatalf(gotResult, code, stdout, stderr)
	}
}
