package main

import (
	"errors"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// TestMain lets the tests run the helper as a separate process: with
// ELEVATE_TEST_AS_MAIN set, the test binary runs main() instead of the tests.
func TestMain(m *testing.M) {
	if os.Getenv("ELEVATE_TEST_AS_MAIN") == "1" {
		main()
		return
	}
	os.Exit(m.Run())
}

func runSelf(t *testing.T, env []string, args ...string) (string, int) {
	t.Helper()
	cmd := exec.Command(os.Args[0], args...)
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

func TestBuildEnv(t *testing.T) {
	t.Setenv("LD_PRELOAD", "/tmp/evil.so")
	u := &user.User{Username: "alice", HomeDir: "/home/alice"}
	got := buildEnv(u, "/bin/bash", "/usr/bin:/bin", "xterm")
	want := []string{"PATH=/usr/bin:/bin", "HOME=/home/alice", "USER=alice", "LOGNAME=alice", "SHELL=/bin/bash", "TERM=xterm"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	got = buildEnv(u, "/bin/bash", "/usr/bin", "")
	if len(got) != 5 {
		t.Fatalf("TERM must be left out when empty: %v", got)
	}
}

func TestRequestModeTooBig(t *testing.T) {
	cfg := filepath.Join(t.TempDir(), "elevate.json")
	err := os.WriteFile(cfg, []byte(`{"node":"n1","issuer":"https://i","clientId":"c","keys":[{"kid":"k","kty":"EC","crv":"P-256","x":"","y":""}],"path":"/usr/bin:/bin"}`), 0o644)
	if err != nil {
		t.Fatal(err)
	}
	out, code := runSelf(t, []string{"ELEVATE_REQUEST_CONFIG=" + cfg}, "request", "--", "sh", "-c", strings.Repeat("a", 5000))
	if code != 1 || !strings.Contains(out, "4096") || !strings.Contains(out, "the command is too long") {
		t.Fatalf("code %d, output %q", code, out)
	}
	out, code = runSelf(t, []string{"ELEVATE_REQUEST_CONFIG=" + cfg}, "request", "--", "sh", "-c", "true")
	if code != 0 || strings.TrimSpace(out) == "" || strings.Contains(out, " ") {
		t.Fatalf("code %d, output %q", code, out)
	}
	out, code = runSelf(t, []string{"ELEVATE_REQUEST_CONFIG=" + cfg}, "request", "--", "no-such-x")
	if code != 1 || !strings.Contains(out, "program not found: no-such-x") {
		t.Fatalf("code %d, output %q", code, out)
	}
	out, code = runSelf(t, []string{"ELEVATE_REQUEST_CONFIG=" + cfg}, "request", "--expires", "601", "--", "sh")
	if code != 2 {
		t.Fatalf("expires 601: code %d, output %q", code, out)
	}
	if _, code = runSelf(t, nil, "bogus"); code != 2 {
		t.Fatalf("usage: code %d", code)
	}
}

func TestRunNeedsRoot(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("needs a non-root user")
	}
	out, code := runSelf(t, nil, "run", "x.y.z")
	if code != 1 || !strings.Contains(out, "must run through sudo") {
		t.Fatalf("code %d, output %q", code, out)
	}
}
