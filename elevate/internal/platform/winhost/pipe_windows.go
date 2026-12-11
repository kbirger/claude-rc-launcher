package winhost

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"golang.org/x/sys/windows"
)

// The transport of the elevate pipe: the server that makes and serves the instances, the overlapped operations and
// one connected client. The reply protocol of the run step is in run_windows.go.

// pipeServer makes the instances of one pipe and serves them.
type pipeServer struct {
	name    string
	sa      *windows.SecurityAttributes
	stop    windows.Handle
	slots   chan struct{}
	handle  func(*pipeConn, []byte) error
	running sync.WaitGroup
}

func (server *pipeServer) instance(first bool) (windows.Handle, error) {
	name, err := windows.UTF16PtrFromString(server.name)
	if err != nil {
		return 0, err
	}
	flags := uint32(windows.PIPE_ACCESS_DUPLEX | windows.FILE_FLAG_OVERLAPPED)
	if first {
		flags |= windows.FILE_FLAG_FIRST_PIPE_INSTANCE
	}
	mode := uint32(windows.PIPE_TYPE_BYTE | windows.PIPE_READMODE_BYTE | windows.PIPE_WAIT | windows.PIPE_REJECT_REMOTE_CLIENTS)
	return windows.CreateNamedPipe(name, flags, mode, maxConnections, pipeBuffer, pipeBuffer, 0, server.sa)
}

// loop takes a free slot, then makes an instance and waits for its client. With every slot in use, no instance
// listens, so a further client waits. It returns when ctx ends, after every client is done.
func (server *pipeServer) loop(ctx context.Context, next windows.Handle) error {
	defer server.running.Wait()
	for {
		select {
		case server.slots <- struct{}{}:
		case <-ctx.Done():
			closeIfOpen(next)
			return nil
		}
		handle, err := server.connectNext(next)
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
		server.running.Add(1)
		go server.serveOne(&pipeConn{handle: handle, stop: server.stop})
	}
}

// connectNext makes an instance unless one is given, and waits for a client. It frees the slot unless a client
// connected. A zero handle with no error means the client left at once.
func (server *pipeServer) connectNext(handle windows.Handle) (windows.Handle, error) {
	var err error
	if handle == 0 {
		if handle, err = server.instance(false); err != nil {
			<-server.slots
			return 0, err
		}
	}
	err = connectPipe(handle, server.stop)
	if err == nil {
		return handle, nil
	}
	<-server.slots
	_ = windows.CloseHandle(handle)
	if errors.Is(err, errStopped) {
		return 0, err
	}
	return 0, nil
}

func (server *pipeServer) serveOne(conn *pipeConn) {
	defer server.running.Done()
	defer func() { <-server.slots }()
	defer conn.close()
	line, err := conn.readLine(firstLineLimit, firstLineWait)
	if err == nil {
		err = server.handle(conn, line)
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

func (op *overlapped) close() { _ = windows.CloseHandle(op.ov.HEvent) }

// wait waits for the operation that started with issueErr, for one of the stop events, or for timeout milliseconds.
// On a stop or the timeout it cancels the operation and waits for the cancel, so that the buffer and o are free again.
func (op *overlapped) wait(handle windows.Handle, issueErr error, timeout uint32, stops ...windows.Handle) (uint32, error) {
	if issueErr != nil && !errors.Is(issueErr, windows.ERROR_IO_PENDING) {
		return 0, issueErr
	}
	event, err := windows.WaitForMultipleObjects(append([]windows.Handle{op.ov.HEvent}, stops...), false, timeout)
	var done uint32
	if err == nil && event == windows.WAIT_OBJECT_0 {
		return done, windows.GetOverlappedResult(handle, &op.ov, &done, false)
	}
	_ = windows.CancelIoEx(handle, &op.ov)
	_ = windows.GetOverlappedResult(handle, &op.ov, &done, true) // waits for the cancel; its error is expected
	return 0, cancelReason(event, err)
}

// cancelReason is the error of an operation that a wait cancelled: the error of the wait, the timeout or a stop.
func cancelReason(event uint32, waitErr error) error {
	switch {
	case waitErr != nil:
		return waitErr
	case event == uint32(windows.WAIT_TIMEOUT):
		return errTimedOut
	default:
		return errStopped
	}
}

// pipeConn is one connected client of the elevate pipe.
type pipeConn struct {
	handle windows.Handle
	stop   windows.Handle
}

// Handle is the server end of the pipe, for callerFromPipe and the copy of the client's handles.
func (conn *pipeConn) Handle() windows.Handle { return conn.handle }

// read reads into buf. It ends early when the server stops or an extra stop event is set.
func (conn *pipeConn) read(buf []byte, timeout uint32, extra ...windows.Handle) (uint32, error) {
	op, err := newOverlapped()
	if err != nil {
		return 0, err
	}
	defer op.close()
	var done uint32
	err = windows.ReadFile(conn.handle, buf, &done, &op.ov)
	return op.wait(conn.handle, err, timeout, append([]windows.Handle{conn.stop}, extra...)...)
}

// watchClose reports when the client closes its end, or when the server stops. A client keeps its end open while
// its command runs; anything more that it sends is read and dropped. stop ends the watch.
func (conn *pipeConn) watchClose() (gone <-chan struct{}, stop func()) {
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
			_, err := conn.read(buf, windows.INFINITE, cancel)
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
func (conn *pipeConn) readLine(limit int, wait time.Duration) ([]byte, error) {
	deadline := time.Now().Add(wait)
	var line []byte
	chunk := make([]byte, pipeBuffer)
	for {
		count, err := conn.readBefore(chunk, deadline)
		if err != nil {
			return nil, err
		}
		line = append(line, chunk[:count]...)
		if end := bytes.IndexByte(line, '\n'); end >= 0 && end <= limit {
			return line[:end], nil
		}
		if len(line) > limit {
			return nil, errLineTooLong
		}
	}
}

// readBefore reads into buf. It fails with errNoLine when nothing comes before deadline.
func (conn *pipeConn) readBefore(buf []byte, deadline time.Time) (uint32, error) {
	left := time.Until(deadline)
	if left <= 0 {
		return 0, errNoLine
	}
	count, err := conn.read(buf, uint32(left.Milliseconds())+1)
	if errors.Is(err, errTimedOut) {
		return 0, errNoLine
	}
	return count, err
}

// write sends data. The client must read it within writeWait.
func (conn *pipeConn) write(data []byte) error {
	for len(data) > 0 {
		op, err := newOverlapped()
		if err != nil {
			return err
		}
		var done uint32
		err = windows.WriteFile(conn.handle, data, &done, &op.ov)
		done, err = op.wait(conn.handle, err, uint32(writeWait.Milliseconds()), conn.stop)
		op.close()
		if err != nil {
			return err
		}
		data = data[done:]
	}
	return nil
}

// close closes the server end. The client can still read what was written before.
func (conn *pipeConn) close() { _ = windows.CloseHandle(conn.handle) }
