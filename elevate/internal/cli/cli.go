// Package cli holds what the modes of the helper print on both platforms: the usage text and the error line.
package cli

import (
	"fmt"
	"io"
)

// Usage is the usage text of the helper.
const Usage = "usage: claude-rc-elevate request [--runas <user>] [--expires <seconds>] -- <argv...>\n" +
	"       claude-rc-elevate run <token>\n" +
	"       claude-rc-elevate devices apply <token>\n" +
	"       claude-rc-elevate devices list\n" +
	"       claude-rc-elevate devices remove <kid>\n"

// Fail prints the error line of a mode, with the name of the helper first, and returns the exit code 1.
func Fail(stderr io.Writer, format string, values ...any) int {
	_, _ = fmt.Fprintf(stderr, "claude-rc-elevate: "+format+"\n", values...) // the exit code still reports the failure
	return 1
}
