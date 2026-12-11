package main

import (
	"time"

	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/request"
	"github.com/claude-rc-launcher/elevate/internal/ticket"
)

// usedNumbers records the number of each accepted ticket. usedstore.UsedStore is the production part.
type usedNumbers interface {
	Claim(rand string, exp int64, now time.Time) error
}

// auditLog writes the audit line of an approved command. Its error names what it could not write, in the words of
// the platform.
type auditLog interface {
	write(line string) error
}

// outcome is how an approved command ended: its exit code, or killed when the client left before it ended.
type outcome struct {
	exit   uint32
	killed bool
}

// commandHost checks a request against the machine and runs it. prepare has no effect that outlives a refusal, so a
// refusal there does not use up the ticket. run starts the command. On Linux it returns only on failure.
type commandHost[R request.Approvable, P any] interface {
	prepare(request R) (P, error)
	run(prepared P) (outcome, error)
}

// approval holds the platform-neutral parts of the run step: the ticket checks, the used numbers, the audit log and
// the clock.
type approval[R request.Approvable] struct {
	tickets ticket.Checker[R]
	used    usedNumbers
	audit   auditLog
	now     func() time.Time
}

// runApproved is the run step of both platforms, in the order of the design: check the ticket, prepare, claim the
// number, write the audit line, run. It stops at the first failure. Nothing runs, and nothing is logged as approved,
// before the number is claimed, and nothing runs without its audit line.
func runApproved[R request.Approvable, P any](core approval[R], host commandHost[R, P], token string,
	caller config.Caller,
) (outcome, error) {
	checked, err := core.tickets.Check(token, caller, core.now())
	if err != nil {
		return outcome{}, err
	}
	prepared, err := host.prepare(checked.Request)
	if err != nil {
		return outcome{}, err
	}
	head := checked.Request.Header()
	// A fresh clock read: the checks above may have taken time.
	if err := core.used.Claim(head.Rand, head.Exp, core.now()); err != nil {
		return outcome{}, err
	}
	if err := core.audit.write(checked.Request.AuditLine(checked.Subject)); err != nil {
		return outcome{}, err
	}
	return host.run(prepared)
}
