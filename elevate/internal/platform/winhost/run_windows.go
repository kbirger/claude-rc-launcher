package winhost

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"

	"github.com/claude-rc-launcher/elevate/internal/approval"
	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/request"
	"golang.org/x/sys/windows"
)

// runDeps is what the run step needs from outside: the approval core, the session accounts of the config, the path
// rule and the launcher.
type runDeps struct {
	approval approval.Approval[request.RequestV2]
	accounts []config.Account
	rule     ACLPathRule
	launcher Launcher
}

// runMessage is the one line that a client sends: its ticket and the values of its stdout and stderr handles.
type runMessage struct {
	Ticket string
	Stdout windows.Handle
	Stderr windows.Handle
}

// handleRun is the run step of one client, in the order of the design: read the message, name the client, then
// approval.Run: check the ticket and the paths, copy the output handles, use up the ticket, write the audit record and
// run the command. Last it sends the exit code. It stops at the first failure; the server sends that error to the
// client. When the client goes before the command ends, the command ends too and no answer is sent.
func handleRun(conn pipeClient, line []byte, deps runDeps) error {
	msg, err := parseRunMessage(line)
	if err != nil {
		return err
	}
	// One handle to the client process names the account and copies the output handles, so both are of the same process.
	client, err := openPipeClient(conn.Handle(), windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.PROCESS_DUP_HANDLE)
	if err != nil {
		return err
	}
	defer closeHandle(client)
	caller, err := callerFromProcess(client, deps.accounts)
	if err != nil {
		return err
	}
	host := &windowsRunHost{client: client, message: msg, rule: deps.rule, launcher: deps.launcher, conn: conn}
	return runForClient(host, caller, deps.approval)
}

// runForClient runs the approved command of a named client and sends its exit code. The copies of the output handles
// close on every path.
func runForClient(host *windowsRunHost, caller config.Caller, core approval.Approval[request.RequestV2]) error {
	defer host.release()
	result, err := approval.Run[request.RequestV2, windowsLaunch](core, host, host.message.Ticket, caller)
	if err != nil || result.Killed {
		return err
	}
	return host.conn.writeExit(result.Exit)
}

// answer is the one line that the service sends back: the exit code of the command, or an error.
type answer struct {
	OK    bool    `json:"ok"`
	Exit  *uint32 `json:"exit,omitempty"`
	Error string  `json:"error,omitempty"`
}

// writeError sends err as {"ok":false,"error":text}.
func (conn *pipeConn) writeError(err error) error {
	return conn.writeAnswer(answer{Error: err.Error()})
}

// writeExit sends {"ok":true,"exit":code}.
func (conn *pipeConn) writeExit(code uint32) error {
	return conn.writeAnswer(answer{OK: true, Exit: &code})
}

func (conn *pipeConn) writeAnswer(value answer) error {
	line, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return conn.write(append(line, '\n'))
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
func (output *clientOutput) release() {
	if output.stdout != 0 {
		_ = windows.CloseHandle(output.stdout)
	}
	if output.stderr != 0 && output.stderr != output.stdout {
		_ = windows.CloseHandle(output.stderr)
	}
	output.stdout, output.stderr = 0, 0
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
