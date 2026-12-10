package main

import "io"

const (
	configPath = `C:\ProgramData\claude-rc-elevate\elevate.json`
	usedDir    = `C:\ProgramData\claude-rc-elevate\used`
)

// platformModes are the modes of the helper that only this platform has. "serve" runs the elevate service.
var platformModes = map[string]func(args []string, stdout, stderr io.Writer) int{
	"serve": serveMode,
}
