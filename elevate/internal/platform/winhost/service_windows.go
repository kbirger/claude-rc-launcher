// Package winhost is the elevate service of a Windows node, its run step, the parts that it reaches the machine with,
// and the request builder of version 2 requests. wiring_windows.go in package main builds the production parts.
package winhost

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"time"

	"github.com/claude-rc-launcher/elevate/internal/approval"
	"github.com/claude-rc-launcher/elevate/internal/cli"
	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/request"
	"github.com/claude-rc-launcher/elevate/internal/ticket"
	"github.com/claude-rc-launcher/elevate/internal/usedstore"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/eventlog"
)

// serviceName is the name of the elevate service in the service manager.
const serviceName = "claude-rc-elevate"

// ElevateServer is the "serve" mode: the elevate service. Its parts come from wiring_windows.go. NewLauncher builds
// the launcher for the PATH of the config, which the service reads only when it starts.
type ElevateServer struct {
	Paths       config.Paths
	Rule        ACLPathRule
	Audit       approval.AuditLog
	NewLauncher func(path string) Launcher
	Now         func() time.Time
}

// Mode runs the elevate service: under the service manager when it started the process, else in the foreground until
// Ctrl+C.
func (server ElevateServer) Mode(args []string, _, stderr io.Writer) int {
	if len(args) != 0 {
		return cli.Fail(stderr, "%s", cli.Usage)
	}
	if err := server.runService(); err != nil {
		return cli.Fail(stderr, "serve: %v", err)
	}
	return 0
}

func (server ElevateServer) runService() error {
	inService, err := svc.IsWindowsService()
	if err != nil {
		return err
	}
	if inService {
		return svc.Run(serviceName, elevateService{server: server})
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	return server.start(ctx, nil)
}

// start reads and checks the configuration, then serves the pipe until ctx ends. ready is called once the checks
// passed and the pipe exists.
func (server ElevateServer) start(ctx context.Context, ready func()) error {
	cfg, err := config.LoadConfig(server.Paths.Config)
	if err != nil {
		return err
	}
	if err := server.Rule.serveChecks(cfg, server.Paths.Config); err != nil {
		return err
	}
	deps := runDeps{
		approval: approval.Approval[request.RequestV2]{
			Tickets: ticket.V2Tickets(cfg),
			Used:    usedstore.UsedStore{Dir: server.Paths.Used},
			Audit:   server.Audit,
			Now:     server.Now,
		},
		accounts: cfg.Accounts,
		rule:     server.Rule,
		launcher: server.NewLauncher(cfg.Path),
	}
	ops := DeviceOps{Paths: server.Paths, Audit: server.Audit, Now: server.Now}
	return serve(ctx, cfg, routeLine(ops.freshRun(deps), ops), ready)
}

// freshRun is the run step with the ticket checker of the config as it is now. A device change saves the config while
// the service runs, so a checker built at the start would not know a device that was added after it.
func (ops DeviceOps) freshRun(deps runDeps) func(*pipeConn, []byte) error {
	return func(conn *pipeConn, line []byte) error {
		cfg, err := ops.Config()
		if err != nil {
			return err
		}
		current := deps
		current.approval.Tickets = ticket.V2Tickets(cfg)
		return handleRun(conn, line, current)
	}
}

// serveChecks refuses to serve when no session account is configured, when a session could change the
// configuration, or when a session could plant a DLL in a folder that every command loads from: the Windows folder,
// the system folder and the folders of PATH.
func (rule ACLPathRule) serveChecks(cfg config.Config, configFile string) error {
	if len(cfg.Accounts) == 0 {
		return errors.New("config: accounts is empty")
	}
	if _, err := rule.checkFinal(configFile); err != nil {
		return fmt.Errorf("config: %w", err)
	}
	if err := rule.checkSystemFolders(); err != nil {
		return fmt.Errorf("system folders: %w", err)
	}
	return rule.checkPathFolders(cfg.Path)
}

// checkSystemFolders applies the rule to the Windows folder and the System32 folder.
func (rule ACLPathRule) checkSystemFolders() error {
	windowsDir, err := rule.Files.windowsFolder()
	if err != nil {
		return err
	}
	systemDir, err := rule.Files.systemFolder()
	if err != nil {
		return err
	}
	for _, folder := range []string{windowsDir, systemDir} {
		if _, err := rule.checkFinal(folder); err != nil {
			return err
		}
	}
	return nil
}

// elevateService is the elevate service under the service manager.
type elevateService struct {
	server ElevateServer
}

// Execute serves until the service manager asks to stop. The service reports Running only after the checks passed and
// the pipe exists, so a start that waits for Running never counts a helper that fails at once. A failed start or check
// goes to the Application log, and the service stops with exit code 1.
func (service elevateService) Execute(_ []string, requests <-chan svc.ChangeRequest, status chan<- svc.Status) (bool, uint32) {
	status <- svc.Status{State: svc.StartPending}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	ready := make(chan struct{})
	go func() { done <- service.server.start(ctx, func() { close(ready) }) }()
	if err := waitReady(ready, done); err != nil {
		status <- svc.Status{State: svc.StopPending}
		return serviceExit(err)
	}
	status <- svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}

	for {
		select {
		case err := <-done:
			status <- svc.Status{State: svc.StopPending}
			return serviceExit(err)
		case request := <-requests:
			if stopRequested(request, status) {
				status <- svc.Status{State: svc.StopPending}
				cancel()
				return serviceExit(<-done)
			}
		}
	}
}

// waitReady waits until serving is ready, or until it ended first. It returns the error of a start that ended, and
// nil once ready. A start that ends without an error before it was ready is an error too.
func waitReady(ready <-chan struct{}, done <-chan error) error {
	select {
	case <-ready:
		return nil
	case err := <-done:
		if err == nil {
			return errors.New("the elevate service ended before its pipe was ready")
		}
		return err
	}
}

// stopRequested answers an interrogation, and says whether the request asks the service to stop.
func stopRequested(request svc.ChangeRequest, status chan<- svc.Status) bool {
	switch request.Cmd {
	case svc.Stop, svc.Shutdown:
		return true
	case svc.Interrogate:
		status <- request.CurrentStatus
	}
	return false
}

// serviceExit is the exit of the service: 0 when it stopped as asked, 1 with an Application log record on an error.
func serviceExit(err error) (bool, uint32) {
	if err == nil {
		return false, 0
	}
	if log, openErr := eventlog.Open(EventSource); openErr == nil {
		_ = log.Error(auditEventID, "the elevate service stopped: "+err.Error()) // the exit code still says it failed
		_ = log.Close()
	}
	return true, 1
}
