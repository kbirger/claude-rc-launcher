package winhost

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
	"unsafe"

	"github.com/claude-rc-launcher/elevate/internal/config"
	"golang.org/x/sys/windows"
)

// pipeName is the pipe of the elevate service. Sessions connect to it to run an approved command.
const pipeName = `\\.\pipe\claude-rc-elevate`

const (
	// maxConnections is how many clients the service serves at once. A further client waits for a free instance.
	maxConnections = 4
	// firstLineLimit is the longest request line. A ticket of the longest request is about 9 KiB.
	firstLineLimit = 16 * 1024
	// firstLineWait is how long a new client has to send its line.
	firstLineWait = 5 * time.Second
	// writeWait is how long the client has to read an answer.
	writeWait = 5 * time.Second
	// pipeBuffer is the size of the in and out buffers of an instance.
	pipeBuffer = 4096
)

// clientRights is what a session account may do with the pipe: FILE_GENERIC_READ and FILE_GENERIC_WRITE without
// FILE_CREATE_PIPE_INSTANCE. With that right, a session could add its own server instance and answer the request of
// another session.
const clientRights = "0x12019b"

// serveError puts "serve:" in front of an error of the service.
const serveError = "serve: %w"

var (
	errStopped     = errors.New("pipe: the server stops")
	errTimedOut    = errors.New("pipe: timed out")
	errNoLine      = errors.New("pipe: no request line within 5 seconds")
	errLineTooLong = errors.New("pipe: the request line is longer than 16 KiB")
)

// pipeSDDL is the access list of the pipe: SYSTEM full control, and the client rights for each session account.
// The SIDs passed the form check of the config, so they cannot add an entry of their own.
func pipeSDDL(accounts []config.Account) string {
	var sddl strings.Builder
	sddl.WriteString("D:P(A;;GA;;;SY)")
	for _, account := range accounts {
		fmt.Fprintf(&sddl, "(A;;%s;;;%s)", clientRights, account.SID)
	}
	return sddl.String()
}

// securityAttributes holds the security descriptor of sddl, for a new pipe.
func securityAttributes(sddl string) (*windows.SecurityAttributes, error) {
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return nil, err
	}
	sa := &windows.SecurityAttributes{SecurityDescriptor: sd}
	sa.Length = uint32(unsafe.Sizeof(*sa))
	return sa, nil
}

// serve runs the elevate pipe until ctx ends. handle gets each client with its first line. An error that handle
// returns goes to the client as one line {"error": text}. ready, when not nil, is called once the first pipe
// instance exists, so a client can connect.
func serve(ctx context.Context, cfg config.Config, handle func(conn *pipeConn, line []byte) error, ready func()) error {
	return serveOn(ctx, pipeAddress{name: pipeName, sddl: pipeSDDL(cfg.Accounts)}, handle, ready)
}

// pipeAddress is a pipe name and the access list (in SDDL) of its instances.
type pipeAddress struct {
	name string
	sddl string
}

// serveOn is serve on any pipe name and access list. It fails at once when another process holds the name.
func serveOn(ctx context.Context, address pipeAddress, handle func(*pipeConn, []byte) error, ready func()) error {
	sa, err := securityAttributes(address.sddl)
	if err != nil {
		return fmt.Errorf(serveError, err)
	}
	stop, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return fmt.Errorf(serveError, err)
	}
	defer closeHandle(stop)
	server := &pipeServer{name: address.name, sa: sa, stop: stop, slots: make(chan struct{}, maxConnections), handle: handle}
	first, err := server.instance(true)
	if err != nil {
		return fmt.Errorf("serve: %s: %w", address.name, err)
	}
	if ready != nil {
		ready()
	}
	ended := make(chan struct{})
	watching := make(chan struct{})
	go func() {
		defer close(watching)
		select {
		case <-ctx.Done():
			_ = windows.SetEvent(stop) // wakes every wait of the server
		case <-ended:
		}
	}()
	// The watcher ends before the stop event closes, so it never sets a handle that Windows gave to something else.
	defer func() {
		close(ended)
		<-watching
	}()
	return server.loop(ctx, first)
}
