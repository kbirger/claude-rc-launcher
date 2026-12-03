package main

import (
	"bufio"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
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
	req, err := CheckTicket(token, cfg, caller, time.Now())
	if err != nil {
		return fail(stderr, "%v", err)
	}
	sub := tokenSubject(token)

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
	null, err := syscall.Open("/dev/null", syscall.O_RDONLY, 0)
	if err != nil {
		return fmt.Errorf("cannot close standard input: %v", err)
	}
	// Dup3 rather than Dup2: linux/arm64 has no dup2 system call.
	// When descriptor 0 was closed, open returned 0 and there is nothing to copy.
	if null != 0 {
		if err := syscall.Dup3(null, 0, 0); err != nil {
			return fmt.Errorf("cannot close standard input: %v", err)
		}
		syscall.Close(null)
	}
	if err := syscall.Exec(prog, req.Argv, env); err != nil {
		return fmt.Errorf("cannot run %s: %v", req.Argv[0], err)
	}
	return nil
}

// audit writes the approval to syslog. It fails when no syslog is reachable.
func audit(sub string, req Request) error {
	w, err := syslog.New(syslog.LOG_AUTHPRIV|syslog.LOG_NOTICE, "claude-rc-elevate")
	if err != nil {
		return err
	}
	defer w.Close()
	return w.Notice(auditLine(sub, req))
}

// auditArgMax is the longest argument that the audit line holds as text. rsyslog cuts a message at 8 KB by default,
// and a script can be 5.5 KB, so a longer argument goes into the line as its SHA-256 and its length. The approval page
// shows the same SHA-256 under each long argument, so the line can be matched with what the owner approved.
const auditArgMax = 256

// auditLine is the text of the syslog line of an approved command.
func auditLine(sub string, req Request) string {
	args := make([]string, len(req.Argv))
	for i, arg := range req.Argv {
		if len(arg) > auditArgMax {
			sum := sha256.Sum256([]byte(arg))
			arg = fmt.Sprintf("sha256:%s bytes:%d", hex.EncodeToString(sum[:]), len(arg))
		}
		args[i] = arg
	}
	cwd, _ := json.Marshal(req.Cwd)
	argv, _ := json.Marshal(args)
	return fmt.Sprintf("approved by %s: user=%s runas=%s cwd=%s argv=%s rand=%s",
		sub, req.User, req.Runas, cwd, argv, req.Rand)
}

// tokenSubject reads sub from a token that CheckTicket has already verified.
func tokenSubject(token string) string {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return ""
	}
	b, err := base64.RawURLEncoding.Strict().DecodeString(parts[1])
	if err != nil {
		return ""
	}
	var c struct {
		Sub string `json:"sub"`
	}
	if json.Unmarshal(b, &c) != nil {
		return ""
	}
	return c.Sub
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
	defer f.Close()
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

// resolveProgram finds name in the directories of path, which is a PATH
// string. A name with a slash must be absolute. Relative and empty PATH
// entries are skipped, so the current folder is never searched.
func resolveProgram(name, path string) (string, error) {
	notFound := fmt.Errorf("program not found: %s", name)
	if name == "" {
		return "", notFound
	}
	if strings.Contains(name, "/") {
		if filepath.IsAbs(name) && isExecutable(name) {
			return name, nil
		}
		return "", notFound
	}
	for _, dir := range strings.Split(path, ":") {
		if !filepath.IsAbs(dir) {
			continue
		}
		if p := filepath.Join(dir, name); isExecutable(p) {
			return p, nil
		}
	}
	return "", notFound
}

func isExecutable(p string) bool {
	fi, err := os.Stat(p)
	return err == nil && fi.Mode().IsRegular() && fi.Mode().Perm()&0o111 != 0
}
