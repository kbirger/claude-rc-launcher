package winhost

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"github.com/claude-rc-launcher/elevate/internal/config"
	"golang.org/x/sys/windows"
)

// currentSid is the user SID of the test process.
func currentSid(t *testing.T) *windows.SID {
	t.Helper()
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		t.Fatalf("token user: %v", err)
	}
	sid, err := user.User.Sid.Copy()
	if err != nil {
		t.Fatalf("copy SID: %v", err)
	}
	return sid
}

// connectedPipe makes a pipe, connects this process to it as the client, and returns the server end.
func connectedPipe(t *testing.T) windows.Handle {
	t.Helper()
	name, err := windows.UTF16PtrFromString(fmt.Sprintf(`\\.\pipe\claude-rc-elevate-test-%d`, os.Getpid()))
	if err != nil {
		t.Fatal(err)
	}
	server, err := windows.CreateNamedPipe(name, windows.PIPE_ACCESS_DUPLEX,
		windows.PIPE_TYPE_BYTE|windows.PIPE_WAIT|windows.PIPE_REJECT_REMOTE_CLIENTS, 1, 4096, 4096, 0, nil)
	if err != nil {
		t.Fatalf("CreateNamedPipe: %v", err)
	}
	t.Cleanup(func() { _ = windows.CloseHandle(server) })
	client, err := windows.CreateFile(name, windows.GENERIC_READ|windows.GENERIC_WRITE, 0, nil, windows.OPEN_EXISTING, 0, 0)
	if err != nil {
		t.Fatalf("connect: %v", err)
	}
	t.Cleanup(func() { _ = windows.CloseHandle(client) })
	if err := windows.ConnectNamedPipe(server, nil); err != nil && !errors.Is(err, windows.ERROR_PIPE_CONNECTED) {
		t.Fatalf("ConnectNamedPipe: %v", err)
	}
	return server
}

func TestCallerFromPipeNamesAListedAccount(t *testing.T) {
	server := connectedPipe(t)
	sid := currentSid(t).String()
	accounts := []config.Account{{Name: "other", SID: "S-1-5-21-1-2-3-1001"}, {Name: `HOST\tester`, SID: sid}}

	caller, err := callerFromPipe(server, accounts)
	if err != nil {
		t.Fatalf("callerFromPipe: %v", err)
	}
	if caller.User != `HOST\tester` || caller.SID != sid {
		t.Fatalf("caller = %+v, want HOST\\tester with %s", caller, sid)
	}
}

func TestCallerFromPipeRefusesAnAccountThatIsNotListed(t *testing.T) {
	server := connectedPipe(t)
	_, err := callerFromPipe(server, []config.Account{{Name: "other", SID: "S-1-5-21-1-2-3-1001"}})
	if err == nil || err.Error() != "caller: account is not a session account" {
		t.Fatalf("err = %v", err)
	}
}

func TestCallerFromPipeRefusesAHandleThatIsNotAPipe(t *testing.T) {
	file, err := os.Create(filepath.Join(t.TempDir(), "file"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = file.Close() }()
	if _, err := callerFromPipe(windows.Handle(file.Fd()), []config.Account{{Name: "x", SID: currentSid(t).String()}}); err == nil {
		t.Fatal("callerFromPipe accepted a file")
	}
}

// skipOutsideCI skips a test that needs administrator rights. On CI the runner has them, so there the test fails
// instead, and a check that never ran cannot pass unseen.
func skipOutsideCI(t *testing.T, format string, args ...any) {
	t.Helper()
	if os.Getenv("CI") != "" {
		t.Fatalf(format, args...)
	}
	t.Skipf(format, args...)
}
