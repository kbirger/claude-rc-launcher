package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/sys/windows"
)

// runDeps is what the run step needs from outside: the configuration, the list of used tickets, the clock and the
// audit record.
type runDeps struct {
	cfg   Config
	used  UsedStore
	now   func() time.Time
	audit func(line string) error
}

// runMessage is the one line that a client sends: its ticket and the values of its stdout and stderr handles.
type runMessage struct {
	Ticket string
	Stdout windows.Handle
	Stderr windows.Handle
}

// approvedRun is a checked request, with the subject that approved it and the final paths of its program and folder.
type approvedRun struct {
	req     RequestV2
	subject string
	prog    string
	cwd     string
}

// handleRun is the run step of one client, in the order of the design: read the message, name the client, check the
// ticket and the paths, copy the output handles, use up the ticket, write the audit record, run the command and send
// its exit code. It stops at the first failure; the server sends that error to the client. When the client goes
// before the command ends, the command ends too and no answer is sent.
func handleRun(conn *pipeConn, line []byte, deps runDeps) error {
	msg, err := parseRunMessage(line)
	if err != nil {
		return err
	}
	// One handle to the client process names the account and copies the output handles, so both are of the same process.
	client, err := openPipeClient(conn.Handle(), windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.PROCESS_DUP_HANDLE)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(client)
	run, err := approve(client, msg.Ticket, deps)
	if err != nil {
		return err
	}
	output, err := copyClientOutput(client, msg.Stdout, msg.Stderr)
	if err != nil {
		return err
	}
	defer output.release()
	exit, killed, err := claimAndRun(conn, run, output, deps)
	if err != nil || killed {
		return err
	}
	return conn.writeExit(exit)
}

// parseRunMessage reads the message of a client. It refuses unknown keys, missing keys and anything after the object.
func parseRunMessage(line []byte) (runMessage, error) {
	var raw struct {
		Ticket *string `json:"ticket"`
		Stdout *uint64 `json:"stdout"`
		Stderr *uint64 `json:"stderr"`
	}
	decoder := json.NewDecoder(bytes.NewReader(line))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&raw); err != nil {
		return runMessage{}, fmt.Errorf("message: %w", err)
	}
	if _, err := decoder.Token(); !errors.Is(err, io.EOF) {
		return runMessage{}, errors.New("message: more than one JSON object")
	}
	if raw.Ticket == nil || raw.Stdout == nil || raw.Stderr == nil {
		return runMessage{}, errors.New("message: ticket, stdout and stderr are required")
	}
	return runMessage{Ticket: *raw.Ticket, Stdout: windows.Handle(*raw.Stdout), Stderr: windows.Handle(*raw.Stderr)}, nil
}

// approve names the client, checks its ticket and applies the path rule to the program and the folder.
func approve(client windows.Handle, ticket string, deps runDeps) (approvedRun, error) {
	caller, err := callerFromProcess(client, deps.cfg.Accounts)
	if err != nil {
		return approvedRun{}, err
	}
	checked, err := v2Tickets(deps.cfg).check(ticket, caller, deps.now())
	if err != nil {
		return approvedRun{}, err
	}
	req := checked.request
	prog, err := checkProgram(req.Prog)
	if err != nil {
		return approvedRun{}, err
	}
	cwd, err := checkSystemFolder(req.Cwd)
	if err != nil {
		return approvedRun{}, err
	}
	return approvedRun{req: req, subject: checked.subject, prog: prog, cwd: cwd}, nil
}

// checkProgram returns the final path of prog. It must be an existing .exe file that passes the path rule, and prog
// must be that final path: a path through a junction would run another program than the one the owner approved.
func checkProgram(prog string) (string, error) {
	final, err := approvedFinalPath(prog)
	if err != nil {
		return "", fmt.Errorf("program: %w", err)
	}
	if !strings.EqualFold(filepath.Ext(final), ".exe") || !isFile(final) {
		return "", fmt.Errorf("program: %s is not an .exe file", final)
	}
	if err := adminOnly(final, readACL); err != nil {
		return "", fmt.Errorf("program: %w", err)
	}
	return final, nil
}

// checkSystemFolder returns the final path of cwd. It must be the system folder, and pass the path rule.
func checkSystemFolder(cwd string) (string, error) {
	final, err := systemFolder(cwd)
	if err != nil {
		return "", fmt.Errorf("folder: %w", err)
	}
	return final, nil
}

// approvedFinalPath returns the final path of path, and refuses a path that is not final itself: the owner approved the
// path as the request names it. Letter case is not part of the check, because Windows ignores it.
func approvedFinalPath(path string) (string, error) {
	final, err := finalPath(path)
	if err != nil {
		return "", err
	}
	if !strings.EqualFold(final, path) {
		return "", fmt.Errorf("%s is not the approved path: it leads to %s through a link, a junction or a short name", path, final)
	}
	return final, nil
}

func systemFolder(cwd string) (string, error) {
	final, err := approvedFinalPath(cwd)
	if err != nil {
		return "", err
	}
	systemDir, err := windows.GetSystemDirectory()
	if err != nil {
		return "", err
	}
	system, err := finalPath(systemDir)
	if err != nil {
		return "", err
	}
	if !strings.EqualFold(final, system) {
		return "", fmt.Errorf("%s is not the system folder", final)
	}
	return final, adminOnly(final, readACL)
}

// clientOutput holds this process's copies of the client's stdout and stderr. They are one handle when the client
// sent the same value twice, so the two streams keep their order.
type clientOutput struct {
	stdout windows.Handle
	stderr windows.Handle
}

// copyClientOutput copies the two output handles of the client into this process.
func copyClientOutput(client, stdout, stderr windows.Handle) (*clientOutput, error) {
	out, err := copyClientHandle(client, stdout)
	if err != nil {
		return nil, fmt.Errorf("stdout: %w", err)
	}
	if stderr == stdout {
		return &clientOutput{stdout: out, stderr: out}, nil
	}
	errOut, err := copyClientHandle(client, stderr)
	if err != nil {
		_ = windows.CloseHandle(out)
		return nil, fmt.Errorf("stderr: %w", err)
	}
	return &clientOutput{stdout: out, stderr: errOut}, nil
}

// release closes the copies. A second call does nothing.
func (o *clientOutput) release() {
	if o.stdout != 0 {
		_ = windows.CloseHandle(o.stdout)
	}
	if o.stderr != 0 && o.stderr != o.stdout {
		_ = windows.CloseHandle(o.stderr)
	}
	o.stdout, o.stderr = 0, 0
}

// copyClientHandle copies one handle of the client, with the access that the client has to it.
func copyClientHandle(client, value windows.Handle) (windows.Handle, error) {
	var copied windows.Handle
	err := windows.DuplicateHandle(client, value, windows.CurrentProcess(), &copied, 0, false, windows.DUPLICATE_SAME_ACCESS)
	if err != nil {
		return 0, fmt.Errorf("cannot copy the handle of the client: %w", err)
	}
	if err := checkOutputHandle(copied); err != nil {
		_ = windows.CloseHandle(copied)
		return 0, err
	}
	return copied, nil
}

// checkOutputHandle refuses a console, and any handle that is not a file, a pipe or a character device such as NUL.
// The type alone does not find a console, because NUL is a character device too.
func checkOutputHandle(handle windows.Handle) error {
	var mode uint32
	if windows.GetConsoleMode(handle, &mode) == nil {
		return errors.New("a console is not supported: redirect the output")
	}
	kind, err := windows.GetFileType(handle)
	if err != nil {
		return errors.New("the output handle is not a file, a pipe or a device")
	}
	switch kind {
	case windows.FILE_TYPE_DISK, windows.FILE_TYPE_PIPE, windows.FILE_TYPE_CHAR:
		return nil
	default:
		return errors.New("the output handle is not a file, a pipe or a device")
	}
}

// claimAndRun uses up the ticket, writes the audit record and runs the command. Nothing runs without both.
func claimAndRun(conn *pipeConn, run approvedRun, output *clientOutput, deps runDeps) (uint32, bool, error) {
	if err := deps.used.Claim(run.req.Rand, run.req.Exp, deps.now()); err != nil {
		return 0, false, err
	}
	if err := deps.audit(run.req.auditLine(run.subject)); err != nil {
		return 0, false, fmt.Errorf("cannot write the audit record: %w", err)
	}
	env, err := fixedEnv(deps.cfg)
	if err != nil {
		return 0, false, err
	}
	stdin, err := openNul()
	if err != nil {
		return 0, false, err
	}
	process, err := startInJob(run.prog, run.req.Cmdline, run.cwd, env, stdin, output.stdout, output.stderr)
	_ = windows.CloseHandle(stdin)
	output.release() // the command holds its own copies now
	if err != nil {
		return 0, false, err
	}
	gone, stopWatch := conn.watchClose()
	defer stopWatch()
	exit, killed := process.wait(gone)
	return exit, killed, nil
}

// openNul opens the NUL device for the stdin of the command.
func openNul() (windows.Handle, error) {
	name, err := windows.UTF16PtrFromString("NUL")
	if err != nil {
		return 0, err
	}
	handle, err := windows.CreateFile(name, windows.GENERIC_READ, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil,
		windows.OPEN_EXISTING, 0, 0)
	if err != nil {
		return 0, fmt.Errorf("stdin: %w", err)
	}
	return handle, nil
}
