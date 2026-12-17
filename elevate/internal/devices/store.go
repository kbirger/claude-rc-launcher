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

// Apply runs the steps in a fixed order: check the ticket, apply in memory, write the audit line, save, claim the
// number. The same ticket delivered again, when the config already holds its change, is answered Already with no
// claim, no audit line and no save.
//
// A failed check of the ticket and a decision of Apply against the change are a Refusal: final. Every other error
// (the config cannot be read, the audit log or the save fails, the claim fails) is not, and the hub sends the ticket
// again. The save comes before the claim so that a failed save, for example on Windows while another process holds
// elevate.json open, leaves the number free and the retry applies the change. The claim after a save that worked is
// only a second guard: the order of changes (IsRepeat and the iat rule of Apply) already refuses a ticket that came
// back. A retry after a failed save writes the audit line again; the line is written before the change is made.
func (store Store) Apply(token string) (Result, error) {
	cfg, err := config.LoadConfig(store.Paths.Config)
	if err != nil {
		return "", err
	}
	change, err := store.decide(cfg, token)
	if err != nil || change.repeat {
		return change.result, err
	}
	if err := store.commit(change); err != nil {
		return "", err
	}
	return change.result, nil
}

// decision is what the node decided about a change ticket: the checked change, the new config and the result.
// repeat is true when the config holds the change already.
type decision struct {
	checked ticket.CheckedChange
	next    config.Config
	result  Result
	repeat  bool
}

// decide checks the ticket and applies its change in memory. Every error is a Refusal.
func (store Store) decide(cfg config.Config, token string) (decision, error) {
	checked, err := ticket.CheckChange(token, cfg, store.Now())
	if err != nil {
		return decision{}, refused(err)
	}
	if IsRepeat(cfg, checked) {
		return decision{result: Already, repeat: true}, nil
	}
	next, result, err := Apply(cfg, checked, store.Now())
	if err != nil {
		return decision{}, refused(err)
	}
	return decision{checked: checked, next: next, result: result}, nil
}

// commit writes the audit line, saves the new config and claims the number, in that order.
func (store Store) commit(change decision) error {
	checked := change.checked
	if err := store.Audit.Write(checked.Change.AuditLine(checked.Subject, checked.Device)); err != nil {
		return err
	}
	if err := store.Save(store.Paths.Config, change.next); err != nil {
		return err
	}
	// A fresh clock read: the checks and the save before may have taken time.
	used := usedstore.UsedStore{Dir: store.Paths.Used}
	return used.Claim(checked.Change.Rand, checked.Change.Exp, store.Now())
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
