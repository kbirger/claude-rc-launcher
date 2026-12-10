package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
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

// resolveProgramWindows finds name in the folders of path, which is a Windows PATH string. It uses the .exe extension
// only: a name without an extension gets .exe, and a batch file is refused with a hint. A name with a folder must be
// absolute. Relative and empty PATH entries are skipped, so the current folder is never searched.
func resolveProgramWindows(name, path string) (string, error) {
	notFound := fmt.Errorf("program not found: %s", name)
	ext := strings.ToLower(filepath.Ext(name))
	switch ext {
	case ".bat", ".cmd":
		return "", errors.New("a batch file cannot run directly: name cmd.exe and pass the file with /c")
	case "":
		name += ".exe"
	case ".exe":
	default:
		return "", fmt.Errorf("only .exe programs can run: %s", name)
	}
	if strings.ContainsAny(name, `\/`) {
		if isWindowsAbs(name) && isFile(name) {
			return name, nil
		}
		return "", notFound
	}
	for _, dir := range strings.Split(path, ";") {
		if !isWindowsAbs(dir) {
			continue
		}
		if p := filepath.Join(dir, name); isFile(p) {
			return p, nil
		}
	}
	return "", notFound
}

func isFile(p string) bool {
	fi, err := os.Stat(p)
	return err == nil && fi.Mode().IsRegular()
}
