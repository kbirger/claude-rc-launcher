package winhost

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unsafe"

	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/wintest"
	"golang.org/x/sys/windows"
)

var pipeCounter atomic.Int32

var procWaitNamedPipe = windows.NewLazySystemDLL("kernel32.dll").NewProc("WaitNamedPipeW")

// waitNamedPipe waits up to ms milliseconds for a free instance of the pipe, as a client does.
func waitNamedPipe(name *uint16, ms uint32) error {
	if ok, _, err := procWaitNamedPipe.Call(uintptr(unsafe.Pointer(name)), uintptr(ms)); ok == 0 {
		return err
	}
	return nil
}

// testPipe is a new pipe name for one test.
func testPipe() string {
	return fmt.Sprintf(`\\.\pipe\claude-rc-elevate-test-%d-%d`, os.Getpid(), pipeCounter.Add(1))
}

// ownerOnly is a pipe access list that gives the test process full control, as the service has as SYSTEM.
func ownerOnly(t *testing.T) string {
	return "D:P(A;;GA;;;" + wintest.CurrentSid(t).String() + ")"
}

// startServer serves name until the test ends. It returns the error channel of serveOn.
func startServer(t *testing.T, name string, handle func(*pipeConn, []byte) error) <-chan error {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- serveOn(ctx, pipeAddress{name: name, sddl: ownerOnly(t)}, handle, nil) }()
	t.Cleanup(func() {
		cancel()
		select {
		case err := <-done:
			t.Logf("serveOn ended: %v", err)
		case <-time.After(10 * time.Second):
			t.Error("serveOn did not stop")
		}
	})
	return done
}

// dial connects to name as a client, and waits up to wait for a free instance.
func dial(t *testing.T, name string, wait time.Duration) (windows.Handle, error) {
	t.Helper()
	name16, err := windows.UTF16PtrFromString(name)
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(wait)
	for {
		handle, err := windows.CreateFile(name16, windows.GENERIC_READ|windows.GENERIC_WRITE, 0, nil, windows.OPEN_EXISTING, 0, 0)
		if err == nil {
			t.Cleanup(func() { _ = windows.CloseHandle(handle) })
			return handle, nil
		}
		if time.Now().After(deadline) {
			return 0, err
		}
		if errors.Is(err, windows.ERROR_PIPE_BUSY) {
			_ = waitNamedPipe(name16, 50)
		} else {
			time.Sleep(20 * time.Millisecond)
		}
	}
}

func mustDial(t *testing.T, name string) windows.Handle {
	t.Helper()
	handle, err := dial(t, name, 5*time.Second)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	return handle
}

func clientWrite(t *testing.T, handle windows.Handle, data []byte) {
	t.Helper()
	var done uint32
	if err := windows.WriteFile(handle, data, &done, nil); err != nil {
		t.Fatalf("client write: %v", err)
	}
}

// clientReadAll reads until the server closes the pipe.
func clientReadAll(handle windows.Handle) string {
	var out bytes.Buffer
	buf := make([]byte, 4096)
	for {
		var done uint32
		err := windows.ReadFile(handle, buf, &done, nil)
		out.Write(buf[:done])
		if err != nil || done == 0 {
			return out.String()
		}
	}
}

func TestServeHandsTheFirstLineToTheHandler(t *testing.T) {
	name := testPipe()
	got := make(chan string, 1)
	startServer(t, name, func(conn *pipeConn, line []byte) error {
		got <- string(line)
		return conn.write([]byte("ok\n"))
	})
	client := mustDial(t, name)
	clientWrite(t, client, []byte(`{"ticket":"t"}`+"\n"))
	if line := <-got; line != `{"ticket":"t"}` {
		t.Fatalf("line = %q", line)
	}
	if out := clientReadAll(client); out != "ok\n" {
		t.Fatalf("answer = %q", out)
	}
}

func TestServeWritesTheErrorOfTheHandler(t *testing.T) {
	name := testPipe()
	startServer(t, name, func(*pipeConn, []byte) error { return errors.New(`ticket: "bad"`) })
	client := mustDial(t, name)
	clientWrite(t, client, []byte("x\n"))
	if out := clientReadAll(client); out != `{"ok":false,"error":"ticket: \"bad\""}`+"\n" {
		t.Fatalf("answer = %q", out)
	}
}

func TestServeRefusesANameThatIsHeld(t *testing.T) {
	name := testPipe()
	startServer(t, name, func(*pipeConn, []byte) error { return nil })
	mustDial(t, name) // the first server listens
	readyCalled := false
	err := serveOn(context.Background(), pipeAddress{name: name, sddl: ownerOnly(t)}, func(*pipeConn, []byte) error { return nil },
		func() { readyCalled = true })
	if err == nil || !strings.HasPrefix(err.Error(), "serve: ") {
		t.Fatalf(errIs, err)
	}
	if readyCalled {
		t.Fatal("ready was called for a server that could not make its pipe")
	}
}

// The service reports Running only on ready, so a client can connect once ready was called.
func TestServeCallsReadyOnceThePipeExists(t *testing.T) {
	name := testPipe()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ready := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		done <- serveOn(ctx, pipeAddress{name: name, sddl: ownerOnly(t)}, func(*pipeConn, []byte) error { return nil }, func() { close(ready) })
	}()
	select {
	case <-ready:
	case <-time.After(10 * time.Second):
		t.Fatal("ready was not called")
	}
	client, err := dial(t, name, 0)
	if err != nil {
		t.Fatalf("no pipe after ready: %v", err)
	}
	_ = windows.CloseHandle(client)
	cancel()
	t.Logf("serveOn ended: %v", <-done)
}

func TestWaitReadyGivesTheErrorOfAFailedStart(t *testing.T) {
	failed := errors.New("config: accounts is empty")
	done := make(chan error, 1)
	done <- failed
	if err := waitReady(make(chan struct{}), done); !errors.Is(err, failed) {
		t.Fatalf(errIs, err)
	}
	ready := make(chan struct{})
	close(ready)
	if err := waitReady(ready, make(chan error)); err != nil {
		t.Fatalf(errIs, err)
	}
}

func TestServeClosesAClientThatSendsNothing(t *testing.T) {
	name := testPipe()
	var calls atomic.Int32
	startServer(t, name, func(*pipeConn, []byte) error { calls.Add(1); return nil })
	client := mustDial(t, name)
	start := time.Now()
	out := clientReadAll(client)
	elapsed := time.Since(start)
	if elapsed < 4*time.Second || elapsed > 9*time.Second {
		t.Fatalf("closed after %v", elapsed)
	}
	if out != `{"ok":false,"error":"pipe: no request line within 5 seconds"}`+"\n" || calls.Load() != 0 {
		t.Fatalf("answer = %q, calls = %d", out, calls.Load())
	}
}

func TestServeClosesALineOver16KiB(t *testing.T) {
	name := testPipe()
	var calls atomic.Int32
	startServer(t, name, func(*pipeConn, []byte) error { calls.Add(1); return nil })
	client := mustDial(t, name)
	// I/O on a synchronous handle runs one call at a time, so the write must end before the read starts. The server
	// reads 20 KiB before it refuses, and the last byte fits in the pipe buffer, so the write ends.
	var done uint32
	_ = windows.WriteFile(client, append(bytes.Repeat([]byte("a"), 20*1024), '\n'), &done, nil)
	out := clientReadAll(client)
	if !strings.Contains(out, "pipe: the request line is longer than 16 KiB") || calls.Load() != 0 {
		t.Fatalf("answer = %q, calls = %d", out, calls.Load())
	}
}

func TestServeServesFourAtOnce(t *testing.T) {
	name := testPipe()
	release := make(chan struct{})
	var calls atomic.Int32
	startServer(t, name, func(*pipeConn, []byte) error {
		calls.Add(1)
		<-release
		return nil
	})
	for range maxConnections {
		clientWrite(t, mustDial(t, name), []byte("x\n"))
	}
	for deadline := time.Now().Add(5 * time.Second); calls.Load() < maxConnections; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("%d handlers run", calls.Load())
		}
	}
	if _, err := dial(t, name, 500*time.Millisecond); err == nil {
		t.Fatal("a fifth client connected while four were served")
	}
	release <- struct{}{}
	if _, err := dial(t, name, 5*time.Second); err != nil {
		t.Fatalf("the fifth client did not connect after one ended: %v", err)
	}
	close(release)
}

func TestServeStopsWhenTheContextEnds(t *testing.T) {
	name := testPipe()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- serveOn(ctx, pipeAddress{name: name, sddl: ownerOnly(t)}, func(*pipeConn, []byte) error { return nil }, nil)
	}()
	mustDial(t, name)
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("serveOn: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("serveOn did not stop")
	}
}

func TestPipeSDDL(t *testing.T) {
	got := pipeSDDL([]config.Account{{Name: "a", SID: "S-1-5-21-1-2-3-1001"}, {Name: "b", SID: "S-1-5-21-1-2-3-1002"}})
	want := "D:P(A;;GA;;;SY)(A;;0x12019b;;;S-1-5-21-1-2-3-1001)(A;;0x12019b;;;S-1-5-21-1-2-3-1002)"
	if got != want {
		t.Fatalf("pipeSDDL = %s", got)
	}
}

// A session account may read and write the pipe, but it may not add a server instance of it: such an instance could
// answer the request of another session.
func TestAClientAccountCannotAddAnInstance(t *testing.T) {
	sa, err := securityAttributes("D:P(A;;" + clientRights + ";;;" + wintest.CurrentSid(t).String() + ")")
	if err != nil {
		t.Fatal(err)
	}
	name := testPipe()
	name16, err := windows.UTF16PtrFromString(name)
	if err != nil {
		t.Fatal(err)
	}
	mode := uint32(windows.PIPE_TYPE_BYTE | windows.PIPE_WAIT | windows.PIPE_REJECT_REMOTE_CLIENTS)
	first, err := windows.CreateNamedPipe(name16, windows.PIPE_ACCESS_DUPLEX|windows.FILE_FLAG_FIRST_PIPE_INSTANCE, mode,
		maxConnections, 4096, 4096, 0, sa)
	if err != nil {
		t.Fatalf("first instance: %v", err)
	}
	defer func() { _ = windows.CloseHandle(first) }()

	second, err := windows.CreateNamedPipe(name16, windows.PIPE_ACCESS_DUPLEX, mode, maxConnections, 4096, 4096, 0, nil)
	if err == nil {
		_ = windows.CloseHandle(second)
		t.Fatal("an account with the client rights added an instance")
	}
	if _, err := dial(t, name, 2*time.Second); err != nil {
		t.Fatalf("a client with the client rights cannot open the pipe for read and write: %v", err)
	}
}

func TestServeChecksRefusesAConfigWithoutAccounts(t *testing.T) {
	err := machineRule.serveChecks(config.Config{Path: `C:\Windows\System32`}, filepath.Join(os.Getenv("SystemRoot"), "System32", "cmd.exe"))
	if err == nil || err.Error() != "config: accounts is empty" {
		t.Fatalf(errIs, err)
	}
}

func TestServeChecksRefusesAConfigThatAUserCanWrite(t *testing.T) {
	file := filepath.Join(t.TempDir(), "elevate.json")
	if err := os.WriteFile(file, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{Path: `C:\Windows\System32`, Accounts: []config.Account{{Name: "a", SID: wintest.CurrentSid(t).String()}}}
	err := machineRule.serveChecks(cfg, file)
	if err == nil || !strings.HasPrefix(err.Error(), "config: ") {
		t.Fatalf(errIs, err)
	}
}
