package main

import (
	"fmt"
	"io"
)

const (
	configPath = "/etc/claude-rc/elevate.json"
	usedDir    = "/var/lib/claude-rc-elevate"
)

// platformModes are the modes of the helper that only this platform has. "run" runs as root through a sudoers line.
var platformModes = map[string]func(args []string, stdout, stderr io.Writer) int{
	"run": func(args []string, _, stderr io.Writer) int {
		if len(args) != 1 {
			_, _ = fmt.Fprint(stderr, usage) // nothing more to do when stderr fails
			return 2
		}
		return runMode(args[0], stderr)
	},
}
