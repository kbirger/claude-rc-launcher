package winhost

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/claude-rc-launcher/elevate/internal/request"
)

// joinCommandLine joins the program path and the arguments into one command line with the C runtime quoting rules.
// The program path is the first token.
func joinCommandLine(prog string, args []string) string {
	parts := make([]string, 0, len(args)+1)
	parts = append(parts, syscall.EscapeArg(prog))
	for _, arg := range args {
		parts = append(parts, syscall.EscapeArg(arg))
	}
	return strings.Join(parts, " ")
}

// resolveProgram finds name in the folders of path, which is a Windows PATH string. It uses the .exe extension
// only: a name without an extension gets .exe, and a batch file is refused with a hint. A name with a folder must be
// absolute. Relative and empty PATH entries are skipped, so the current folder is never searched.
func resolveProgram(name, path string) (string, error) {
	notFound := fmt.Errorf("program not found: %s", name)
	name, err := exeName(name)
	if err != nil {
		return "", err
	}
	if strings.ContainsAny(name, `\/`) {
		if request.IsWindowsAbs(name) && isFile(name) {
			return name, nil
		}
		return "", notFound
	}
	if found := searchPath(name, path); found != "" {
		return found, nil
	}
	return "", notFound
}

// exeName gives name with the .exe extension. It refuses a batch file, with a hint, and any other extension.
func exeName(name string) (string, error) {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".bat", ".cmd":
		return "", errors.New("a batch file cannot run directly: name cmd.exe and pass the file with /c")
	case "":
		return name + ".exe", nil
	case ".exe":
		return name, nil
	default:
		return "", fmt.Errorf("only .exe programs can run: %s", name)
	}
}

// searchPath gives the first file name in the absolute folders of path, or "" when there is none.
func searchPath(name, path string) string {
	for _, dir := range strings.Split(path, ";") {
		if !request.IsWindowsAbs(dir) {
			continue
		}
		if candidate := filepath.Join(dir, name); isFile(candidate) {
			return candidate
		}
	}
	return ""
}

func isFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular()
}
