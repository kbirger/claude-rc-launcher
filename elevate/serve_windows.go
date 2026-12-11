package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
	"unsafe"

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
func pipeSDDL(accounts []Account) string {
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
func serve(ctx context.Context, cfg Config, handle func(conn *pipeConn, line []byte) error, ready func()) error {
	return serveOn(ctx, pipeName, pipeSDDL(cfg.Accounts), handle, ready)
}

// serveOn is serve on any pipe name and access list. It fails at once when another process holds the name.
func serveOn(ctx context.Context, name, sddl string, handle func(*pipeConn, []byte) error, ready func()) error {
	sa, err := securityAttributes(sddl)
	if err != nil {
		return fmt.Errorf(serveError, err)
	}
	stop, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return fmt.Errorf(serveError, err)
	}
	defer windows.CloseHandle(stop)
	server := &pipeServer{name: name, sa: sa, stop: stop, slots: make(chan struct{}, maxConnections), handle: handle}
	first, err := server.instance(true)
	if err != nil {
		return fmt.Errorf("serve: %s: %w", name, err)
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

// pipeServer makes the instances of one pipe and serves them.
type pipeServer struct {
	name    string
	sa      *windows.SecurityAttributes
	stop    windows.Handle
	slots   chan struct{}
	handle  func(*pipeConn, []byte) error
	running sync.WaitGroup
}

func (s *pipeServer) instance(first bool) (windows.Handle, error) {
	name, err := windows.UTF16PtrFromString(s.name)
	if err != nil {
		return 0, err
	}
	flags := uint32(windows.PIPE_ACCESS_DUPLEX | windows.FILE_FLAG_OVERLAPPED)
	if first {
		flags |= windows.FILE_FLAG_FIRST_PIPE_INSTANCE
	}
	mode := uint32(windows.PIPE_TYPE_BYTE | windows.PIPE_READMODE_BYTE | windows.PIPE_WAIT | windows.PIPE_REJECT_REMOTE_CLIENTS)
	return windows.CreateNamedPipe(name, flags, mode, maxConnections, pipeBuffer, pipeBuffer, 0, s.sa)
}

// loop takes a free slot, then makes an instance and waits for its client. With every slot in use, no instance
// listens, so a further client waits. It returns when ctx ends, after every client is done.
func (s *pipeServer) loop(ctx context.Context, next windows.Handle) error {
	defer s.running.Wait()
	for {
		select {
		case s.slots <- struct{}{}:
		case <-ctx.Done():
			closeIfOpen(next)
			return nil
		}
		handle, err := s.connectNext(next)
		next = 0
		if errors.Is(err, errStopped) {
			return nil
		}
		if err != nil {
			return fmt.Errorf(serveError, err)
		}
		if handle == 0 {
			continue // a client that left before the connect; the slot is free again
		}
		s.running.Add(1)
		go s.serveOne(&pipeConn{handle: handle, stop: s.stop})
	}
}

// connectNext makes an instance unless one is given, and waits for a client. It frees the slot unless a client
// connected. A zero handle with no error means the client left at once.
func (s *pipeServer) connectNext(handle windows.Handle) (windows.Handle, error) {
	var err error
	if handle == 0 {
		if handle, err = s.instance(false); err != nil {
			<-s.slots
			return 0, err
		}
	}
	err = connectPipe(handle, s.stop)
	if err == nil {
		return handle, nil
	}
	<-s.slots
	_ = windows.CloseHandle(handle)
	if errors.Is(err, errStopped) {
		return 0, err
	}
	return 0, nil
}

func (s *pipeServer) serveOne(conn *pipeConn) {
	defer s.running.Done()
	defer func() { <-s.slots }()
	defer conn.close()
	line, err := conn.readLine(firstLineLimit, firstLineWait)
	if err == nil {
		err = s.handle(conn, line)
	}
	if err != nil && !errors.Is(err, errStopped) {
		_ = conn.writeError(err) // a client that is gone cannot read it
	}
}

func closeIfOpen(handle windows.Handle) {
	if handle != 0 {
		_ = windows.CloseHandle(handle)
	}
}

// connectPipe waits for a client on an instance, or until stop is set.
func connectPipe(handle, stop windows.Handle) error {
	op, err := newOverlapped()
	if err != nil {
		return err
	}
	defer op.close()
	err = windows.ConnectNamedPipe(handle, &op.ov)
	if errors.Is(err, windows.ERROR_PIPE_CONNECTED) {
		return nil
	}
	_, err = op.wait(handle, err, windows.INFINITE, stop)
	return err
}

// overlapped is one overlapped operation with its own event.
type overlapped struct {
	ov windows.Overlapped
}

func newOverlapped() (*overlapped, error) {
	event, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return nil, err
	}
	return &overlapped{ov: windows.Overlapped{HEvent: event}}, nil
}

func (o *overlapped) close() { _ = windows.CloseHandle(o.ov.HEvent) }

// wait waits for the operation that started with issueErr, for one of the stop events, or for timeout milliseconds.
// On a stop or the timeout it cancels the operation and waits for the cancel, so that the buffer and o are free again.
func (o *overlapped) wait(handle windows.Handle, issueErr error, timeout uint32, stops ...windows.Handle) (uint32, error) {
	if issueErr != nil && !errors.Is(issueErr, windows.ERROR_IO_PENDING) {
		return 0, issueErr
	}
	event, err := windows.WaitForMultipleObjects(append([]windows.Handle{o.ov.HEvent}, stops...), false, timeout)
	var done uint32
	if err == nil && event == windows.WAIT_OBJECT_0 {
		return done, windows.GetOverlappedResult(handle, &o.ov, &done, false)
	}
	_ = windows.CancelIoEx(handle, &o.ov)
	_ = windows.GetOverlappedResult(handle, &o.ov, &done, true) // waits for the cancel; its error is expected
	switch {
	case err != nil:
		return 0, err
	case event == uint32(windows.WAIT_TIMEOUT):
		return 0, errTimedOut
	default:
		return 0, errStopped
	}
}

// pipeConn is one connected client of the elevate pipe.
type pipeConn struct {
	handle windows.Handle
	stop   windows.Handle
}

// Handle is the server end of the pipe, for callerFromPipe and the copy of the client's handles.
func (c *pipeConn) Handle() windows.Handle { return c.handle }

// read reads into buf. It ends early when the server stops or an extra stop event is set.
func (c *pipeConn) read(buf []byte, timeout uint32, extra ...windows.Handle) (uint32, error) {
	op, err := newOverlapped()
	if err != nil {
		return 0, err
	}
	defer op.close()
	var done uint32
	err = windows.ReadFile(c.handle, buf, &done, &op.ov)
	return op.wait(c.handle, err, timeout, append([]windows.Handle{c.stop}, extra...)...)
}

// watchClose reports when the client closes its end, or when the server stops. A client keeps its end open while
// its command runs; anything more that it sends is read and dropped. stop ends the watch.
func (c *pipeConn) watchClose() (gone <-chan struct{}, stop func()) {
	closed := make(chan struct{})
	cancel, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		close(closed) // without a watch, the command cannot outlive its client
		return closed, func() {
			// No watch runs, so there is nothing to stop.
		}
	}
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		buf := make([]byte, 512)
		for {
			_, err := c.read(buf, windows.INFINITE, cancel)
			if err == nil {
				continue
			}
			if signaled, _ := windows.WaitForSingleObject(cancel, 0); signaled != windows.WAIT_OBJECT_0 {
				close(closed)
			}
			return
		}
	}()
	return closed, func() {
		_ = windows.SetEvent(cancel)
		<-finished
		_ = windows.CloseHandle(cancel)
	}
}

// readLine reads the first line, without its newline. The client must send it within wait, and it must be at most
// limit bytes long.
func (c *pipeConn) readLine(limit int, wait time.Duration) ([]byte, error) {
	deadline := time.Now().Add(wait)
	var line []byte
	chunk := make([]byte, pipeBuffer)
	for {
		left := time.Until(deadline)
		if left <= 0 {
			return nil, errNoLine
		}
		n, err := c.read(chunk, uint32(left.Milliseconds())+1)
		if errors.Is(err, errTimedOut) {
			return nil, errNoLine
		}
		if err != nil {
			return nil, err
		}
		line = append(line, chunk[:n]...)
		if end := bytes.IndexByte(line, '\n'); end >= 0 && end <= limit {
			return line[:end], nil
		}
		if len(line) > limit {
			return nil, errLineTooLong
		}
	}
}

// write sends data. The client must read it within writeWait.
func (c *pipeConn) write(data []byte) error {
	for len(data) > 0 {
		op, err := newOverlapped()
		if err != nil {
			return err
		}
		var done uint32
		err = windows.WriteFile(c.handle, data, &done, &op.ov)
		done, err = op.wait(c.handle, err, uint32(writeWait.Milliseconds()), c.stop)
		op.close()
		if err != nil {
			return err
		}
		data = data[done:]
	}
	return nil
}

// answer is the one line that the service sends back: the exit code of the command, or an error.
type answer struct {
	OK    bool    `json:"ok"`
	Exit  *uint32 `json:"exit,omitempty"`
	Error string  `json:"error,omitempty"`
}

// writeError sends err as {"ok":false,"error":text}.
func (c *pipeConn) writeError(err error) error {
	return c.writeAnswer(answer{Error: err.Error()})
}

// writeExit sends {"ok":true,"exit":code}.
func (c *pipeConn) writeExit(code uint32) error {
	return c.writeAnswer(answer{OK: true, Exit: &code})
}

func (c *pipeConn) writeAnswer(value answer) error {
	line, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return c.write(append(line, '\n'))
}

// close closes the server end. The client can still read what was written before.
func (c *pipeConn) close() { _ = windows.CloseHandle(c.handle) }
