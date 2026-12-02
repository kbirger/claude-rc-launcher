// claude-rc-elevate runs one command as another user when an authentik-signed
// ticket approved exactly that command.
//
//	claude-rc-elevate request [--runas <user>] [--expires <seconds>] -- <argv...>
//	claude-rc-elevate run <token>
//
// "request" runs as the session user and prints the request to approve. "run"
// runs as root through a sudoers line, checks the ticket and runs the command.
package main

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/user"
	"strconv"
	"time"
)

// version is set at build time with -ldflags "-X main.version=...".
var version = "dev"

const (
	configPath = "/etc/claude-rc/elevate.json"
	usedDir    = "/var/lib/claude-rc-elevate"
	usage      = "usage: claude-rc-elevate request [--runas <user>] [--expires <seconds>] -- <argv...>\n" +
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
	case "run":
		if len(args) != 2 {
			fmt.Fprint(stderr, usage)
			return 2
		}
		return runMode(args[1], stderr)
	case "version", "--version":
		fmt.Fprintln(stdout, version)
		return 0
	}
	fmt.Fprint(stderr, usage)
	return 2
}

func fail(stderr io.Writer, format string, a ...any) int {
	fmt.Fprintf(stderr, "claude-rc-elevate: "+format+"\n", a...)
	return 1
}

// requestMode prints the request for a command. It needs no rights: the
// config is only read for the node name and the PATH. The request holds no
// secret and approves nothing; the helper checks it again in run mode.
func requestMode(args []string, stdout, stderr io.Writer) int {
	runas := "root"
	expires := defaultExpires
	var argv []string
parse:
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--runas", "--expires":
			if i+1 >= len(args) {
				fmt.Fprint(stderr, usage)
				return 2
			}
			if args[i] == "--runas" {
				runas = args[i+1]
			} else {
				n, err := strconv.Atoi(args[i+1])
				if err != nil || n < 1 || n > maxLifetime {
					fmt.Fprintf(stderr, "claude-rc-elevate: --expires must be a number from 1 to %d\n", maxLifetime)
					return 2
				}
				expires = n
			}
			i++
		case "--":
			argv = args[i+1:]
			break parse
		default:
			fmt.Fprint(stderr, usage)
			return 2
		}
	}
	if len(argv) == 0 || runas == "" {
		fmt.Fprint(stderr, usage)
		return 2
	}

	// ELEVATE_REQUEST_CONFIG exists for the tests. It has no power: this mode
	// only prints text, and run mode always reads the fixed path.
	path := configPath
	if p := os.Getenv("ELEVATE_REQUEST_CONFIG"); p != "" {
		path = p
	}
	cfg, err := LoadConfig(path)
	if err != nil {
		return fail(stderr, "%v", err)
	}
	prog, err := resolveProgram(argv[0], cfg.Path)
	if err != nil {
		return fail(stderr, "%v", err)
	}
	argv = append([]string{prog}, argv[1:]...)

	self, err := user.LookupId(strconv.Itoa(os.Getuid()))
	if err != nil {
		return fail(stderr, "cannot find the current user: %v", err)
	}
	cwd, err := os.Getwd()
	if err != nil {
		return fail(stderr, "cannot read the current folder: %v", err)
	}
	var rnd [16]byte
	if _, err := rand.Read(rnd[:]); err != nil {
		return fail(stderr, "cannot make a random number: %v", err)
	}
	req := Request{
		V:     1,
		Node:  cfg.Node,
		User:  self.Username,
		Runas: runas,
		Cwd:   cwd,
		Argv:  argv,
		Rand:  base64.RawURLEncoding.EncodeToString(rnd[:]),
		Exp:   time.Now().Unix() + int64(expires),
	}
	if err := req.Validate(time.Now()); err != nil {
		return fail(stderr, "%v", err)
	}
	b, err := EncodeRequest(req)
	if err != nil {
		return fail(stderr, "the command is too long: the request is %d bytes, the limit is %d", encodedSize(req), MaxRequestBytes)
	}
	fmt.Fprintln(stdout, base64.RawURLEncoding.EncodeToString(b))
	return 0
}

// encodedSize is the length of the canonical form of r, for the error message.
func encodedSize(r Request) int {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(r); err != nil {
		return 0
	}
	return buf.Len() - 1
}
