package linuxhost

import (
	"encoding/json"
	"fmt"
	"io"
	"strings"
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

// apply runs the steps in a fixed order: check the ticket, apply in memory, claim the number, write the audit line,
// save. A save that fails after the claim leaves the number used; the owner approves the change again.
func (mode DevicesMode) apply(token string, stdout, stderr io.Writer) int {
	cfg, err := config.LoadConfig(mode.Paths.Config)
	if err != nil {
		return cli.Fail(stderr, "%v", err)
	}
	checked, err := ticket.CheckChange(token, cfg, mode.Now())
	if err != nil {
		return cli.Fail(stderr, "%v", err)
	}
	next, result, err := devices.Apply(cfg, checked, mode.Now())
	if err != nil {
		return cli.Fail(stderr, "%v", err)
	}
	// A fresh clock read: the checks above may have taken time.
	used := usedstore.UsedStore{Dir: mode.Paths.Used}
	if err := used.Claim(checked.Change.Rand, checked.Change.Exp, mode.Now()); err != nil {
		return cli.Fail(stderr, "%v", err)
	}
	if err := mode.Audit.Write(checked.Change.AuditLine(checked.Subject, checked.Device)); err != nil {
		return cli.Fail(stderr, "%v", err)
	}
	return mode.saveAndPrint(next, string(result), stdout, stderr)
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

// remove is the removal by hand: load, remove, write the audit line, save. Remove refuses a kid that is not pinned,
// so the kid in the audit line is one of the node's own.
func (mode DevicesMode) remove(kid string, stdout, stderr io.Writer) int {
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
	if err := config.SaveConfig(mode.Paths.Config, cfg); err != nil {
		return cli.Fail(stderr, "%v", err)
	}
	_, _ = fmt.Fprintln(stdout, answer) // the caller sees an empty answer as a failure
	return 0
}
