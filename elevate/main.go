// claude-rc-elevate runs one command as another user when an authentik-signed
// ticket approved exactly that command.
//
//	claude-rc-elevate request [--runas <user>] [--expires <seconds>] -- <argv...>
//	claude-rc-elevate run <token>
//
// "request" runs as the session user and prints the request to approve. "run"
// runs as root through a sudoers line, checks the ticket and runs the command.
// On Windows, "request" prints a version 2 request, and the elevate service
// runs the command.
package main

import (
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"io"
	"os"
	"strconv"
)

// version is set at build time with -ldflags "-X main.version=...".
var version = "dev"

// configPath, usedDir and platformModes are in main_linux.go and main_windows.go.
const (
	usage = "usage: claude-rc-elevate request [--runas <user>] [--expires <seconds>] -- <argv...>\n" +
		"       claude-rc-elevate run <token>\n"

	defaultExpires = 300
)

func main() {
	os.Exit(cli(os.Args[1:], os.Stdout, os.Stderr))
}

func cli(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprint(stderr, usage)
		return 2
	}
	switch args[0] {
	case "request":
		return requestMode(args[1:], stdout, stderr)
	case "version", "--version":
		fmt.Fprintln(stdout, version)
		return 0
	}
	if mode, ok := platformModes[args[0]]; ok {
		return mode(args[1:], stdout, stderr)
	}
	fmt.Fprint(stderr, usage)
	return 2
}

func fail(stderr io.Writer, format string, a ...any) int {
	fmt.Fprintf(stderr, "claude-rc-elevate: "+format+"\n", a...)
	return 1
}

// requestArgs are the options of request mode. runas is empty when --runas was not given.
type requestArgs struct {
	runas   string
	expires int
	argv    []string
}

// parseRequestArgs reads the options of request mode. It returns the text to print and false when they are wrong.
func parseRequestArgs(args []string) (requestArgs, string, bool) {
	opts := requestArgs{expires: defaultExpires}
	for i := 0; i < len(args); i += 2 {
		if args[i] == "--" {
			opts.argv = args[i+1:]
			break
		}
		if i+1 >= len(args) {
			return opts, usage, false
		}
		if text, ok := opts.set(args[i], args[i+1]); !ok {
			return opts, text, false
		}
	}
	if len(opts.argv) == 0 {
		return opts, usage, false
	}
	return opts, "", true
}

// set applies one option and its value. It returns the text to print and false when they are wrong.
func (opts *requestArgs) set(name, value string) (string, bool) {
	switch name {
	case "--runas":
		if value == "" {
			return usage, false
		}
		opts.runas = value
	case "--expires":
		n, err := strconv.Atoi(value)
		if err != nil || n < 1 || n > maxLifetime {
			return fmt.Sprintf("claude-rc-elevate: --expires must be a number from 1 to %d\n", maxLifetime), false
		}
		opts.expires = n
	default:
		return usage, false
	}
	return "", true
}

// requestMode prints the request for a command. It needs no rights: the
// config is only read for the node name and the PATH. The request holds no
// secret and approves nothing; the ticket check runs again before the command.
func requestMode(args []string, stdout, stderr io.Writer) int {
	opts, text, ok := parseRequestArgs(args)
	if !ok {
		_, _ = fmt.Fprint(stderr, text) // nothing more to do when stderr fails
		return 2
	}

	// ELEVATE_REQUEST_CONFIG exists for the tests. It has no power: this mode
	// only prints text, and the run step always reads the fixed path.
	path := configPath
	if p := os.Getenv("ELEVATE_REQUEST_CONFIG"); p != "" {
		path = p
	}
	cfg, err := LoadConfig(path)
	if err != nil {
		return fail(stderr, "%v", err)
	}
	var rnd [16]byte
	if _, err := rand.Read(rnd[:]); err != nil {
		return fail(stderr, "cannot make a random number: %v", err)
	}
	b, err := buildRequest(cfg, opts, base64.RawURLEncoding.EncodeToString(rnd[:]))
	if err != nil {
		return fail(stderr, "%v", err)
	}
	fmt.Fprintln(stdout, base64.RawURLEncoding.EncodeToString(b))
	return 0
}
