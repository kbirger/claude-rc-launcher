package main

import (
	"bytes"
	"errors"
	"io/fs"
	"os"
	"os/user"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/request"
	"github.com/claude-rc-launcher/elevate/internal/ticket/tickettest"
)

// hostTool is the one program of hostTree.
const hostTool = "/usr/bin/tool"

func noSuchFile(path string) error { return errors.New("no such file: " + path) }

// fakeLinuxFiles is a machine made of a map: each path has an owner and a mode, and no path is a link.
type fakeLinuxFiles struct {
	tree map[string]fileInfo
}

func (files fakeLinuxFiles) lstat(path string) (fileInfo, error) {
	info, ok := files.tree[path]
	if !ok {
		return fileInfo{}, noSuchFile(path)
	}
	return info, nil
}

func (files fakeLinuxFiles) evalSymlinks(path string) (string, error) {
	if _, ok := files.tree[path]; !ok {
		return "", noSuchFile(path)
	}
	return path, nil
}

func (files fakeLinuxFiles) stat(path string) (os.FileInfo, error) {
	info, ok := files.tree[path]
	if !ok {
		return nil, noSuchFile(path)
	}
	return fakeFileInfo{name: filepath.Base(path), mode: info.mode}, nil
}

type fakeFileInfo struct {
	name string
	mode fs.FileMode
}

func (info fakeFileInfo) Name() string       { return info.name }
func (info fakeFileInfo) Size() int64        { return 0 }
func (info fakeFileInfo) Mode() fs.FileMode  { return info.mode }
func (info fakeFileInfo) ModTime() time.Time { return time.Time{} }
func (info fakeFileInfo) IsDir() bool        { return info.mode.IsDir() }
func (info fakeFileInfo) Sys() any           { return nil }

func fakeRule(tree map[string]fileInfo) posixPathRule {
	return posixPathRule{files: fakeLinuxFiles{tree: tree}}
}

// hostTree has a root-only program /usr/bin/tool, the root folder, and a folder /opt that its group can write.
func hostTree() map[string]fileInfo {
	folder := fileInfo{0, fs.ModeDir | 0o755}
	return map[string]fileInfo{
		"/": folder, "/usr": folder, "/usr/bin": folder, hostTool: {0, 0o755},
		"/opt": {0, fs.ModeDir | 0o775},
	}
}

func currentUser(t *testing.T) *user.User {
	t.Helper()
	self, err := user.LookupId(strconv.Itoa(os.Geteuid()))
	if err != nil {
		t.Fatal(err)
	}
	return self
}

// testHost is a host on hostTree whose only run-as user is "svc", the user that runs the test. It records each launch.
func testHost(t *testing.T, launches *[]linuxLaunch) linuxExecHost {
	t.Helper()
	self := currentUser(t)
	return linuxExecHost{
		rule: fakeRule(hostTree()),
		lookupUser: func(name string) (*user.User, error) {
			if name == "svc" {
				return self, nil
			}
			return nil, user.UnknownUserError(name)
		},
		shell: func(string) string { return "/bin/zsh" },
		term:  "xterm",
		path:  "/usr/bin:/bin",
		exec: func(launch linuxLaunch) error {
			*launches = append(*launches, launch)
			return errors.New("exec ended")
		},
	}
}

func hostRequest(cwd, runas string) request.Request {
	return request.Request{V: 1, Runas: runas, Cwd: cwd, Argv: []string{hostTool, "a b"}}
}

func TestLinuxHostRefusesAGroupWritableFolder(t *testing.T) {
	var launches []linuxLaunch
	_, err := testHost(t, &launches).Prepare(hostRequest("/opt", "svc"))
	want := "folder: /opt can be written by a user other than root (group can write)"
	if err == nil || err.Error() != want {
		t.Fatalf("want %q, got %v", want, err)
	}
}

func TestLinuxHostRefusesAnUnknownRunasUser(t *testing.T) {
	var launches []linuxLaunch
	_, err := testHost(t, &launches).Prepare(hostRequest("/", "ghost"))
	if err == nil || !strings.HasPrefix(err.Error(), "run-as user: ") {
		t.Fatalf("want a run-as user error, got %v", err)
	}
}

func TestLinuxHostRunsWhatItPrepared(t *testing.T) {
	var launches []linuxLaunch
	host := testHost(t, &launches)
	request := hostRequest("/", "svc")
	launch, err := host.Prepare(request)
	if err != nil {
		t.Fatal(err)
	}
	if len(launches) != 0 {
		t.Fatal("prepare started the command")
	}
	if _, err := host.Run(launch); err == nil || err.Error() != "exec ended" {
		t.Fatalf("want the exec error, got %v", err)
	}
	if len(launches) != 1 {
		t.Fatalf("launches %d", len(launches))
	}
	expectLaunchOf(t, launches[0], request)
}

// expectLaunchOf checks that got runs request as the test user "svc", with the environment of testHost.
func expectLaunchOf(t *testing.T, got linuxLaunch, request request.Request) {
	t.Helper()
	self := currentUser(t)
	if got.prog != hostTool || got.cwd != "/" || !reflect.DeepEqual(got.request.Argv, request.Argv) {
		t.Fatalf("launch %+v", got)
	}
	if want := buildEnv(self, "/bin/zsh", "/usr/bin:/bin", "xterm"); !reflect.DeepEqual(got.env, want) {
		t.Fatalf("env %v, want %v", got.env, want)
	}
	if strconv.Itoa(got.creds.uid) != self.Uid || got.creds.name != self.Username {
		t.Fatalf("creds %+v for %s", got.creds, self.Username)
	}
}

// fakeSyslog is an audit log that records its lines.
type fakeSyslog struct {
	lines []string
}

func (audit *fakeSyslog) Write(line string) error {
	audit.lines = append(audit.lines, line)
	return nil
}

// TestLinuxRunModeRunsAnApprovedTicket drives the whole run mode with a real ticket and fake machine parts.
func TestLinuxRunModeRunsAnApprovedTicket(t *testing.T) {
	key := tickettest.NewKey(t)
	ticket := tickettest.NewCase(t, key)
	ticket.Request.Runas, ticket.Request.Cwd, ticket.Request.Argv = "svc", "/", []string{hostTool, "x"}
	ticket.Request.Exp = time.Now().Unix() + 300
	ticket.Claims["iat"], ticket.Claims["exp"] = time.Now().Unix(), time.Now().Unix()+300
	cfg := tickettest.Config(t, key)
	cfg.RunAs = []string{"svc"}
	var launches []linuxLaunch
	audit := &fakeSyslog{}
	mode := linuxRunMode{
		paths:   config.Paths{Config: writeTestConfig(t, cfg), Used: t.TempDir()},
		host:    testHost(t, &launches),
		audit:   audit,
		geteuid: func() int { return 0 },
		getenv:  environment{"SUDO_USER": "bob", "SUDO_UID": "1000", "TERM": "vt100"}.get,
		lookupCaller: func(name string) (*user.User, error) {
			return &user.User{Username: name, Uid: "1000"}, nil
		},
		now: time.Now,
	}
	var stderr bytes.Buffer
	if code := mode.command([]string{ticket.Token(t)}, nil, &stderr); code != 1 {
		t.Fatalf("code %d", code)
	}
	if stderr.String() != "claude-rc-elevate: exec ended\n" {
		t.Fatalf("stderr %q", stderr.String())
	}
	if len(launches) != 1 || len(audit.lines) != 1 || !strings.HasPrefix(audit.lines[0], "approved by alice: user=bob runas=svc") {
		t.Fatalf("launches %+v, audit %q", launches, audit.lines)
	}
	if env := launches[0].env; env[len(env)-1] != "TERM=vt100" {
		t.Fatalf("env %v", launches[0].env)
	}
}

func TestLinuxRunModeNeedsRoot(t *testing.T) {
	mode := linuxRunMode{geteuid: func() int { return 1000 }}
	var stderr bytes.Buffer
	if code := mode.command([]string{"x.y.z"}, nil, &stderr); code != 1 ||
		!strings.Contains(stderr.String(), "must run through sudo") {
		t.Fatalf("code %d, stderr %q", code, stderr.String())
	}
	if code := mode.command(nil, nil, &stderr); code != 2 {
		t.Fatalf("no token: code %d", code)
	}
}

// environment is a fake process environment.
type environment map[string]string

func (env environment) get(name string) string { return env[name] }

// writeTestConfig writes cfg as an elevate.json that only its owner can write, and returns its path.
func writeTestConfig(t *testing.T, cfg config.Config) string {
	t.Helper()
	raw, err := request.CanonicalJSON(cfg)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "elevate.json")
	if err := os.WriteFile(path, raw, 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}
