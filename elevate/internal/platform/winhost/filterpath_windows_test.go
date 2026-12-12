package winhost

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestFilterPathKeepsTheAdminOnlyFolders(t *testing.T) {
	system := filepath.Join(os.Getenv("SystemRoot"), "System32")
	temp := t.TempDir()
	var stdout, stderr bytes.Buffer
	code := PathFilter{Rule: machineRule}.Mode([]string{system + ";" + temp + ";;" + os.Getenv("SystemRoot") + ";" + strings.ToUpper(system)},
		&stdout, &stderr)
	if code != 0 {
		t.Fatalf("code = %d, stderr = %q", code, stderr.String())
	}
	// The empty entry is dropped, the temp folder is refused, and the second System32 is a duplicate.
	if got := stdout.String(); got != system+";"+os.Getenv("SystemRoot")+"\n" {
		t.Fatalf("stdout = %q", got)
	}
	if !strings.Contains(stderr.String(), "skipped "+temp+": ") {
		t.Fatalf("stderr = %q", stderr.String())
	}
}

func TestFilterPathWithoutAFolderIsAnError(t *testing.T) {
	var stdout, stderr bytes.Buffer
	if code := (PathFilter{Rule: machineRule}).Mode([]string{t.TempDir()}, &stdout, &stderr); code != 1 {
		t.Fatalf("code = %d", code)
	}
	if !strings.Contains(stderr.String(), "no folder of the list passes the path rule") {
		t.Fatalf("stderr = %q", stderr.String())
	}
}

func TestFilterPathNeedsOneArgument(t *testing.T) {
	var stdout, stderr bytes.Buffer
	if code := (PathFilter{Rule: machineRule}).Mode(nil, &stdout, &stderr); code != 2 {
		t.Fatalf("code = %d", code)
	}
}
