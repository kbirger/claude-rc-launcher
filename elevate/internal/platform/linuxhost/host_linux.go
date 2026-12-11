package linuxhost

import (
	"fmt"
	"log/syslog"
	"os"
	"os/user"
	"path/filepath"
	"syscall"

	"github.com/claude-rc-launcher/elevate/internal/approval"
	"github.com/claude-rc-launcher/elevate/internal/request"
)

// linuxFiles reads the files of a Linux node: the owner and the mode of a path, the target of its links, and what it
// is.
type linuxFiles interface {
	lstat(path string) (fileInfo, error)
	evalSymlinks(path string) (string, error)
	stat(path string) (os.FileInfo, error)
}

// LinuxFileSystem is the file system of the machine.
type LinuxFileSystem struct{}

func (LinuxFileSystem) lstat(path string) (fileInfo, error) {
	st, err := os.Lstat(path)
	if err != nil {
		return fileInfo{}, err
	}
	sys, ok := st.Sys().(*syscall.Stat_t)
	if !ok {
		return fileInfo{}, fmt.Errorf("%s: cannot read the owner", path)
	}
	return fileInfo{uid: sys.Uid, mode: st.Mode()}, nil
}

func (LinuxFileSystem) evalSymlinks(path string) (string, error) { return filepath.EvalSymlinks(path) }

func (LinuxFileSystem) stat(path string) (os.FileInfo, error) { return os.Stat(path) }

// linuxLaunch is a prepared command: the request, its resolved program and folder, the user to switch to and the
// whole environment of the command.
type linuxLaunch struct {
	request request.Request
	prog    string
	cwd     string
	creds   creds
	env     []string
}

// LinuxExecHost checks a version 1 request against this node and runs it in place of the helper process.
type LinuxExecHost struct {
	Rule       PosixPathRule
	LookupUser func(name string) (*user.User, error)
	Shell      func(name string) string // the login shell of a user
	term       string                   // the TERM of the caller
	path       string                   // the PATH of the command, from the config
	Exec       func(launch linuxLaunch) error
}

// Prepare resolves and checks the program and the folder, then looks up everything about the run-as user. It has no
// effects, so a refusal does not use up the ticket.
func (host LinuxExecHost) Prepare(request request.Request) (linuxLaunch, error) {
	prog, cwd, err := host.Rule.checkRequestPaths(request)
	if err != nil {
		return linuxLaunch{}, err
	}
	target, err := host.LookupUser(request.Runas)
	if err != nil {
		return linuxLaunch{}, fmt.Errorf("run-as user: %v", err)
	}
	ids, err := credentials(target)
	if err != nil {
		return linuxLaunch{}, fmt.Errorf("run-as user: %v", err)
	}
	env := buildEnv(target, host.Shell(target.Username), host.path, host.term)
	return linuxLaunch{request: request, prog: prog, cwd: cwd, creds: ids, env: env}, nil
}

// Run starts the prepared command. On success the command replaces the process, so Run returns only on failure.
func (host LinuxExecHost) Run(launch linuxLaunch) (approval.Outcome, error) {
	return approval.Outcome{}, host.Exec(launch)
}

// SyslogAudit writes the audit line to syslog, as authpriv.notice. It fails when no syslog is reachable.
type SyslogAudit struct{}

func (SyslogAudit) Write(line string) error {
	if err := writeSyslog(line); err != nil {
		return fmt.Errorf("cannot write the audit line: %v", err)
	}
	return nil
}

func writeSyslog(line string) error {
	writer, err := syslog.New(syslog.LOG_AUTHPRIV|syslog.LOG_NOTICE, "claude-rc-elevate")
	if err != nil {
		return err
	}
	if err := writer.Notice(line); err != nil {
		_ = writer.Close() // the write error is the one to report
		return err
	}
	return writer.Close()
}
