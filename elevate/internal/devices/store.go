package devices

import (
	"fmt"
	"time"

	"github.com/claude-rc-launcher/elevate/internal/approval"
	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/ticket"
	"github.com/claude-rc-launcher/elevate/internal/usedstore"
)

// Store is the load, change and save of the pinned devices on one node, the same on every platform. The host passes
// the pieces that reach its machine: its audit log, its clock and its way to save the config. Apply and RemoveLocal
// must run under one exclusive lock of the config that the host takes, so two runs cannot save from a stale copy.
type Store struct {
	Paths config.Paths
	Audit approval.AuditLog
	Now   func() time.Time
	// Save writes the config; config.SaveConfig in production. A test makes it fail.
	Save func(path string, cfg config.Config) error
}

// Apply runs the steps in a fixed order: check the ticket, apply in memory, claim the number, write the audit line,
// save. The same ticket delivered again, when the config already holds its change, is answered Already with no claim,
// no audit line and no save. A save that fails after the claim leaves the number used; the owner approves the change
// again.
func (store Store) Apply(token string) (Result, error) {
	cfg, err := config.LoadConfig(store.Paths.Config)
	if err != nil {
		return "", err
	}
	checked, err := ticket.CheckChange(token, cfg, store.Now())
	if err != nil {
		return "", err
	}
	if IsRepeat(cfg, checked) {
		return Already, nil
	}
	next, result, err := Apply(cfg, checked, store.Now())
	if err != nil {
		return "", err
	}
	if err := store.record(checked); err != nil {
		return "", err
	}
	if err := store.Save(store.Paths.Config, next); err != nil {
		return "", err
	}
	return result, nil
}

// record claims the number of the change and writes its audit line, in that order.
func (store Store) record(checked ticket.CheckedChange) error {
	// A fresh clock read: the checks before may have taken time.
	used := usedstore.UsedStore{Dir: store.Paths.Used}
	if err := used.Claim(checked.Change.Rand, checked.Change.Exp, store.Now()); err != nil {
		return err
	}
	return store.Audit.Write(checked.Change.AuditLine(checked.Subject, checked.Device))
}

// RemoveLocal is the removal by hand: load, remove, write the audit line, save. Remove refuses a kid that is not
// pinned, so the kid in the audit line is one of the node's own.
func (store Store) RemoveLocal(kid string) error {
	cfg, err := config.LoadConfig(store.Paths.Config)
	if err != nil {
		return err
	}
	next, err := Remove(cfg, kid, store.Now())
	if err != nil {
		return err
	}
	if err := store.Audit.Write(fmt.Sprintf("device-remove-local kid=%q", kid)); err != nil {
		return err
	}
	return store.Save(store.Paths.Config, next)
}

// List is the signers of the node, read from the config file.
func (store Store) List() (Signers, error) {
	cfg, err := config.LoadConfig(store.Paths.Config)
	if err != nil {
		return Signers{}, err
	}
	return List(cfg), nil
}
