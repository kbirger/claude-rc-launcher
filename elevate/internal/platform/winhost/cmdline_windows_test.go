package winhost

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/claude-rc-launcher/elevate/internal/request"
)

func TestJoinCommandLine(t *testing.T) {
	cases := []struct {
		name string
		prog string
		args []string
		want string
	}{
		{"program with spaces", `C:\Program Files\Git\cmd\git.exe`, []string{"status"}, `"C:\Program Files\Git\cmd\git.exe" status`},
		{"empty argument", `C:\x.exe`, []string{""}, `C:\x.exe ""`},
		{"quote", `C:\x.exe`, []string{`a"b`}, `C:\x.exe a\"b`},
		{"quote and space", `C:\x.exe`, []string{`a "b`}, `C:\x.exe "a \"b"`},
		{"trailing backslash with a space", `C:\x.exe`, []string{`a b\`}, `C:\x.exe "a b\\"`},
		{"no arguments", `C:\x.exe`, nil, `C:\x.exe`},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			if got := joinCommandLine(testCase.prog, testCase.args); got != testCase.want {
				t.Fatalf("got %s want %s", got, testCase.want)
			}
		})
	}
}

// The command line that request mode joins must pass the check that the ticket check runs.
func TestJoinCommandLineStartsWithProg(t *testing.T) {
	for _, prog := range []string{`C:\Program Files\Git\cmd\git.exe`, `C:\Windows\System32\whoami.exe`} {
		if !request.CmdlineStartsWith(joinCommandLine(prog, []string{"a b"}), prog) {
			t.Fatalf("%s: the joined line does not start with the program", prog)
		}
	}
}

func TestResolveProgramWindows(t *testing.T) {
	const tool, script, batch = "tool.exe", "script.bat", "a batch file"
	dir := t.TempDir()
	for _, name := range []string{tool, script, "other.cmd", "plain.ps1"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	path := `relative;` + dir
	want := filepath.Join(dir, tool)
	for _, name := range []string{"tool", tool, "TOOL.EXE", want} {
		got, err := resolveProgram(name, path)
		if err != nil || !strings.EqualFold(got, want) {
			t.Fatalf("%s: got %q, %v", name, got, err)
		}
	}
	for name, msg := range map[string]string{
		script: batch, "other.cmd": batch, filepath.Join(dir, script): batch,
		"plain.ps1": "only .exe", "missing": "program not found", `sub\` + tool: "program not found",
	} {
		if _, err := resolveProgram(name, path); err == nil || !strings.Contains(err.Error(), msg) {
			t.Fatalf("%s: want %q, got %v", name, msg, err)
		}
	}
	// A relative entry of PATH is never searched.
	if _, err := resolveProgram("tool", "relative"); err == nil {
		t.Fatal("a relative PATH entry was searched")
	}
}
