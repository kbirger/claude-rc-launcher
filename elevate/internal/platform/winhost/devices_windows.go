package winhost

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/claude-rc-launcher/elevate/internal/approval"
	"github.com/claude-rc-launcher/elevate/internal/cli"
	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/devices"
	"golang.org/x/sys/windows"
)

// Device changes of a node: the service answers two pipe operations, and an administrator has two CLI commands. Both
// use DeviceOps, so they share the steps of devices.Store and the lock of the config.

const (
	// opApply and opList are the values of the `op` key of a device request line. A line with no `op` key is a run request.
	opApply = "devices-apply"
	opList  = "devices-list"
	// lockName is the lock file next to the config.
	lockName = ".elevate.lock"
	// unknownOp is the error text for a request line with an op that this request does not take.
	unknownOp = "message: unknown op %q"
)

// configMutex serialises the device operations of this process. The service serves several clients at once, and a file
// lock does not separate two handles of one process on every path, so the mutex comes first.
var configMutex sync.Mutex

// DeviceOps are the device operations of a node, each under the exclusive lock of the config: the mutex of this process
// and a lock on a file next to the config, so an administrator's CLI and the service cannot interleave.
type DeviceOps struct {
	Paths config.Paths
	Audit approval.AuditLog
	Now   func() time.Time
}

func (ops DeviceOps) store() devices.Store {
	return devices.Store{Paths: ops.Paths, Audit: ops.Audit, Now: ops.Now, Save: config.SaveConfig}
}

// locked runs body with the lock of the config. The lock ends when body returns.
func (ops DeviceOps) locked(body func() error) error {
	configMutex.Lock()
	defer configMutex.Unlock()
	file, err := os.OpenFile(filepath.Join(filepath.Dir(ops.Paths.Config), lockName), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return fmt.Errorf("cannot open the lock of the config: %w", err)
	}
	defer func() { _ = file.Close() }() // closing the file also releases the lock
	if err := lockExclusive(windows.Handle(file.Fd())); err != nil {
		return err
	}
	return body()
}

// lockRetry is how long to wait between two tries to lock the file, and lockWait is how long to try in all. They are
// variables so a test can shorten them.
var (
	lockRetry = 100 * time.Millisecond
	lockWait  = 10 * time.Second
)

// errLocked is the error of a config file that another process holds for longer than lockWait.
var errLocked = errors.New("elevate.json is locked by another process")

// lockExclusive takes the exclusive lock of the file. It does not wait for ever: it tries every lockRetry for lockWait.
func lockExclusive(handle windows.Handle) error {
	deadline := time.Now().Add(lockWait)
	for {
		var overlapped windows.Overlapped
		err := windows.LockFileEx(handle, windows.LOCKFILE_EXCLUSIVE_LOCK|windows.LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &overlapped)
		if err == nil {
			return nil
		}
		if !errors.Is(err, windows.ERROR_LOCK_VIOLATION) {
			return fmt.Errorf("cannot lock the config: %w", err)
		}
		if !time.Now().Before(deadline) {
			return errLocked
		}
		time.Sleep(lockRetry)
	}
}

// Apply applies a device change ticket.
func (ops DeviceOps) Apply(token string) (result devices.Result, err error) {
	err = ops.locked(func() error {
		var applyErr error
		result, applyErr = ops.store().Apply(token)
		return applyErr
	})
	return result, err
}

// List reads the signers of the node. It takes the lock too: a save renames a new file over the config, and a reader
// that holds the old file open makes that rename fail on Windows.
func (ops DeviceOps) List() (signers devices.Signers, err error) {
	err = ops.locked(func() error {
		var listErr error
		signers, listErr = ops.store().List()
		return listErr
	})
	return signers, err
}

// Remove removes a device by hand.
func (ops DeviceOps) Remove(kid string) error {
	return ops.locked(func() error { return ops.store().RemoveLocal(kid) })
}

// Config reads the config under the lock.
func (ops DeviceOps) Config() (cfg config.Config, err error) {
	err = ops.locked(func() error {
		var loadErr error
		cfg, loadErr = config.LoadConfig(ops.Paths.Config)
		return loadErr
	})
	return cfg, err
}

// pipeWriter is the part of a pipe client that the device operations answer through.
type pipeWriter interface {
	write(data []byte) error
}

// routeLine sends a request line to the run step when it has no `op` key, and to the device operation that its `op`
// names. A line that is not a JSON object has no `op`, so the run step refuses it with its own message.
func routeLine(run func(*pipeConn, []byte) error, ops DeviceOps) func(*pipeConn, []byte) error {
	return func(conn *pipeConn, line []byte) error {
		var head map[string]json.RawMessage
		if json.Unmarshal(line, &head) != nil {
			return run(conn, line)
		}
		rawOp, hasOp := head["op"]
		if !hasOp {
			return run(conn, line)
		}
		return handleDeviceOp(conn, rawOp, line, ops)
	}
}

// handleDeviceOp answers one device operation. It refuses an unknown op, an unknown key and a missing key.
func handleDeviceOp(conn pipeWriter, rawOp json.RawMessage, line []byte, ops DeviceOps) error {
	var name string
	if err := json.Unmarshal(rawOp, &name); err != nil {
		return errors.New("message: op must be a string")
	}
	switch name {
	case opApply:
		return answerApply(conn, line, ops)
	case opList:
		return answerList(conn, line, ops)
	default:
		return fmt.Errorf(unknownOp, name)
	}
}

// answerApply applies the ticket of the line and answers {"ok":true,"result":"applied"} or {"ok":true,"result":
// "already"}. A final refusal of the ticket is {"ok":false,"error":text,"refused":true}; any other error goes back to
// the pipe, which answers {"ok":false,"error":text}, and the hub sends the ticket again later.
func answerApply(conn pipeWriter, line []byte, ops DeviceOps) error {
	token, err := parseApplyMessage(line)
	if err != nil {
		return err
	}
	result, err := ops.Apply(token)
	if err != nil && devices.IsRefusal(err) {
		return writeJSON(conn, refusalAnswer{OK: false, Error: err.Error(), Refused: true})
	}
	if err != nil {
		return err
	}
	return writeJSON(conn, applyAnswer{OK: true, Result: string(result)})
}

// refusalAnswer is the answer to devices-apply when the ticket is refused for good.
type refusalAnswer struct {
	OK      bool   `json:"ok"`
	Error   string `json:"error"`
	Refused bool   `json:"refused"`
}

// answerList answers the signers of the node.
func answerList(conn pipeWriter, line []byte, ops DeviceOps) error {
	if err := parseListMessage(line); err != nil {
		return err
	}
	signers, err := ops.List()
	if err != nil {
		return err
	}
	return writeJSON(conn, listAnswer{OK: true, Signers: signers})
}

// applyAnswer is the answer to devices-apply: {"ok":true,"result":"applied"} or {"ok":true,"result":"already"}.
type applyAnswer struct {
	OK     bool   `json:"ok"`
	Result string `json:"result"`
}

// listAnswer is the answer to devices-list: {"ok":true,"signers":{"authentik":...,"devices":[...]}}.
type listAnswer struct {
	OK      bool            `json:"ok"`
	Signers devices.Signers `json:"signers"`
}

// strictObject decodes line into target and refuses unknown keys and anything after the object.
func strictObject(line []byte, target any) error {
	decoder := json.NewDecoder(bytes.NewReader(line))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return fmt.Errorf("message: %w", err)
	}
	if _, err := decoder.Token(); !errors.Is(err, io.EOF) {
		return errors.New("message: more than one JSON object")
	}
	return nil
}

func parseApplyMessage(line []byte) (string, error) {
	var message struct {
		Op     string  `json:"op"`
		Ticket *string `json:"ticket"`
	}
	if err := strictObject(line, &message); err != nil {
		return "", err
	}
	if message.Op != opApply {
		return "", fmt.Errorf(unknownOp, message.Op)
	}
	if message.Ticket == nil {
		return "", errors.New("message: ticket is required")
	}
	return *message.Ticket, nil
}

func parseListMessage(line []byte) error {
	var message struct {
		Op string `json:"op"`
	}
	if err := strictObject(line, &message); err != nil {
		return err
	}
	if message.Op != opList {
		return fmt.Errorf(unknownOp, message.Op)
	}
	return nil
}

// writeJSON sends value as one line.
func writeJSON(conn pipeWriter, value any) error {
	line, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return conn.write(append(line, '\n'))
}

// IsAdministrator says whether this process runs with the Administrators group enabled in its token, which an
// elevated administrator has and an administrator in a filtered token has not, or as SYSTEM.
func IsAdministrator() bool {
	administrators, err := windows.StringToSid(config.SidAdministrators)
	if err != nil {
		return false
	}
	if member, err := windows.Token(0).IsMember(administrators); err == nil && member {
		return true
	}
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	return err == nil && user.User.Sid.String() == config.SidSystem
}

// DevicesAdmin is the "devices" mode of the helper on Windows: the signers list and the removal of a device by hand,
// for an administrator. Applying a change goes through the service pipe, not through this mode.
type DevicesAdmin struct {
	Ops     DeviceOps
	IsAdmin func() bool
}

// Mode runs "devices list" or "devices remove <kid>". It prints the JSON of the signers, or `removed`. Errors go to
// stderr with exit code 1.
func (admin DevicesAdmin) Mode(args []string, stdout, stderr io.Writer) int {
	if !admin.IsAdmin() {
		return cli.Fail(stderr, "devices: needs an administrator")
	}
	switch {
	case len(args) == 1 && args[0] == "list":
		return admin.list(stdout, stderr)
	case len(args) == 2 && args[0] == "remove":
		return admin.remove(args[1], stdout, stderr)
	}
	_, _ = fmt.Fprint(stderr, cli.Usage) // nothing more to do when stderr fails
	return 2
}

func (admin DevicesAdmin) list(stdout, stderr io.Writer) int {
	signers, err := admin.Ops.List()
	if err != nil {
		return cli.Fail(stderr, "%v", err)
	}
	encoded, err := json.Marshal(signers)
	if err != nil {
		return cli.Fail(stderr, "%v", err)
	}
	_, _ = fmt.Fprintln(stdout, string(encoded)) // the caller sees an empty answer as a failure
	return 0
}

func (admin DevicesAdmin) remove(kid string, stdout, stderr io.Writer) int {
	if err := admin.Ops.Remove(kid); err != nil {
		return cli.Fail(stderr, "%v", err)
	}
	_, _ = fmt.Fprintln(stdout, "removed") // the caller sees an empty answer as a failure
	return 0
}
