package winhost

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The request names the final paths, so the page shows the program that the service runs.
func TestFinalRequestPathsFollowAJunction(t *testing.T) {
	target := t.TempDir()
	tool := filepath.Join(target, "tool.exe")
	if err := os.WriteFile(tool, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	link := junctionTo(t, target)

	files := Win32FileSystem{}
	prog, cwd, err := WindowsRequests{Files: files}.finalRequestPaths(filepath.Join(link, "tool.exe"))
	if err != nil {
		t.Fatal(err)
	}
	wantProg, err := files.finalPath(tool)
	if err != nil {
		t.Fatal(err)
	}
	wantCwd, err := files.finalPath(systemDir(t))
	if err != nil {
		t.Fatal(err)
	}
	if prog != wantProg || cwd != wantCwd {
		t.Fatalf("got %q, %q; want %q, %q", prog, cwd, wantProg, wantCwd)
	}
	if strings.Contains(prog, `\link\`) {
		t.Fatalf("the program path still goes through the junction: %q", prog)
	}
}
