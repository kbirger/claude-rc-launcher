package winhost

import (
	"fmt"
	"io"
	"strings"

	"github.com/claude-rc-launcher/elevate/internal/cli"
)

// PathFilter is the "filter-path" mode.
type PathFilter struct {
	Rule ACLPathRule
}

// Mode prints the folders of a PATH list that pass the path rule, joined with ";", in their order and once
// each. It prints each refused folder with the reason on stderr. install.ps1 uses it to write the fixed PATH of
// elevate.json, so that the rule exists only here and the service, which checks the same rule at start, can serve.
func (filter PathFilter) Mode(args []string, stdout, stderr io.Writer) int {
	if len(args) != 1 {
		_, _ = fmt.Fprint(stderr, "usage: claude-rc-elevate filter-path <folder>;<folder>...\n") // nothing more to do when stderr fails
		return 2
	}
	var kept []string
	seen := map[string]bool{}
	for _, folder := range strings.Split(args[0], ";") {
		if folder == "" || seen[strings.ToLower(folder)] {
			continue
		}
		seen[strings.ToLower(folder)] = true
		if err := filter.Rule.checkPathFolders(folder); err != nil {
			_, _ = fmt.Fprintf(stderr, "skipped %s: %v\n", folder, err) // a lost note changes no result
			continue
		}
		kept = append(kept, folder)
	}
	if len(kept) == 0 {
		return cli.Fail(stderr, "no folder of the list passes the path rule")
	}
	_, _ = fmt.Fprintln(stdout, strings.Join(kept, ";")) // the caller sees an empty answer as a failure
	return 0
}
