package winhost

import (
	"fmt"
	"path/filepath"
	"strings"

	"github.com/claude-rc-launcher/elevate/internal/approval"
	"github.com/claude-rc-launcher/elevate/internal/request"
	"golang.org/x/sys/windows"
)

// pipeClient is what the run step needs of a connected client: its pipe handle, a watch of its end, and the answer
// with the exit code. pipeConn is the production client.
type pipeClient interface {
	Handle() windows.Handle
	watchClose() (gone <-chan struct{}, stop func())
	writeExit(code uint32) error
}

// windowsLaunch is a prepared command: the request, the final paths of its program and folder, and this process's
// copies of the client's output handles.
type windowsLaunch struct {
	request request.RequestV2
	prog    string
	cwd     string
	output  *clientOutput
}

// windowsRunHost checks a version 2 request against this node and runs it for one client. The run step builds one
// for each connection. It holds the copies of the client's output handles from Prepare until Run starts the command;
// release closes them on every path.
type windowsRunHost struct {
	client   windows.Handle // the client process, opened with the right to copy its handles
	message  runMessage
	rule     ACLPathRule
	launcher Launcher
	conn     pipeClient
	output   *clientOutput
}

// Prepare applies the path rule to the program and the folder, then copies the output handles of the client. The
// copies close again when the run step ends, so a refusal does not use up the ticket and leaves nothing behind.
func (host *windowsRunHost) Prepare(request request.RequestV2) (windowsLaunch, error) {
	prog, err := host.checkProgram(request.Prog)
	if err != nil {
		return windowsLaunch{}, err
	}
	cwd, err := host.checkSystemFolder(request.Cwd)
	if err != nil {
		return windowsLaunch{}, err
	}
	output, err := copyClientOutput(host.client, host.message.Stdout, host.message.Stderr)
	if err != nil {
		return windowsLaunch{}, err
	}
	host.output = output
	return windowsLaunch{request: request, prog: prog, cwd: cwd, output: output}, nil
}

// Run starts the command in its job and waits for it. When the client goes before the command ends, the command
// ends too, and the outcome is killed.
func (host *windowsRunHost) Run(launch windowsLaunch) (approval.Outcome, error) {
	process, err := host.launcher.start(launch)
	host.release() // the command holds its own copies now
	if err != nil {
		return approval.Outcome{}, err
	}
	gone, stopWatch := host.conn.watchClose()
	defer stopWatch()
	exit, killed := process.wait(gone)
	return approval.Outcome{Exit: exit, Killed: killed}, nil
}

// release closes the copies of the output handles, if Prepare made them. A second call does nothing.
func (host *windowsRunHost) release() {
	if host.output != nil {
		host.output.release()
	}
}

// checkProgram returns the final path of prog. It must be an existing .exe file that passes the path rule, and prog
// must be that final path: a path through a junction would run another program than the one the owner approved.
func (host *windowsRunHost) checkProgram(prog string) (string, error) {
	final, err := host.rule.approvedFinal(prog)
	if err != nil {
		return "", fmt.Errorf("program: %w", err)
	}
	if !strings.EqualFold(filepath.Ext(final), ".exe") || !isFile(final) {
		return "", fmt.Errorf("program: %s is not an .exe file", final)
	}
	if err := host.rule.check(final); err != nil {
		return "", fmt.Errorf("program: %w", err)
	}
	return final, nil
}

// checkSystemFolder returns the final path of cwd. It must be the system folder, and pass the path rule.
func (host *windowsRunHost) checkSystemFolder(cwd string) (string, error) {
	final, err := host.systemFolder(cwd)
	if err != nil {
		return "", fmt.Errorf("folder: %w", err)
	}
	return final, nil
}

func (host *windowsRunHost) systemFolder(cwd string) (string, error) {
	final, err := host.rule.approvedFinal(cwd)
	if err != nil {
		return "", err
	}
	systemDir, err := host.rule.Files.systemFolder()
	if err != nil {
		return "", err
	}
	system, err := host.rule.Files.finalPath(systemDir)
	if err != nil {
		return "", err
	}
	if !strings.EqualFold(final, system) {
		return "", fmt.Errorf("%s is not the system folder", final)
	}
	return final, host.rule.check(final)
}
