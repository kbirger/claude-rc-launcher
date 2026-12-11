package linuxhost

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/claude-rc-launcher/elevate/internal/request"
)

const (
	// envProgram is a program that root owns on every test machine.
	envProgram = "/usr/bin/env"
	gotError   = "got %v"
)

// diskRule is the path rule on the files of the machine that runs the test.
var diskRule = PosixPathRule{Files: LinuxFileSystem{}}

func TestRootOnlyAcceptsRootPath(t *testing.T) {
	root := fileInfo{0, fs.ModeDir | 0o755}
	tree := map[string]fileInfo{"/": root, "/usr": root, "/usr/bin": root, envProgram: {0, 0o755}}
	if err := fakeRule(tree).check(envProgram); err != nil {
		t.Fatal(err)
	}
}

func TestRootOnlyRefusesUserFolder(t *testing.T) {
	root := fileInfo{0, fs.ModeDir | 0o755}
	tree := map[string]fileInfo{"/": root, "/home": root, "/home/u": {1000, fs.ModeDir | 0o755},
		"/home/u/bin": root, "/home/u/bin/x": {0, 0o755}}
	err := fakeRule(tree).check("/home/u/bin/x")
	if err == nil || !strings.Contains(err.Error(), "/home/u ") || !strings.Contains(err.Error(), "owner uid 1000") {
		t.Fatalf(gotError, err)
	}
}

func TestRootOnlyRefusesGroupWritable(t *testing.T) {
	root := fileInfo{0, fs.ModeDir | 0o755}
	tree := map[string]fileInfo{"/": root, "/opt": {0, fs.ModeDir | 0o775}, "/opt/x": {0, 0o755}}
	err := fakeRule(tree).check("/opt/x")
	if err == nil || !strings.Contains(err.Error(), "/opt ") || !strings.Contains(err.Error(), "group can write") {
		t.Fatalf(gotError, err)
	}
}

func TestRootOnlyRefusesSticky(t *testing.T) {
	root := fileInfo{0, fs.ModeDir | 0o755}
	tree := map[string]fileInfo{"/": root, "/tmp": {0, fs.ModeDir | fs.ModeSticky | 0o777}, "/tmp/x": {0, 0o755}}
	err := fakeRule(tree).check("/tmp/x")
	if err == nil || !strings.Contains(err.Error(), "/tmp ") || !strings.Contains(err.Error(), "others can write") {
		t.Fatalf(gotError, err)
	}
}

func TestRootOnlyRefusesRelative(t *testing.T) {
	if err := fakeRule(nil).check("x/y"); err == nil {
		t.Fatal("want an error")
	}
}

func TestCheckRequestPathsResolvesLinks(t *testing.T) {
	real, err := os.MkdirTemp("", "paths-real")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(real) }) // a leftover temp folder changes no result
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
	t.Cleanup(func() { _ = os.RemoveAll(linkDir) }) // a leftover temp folder changes no result
	link := filepath.Join(linkDir, "l")
	if err := os.Symlink(real, link); err != nil {
		t.Fatal(err)
	}
	// The link is the working folder, so the leaf that rootOnly checks first is the 0777 folder itself.
	_, _, err = diskRule.checkRequestPaths(request.Request{Argv: []string{envProgram}, Cwd: link})
	if err == nil || !strings.HasPrefix(err.Error(), "folder: ") {
		t.Fatalf(gotError, err)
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
	_, _, err := diskRule.checkRequestPaths(request.Request{Argv: []string{envProgram}, Cwd: dir})
	if err == nil || !strings.HasPrefix(err.Error(), "folder: ") {
		t.Fatalf(gotError, err)
	}
}

// Check 9 of the design: the program is an executable file and the folder is a folder. It moved here from
// CheckTicket, with the same texts.
func TestCheckRequestPathsNeedsTheFiles(t *testing.T) {
	const notExecutable = "ticket: argv[0] is not an executable file"
	const notFolder = "ticket: cwd is not a folder"
	cases := []struct {
		name, prog, cwd, want string
	}{
		{"argv0 missing file", "/nonexistent/prog", "/", notExecutable},
		{"argv0 folder", "/tmp", "/", notExecutable},
		{"argv0 not executable", "/etc/hostname", "/", notExecutable},
		{"cwd missing", envProgram, "/nonexistent/dir", notFolder},
		{"cwd is a file", envProgram, "/bin/sh", notFolder},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, _, err := diskRule.checkRequestPaths(request.Request{Argv: []string{tc.prog}, Cwd: tc.cwd})
			if err == nil || err.Error() != tc.want {
				t.Fatalf("want %q, got %v", tc.want, err)
			}
		})
	}
}

func TestCheckRequestPathsRelativeProgram(t *testing.T) {
	_, _, err := diskRule.checkRequestPaths(request.Request{Argv: []string{"env"}, Cwd: "/"})
	if err == nil || !strings.HasPrefix(err.Error(), "program: ") {
		t.Fatalf(gotError, err)
	}
}

// A link to a root-owned program passes the check, because the check follows the link. The caller must then run the
// resolved path, so checkRequestPaths must return it.
func TestCheckRequestPathsReturnsResolved(t *testing.T) {
	linkDir := t.TempDir()
	link := filepath.Join(linkDir, "env-link")
	if err := os.Symlink(envProgram, link); err != nil {
		t.Fatal(err)
	}
	wantProg, err := filepath.EvalSymlinks(envProgram)
	if err != nil {
		t.Fatal(err)
	}
	prog, cwd, err := diskRule.checkRequestPaths(request.Request{Argv: []string{link}, Cwd: "/"})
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
