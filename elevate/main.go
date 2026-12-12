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

	"github.com/claude-rc-launcher/elevate/internal/cli"
	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/request"
)

// version is set at build time with -ldflags "-X main.version=...".
var version = "dev"

const defaultExpires = 300

// mode is one mode of the helper: it gets the arguments after the mode name and returns the exit code.
type mode func(args []string, stdout, stderr io.Writer) int

// requestBuilder returns the canonical request of the platform for the options of request mode.
type requestBuilder func(cfg config.Config, opts request.Args, rnd string) ([]byte, error)

// app is the helper: the config path of request mode, the request builder of its platform and the modes that only its
// platform has. Each mode holds its own paths. newApp in wiring_linux.go and wiring_windows.go builds the production app.
type app struct {
	configPath   string
	buildRequest requestBuilder
	modes        map[string]mode
}

func main() {
	os.Exit(newApp().cli(os.Args[1:], os.Stdout, os.Stderr))
}

func (application app) cli(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		_, _ = fmt.Fprint(stderr, cli.Usage) // nothing more to do when stderr fails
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
	_, _ = fmt.Fprint(stderr, cli.Usage) // nothing more to do when stderr fails
	return 2
}

// parseRequestArgs reads the options of request mode. It returns the text to print and false when they are wrong.
func parseRequestArgs(args []string) (request.Args, string, bool) {
	opts := request.Args{Expires: defaultExpires}
	for index := 0; index < len(args); index += 2 {
		if args[index] == "--" {
			opts.Argv = args[index+1:]
			break
		}
		if index+1 >= len(args) {
			return opts, cli.Usage, false
		}
		if text, ok := setRequestOption(&opts, args[index], args[index+1]); !ok {
			return opts, text, false
		}
	}
	if len(opts.Argv) == 0 {
		return opts, cli.Usage, false
	}
	return opts, "", true
}

// setRequestOption applies one option and its value to opts. It returns the text to print and false when they are
// wrong.
func setRequestOption(opts *request.Args, name, value string) (string, bool) {
	switch name {
	case "--runas":
		if value == "" {
			return cli.Usage, false
		}
		opts.Runas = value
	case "--expires":
		seconds, ok := parseExpires(value)
		if !ok {
			return fmt.Sprintf("claude-rc-elevate: --expires must be a number from 1 to %d\n", request.MaxLifetime), false
		}
		opts.Expires = seconds
	default:
		return cli.Usage, false
	}
	return "", true
}

// parseExpires reads the value of --expires: a number of seconds from 1 to request.MaxLifetime.
func parseExpires(value string) (int, bool) {
	seconds, err := strconv.Atoi(value)
	if err != nil || seconds < 1 || seconds > request.MaxLifetime {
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
	cfg, err := config.LoadConfig(application.configPath)
	if err != nil {
		return cli.Fail(stderr, "%v", err)
	}
	var rnd [16]byte
	if _, err := rand.Read(rnd[:]); err != nil {
		return cli.Fail(stderr, "cannot make a random number: %v", err)
	}
	request, err := application.buildRequest(cfg, opts, base64.RawURLEncoding.EncodeToString(rnd[:]))
	if err != nil {
		return cli.Fail(stderr, "%v", err)
	}
	_, _ = fmt.Fprintln(stdout, base64.RawURLEncoding.EncodeToString(request)) // the caller sees an empty answer as a failure
	return 0
}
