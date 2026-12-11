//go:build linux

package main

import (
	"encoding/base64"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/request"
)

// TestMain lets the tests run the helper as a separate process: with
// ELEVATE_TEST_AS_MAIN set, the test binary runs main() instead of the tests.
func TestMain(tests *testing.M) {
	if os.Getenv("ELEVATE_TEST_AS_MAIN") == "1" {
		main()
		return
	}
	os.Exit(tests.Run())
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
