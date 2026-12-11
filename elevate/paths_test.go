//go:build linux

package main

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func fakeLstat(m map[string]fileInfo) func(string) (fileInfo, error) {
	return func(p string) (fileInfo, error) {
		fi, ok := m[p]
		if !ok {
			return fileInfo{}, errors.New("no such file: " + p)
		}
		return fi, nil
	}
}

func TestRootOnlyAcceptsRootPath(t *testing.T) {
	root := fileInfo{0, fs.ModeDir | 0o755}
	m := map[string]fileInfo{"/": root, "/usr": root, "/usr/bin": root, "/usr/bin/env": {0, 0o755}}
	if err := rootOnly("/usr/bin/env", fakeLstat(m)); err != nil {
		t.Fatal(err)
	}
}

func TestRootOnlyRefusesUserFolder(t *testing.T) {
	root := fileInfo{0, fs.ModeDir | 0o755}
	m := map[string]fileInfo{"/": root, "/home": root, "/home/u": {1000, fs.ModeDir | 0o755},
		"/home/u/bin": root, "/home/u/bin/x": {0, 0o755}}
	err := rootOnly("/home/u/bin/x", fakeLstat(m))
	if err == nil || !strings.Contains(err.Error(), "/home/u ") || !strings.Contains(err.Error(), "owner uid 1000") {
		t.Fatalf("got %v", err)
	}
}

func TestRootOnlyRefusesGroupWritable(t *testing.T) {
	root := fileInfo{0, fs.ModeDir | 0o755}
	m := map[string]fileInfo{"/": root, "/opt": {0, fs.ModeDir | 0o775}, "/opt/x": {0, 0o755}}
	err := rootOnly("/opt/x", fakeLstat(m))
	if err == nil || !strings.Contains(err.Error(), "/opt ") || !strings.Contains(err.Error(), "group can write") {
		t.Fatalf("got %v", err)
	}
}

func TestRootOnlyRefusesSticky(t *testing.T) {
	root := fileInfo{0, fs.ModeDir | 0o755}
	m := map[string]fileInfo{"/": root, "/tmp": {0, fs.ModeDir | fs.ModeSticky | 0o777}, "/tmp/x": {0, 0o755}}
	err := rootOnly("/tmp/x", fakeLstat(m))
	if err == nil || !strings.Contains(err.Error(), "/tmp ") || !strings.Contains(err.Error(), "others can write") {
		t.Fatalf("got %v", err)
	}
}

func TestRootOnlyRefusesRelative(t *testing.T) {
	if err := rootOnly("x/y", fakeLstat(nil)); err == nil {
		t.Fatal("want an error")
	}
}

func TestCheckRequestPathsResolvesLinks(t *testing.T) {
	real, err := os.MkdirTemp("", "paths-real")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(real)
	// 0777 makes the folder fail for any user who runs the test, root or not.
	if err := os.Chmod(real, 0o777); err != nil {
		t.Fatal(err)
	}
	resolved, err := filepath.EvalSymlinks(real)
	if err != nil {
		t.Fatal(err)
	}
	linkDir, err := os.MkdirTemp("", "paths-link")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(linkDir)
	link := filepath.Join(linkDir, "l")
	if err := os.Symlink(real, link); err != nil {
		t.Fatal(err)
	}
	// The link is the working folder, so the leaf that rootOnly checks first is the 0777 folder itself.
	_, _, err = checkRequestPaths(Request{Argv: []string{"/usr/bin/env"}, Cwd: link})
	if err == nil || !strings.HasPrefix(err.Error(), "folder: ") {
		t.Fatalf("got %v", err)
	}
	if !strings.Contains(err.Error(), resolved+" ") {
		t.Fatalf("error does not name the real folder %s: %v", resolved, err)
	}
	if strings.Contains(err.Error(), link) {
		t.Fatalf("error names the link: %v", err)
	}
}

func TestCheckRequestPathsSessionFolder(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0o777); err != nil {
		t.Fatal(err)
	}
	_, _, err := checkRequestPaths(Request{Argv: []string{"/usr/bin/env"}, Cwd: dir})
	if err == nil || !strings.HasPrefix(err.Error(), "folder: ") {
		t.Fatalf("got %v", err)
	}
}

// Check 9 of the design: the program is an executable file and the folder is a folder. It moved here from
// CheckTicket, with the same texts.
func TestCheckRequestPathsNeedsTheFiles(t *testing.T) {
	cases := []struct {
		name, prog, cwd, want string
	}{
		{"argv0 missing file", "/nonexistent/prog", "/", "ticket: argv[0] is not an executable file"},
		{"argv0 folder", "/tmp", "/", "ticket: argv[0] is not an executable file"},
		{"argv0 not executable", "/etc/hostname", "/", "ticket: argv[0] is not an executable file"},
		{"cwd missing", "/usr/bin/env", "/nonexistent/dir", "ticket: cwd is not a folder"},
		{"cwd is a file", "/usr/bin/env", "/bin/sh", "ticket: cwd is not a folder"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, _, err := checkRequestPaths(Request{Argv: []string{tc.prog}, Cwd: tc.cwd})
			if err == nil || err.Error() != tc.want {
				t.Fatalf("want %q, got %v", tc.want, err)
			}
		})
	}
}

func TestCheckRequestPathsRelativeProgram(t *testing.T) {
	_, _, err := checkRequestPaths(Request{Argv: []string{"env"}, Cwd: "/"})
	if err == nil || !strings.HasPrefix(err.Error(), "program: ") {
		t.Fatalf("got %v", err)
	}
}

// A link to a root-owned program passes the check, because the check follows the link. The caller must then run the
// resolved path, so checkRequestPaths must return it.
func TestCheckRequestPathsReturnsResolved(t *testing.T) {
	linkDir := t.TempDir()
	link := filepath.Join(linkDir, "env-link")
	if err := os.Symlink("/usr/bin/env", link); err != nil {
		t.Fatal(err)
	}
	wantProg, err := filepath.EvalSymlinks("/usr/bin/env")
	if err != nil {
		t.Fatal(err)
	}
	prog, cwd, err := checkRequestPaths(Request{Argv: []string{link}, Cwd: "/"})
	if err != nil {
		t.Fatal(err)
	}
	if prog != wantProg {
		t.Fatalf("program %q, want the resolved %q", prog, wantProg)
	}
	if cwd != "/" {
		t.Fatalf("folder %q", cwd)
	}
}
