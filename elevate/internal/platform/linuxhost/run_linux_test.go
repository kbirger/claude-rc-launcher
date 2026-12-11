package linuxhost

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"syscall"
	"testing"

	"github.com/claude-rc-launcher/elevate/internal/request"
)

const (
	// systemPath is a PATH of the two system folders.
	systemPath = "/usr/bin:/bin"
	// plainShell is the shell that every test machine has.
	plainShell = "/bin/sh"
)

// TestMain lets the tests run the test binary as a separate process. With the argument __print__ it is the command
// that StartApproved starts; with ELEVATE_TEST_START set it is the child of startChild. Each child takes only its own
// path and exits there.
func TestMain(tests *testing.M) {
	if len(os.Args) > 1 && os.Args[1] == "__print__" {
		printProcess()
		return
	}
	if os.Getenv("ELEVATE_TEST_START") != "" {
		runStartChild()
		return
	}
	os.Exit(tests.Run())
}

func TestResolveProgram(t *testing.T) {
	got, err := resolveProgram("sh", systemPath)
	if err != nil || !filepath.IsAbs(got) {
		t.Fatalf("sh: got %q, %v", got, err)
	}
	if got, err := resolveProgram(plainShell, "/nonexistent"); err != nil || got != plainShell {
		t.Fatalf("/bin/sh: got %q, %v", got, err)
	}
	if _, err := resolveProgram("no-such-x", systemPath); err == nil || !strings.Contains(err.Error(), "program not found: no-such-x") {
		t.Fatalf("no-such-x: %v", err)
	}
	if _, err := resolveProgram("sh", "relative:"); err == nil {
		t.Fatal("a relative or empty PATH entry must not be searched")
	}
	if _, err := resolveProgram("./sh", "/bin"); err == nil {
		t.Fatal("a relative path with a slash must be refused")
	}
}

// userBin is a PATH of one folder, for the tests of buildEnv.
const userBin = "/usr/bin"

func TestBuildEnv(t *testing.T) {
	t.Setenv("LD_PRELOAD", "/tmp/evil.so")
	alice := &user.User{Username: "alice", HomeDir: "/home/alice"}
	got := buildEnv(alice, "/bin/bash", systemPath, "xterm")
	want := []string{"PATH=/usr/bin:/bin", "HOME=/home/alice", "USER=alice", "LOGNAME=alice", "SHELL=/bin/bash", "TERM=xterm"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	got = buildEnv(alice, "/bin/bash", userBin, "")
	if len(got) != 5 {
		t.Fatalf("TERM must be left out when empty: %v", got)
	}
}

func TestBuildEnvKeepsOnlyAPlainTerm(t *testing.T) {
	alice := &user.User{Username: "alice", HomeDir: "/home/alice"}
	for _, term := range []string{"xterm-256color", "screen.xterm", "vt100", "rxvt-unicode+x", "A_b", strings.Repeat("x", 64)} {
		got := buildEnv(alice, plainShell, userBin, term)
		if len(got) != 6 || got[5] != "TERM="+term {
			t.Fatalf("TERM %q must stay: %v", term, got)
		}
	}
	for _, term := range []string{
		strings.Repeat("x", 65), "xterm\nLD_PRELOAD=/tmp/x.so", "xterm;id", "../../tmp/x", "x y", "x=y", "\x1b[31m", "é",
	} {
		got := buildEnv(alice, plainShell, userBin, term)
		if len(got) != 5 {
			t.Fatalf("TERM %q must be left out: %v", term, got)
		}
	}
}

// startChild runs StartApproved in a child process. The child gets the
// request and the run-as user from the environment, then execs the command.
func startChild(t *testing.T, req request.Request, target *user.User, parentEnv []string) (string, int) {
	t.Helper()
	reqJSON, err := request.EncodeRequest(req)
	if err != nil {
		t.Fatal(err)
	}
	env := append([]string{"ELEVATE_TEST_START=" + string(reqJSON), "ELEVATE_TEST_TARGET=" + target.Username}, parentEnv...)
	cmd := exec.Command(os.Args[0])
	// The child's standard input is a pipe, so a test can tell it from /dev/null.
	cmd.Stdin = strings.NewReader("input\n")
	cmd.Env = env
	out, err := cmd.CombinedOutput()
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		return string(out), ee.ExitCode()
	}
	if err != nil {
		t.Fatal(err)
	}
	return string(out), 0
}

// runStartChild is the child side of startChild.
func runStartChild() {
	req, err := request.DecodeRequest([]byte(os.Getenv("ELEVATE_TEST_START")))
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	target, err := user.Lookup(os.Getenv("ELEVATE_TEST_TARGET"))
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	ids, err := credentials(target)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	env := buildEnv(target, plainShell, systemPath, "xterm")
	// A test can run another program than argv[0], as the resolved path does after a link.
	prog := req.Argv[0]
	if override := os.Getenv("ELEVATE_TEST_PROG"); override != "" {
		prog = override
	}
	err = StartApproved(linuxLaunch{request: req, prog: prog, cwd: req.Cwd, creds: ids, env: env})
	fmt.Fprintln(os.Stderr, err)
	os.Exit(1)
}

// printProcess is the command that StartApproved starts in the tests.
func printProcess() {
	for _, arg := range os.Args {
		fmt.Println("ARG:" + arg)
	}
	cwd, _ := os.Getwd()
	fmt.Println("CWD:" + cwd)
	fmt.Printf("UID:%d\n", os.Getuid())
	if info, err := os.Stdin.Stat(); err == nil {
		if stat, ok := info.Sys().(*syscall.Stat_t); ok {
			fmt.Printf("STDIN:%d:%d\n", stat.Dev, stat.Ino)
		}
	}
	for _, entry := range os.Environ() {
		fmt.Println("ENV:" + entry)
	}
}

func parsePrinted(out string) (args, envs []string, cwd, uid string) {
	args, envs, cwd, uid, _ = parsePrintedStdin(out)
	return
}

func parsePrintedStdin(out string) (args, envs []string, cwd, uid, stdin string) {
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		switch {
		case strings.HasPrefix(line, "STDIN:"):
			stdin = line[6:]
		case strings.HasPrefix(line, "ARG:"):
			args = append(args, line[4:])
		case strings.HasPrefix(line, "ENV:"):
			envs = append(envs, line[4:])
		case strings.HasPrefix(line, "CWD:"):
			cwd = line[4:]
		case strings.HasPrefix(line, "UID:"):
			uid = line[4:]
		}
	}
	return
}

// printerCopy is a copy of the test binary that StartApproved starts in the tests.
type printerCopy struct {
	dir    string   // the folder of the copy
	bin    string   // the copy
	cwd    string   // dir with its links resolved
	parent []string // the environment of the parent process
}

// newPrinterCopy copies the test binary into a new folder that every user can read, so the same test can start it as
// another user.
func newPrinterCopy(t *testing.T) printerCopy {
	t.Helper()
	dir, err := os.MkdirTemp("", "elevate-start-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	if err := os.Chmod(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	src, err := os.ReadFile(os.Args[0])
	if err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(dir, "printer")
	if err := os.WriteFile(bin, src, 0o755); err != nil {
		t.Fatal(err)
	}
	cwd, err := filepath.EvalSymlinks(dir)
	if err != nil {
		t.Fatal(err)
	}
	return printerCopy{dir: dir, bin: bin, cwd: cwd, parent: []string{"LD_PRELOAD=/x", "FOO=bar"}}
}

// devNullID is the device and inode of /dev/null, as printProcess prints them.
func devNullID(t *testing.T) string {
	t.Helper()
	var null syscall.Stat_t
	if err := syscall.Stat("/dev/null", &null); err != nil {
		t.Fatal(err)
	}
	return fmt.Sprintf("%d:%d", null.Dev, null.Ino)
}

// expectStartedAs starts the printer as target through StartApproved and checks what the started process printed.
func expectStartedAs(t *testing.T, printer printerCopy, target *user.User) {
	t.Helper()
	bin, cwd := printer.bin, printer.cwd
	req := request.Request{V: 1, Node: "n1", User: "u", Runas: target.Username, Cwd: cwd,
		Argv: []string{bin, "__print__", "a b", "--flag=1"}, Rand: "x", Exp: 1}
	out, code := startChild(t, req, target, printer.parent)
	if code != 0 {
		t.Fatalf("code %d, output %q", code, out)
	}
	args, envs, gotCwd, uid, stdin := parsePrintedStdin(out)
	if want := devNullID(t); stdin != want {
		t.Fatalf("stdin %q, want /dev/null %q", stdin, want)
	}
	if want := []string{bin, "__print__", "a b", "--flag=1"}; !reflect.DeepEqual(args, want) {
		t.Fatalf("argv %v, want %v", args, want)
	}
	if gotCwd != cwd {
		t.Fatalf("cwd %q, want %q", gotCwd, cwd)
	}
	want := buildEnv(target, plainShell, systemPath, "xterm")
	if !reflect.DeepEqual(envs, want) {
		t.Fatalf("env %v, want %v", envs, want)
	}
	if uid != target.Uid {
		t.Fatalf("uid %s, want %s", uid, target.Uid)
	}
}

func TestStartApproved(t *testing.T) {
	printer := newPrinterCopy(t)

	// The program that runs is the resolved one, and argv[0] stays what the owner approved. Here argv[0] is a path
	// that does not exist, so the run proves that the exec used the resolved path.
	t.Run("runs the resolved program", func(t *testing.T) {
		self, err := user.LookupId(strconv.Itoa(os.Geteuid()))
		if err != nil {
			t.Fatal(err)
		}
		link := filepath.Join(printer.dir, "no-such-link")
		req := request.Request{V: 1, Node: "n1", User: "u", Runas: self.Username, Cwd: printer.cwd,
			Argv: []string{link, "__print__"}, Rand: "x", Exp: 1}
		out, code := startChild(t, req, self, append([]string{"ELEVATE_TEST_PROG=" + printer.bin}, printer.parent...))
		if code != 0 {
			t.Fatalf("code %d, output %q", code, out)
		}
		args, _, _, _ := parsePrinted(out)
		if want := []string{link, "__print__"}; !reflect.DeepEqual(args, want) {
			t.Fatalf("argv %v, want %v", args, want)
		}
	})
	t.Run("current user, no switch", func(t *testing.T) {
		self, err := user.LookupId(strconv.Itoa(os.Geteuid()))
		if err != nil {
			t.Fatal(err)
		}
		expectStartedAs(t, printer, self)
	})
	t.Run("switch to nobody", func(t *testing.T) {
		if os.Geteuid() != 0 {
			t.Skip("needs root to switch the uid")
		}
		nobody, err := user.Lookup("nobody")
		if err != nil {
			t.Skip("no user nobody")
		}
		expectStartedAs(t, printer, nobody)
	})
}
