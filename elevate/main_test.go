//go:build linux

package main

import (
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"syscall"
	"testing"

	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/request"
)

// TestMain lets the tests run the helper as a separate process: with
// ELEVATE_TEST_AS_MAIN set, the test binary runs main() instead of the tests.
func TestMain(tests *testing.M) {
	if len(os.Args) > 1 && os.Args[1] == "__print__" {
		printProcess()
		return
	}
	if os.Getenv("ELEVATE_TEST_START") != "" {
		runStartChild()
		return
	}
	if os.Getenv("ELEVATE_TEST_AS_MAIN") == "1" {
		main()
		return
	}
	os.Exit(tests.Run())
}

func runSelf(t *testing.T, env []string, args ...string) (string, int) {
	t.Helper()
	return runSelfStdin(t, nil, env, args...)
}

// runSelfStdin is runSelf with a standard input. A non-nil reader makes the
// child's descriptor 0 a pipe.
func runSelfStdin(t *testing.T, stdin io.Reader, env []string, args ...string) (string, int) {
	t.Helper()
	cmd := exec.Command(os.Args[0], args...)
	cmd.Stdin = stdin
	cmd.Env = append([]string{"ELEVATE_TEST_AS_MAIN=1"}, env...)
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

func TestResolveProgram(t *testing.T) {
	got, err := resolveProgram("sh", "/usr/bin:/bin")
	if err != nil || !filepath.IsAbs(got) {
		t.Fatalf("sh: got %q, %v", got, err)
	}
	if got, err := resolveProgram("/bin/sh", "/nonexistent"); err != nil || got != "/bin/sh" {
		t.Fatalf("/bin/sh: got %q, %v", got, err)
	}
	if _, err := resolveProgram("no-such-x", "/usr/bin:/bin"); err == nil || !strings.Contains(err.Error(), "program not found: no-such-x") {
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
	got := buildEnv(alice, "/bin/bash", "/usr/bin:/bin", "xterm")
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
		got := buildEnv(alice, "/bin/sh", userBin, term)
		if len(got) != 6 || got[5] != "TERM="+term {
			t.Fatalf("TERM %q must stay: %v", term, got)
		}
	}
	for _, term := range []string{
		strings.Repeat("x", 65), "xterm\nLD_PRELOAD=/tmp/x.so", "xterm;id", "../../tmp/x", "x y", "x=y", "\x1b[31m", "é",
	} {
		got := buildEnv(alice, "/bin/sh", userBin, term)
		if len(got) != 5 {
			t.Fatalf("TERM %q must be left out: %v", term, got)
		}
	}
}

// requestApp is an app whose config is a test file, and whose used numbers folder is a temporary folder. It has the
// modes of the production app, so a test can call any of them in this process.
func requestApp(t *testing.T) app {
	t.Helper()
	cfg := filepath.Join(t.TempDir(), "elevate.json")
	err := os.WriteFile(cfg, []byte(`{"node":"n1","issuer":"https://i","clientId":"c","keys":[{"kid":"k","kty":"EC","crv":"P-256","x":"","y":""}],"path":"/usr/bin:/bin"}`), 0o644)
	if err != nil {
		t.Fatal(err)
	}
	production := newApp()
	return app{paths: config.Paths{Config: cfg, Used: t.TempDir()}, buildRequest: production.buildRequest,
		modes: production.modes}
}

// runApp runs the cli of application in this process and returns its output, stdout then stderr, and its exit code.
func runApp(application app, args ...string) (string, int) {
	var stdout, stderr strings.Builder
	code := application.cli(args, &stdout, &stderr)
	return stdout.String() + stderr.String(), code
}

// runWant is what a run of the cli must give: its exit code, and texts that its output must contain.
type runWant struct {
	code  int
	parts []string
}

// expectRun runs the cli of application with args, checks it against want, and returns the output.
func expectRun(t *testing.T, application app, want runWant, args ...string) string {
	t.Helper()
	out, code := runApp(application, args...)
	if code != want.code {
		t.Fatalf("%q: code %d, want %d, output %q", args, code, want.code, out)
	}
	for _, part := range want.parts {
		if !strings.Contains(out, part) {
			t.Fatalf("%q: output %q does not contain %q", args, out, part)
		}
	}
	return out
}

func TestRequestModeTooBig(t *testing.T) {
	application := requestApp(t)
	expectRun(t, application, runWant{code: 1, parts: []string{"5632", "the command is too long"}},
		"request", "--", "sh", "-c", strings.Repeat("a", 6000))
	out := expectRun(t, application, runWant{code: 0}, "request", "--", "sh", "-c", "true")
	if strings.TrimSpace(out) == "" || strings.Contains(out, " ") {
		t.Fatalf("output %q", out)
	}
	expectRun(t, application, runWant{code: 1, parts: []string{"program not found: no-such-x"}}, "request", "--", "no-such-x")
	expectRun(t, application, runWant{code: 2}, "request", "--expires", "601", "--", "sh")
	expectRun(t, application, runWant{code: 2}, "bogus")
}

func TestRequestModeUsesRoot(t *testing.T) {
	application := requestApp(t)
	// Run from a temp folder: the request must not carry it.
	t.Chdir(t.TempDir())
	var stdout, stderr strings.Builder
	if code := application.cli([]string{"request", "--", "sh", "-c", "true"}, &stdout, &stderr); code != 0 {
		t.Fatalf("code %d, stderr %q", code, stderr.String())
	}
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(stdout.String()))
	if err != nil {
		t.Fatalf("not base64url: %v, output %q", err, stdout.String())
	}
	req, err := request.DecodeRequest(raw)
	if err != nil {
		t.Fatal(err)
	}
	if req.Cwd != "/" {
		t.Fatalf("cwd is %q, want /", req.Cwd)
	}
}

// TestRunNeedsRoot runs the production app. It reaches no file, because the euid check comes first, and it does not
// run as root.
func TestRunNeedsRoot(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("needs a non-root user")
	}
	out, code := runApp(newApp(), "run", "x.y.z")
	if code != 1 || !strings.Contains(out, "must run through sudo") {
		t.Fatalf("code %d, output %q", code, out)
	}
}

// TestMainRunsTheProductionApp runs main() in a child process, for the usage text and its exit code.
func TestMainRunsTheProductionApp(t *testing.T) {
	out, code := runSelf(t, nil, "bogus")
	if code != 2 || !strings.HasPrefix(out, "usage: claude-rc-elevate request") {
		t.Fatalf("code %d, output %q", code, out)
	}
}

// startChild runs startApproved in a child process. The child gets the
// request and the run-as user from the environment, then execs the command.
func startChild(t *testing.T, req request.Request, target *user.User, parentEnv []string) (string, int) {
	t.Helper()
	reqJSON, err := request.EncodeRequest(req)
	if err != nil {
		t.Fatal(err)
	}
	env := append([]string{"ELEVATE_TEST_START=" + string(reqJSON), "ELEVATE_TEST_TARGET=" + target.Username}, parentEnv...)
	// The child's standard input is a pipe, so a test can tell it from /dev/null.
	return runSelfStdin(t, strings.NewReader("input\n"), env)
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
	env := buildEnv(target, "/bin/sh", "/usr/bin:/bin", "xterm")
	// A test can run another program than argv[0], as the resolved path does after a link.
	prog := req.Argv[0]
	if override := os.Getenv("ELEVATE_TEST_PROG"); override != "" {
		prog = override
	}
	err = startApproved(linuxLaunch{request: req, prog: prog, cwd: req.Cwd, creds: ids, env: env})
	fmt.Fprintln(os.Stderr, err)
	os.Exit(1)
}

// printProcess is the command that startApproved starts in the tests.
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

// printerCopy is a copy of the test binary that startApproved starts in the tests.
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

// expectStartedAs starts the printer as target through startApproved and checks what the started process printed.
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
	want := buildEnv(target, "/bin/sh", "/usr/bin:/bin", "xterm")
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
