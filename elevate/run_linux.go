package main

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"log/syslog"
	"os"
	"os/user"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// runMode checks the ticket and runs the approved command. It returns only
// when it refuses; on success syscall.Exec replaces the process.
//
// The order is fixed. Nothing runs, and nothing is logged as approved, before
// the number of the ticket is claimed:
// euid check, config, caller, ticket checks, lookups (no effects), claim,
// audit line, switch user, chdir, exec.
func runMode(token string, stderr io.Writer) int {
	if os.Geteuid() != 0 {
		return fail(stderr, "must run through sudo")
	}
	cfg, err := LoadConfig(configPath)
	if err != nil {
		return fail(stderr, "%v", err)
	}
	caller, err := CallerFromEnv(os.Getenv, user.Lookup)
	if err != nil {
		return fail(stderr, "%v", err)
	}
	ticket, err := v1Tickets(cfg).check(token, caller, time.Now())
	if err != nil {
		return fail(stderr, "%v", err)
	}
	req, sub := ticket.request, ticket.subject

	// Refuse a program or folder that a user other than root can change. This is before the claim, so a refusal
	// does not use up the ticket.
	prog, cwd, err := checkRequestPaths(req)
	if err != nil {
		return fail(stderr, "%v", err)
	}

	// Look up everything about the run-as user before the claim, so a failed
	// lookup does not use up the ticket.
	target, err := user.Lookup(req.Runas)
	if err != nil {
		return fail(stderr, "run-as user: %v", err)
	}
	uid, gid, groups, err := credentials(target)
	if err != nil {
		return fail(stderr, "run-as user: %v", err)
	}
	env := buildEnv(target, lookupShell(target.Username), cfg.Path, os.Getenv("TERM"))

	// A fresh clock read: the checks above may have taken time.
	if err := (UsedStore{Dir: usedDir}).Claim(req.Rand, req.Exp, time.Now()); err != nil {
		return fail(stderr, "%v", err)
	}

	// The audit line is part of the guarantee: without it, the command does not run.
	if err := audit(sub, req); err != nil {
		return fail(stderr, "cannot write the audit line: %v", err)
	}

	err = startApproved(req, prog, cwd, creds{uid: uid, gid: gid, groups: groups, name: target.Username}, env)
	return fail(stderr, "%v", err)
}

type creds struct {
	uid, gid int
	groups   []int
	name     string
}

// startApproved switches to the run-as user (only when that user differs from
// the current effective user), changes to the folder and replaces the process
// with the command, which gets exactly env. prog and cwd are the resolved program and folder that
// checkRequestPaths returned. The process runs prog but gets req.Argv as its arguments, so argv[0] stays the path
// that the owner approved. It returns only on failure.
func startApproved(req Request, prog, cwd string, c creds, env []string) error {
	if c.uid != os.Geteuid() {
		if err := syscall.Setgroups(c.groups); err != nil {
			return fmt.Errorf("cannot set groups: %v", err)
		}
		if err := syscall.Setgid(c.gid); err != nil {
			return fmt.Errorf("cannot set gid: %v", err)
		}
		if err := syscall.Setuid(c.uid); err != nil {
			return fmt.Errorf("cannot set uid: %v", err)
		}
		if os.Getuid() != c.uid || os.Geteuid() != c.uid || os.Getgid() != c.gid || os.Getegid() != c.gid {
			return fmt.Errorf("cannot switch to %s", c.name)
		}
	}
	if err := os.Chdir(cwd); err != nil {
		return fmt.Errorf("cannot change to %s: %v", req.Cwd, err)
	}
	// The approved command must not read the caller's standard input.
	if err := stdinFromNull(); err != nil {
		return fmt.Errorf("cannot close standard input: %v", err)
	}
	if err := syscall.Exec(prog, req.Argv, env); err != nil {
		return fmt.Errorf("cannot run %s: %v", req.Argv[0], err)
	}
	return nil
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

// audit writes the approval to syslog. It fails when no syslog is reachable.
func audit(sub string, req Request) error {
	w, err := syslog.New(syslog.LOG_AUTHPRIV|syslog.LOG_NOTICE, "claude-rc-elevate")
	if err != nil {
		return err
	}
	if err := w.Notice(req.auditLine(sub)); err != nil {
		_ = w.Close() // the write error is the one to report
		return err
	}
	return w.Close()
}

// credentials returns the uid, the primary gid and the group list of u.
func credentials(u *user.User) (uid, gid int, groups []int, err error) {
	if uid, err = strconv.Atoi(u.Uid); err != nil {
		return 0, 0, nil, errors.New("uid is not a number")
	}
	if gid, err = strconv.Atoi(u.Gid); err != nil {
		return 0, 0, nil, errors.New("gid is not a number")
	}
	ids, err := u.GroupIds()
	if err != nil {
		return 0, 0, nil, err
	}
	groups = []int{gid}
	for _, id := range ids {
		n, err := strconv.Atoi(id)
		if err != nil {
			return 0, 0, nil, errors.New("a group id is not a number")
		}
		if n != gid {
			groups = append(groups, n)
		}
	}
	return uid, gid, groups, nil
}

// lookupShell returns the login shell of name from /etc/passwd, or /bin/sh.
func lookupShell(name string) string {
	f, err := os.Open("/etc/passwd")
	if err != nil {
		return "/bin/sh"
	}
	defer func() { _ = f.Close() }() // read only: a close error loses nothing
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		fields := strings.Split(sc.Text(), ":")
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

// checkRequestFiles is check 9 of the design: the program is an executable file and the folder is a folder on this
// node. It has no effects, and its error texts are those of the ticket checks.
func checkRequestFiles(req Request) error {
	if fi, err := os.Stat(req.Argv[0]); err != nil || !fi.Mode().IsRegular() || fi.Mode().Perm()&0o111 == 0 {
		return refuse("argv[0] is not an executable file")
	}
	if fi, err := os.Stat(req.Cwd); err != nil || !fi.IsDir() {
		return refuse("cwd is not a folder")
	}
	return nil
}

// checkRequestPaths resolves the program and the working folder of the request, with every link resolved, and
// requires both to be reachable only through paths that root alone can write. It returns the two resolved paths. The
// caller must run the resolved program and change to the resolved folder, not the paths of the request: a link in a
// folder that a user can write could point to another target by the time of the exec.
func checkRequestPaths(req Request) (prog, cwd string, err error) {
	if len(req.Argv) == 0 || !filepath.IsAbs(req.Argv[0]) {
		if len(req.Argv) == 0 {
			return "", "", fmt.Errorf("program: argv is empty")
		}
		return "", "", fmt.Errorf("program: %q is not an absolute path", req.Argv[0])
	}
	if err := checkRequestFiles(req); err != nil {
		return "", "", err
	}
	prog, err = filepath.EvalSymlinks(req.Argv[0])
	if err != nil {
		return "", "", fmt.Errorf("program: %v", err)
	}
	if err := rootOnly(prog, osLstat); err != nil {
		return "", "", fmt.Errorf("program: %v", err)
	}
	cwd, err = filepath.EvalSymlinks(req.Cwd)
	if err != nil {
		return "", "", fmt.Errorf("folder: %v", err)
	}
	if err := rootOnly(cwd, osLstat); err != nil {
		return "", "", fmt.Errorf("folder: %v", err)
	}
	return prog, cwd, nil
}
