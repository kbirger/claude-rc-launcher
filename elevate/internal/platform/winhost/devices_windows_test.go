package winhost

import (
	"bytes"
	"crypto/ecdsa"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/devices"
	"github.com/claude-rc-launcher/elevate/internal/request"
	"github.com/claude-rc-launcher/elevate/internal/ticket/tickettest"
)

const deviceRand = "AAAAAAAAAAAAAAAAAAAAAA"

// deviceAudit keeps the audit lines.
type deviceAudit struct {
	mutex sync.Mutex
	lines []string
}

func (audit *deviceAudit) Write(line string) error {
	audit.mutex.Lock()
	defer audit.mutex.Unlock()
	audit.lines = append(audit.lines, line)
	return nil
}

func (audit *deviceAudit) all() []string {
	audit.mutex.Lock()
	defer audit.mutex.Unlock()
	return append([]string(nil), audit.lines...)
}

// deviceRig is the device operations on a temp folder, with a config that pins the test authentik key, and a pipe that
// serves them. Lines without an op go to the run handler of the rig, which only records that it was called.
type deviceRig struct {
	ops    DeviceOps
	audit  *deviceAudit
	signer *ecdsa.PrivateKey
	device config.Device
	pipe   string
	runs   chan string
}

func newDeviceRig(t *testing.T) *deviceRig {
	t.Helper()
	dir := t.TempDir()
	signer := tickettest.NewKey(t)
	rig := &deviceRig{
		audit: &deviceAudit{}, signer: signer, device: tickettest.Device(t, tickettest.NewKey(t), "erin"),
		pipe: testPipe(), runs: make(chan string, 4),
	}
	rig.ops = DeviceOps{
		Paths: config.Paths{Config: filepath.Join(dir, "elevate.json"), Used: filepath.Join(dir, "used")},
		Audit: rig.audit,
		Now:   func() time.Time { return tickettest.Now },
	}
	if err := os.Mkdir(rig.ops.Paths.Used, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := config.SaveConfig(rig.ops.Paths.Config, tickettest.Config(t, signer)); err != nil {
		t.Fatal(err)
	}
	run := func(conn *pipeConn, line []byte) error {
		rig.runs <- string(line)
		return conn.write([]byte("run\n"))
	}
	startServer(t, rig.pipe, routeLine(run, rig.ops))
	return rig
}

// addToken is a ticket that adds the device of the rig.
func (rig *deviceRig) addToken(t *testing.T) string {
	t.Helper()
	key := rig.device.Key
	encoded, err := request.EncodeChange(request.Change{
		V: 3, Op: request.OpDeviceAdd, Nodes: []string{"node1"}, Rand: deviceRand, Exp: tickettest.Now.Unix() + 3600,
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

// send writes one line to the pipe and returns the answer line.
func (rig *deviceRig) send(t *testing.T, line string) string {
	t.Helper()
	client := mustDial(t, rig.pipe)
	clientWrite(t, client, []byte(line+"\n"))
	return strings.TrimSpace(clientReadAll(client))
}

func (rig *deviceRig) sendApply(t *testing.T, token string) string {
	t.Helper()
	line, err := json.Marshal(map[string]string{"op": "devices-apply", "ticket": token})
	if err != nil {
		t.Fatal(err)
	}
	return rig.send(t, string(line))
}

func TestPipeDevicesApplyAnswersAppliedThenAlready(t *testing.T) {
	rig := newDeviceRig(t)
	token := rig.addToken(t)
	if got := rig.sendApply(t, token); got != `{"result":"applied"}` {
		t.Fatalf("first answer = %q", got)
	}
	if got := rig.sendApply(t, token); got != `{"result":"already"}` {
		t.Fatalf("second answer = %q", got)
	}
	if lines := rig.audit.all(); len(lines) != 1 || !strings.HasPrefix(lines[0], "device-change op=device-add kid=") {
		t.Fatalf("audit = %v", lines)
	}
}

func TestPipeDevicesApplyAnswersTheErrorOfABadTicket(t *testing.T) {
	rig := newDeviceRig(t)
	got := rig.sendApply(t, "not-a-ticket")
	var answer map[string]any
	if err := json.Unmarshal([]byte(got), &answer); err != nil || answer["error"] == nil || answer["result"] != nil {
		t.Fatalf("answer = %q, %v", got, err)
	}
}

func TestPipeDevicesListAnswersTheSigners(t *testing.T) {
	rig := newDeviceRig(t)
	if got := rig.sendApply(t, rig.addToken(t)); got != `{"result":"applied"}` {
		t.Fatalf("apply = %q", got)
	}
	var signers devices.Signers
	if err := json.Unmarshal([]byte(rig.send(t, `{"op":"devices-list"}`)), &signers); err != nil {
		t.Fatal(err)
	}
	if !signers.Authentik || len(signers.Devices) != 1 || signers.Devices[0].Kid != rig.device.Kid {
		t.Fatalf("signers = %+v", signers)
	}
}

func TestPipeRefusesAnUnknownOpAndAMalformedDeviceLine(t *testing.T) {
	rig := newDeviceRig(t)
	for line, want := range map[string]string{
		`{"op":"devices-drop"}`:                         `unknown op \"devices-drop\"`,
		`{"op":7}`:                                      "op must be a string",
		`{"op":"devices-list","extra":1}`:               "message: ",
		`{"op":"devices-apply"}`:                        "ticket is required",
		`{"op":"devices-apply","ticket":"t","extra":1}`: "message: ",
	} {
		if got := rig.send(t, line); !strings.Contains(got, want) || !strings.Contains(got, `"ok":false`) {
			t.Fatalf("line %s: answer = %q, want %q", line, got, want)
		}
	}
	if len(rig.audit.all()) != 0 {
		t.Fatal("a refused line wrote an audit line")
	}
}

func TestPipeLineWithoutAnOpIsTheRunRequest(t *testing.T) {
	rig := newDeviceRig(t)
	line := `{"ticket":"t","stdout":1,"stderr":2}`
	if got := rig.send(t, line); got != "run" {
		t.Fatalf("answer = %q", got)
	}
	if got := <-rig.runs; got != line {
		t.Fatalf("run line = %q", got)
	}
}

func (rig *deviceRig) admin(isAdmin bool) DevicesAdmin {
	return DevicesAdmin{Ops: rig.ops, IsAdmin: func() bool { return isAdmin }}
}

func runAdmin(admin DevicesAdmin, args ...string) (int, string, string) {
	var stdout, stderr bytes.Buffer
	code := admin.Mode(args, &stdout, &stderr)
	return code, stdout.String(), stderr.String()
}

func TestDevicesCommandsNeedAnAdministrator(t *testing.T) {
	rig := newDeviceRig(t)
	if got := rig.sendApply(t, rig.addToken(t)); got != `{"result":"applied"}` {
		t.Fatalf("apply = %q", got)
	}
	for _, args := range [][]string{{"list"}, {"remove", rig.device.Kid}} {
		code, stdout, stderr := runAdmin(rig.admin(false), args...)
		if code != 1 || stdout != "" || !strings.Contains(stderr, "devices: needs an administrator") {
			t.Fatalf("%v: got %d %q %q", args, code, stdout, stderr)
		}
	}
	if signers, err := rig.ops.List(); err != nil || len(signers.Devices) != 1 {
		t.Fatalf("the device was removed without an administrator: %+v %v", signers, err)
	}
}

func TestDevicesListAndRemoveForAnAdministrator(t *testing.T) {
	rig := newDeviceRig(t)
	if got := rig.sendApply(t, rig.addToken(t)); got != `{"result":"applied"}` {
		t.Fatalf("apply = %q", got)
	}
	code, stdout, stderr := runAdmin(rig.admin(true), "list")
	if code != 0 || stderr != "" || !strings.Contains(stdout, rig.device.Kid) {
		t.Fatalf("list: %d %q %q", code, stdout, stderr)
	}
	code, stdout, stderr = runAdmin(rig.admin(true), "remove", rig.device.Kid)
	if code != 0 || stdout != "removed\n" || stderr != "" {
		t.Fatalf("remove: %d %q %q", code, stdout, stderr)
	}
	lines := rig.audit.all()
	if last := lines[len(lines)-1]; last != `device-remove-local kid="`+rig.device.Kid+`"` {
		t.Fatalf("audit = %q", last)
	}
}

func TestDevicesRemoveRefusesAnUnknownKid(t *testing.T) {
	rig := newDeviceRig(t)
	if code, _, stderr := runAdmin(rig.admin(true), "remove", "nope"); code != 1 || stderr == "" {
		t.Fatalf("an unknown kid: %d %q", code, stderr)
	}
}

func TestDevicesCommandUsage(t *testing.T) {
	rig := newDeviceRig(t)
	for _, args := range [][]string{{}, {"apply", "t"}, {"list", "x"}, {"remove"}} {
		if code, _, stderr := runAdmin(rig.admin(true), args...); code != 2 || !strings.Contains(stderr, "usage:") {
			t.Fatalf("%v: got %d %q", args, code, stderr)
		}
	}
}

// Two operations at once do not interleave: the config stays one that loads, and each ticket is used once.
func TestDeviceOpsSerialiseConcurrentCalls(t *testing.T) {
	rig := newDeviceRig(t)
	token := rig.addToken(t)
	var group sync.WaitGroup
	results := make(chan devices.Result, 4)
	for range 4 {
		group.Add(1)
		go func() {
			defer group.Done()
			if result, err := rig.ops.Apply(token); err == nil {
				results <- result
			}
		}()
	}
	group.Wait()
	close(results)
	applied := 0
	for result := range results {
		if result == devices.Applied {
			applied++
		}
	}
	if applied != 1 || len(rig.audit.all()) != 1 {
		t.Fatalf("applied %d times, audit %v", applied, rig.audit.all())
	}
}
