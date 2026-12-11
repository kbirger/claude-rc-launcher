package winhost

import (
	"crypto/rand"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/claude-rc-launcher/elevate/internal/approval"
	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/request"
	"github.com/claude-rc-launcher/elevate/internal/ticket"
	"github.com/claude-rc-launcher/elevate/internal/ticket/tickettest"
	"golang.org/x/sys/windows"
)

// unopenedHandles are handle values that are not open: a copy of them would fail with another error.
var unopenedHandles = runMessage{Stdout: windows.Handle(0x7ff0), Stderr: windows.Handle(0x7ff4)}

// hostFiles is a fake machine whose system folder is the System32 of the test machine, and whose paths from cmd.exe
// up to the drive are admin only. The program must still exist, because the run step checks that it is a file.
func hostFiles(t *testing.T) fakeWin32Files {
	t.Helper()
	system := systemDir(t)
	tree := map[string]aclInfo{filepath.Join(system, cmdExe): admin}
	for path := system; ; path = filepath.Dir(path) {
		tree[path] = asFolder(admin)
		if filepath.Dir(path) == path {
			break
		}
	}
	return fakeWin32Files{tree: tree, finals: map[string]string{}, system: system}
}

type fakeRunning struct {
	exit uint32
}

// wait ends at once: killed when the client is already gone, else with the exit code.
func (running fakeRunning) wait(clientGone <-chan struct{}) (uint32, bool) {
	select {
	case <-clientGone:
		return 1, true
	default:
		return running.exit, false
	}
}

type fakeLauncher struct {
	launches []windowsLaunch
	running  fakeRunning
}

func (launcher *fakeLauncher) start(launch windowsLaunch) (runningCommand, error) {
	launcher.launches = append(launcher.launches, launch)
	return launcher.running, nil
}

type fakePipeClient struct {
	gone  chan struct{}
	exits []uint32
}

func (client *fakePipeClient) Handle() windows.Handle { return 0 }

func (client *fakePipeClient) watchClose() (<-chan struct{}, func()) {
	return client.gone, func() {
		// The fake watch has nothing to stop.
	}
}

func (client *fakePipeClient) writeExit(code uint32) error {
	client.exits = append(client.exits, code)
	return nil
}

func TestWindowsHostRefusesAProgramPathThatIsNotFinalBeforeAnyCopy(t *testing.T) {
	files := hostFiles(t)
	link := `C:\link\cmd.exe`
	files.finals[link] = filepath.Join(files.system, cmdExe)
	host := &windowsRunHost{client: windows.CurrentProcess(), message: unopenedHandles, rule: ACLPathRule{Files: files}}
	_, err := host.Prepare(request.RequestV2{Prog: link, Cwd: files.system})
	if err == nil || !strings.HasPrefix(err.Error(), "program: ") || !strings.Contains(err.Error(), "is not the approved path") {
		t.Fatalf(errIs, err)
	}
	if host.output != nil {
		t.Fatal("prepare copied the output handles")
	}
}

func TestWindowsHostRefusesAFolderOtherThanTheSystemFolder(t *testing.T) {
	files := hostFiles(t)
	host := &windowsRunHost{client: windows.CurrentProcess(), message: unopenedHandles, rule: ACLPathRule{Files: files}}
	_, err := host.Prepare(request.RequestV2{Prog: filepath.Join(files.system, cmdExe), Cwd: filepath.Dir(files.system)})
	if err == nil || !strings.HasPrefix(err.Error(), "folder: ") || !strings.Contains(err.Error(), "is not the system folder") {
		t.Fatalf(errIs, err)
	}
}

// acceptingUsed accepts the number of every ticket.
type acceptingUsed struct{}

func (acceptingUsed) Claim(string, int64, time.Time) error { return nil }

// acceptingAudit accepts every audit line.
type acceptingAudit struct{}

func (acceptingAudit) Write(string) error { return nil }

// hostRun is one approved request of cmd.exe for a fake client in this process, on hostFiles.
type hostRun struct {
	host     *windowsRunHost
	launcher *fakeLauncher
	client   *fakePipeClient
	core     approval.Approval[request.RequestV2]
	caller   config.Caller
}

func newHostRun(t *testing.T, exit uint32) *hostRun {
	t.Helper()
	key := tickettest.NewKey(t)
	tokenCase := tickettest.NewCase(t, key)
	cfg := tickettest.Config(t, key)
	files := hostFiles(t)
	random := make([]byte, 16)
	if _, err := rand.Read(random); err != nil {
		t.Fatal(err)
	}
	cmd := filepath.Join(files.system, cmdExe)
	req := request.RequestV2{V: 2, Node: cfg.Node, User: testAccount, Runas: request.RunasSystem, Cwd: files.system,
		Prog: cmd, Cmdline: cmd + " " + exitZero, Rand: tickettest.B64(random), Exp: tickettest.Now.Unix() + 300}
	nonce := tickettest.B64(tickettest.MustEncodeV2(t, req))
	tokenCase.Nonce = &nonce
	out, _ := outputFile(t)
	run := &hostRun{
		launcher: &fakeLauncher{running: fakeRunning{exit: exit}},
		client:   &fakePipeClient{gone: make(chan struct{})},
		core: approval.Approval[request.RequestV2]{
			Tickets: ticket.V2Tickets(cfg),
			Used:    acceptingUsed{},
			Audit:   acceptingAudit{},
			Now:     func() time.Time { return tickettest.Now },
		},
		caller: config.Caller{User: testAccount},
	}
	run.host = &windowsRunHost{
		client:   windows.CurrentProcess(),
		message:  runMessage{Ticket: tokenCase.Token(t), Stdout: out, Stderr: out},
		rule:     ACLPathRule{Files: files},
		launcher: run.launcher,
		conn:     run.client,
	}
	return run
}

func TestWindowsRunSendsTheExitCodeOfTheLauncher(t *testing.T) {
	run := newHostRun(t, 7)
	if err := runForClient(run.host, run.caller, run.core); err != nil {
		t.Fatal(err)
	}
	if len(run.client.exits) != 1 || run.client.exits[0] != 7 {
		t.Fatalf("exits %v", run.client.exits)
	}
	if len(run.launcher.launches) != 1 || run.launcher.launches[0].prog != filepath.Join(systemDir(t), cmdExe) {
		t.Fatalf("launches %+v", run.launcher.launches)
	}
	if run.host.output == nil || run.host.output.stdout != 0 {
		t.Fatal("the copies of the output handles are still open")
	}
}

func TestWindowsRunSendsNoAnswerWhenTheClientIsGone(t *testing.T) {
	run := newHostRun(t, 0)
	close(run.client.gone)
	if err := runForClient(run.host, run.caller, run.core); err != nil {
		t.Fatal(err)
	}
	if len(run.client.exits) != 0 {
		t.Fatalf("an answer went to a client that is gone: %v", run.client.exits)
	}
}
