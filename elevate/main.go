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

const (
	usage = "usage: claude-rc-elevate request [--runas <user>] [--expires <seconds>] -- <argv...>\n" +
		"       claude-rc-elevate run <token>\n"

	defaultExpires = 300
)

// mode is one mode of the helper: it gets the arguments after the mode name and returns the exit code.
type mode func(args []string, stdout, stderr io.Writer) int

// platformPaths are the fixed files of the helper on a node: the config and the folder of the used numbers.
type platformPaths struct {
	config string
	used   string
}

// requestBuilder returns the canonical request of the platform for the options of request mode.
type requestBuilder func(cfg Config, opts requestArgs, rnd string) ([]byte, error)

// app is the helper: its paths, the request builder of its platform and the modes that only its platform has. newApp
// in wiring_linux.go and wiring_windows.go builds the production app.
type app struct {
	paths        platformPaths
	buildRequest requestBuilder
	modes        map[string]mode
}

func main() {
	os.Exit(newApp().cli(os.Args[1:], os.Stdout, os.Stderr))
}

func (application app) cli(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		_, _ = fmt.Fprint(stderr, usage) // nothing more to do when stderr fails
		return 2
	}
	switch args[0] {
	case "request":
		return application.requestMode(args[1:], stdout, stderr)
	case "version", "--version":
		_, _ = fmt.Fprintln(stdout, version) // the caller sees an empty answer as a failure
		return 0
	}
	if run, ok := application.modes[args[0]]; ok {
		return run(args[1:], stdout, stderr)
	}
	_, _ = fmt.Fprint(stderr, usage) // nothing more to do when stderr fails
	return 2
}

func fail(stderr io.Writer, format string, values ...any) int {
	_, _ = fmt.Fprintf(stderr, "claude-rc-elevate: "+format+"\n", values...) // the exit code still reports the failure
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
	for index := 0; index < len(args); index += 2 {
		if args[index] == "--" {
			opts.argv = args[index+1:]
			break
		}
		if index+1 >= len(args) {
			return opts, usage, false
		}
		if text, ok := opts.set(args[index], args[index+1]); !ok {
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
		seconds, ok := parseExpires(value)
		if !ok {
			return fmt.Sprintf("claude-rc-elevate: --expires must be a number from 1 to %d\n", maxLifetime), false
		}
		opts.expires = seconds
	default:
		return usage, false
	}
	return "", true
}

// parseExpires reads the value of --expires: a number of seconds from 1 to maxLifetime.
func parseExpires(value string) (int, bool) {
	seconds, err := strconv.Atoi(value)
	if err != nil || seconds < 1 || seconds > maxLifetime {
		return 0, false
	}
	return seconds, true
}

// requestMode prints the request for a command. It needs no rights: the
// config is only read for the node name and the PATH. The request holds no
// secret and approves nothing; the ticket check runs again before the command.
func (application app) requestMode(args []string, stdout, stderr io.Writer) int {
	opts, text, ok := parseRequestArgs(args)
	if !ok {
		_, _ = fmt.Fprint(stderr, text) // nothing more to do when stderr fails
		return 2
	}
	cfg, err := LoadConfig(application.paths.config)
	if err != nil {
		return fail(stderr, "%v", err)
	}
	var rnd [16]byte
	if _, err := rand.Read(rnd[:]); err != nil {
		return fail(stderr, "cannot make a random number: %v", err)
	}
	request, err := application.buildRequest(cfg, opts, base64.RawURLEncoding.EncodeToString(rnd[:]))
	if err != nil {
		return fail(stderr, "%v", err)
	}
	_, _ = fmt.Fprintln(stdout, base64.RawURLEncoding.EncodeToString(request)) // the caller sees an empty answer as a failure
	return 0
}
