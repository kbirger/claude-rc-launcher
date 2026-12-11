// Package linuxhost is the run mode of a Linux node, the parts that it reaches the machine with, and the request
// builder of version 1 requests. wiring_linux.go in package main builds the production parts.
package linuxhost

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"os"
	"os/user"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/claude-rc-launcher/elevate/internal/approval"
	"github.com/claude-rc-launcher/elevate/internal/cli"
	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/request"
	"github.com/claude-rc-launcher/elevate/internal/ticket"
	"github.com/claude-rc-launcher/elevate/internal/usedstore"
)

// RunMode is the "run" mode of the helper. It runs as root through a sudoers line, checks the ticket and runs the
// approved command. Its parts come from wiring_linux.go.
type RunMode struct {
	Paths        config.Paths
	Host         LinuxExecHost
	Audit        approval.AuditLog
	Geteuid      func() int
	Getenv       func(name string) string
	LookupCaller func(name string) (*user.User, error)
	Now          func() time.Time
}

// Command reads the one argument of the mode, the token.
func (mode RunMode) Command(args []string, _, stderr io.Writer) int {
	if len(args) != 1 {
		_, _ = fmt.Fprint(stderr, cli.Usage) // nothing more to do when stderr fails
		return 2
	}
	return mode.run(args[0], stderr)
}

// run checks the ticket and runs the approved command. It returns only when it refuses; on success syscall.Exec
// replaces the process.
//
// The order is fixed. Nothing runs, and nothing is logged as approved, before the number of the ticket is claimed:
// euid check, config, caller, then approval.Run: ticket checks, the paths and the run-as user (no effects), claim,
// audit line, switch user, chdir, exec.
func (mode RunMode) run(token string, stderr io.Writer) int {
	if mode.Geteuid() != 0 {
		return cli.Fail(stderr, "must run through sudo")
	}
	cfg, err := config.LoadConfig(mode.Paths.Config)
	if err != nil {
		return cli.Fail(stderr, "%v", err)
	}
	caller, err := config.CallerFromEnv(mode.Getenv, mode.LookupCaller)
	if err != nil {
		return cli.Fail(stderr, "%v", err)
	}
	host := mode.Host
	host.path, host.term = cfg.Path, mode.Getenv("TERM")
	core := approval.Approval[request.Request]{
		Tickets: ticket.V1Tickets(cfg),
		Used:    usedstore.UsedStore{Dir: mode.Paths.Used},
		Audit:   mode.Audit,
		Now:     mode.Now,
	}
	_, err = approval.Run(core, host, token, caller)
	return cli.Fail(stderr, "%v", err)
}

type creds struct {
	uid, gid int
	groups   []int
	name     string
}

// StartApproved switches to the run-as user (only when that user differs from
// the current effective user), changes to the folder and replaces the process
// with the command, which gets exactly the environment of the launch. The prog and cwd of the launch are the resolved
// program and folder that checkRequestPaths returned. The process runs prog but gets request.Argv as its arguments,
// so argv[0] stays the path that the owner approved. It returns only on failure.
func StartApproved(launch linuxLaunch) error {
	req := launch.request
	if launch.creds.uid != os.Geteuid() {
		if err := switchUser(launch.creds); err != nil {
			return err
		}
	}
	if err := os.Chdir(launch.cwd); err != nil {
		return fmt.Errorf("cannot change to %s: %v", req.Cwd, err)
	}
	// The approved command must not read the caller's standard input.
	if err := stdinFromNull(); err != nil {
		return fmt.Errorf("cannot close standard input: %v", err)
	}
	if err := syscall.Exec(launch.prog, req.Argv, launch.env); err != nil {
		return fmt.Errorf("cannot run %s: %v", req.Argv[0], err)
	}
	return nil
}

// switchUser sets the groups, the gid and the uid of ids, in that order, and requires that the real and effective
// ids of the process are now those of ids.
func switchUser(ids creds) error {
	if err := syscall.Setgroups(ids.groups); err != nil {
		return fmt.Errorf("cannot set groups: %v", err)
	}
	if err := syscall.Setgid(ids.gid); err != nil {
		return fmt.Errorf("cannot set gid: %v", err)
	}
	if err := syscall.Setuid(ids.uid); err != nil {
		return fmt.Errorf("cannot set uid: %v", err)
	}
	if !runsAs(ids) {
		return fmt.Errorf("cannot switch to %s", ids.name)
	}
	return nil
}

// runsAs reports whether the real and effective uid and gid of the process are those of ids.
func runsAs(ids creds) bool {
	return os.Getuid() == ids.uid && os.Geteuid() == ids.uid && os.Getgid() == ids.gid && os.Getegid() == ids.gid
}

// stdinFromNull makes /dev/null the standard input of the process.
func stdinFromNull() error {
	null, err := syscall.Open("/dev/null", syscall.O_RDONLY, 0)
	if err != nil {
		return err
	}
	// When descriptor 0 was closed, open returned 0 and there is nothing to copy.
	if null == 0 {
		return nil
	}
	// Dup3 rather than Dup2: linux/arm64 has no dup2 system call.
	if err := syscall.Dup3(null, 0, 0); err != nil {
		return err
	}
	_ = syscall.Close(null) // descriptor 0 holds the copy; a failed close of the spare one changes nothing
	return nil
}

// credentials returns the uid, the primary gid and the group list of target.
func credentials(target *user.User) (creds, error) {
	uid, err := strconv.Atoi(target.Uid)
	if err != nil {
		return creds{}, errors.New("uid is not a number")
	}
	gid, err := strconv.Atoi(target.Gid)
	if err != nil {
		return creds{}, errors.New("gid is not a number")
	}
	ids, err := target.GroupIds()
	if err != nil {
		return creds{}, err
	}
	groups := []int{gid}
	for _, id := range ids {
		number, err := strconv.Atoi(id)
		if err != nil {
			return creds{}, errors.New("a group id is not a number")
		}
		if number != gid {
			groups = append(groups, number)
		}
	}
	return creds{uid: uid, gid: gid, groups: groups, name: target.Username}, nil
}

// LookupShell returns the login shell of name from /etc/passwd, or /bin/sh.
func LookupShell(name string) string {
	passwd, err := os.Open("/etc/passwd")
	if err != nil {
		return "/bin/sh"
	}
	defer func() { _ = passwd.Close() }() // read only: a close error loses nothing
	scanner := bufio.NewScanner(passwd)
	for scanner.Scan() {
		fields := strings.Split(scanner.Text(), ":")
		if len(fields) == 7 && fields[0] == name && fields[6] != "" {
			return fields[6]
		}
	}
	return "/bin/sh"
}

// plainTerm is the shape of a terminal name. A TERM of any other shape is
// left out, so the caller cannot pass a path or control characters to the
// terminal libraries of the command.
var plainTerm = regexp.MustCompile(`^[A-Za-z0-9._+-]{1,64}$`)

// buildEnv returns the whole environment of the command. Nothing comes from
// the caller except TERM, and only when it is a plain terminal name.
func buildEnv(target *user.User, shell, path, term string) []string {
	env := []string{
		"PATH=" + path,
		"HOME=" + target.HomeDir,
		"USER=" + target.Username,
		"LOGNAME=" + target.Username,
		"SHELL=" + shell,
	}
	if plainTerm.MatchString(term) {
		env = append(env, "TERM="+term)
	}
	return env
}
