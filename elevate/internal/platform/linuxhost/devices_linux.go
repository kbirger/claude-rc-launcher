package linuxhost

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/claude-rc-launcher/elevate/internal/approval"
	"github.com/claude-rc-launcher/elevate/internal/cli"
	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/devices"
	"github.com/claude-rc-launcher/elevate/internal/ticket"
	"github.com/claude-rc-launcher/elevate/internal/usedstore"
)

// DevicesMode is the "devices" mode of the helper: apply an approved device change, list the signers, and remove a
// device by hand. Only root runs it. Its parts come from wiring_linux.go.
type DevicesMode struct {
	Paths   config.Paths
	Audit   approval.AuditLog
	Geteuid func() int
	Now     func() time.Time
	// Save writes the config; config.SaveConfig in production. A test makes it fail.
	Save func(path string, cfg config.Config) error
}

// Command runs "devices apply <ticket>", "devices list" or "devices remove <kid>". Success prints one line for apply
// ("applied" or "already") and for remove ("removed"), and the JSON of the signers for list. Errors go to stderr with
// exit code 1.
func (mode DevicesMode) Command(args []string, stdout, stderr io.Writer) int {
	if mode.Geteuid() != 0 {
		return cli.Fail(stderr, "devices: needs root")
	}
	commands := map[string]struct {
		words int
		run   func(argument string, stdout, stderr io.Writer) int
	}{
		"apply":  {2, mode.apply},
		"list":   {1, mode.list},
		"remove": {2, mode.remove},
	}
	command, known := commands[strings.Join(args[:min(1, len(args))], "")]
	if !known || len(args) != command.words {
		_, _ = fmt.Fprint(stderr, cli.Usage) // nothing more to do when stderr fails
		return 2
	}
	argument := ""
	if len(args) == 2 {
		argument = args[1]
	}
	return command.run(argument, stdout, stderr)
}

// lockName is the lock file next to the config. One exclusive lock on it covers the whole load, change and save of the
// config, so two helpers that run at once cannot save from a stale copy. It is not the lock of the used numbers, so
// the claim inside it takes no lock twice.
const lockName = ".elevate.lock"

// locked runs body with the exclusive lock of the config. The lock ends when body returns.
func (mode DevicesMode) locked(stderr io.Writer, body func() int) int {
	file, err := os.OpenFile(filepath.Join(filepath.Dir(mode.Paths.Config), lockName), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return cli.Fail(stderr, "cannot open the lock of the config: %v", err)
	}
	defer func() { _ = file.Close() }() // closing the file also releases the flock
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX); err != nil {
		return cli.Fail(stderr, "cannot lock the config: %v", err)
	}
	return body()
}

// apply runs applyLocked under the lock of the config.
func (mode DevicesMode) apply(token string, stdout, stderr io.Writer) int {
	return mode.locked(stderr, func() int { return mode.applyLocked(token, stdout, stderr) })
}

// applyLocked runs the steps in a fixed order: check the ticket, apply in memory, claim the number, write the audit
// line, save. The same ticket delivered again, when the config already holds its change, is answered `already` with no
// claim, no audit line and no save. A save that fails after the claim leaves the number used; the owner approves the
// change again.
func (mode DevicesMode) applyLocked(token string, stdout, stderr io.Writer) int {
	cfg, err := config.LoadConfig(mode.Paths.Config)
	if err != nil {
		return cli.Fail(stderr, "%v", err)
	}
	checked, err := ticket.CheckChange(token, cfg, mode.Now())
	if err != nil {
		return cli.Fail(stderr, "%v", err)
	}
	if devices.IsRepeat(cfg, checked) {
		_, _ = fmt.Fprintln(stdout, devices.Already) // the caller sees an empty answer as a failure
		return 0
	}
	next, result, err := devices.Apply(cfg, checked, mode.Now())
	if err != nil {
		return cli.Fail(stderr, "%v", err)
	}
	if err := mode.record(checked); err != nil {
		return cli.Fail(stderr, "%v", err)
	}
	return mode.saveAndPrint(next, string(result), stdout, stderr)
}

// record claims the number of the change and writes its audit line, in that order.
func (mode DevicesMode) record(checked ticket.CheckedChange) error {
	// A fresh clock read: the checks above may have taken time.
	used := usedstore.UsedStore{Dir: mode.Paths.Used}
	if err := used.Claim(checked.Change.Rand, checked.Change.Exp, mode.Now()); err != nil {
		return err
	}
	return mode.Audit.Write(checked.Change.AuditLine(checked.Subject, checked.Device))
}

// list prints the signers of the node as JSON. It takes no argument.
func (mode DevicesMode) list(_ string, stdout, stderr io.Writer) int {
	cfg, err := config.LoadConfig(mode.Paths.Config)
	if err != nil {
		return cli.Fail(stderr, "%v", err)
	}
	encoded, err := json.Marshal(devices.List(cfg))
	if err != nil {
		return cli.Fail(stderr, "%v", err)
	}
	_, _ = fmt.Fprintln(stdout, string(encoded)) // the caller sees an empty answer as a failure
	return 0
}

// remove runs removeLocked under the lock of the config.
func (mode DevicesMode) remove(kid string, stdout, stderr io.Writer) int {
	return mode.locked(stderr, func() int { return mode.removeLocked(kid, stdout, stderr) })
}

// removeLocked is the removal by hand: load, remove, write the audit line, save. Remove refuses a kid that is not
// pinned, so the kid in the audit line is one of the node's own.
func (mode DevicesMode) removeLocked(kid string, stdout, stderr io.Writer) int {
	cfg, err := config.LoadConfig(mode.Paths.Config)
	if err != nil {
		return cli.Fail(stderr, "%v", err)
	}
	next, err := devices.Remove(cfg, kid, mode.Now())
	if err != nil {
		return cli.Fail(stderr, "%v", err)
	}
	if err := mode.Audit.Write(fmt.Sprintf("device-remove-local kid=%q", kid)); err != nil {
		return cli.Fail(stderr, "%v", err)
	}
	return mode.saveAndPrint(next, "removed", stdout, stderr)
}

// saveAndPrint writes the config and prints the answer line.
func (mode DevicesMode) saveAndPrint(cfg config.Config, answer string, stdout, stderr io.Writer) int {
	if err := mode.Save(mode.Paths.Config, cfg); err != nil {
		return cli.Fail(stderr, "%v", err)
	}
	_, _ = fmt.Fprintln(stdout, answer) // the caller sees an empty answer as a failure
	return 0
}
