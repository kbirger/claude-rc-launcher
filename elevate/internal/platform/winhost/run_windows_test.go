package winhost

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/claude-rc-launcher/elevate/internal/approval"
	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/request"
	"github.com/claude-rc-launcher/elevate/internal/ticket"
	"github.com/claude-rc-launcher/elevate/internal/ticket/tickettest"
	"github.com/claude-rc-launcher/elevate/internal/usedstore"
	"github.com/claude-rc-launcher/elevate/internal/wintest"
	"golang.org/x/sys/windows"
)

const (
	cmdExe      = "cmd.exe"
	testAccount = `HOST\tester`
	exitZero    = "/c exit 0"
	auditsAre   = "audits = %v"
	answerIs    = "answer = %v"
)

// runSetup is a served pipe whose handler is handleRun, with a signing key and a recorded audit.
type runSetup struct {
	key    *tickettest.Case
	cfg    config.Config
	pipe   string
	mu     sync.Mutex
	audits []string
	// auditErr, when set, is the error of the audit.
	auditErr error
}

func newRunSetup(t *testing.T) *runSetup {
	t.Helper()
	key := tickettest.NewKey(t)
	cfg := tickettest.Config(t, key)
	cfg.RunAs = nil
	cfg.Path = systemDir(t) + ";" + filepath.Dir(systemDir(t))
	cfg.Accounts = []config.Account{{Name: testAccount, SID: wintest.CurrentSid(t).String()}}
	setup := &runSetup{key: tickettest.NewCase(t, key), cfg: cfg, pipe: testPipe()}
	deps := runDeps{
		approval: approval.Approval[request.RequestV2]{
			Tickets: ticket.V2Tickets(cfg),
			Used:    usedstore.UsedStore{Dir: t.TempDir()},
			Audit:   setup,
			Now:     func() time.Time { return tickettest.Now },
		},
		accounts: cfg.Accounts,
		rule:     machineRule,
		launcher: machineLauncher(cfg.Path),
	}
	startServer(t, setup.pipe, func(conn *pipeConn, line []byte) error { return handleRun(conn, line, deps) })
	return setup
}

// Write is the audit log of the setup. Like the Event Log audit, its error names what it could not write.
func (setup *runSetup) Write(line string) error {
	setup.mu.Lock()
	defer setup.mu.Unlock()
	if setup.auditErr != nil {
		return fmt.Errorf("cannot write the audit record: %w", setup.auditErr)
	}
	setup.audits = append(setup.audits, line)
	return nil
}

// request is an approved request of cmd.exe with the arguments after the program.
func (setup *runSetup) request(t *testing.T, args string) request.RequestV2 {
	t.Helper()
	random := make([]byte, 16)
	if _, err := rand.Read(random); err != nil {
		t.Fatal(err)
	}
	cmd := filepath.Join(systemDir(t), cmdExe)
	return request.RequestV2{V: 2, Node: setup.cfg.Node, User: testAccount, Runas: request.RunasSystem,
		Cwd: systemDir(t), Prog: cmd, Cmdline: cmd + " " + args, Rand: tickettest.B64(random), Exp: tickettest.Now.Unix() + 300}
}

func (setup *runSetup) ticket(t *testing.T, req request.RequestV2) string {
	t.Helper()
	nonce := tickettest.B64(tickettest.MustEncodeV2(t, req))
	setup.key.Nonce = &nonce
	return setup.key.Token(t)
}

// send sends the run message and returns the answer line.
func (setup *runSetup) send(t *testing.T, ticket string, stdout, stderr windows.Handle) map[string]any {
	t.Helper()
	client := mustDial(t, setup.pipe)
	line, err := json.Marshal(map[string]any{"ticket": ticket, "stdout": uint64(stdout), "stderr": uint64(stderr)})
	if err != nil {
		t.Fatal(err)
	}
	clientWrite(t, client, append(line, '\n'))
	var answer map[string]any
	if err := json.Unmarshal([]byte(clientReadAll(client)), &answer); err != nil {
		t.Fatalf("answer: %v", err)
	}
	return answer
}

// outputFile makes a file for the output of a command and returns its handle and path.
func outputFile(t *testing.T) (windows.Handle, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "out.txt")
	name, _ := windows.UTF16PtrFromString(path)
	handle, err := windows.CreateFile(name, windows.GENERIC_WRITE, windows.FILE_SHARE_READ, nil, windows.CREATE_ALWAYS, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = windows.CloseHandle(handle) })
	return handle, path
}

func readText(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return strings.ReplaceAll(string(data), "\r\n", "\n")
}

func wantError(t *testing.T, answer map[string]any, text string) {
	t.Helper()
	if answer["ok"] != false || !strings.Contains(answer["error"].(string), text) {
		t.Fatalf("answer = %v, want an error with %q", answer, text)
	}
}

func TestRunWritesTheOutputToTheClientsFile(t *testing.T) {
	setup := newRunSetup(t)
	out, path := outputFile(t)
	answer := setup.send(t, setup.ticket(t, setup.request(t, "/c echo hello")), out, out)
	if answer["ok"] != true || answer["exit"] != float64(0) {
		t.Fatalf(answerIs, answer)
	}
	if got := readText(t, path); got != "hello\n" {
		t.Fatalf("output = %q", got)
	}
	if len(setup.audits) != 1 || !strings.Contains(setup.audits[0], `cmdline="`) {
		t.Fatalf(auditsAre, setup.audits)
	}
}

func TestRunKeepsTheOrderOfOneHandleForBothStreams(t *testing.T) {
	setup := newRunSetup(t)
	out, path := outputFile(t)
	setup.send(t, setup.ticket(t, setup.request(t, "/c echo one& 1>&2 echo two& echo three")), out, out)
	if got := readText(t, path); got != "one\ntwo\nthree\n" {
		t.Fatalf("output = %q", got)
	}
}

func TestRunReturnsTheExitCode(t *testing.T) {
	setup := newRunSetup(t)
	out, _ := outputFile(t)
	answer := setup.send(t, setup.ticket(t, setup.request(t, "/c exit 3")), out, out)
	if answer["ok"] != true || answer["exit"] != float64(3) {
		t.Fatalf(answerIs, answer)
	}
}

func TestRunRefusesAReusedTicket(t *testing.T) {
	setup := newRunSetup(t)
	out, _ := outputFile(t)
	ticket := setup.ticket(t, setup.request(t, exitZero))
	setup.send(t, ticket, out, out)
	wantError(t, setup.send(t, ticket, out, out), "ticket: already used")
}

// TestRunKeepsTheTicketAfterARefusal sends one ticket twice. The first message names handles that are not open, so the
// copy refuses it before the claim. The same ticket then runs with a real file.
func TestRunKeepsTheTicketAfterARefusal(t *testing.T) {
	setup := newRunSetup(t)
	ticket := setup.ticket(t, setup.request(t, exitZero))
	wantError(t, setup.send(t, ticket, windows.Handle(0x7ff0), windows.Handle(0x7ff4)),
		"stdout: cannot copy the handle of the client")
	if len(setup.audits) != 0 {
		t.Fatalf(auditsAre, setup.audits)
	}
	out, _ := outputFile(t)
	if answer := setup.send(t, ticket, out, out); answer["ok"] != true || answer["exit"] != float64(0) {
		t.Fatalf(answerIs, answer)
	}
	if len(setup.audits) != 1 {
		t.Fatalf(auditsAre, setup.audits)
	}
}

func TestRunRefusesATicketOfAnotherUserBeforeAnyCopy(t *testing.T) {
	setup := newRunSetup(t)
	req := setup.request(t, exitZero)
	req.User = `HOST\other`
	// The handle values are not open: a copy would fail with another error.
	wantError(t, setup.send(t, setup.ticket(t, req), windows.Handle(0x7ff0), windows.Handle(0x7ff4)),
		"ticket: user is not the sudo user")
	if len(setup.audits) != 0 {
		t.Fatalf(auditsAre, setup.audits)
	}
}

func TestRunRefusesAConsole(t *testing.T) {
	name, _ := windows.UTF16PtrFromString("CONOUT$")
	console, err := windows.CreateFile(name, windows.GENERIC_READ|windows.GENERIC_WRITE, windows.FILE_SHARE_WRITE, nil,
		windows.OPEN_EXISTING, 0, 0)
	if err != nil {
		wintest.SkipOutsideCI(t, "this test process has no console: %v", err)
	}
	defer func() { _ = windows.CloseHandle(console) }()
	setup := newRunSetup(t)
	wantError(t, setup.send(t, setup.ticket(t, setup.request(t, "/c echo x")), console, console),
		"a console is not supported: redirect the output")
	if len(setup.audits) != 0 {
		t.Fatalf(auditsAre, setup.audits)
	}
}

func TestRunDoesNotRunWithoutTheAuditRecord(t *testing.T) {
	setup := newRunSetup(t)
	setup.auditErr = errors.New("the log is full")
	out, path := outputFile(t)
	wantError(t, setup.send(t, setup.ticket(t, setup.request(t, "/c echo ran")), out, out),
		"cannot write the audit record: the log is full")
	if got := readText(t, path); got != "" {
		t.Fatalf("the command ran: %q", got)
	}
}

func TestRunRefusesAFolderOtherThanTheSystemFolder(t *testing.T) {
	setup := newRunSetup(t)
	req := setup.request(t, exitZero)
	req.Cwd = filepath.Dir(systemDir(t))
	out, _ := outputFile(t)
	wantError(t, setup.send(t, setup.ticket(t, req), out, out), "is not the system folder")
}

// junctionTo makes a junction to target in a new temporary folder and returns its path. A session can make one
// without any privilege.
func junctionTo(t *testing.T, target string) string {
	t.Helper()
	link := filepath.Join(t.TempDir(), "link")
	if out, err := exec.Command(cmdExe, "/c", "mklink", "/J", link, target).CombinedOutput(); err != nil {
		t.Fatalf("mklink: %v: %s", err, out)
	}
	return link
}

// The owner approves the path on the page. A path through a junction would run another program than the one shown.
func TestRunRefusesAProgramPathThatIsNotFinal(t *testing.T) {
	setup := newRunSetup(t)
	req := setup.request(t, exitZero)
	req.Prog = filepath.Join(junctionTo(t, systemDir(t)), cmdExe)
	req.Cmdline = req.Prog + " " + exitZero
	out, _ := outputFile(t)
	wantError(t, setup.send(t, setup.ticket(t, req), out, out), "is not the approved path")
}

func TestRunRefusesAFolderPathThatIsNotFinal(t *testing.T) {
	setup := newRunSetup(t)
	req := setup.request(t, exitZero)
	req.Cwd = junctionTo(t, systemDir(t))
	out, _ := outputFile(t)
	wantError(t, setup.send(t, setup.ticket(t, req), out, out), "is not the approved path")
}

func TestRunEndsTheCommandWhenTheClientGoes(t *testing.T) {
	setup := newRunSetup(t)
	out, path := outputFile(t)
	client := dialOwned(t, setup.pipe)
	ticket := setup.ticket(t, setup.request(t, "/c echo started& ping -n 30 127.0.0.1 >nul& echo finished"))
	line, _ := json.Marshal(map[string]any{"ticket": ticket, "stdout": uint64(out), "stderr": uint64(out)})
	clientWrite(t, client, append(line, '\n'))
	for deadline := time.Now().Add(10 * time.Second); !strings.Contains(readText(t, path), "started"); {
		if time.Now().After(deadline) {
			t.Fatal("the command did not start")
		}
		time.Sleep(50 * time.Millisecond)
	}
	_ = windows.CloseHandle(client)
	time.Sleep(3 * time.Second)
	if got := readText(t, path); strings.Contains(got, "finished") {
		t.Fatalf("the command ran to its end: %q", got)
	}
}

// dialOwned connects to name; the test closes the handle itself.
func dialOwned(t *testing.T, name string) windows.Handle {
	t.Helper()
	name16, _ := windows.UTF16PtrFromString(name)
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		handle, err := windows.CreateFile(name16, windows.GENERIC_READ|windows.GENERIC_WRITE, 0, nil, windows.OPEN_EXISTING, 0, 0)
		if err == nil {
			return handle
		}
		if time.Now().After(deadline) {
			t.Fatalf("dial: %v", err)
		}
	}
}
