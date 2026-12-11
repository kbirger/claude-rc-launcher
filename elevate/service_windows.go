package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/eventlog"
)

// serviceName is the name of the elevate service in the service manager.
const serviceName = "claude-rc-elevate"

// serveMode runs the elevate service: under the service manager when it started the process, else in the
// foreground until Ctrl+C.
func serveMode(args []string, _, stderr io.Writer) int {
	if len(args) != 0 {
		return fail(stderr, "%s", usage)
	}
	if err := runService(); err != nil {
		return fail(stderr, "serve: %v", err)
	}
	return 0
}

func runService() error {
	inService, err := svc.IsWindowsService()
	if err != nil {
		return err
	}
	if inService {
		return svc.Run(serviceName, elevateService{})
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	return startServing(ctx, nil)
}

// startServing reads and checks the configuration, then serves the pipe until ctx ends. ready is called once the
// checks passed and the pipe exists.
func startServing(ctx context.Context, ready func()) error {
	cfg, err := LoadConfig(configPath)
	if err != nil {
		return err
	}
	if err := serveChecks(cfg, configPath); err != nil {
		return err
	}
	deps := runDeps{cfg: cfg, used: UsedStore{Dir: usedDir}, now: time.Now, audit: auditEvent}
	return serve(ctx, cfg, func(conn *pipeConn, line []byte) error { return handleRun(conn, line, deps) }, ready)
}

// serveChecks refuses to serve when no session account is configured, when a session could change the
// configuration, or when a session could plant a DLL in a folder that every command loads from: the Windows folder,
// the system folder and the folders of PATH.
func serveChecks(cfg Config, configFile string) error {
	if len(cfg.Accounts) == 0 {
		return errors.New("config: accounts is empty")
	}
	if err := adminOnlyFinal(configFile); err != nil {
		return fmt.Errorf("config: %w", err)
	}
	windowsDir, err := windows.GetWindowsDirectory()
	if err != nil {
		return fmt.Errorf("system folders: %w", err)
	}
	for _, folder := range []string{windowsDir, filepath.Join(windowsDir, "System32")} {
		if err := adminOnlyFinal(folder); err != nil {
			return fmt.Errorf("system folders: %w", err)
		}
	}
	return checkPathFolders(cfg.Path)
}

// adminOnlyFinal applies the path rule to the final path of path.
func adminOnlyFinal(path string) error {
	final, err := finalPath(path)
	if err != nil {
		return err
	}
	return adminOnly(final, readACL)
}

// elevateService is the elevate service under the service manager.
type elevateService struct{}

// Execute serves until the service manager asks to stop. The service reports Running only after the checks passed and
// the pipe exists, so a start that waits for Running never counts a helper that fails at once. A failed start or check
// goes to the Application log, and the service stops with exit code 1.
func (elevateService) Execute(_ []string, requests <-chan svc.ChangeRequest, status chan<- svc.Status) (bool, uint32) {
	status <- svc.Status{State: svc.StartPending}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	ready := make(chan struct{})
	go func() { done <- startServing(ctx, func() { close(ready) }) }()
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
	if log, openErr := eventlog.Open(eventSource); openErr == nil {
		_ = log.Error(auditEventID, "the elevate service stopped: "+err.Error()) // the exit code still says it failed
		_ = log.Close()
	}
	return true, 1
}
