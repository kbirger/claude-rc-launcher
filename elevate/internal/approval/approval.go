// Package approval is the run step that both platforms share: the ticket checks, the used numbers, the audit log and
// the clock, around the parts that a platform gives it.
package approval

import (
	"time"

	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/request"
	"github.com/claude-rc-launcher/elevate/internal/ticket"
)

// UsedNumbers records the number of each accepted ticket. usedstore.UsedStore is the production part.
type UsedNumbers interface {
	Claim(rand string, exp int64, now time.Time) error
}

// AuditLog writes the audit line of an approved command. Its error names what it could not write, in the words of
// the platform.
type AuditLog interface {
	Write(line string) error
}

// Outcome is how an approved command ended: its exit code, or killed when the client left before it ended.
type Outcome struct {
	Exit   uint32
	Killed bool
}

// CommandHost checks a request against the machine and runs it. Prepare has no effect that outlives a refusal, so a
// refusal there does not use up the ticket. Run starts the command. On Linux it returns only on failure.
type CommandHost[R request.Approvable, P any] interface {
	Prepare(request R) (P, error)
	Run(prepared P) (Outcome, error)
}

// Approval holds the platform-neutral parts of the run step: the ticket checks, the used numbers, the audit log and
// the clock.
type Approval[R request.Approvable] struct {
	Tickets ticket.Checker[R]
	Used    UsedNumbers
	Audit   AuditLog
	Now     func() time.Time
}

// auditLine is the audit line of the request, with the kid of the device that signed the ticket when there is one.
// The device comes last, after the fields of the request, which are the same for both signers.
func auditLine[R request.Approvable](checked ticket.Approved[R]) string {
	line := checked.Request.AuditLine(checked.Subject)
	if checked.Device != "" {
		line += " device=" + checked.Device
	}
	return line
}

// Run is the run step of both platforms, in the order of the design: check the ticket, prepare, claim the number,
// write the audit line, run. It stops at the first failure. Nothing runs, and nothing is logged as approved, before
// the number is claimed, and nothing runs without its audit line.
func Run[R request.Approvable, P any](core Approval[R], host CommandHost[R, P], token string,
	caller config.Caller,
) (Outcome, error) {
	checked, err := core.Tickets.Check(token, caller, core.Now())
	if err != nil {
		return Outcome{}, err
	}
	prepared, err := host.Prepare(checked.Request)
	if err != nil {
		return Outcome{}, err
	}
	head := checked.Request.Header()
	// A fresh clock read: the checks above may have taken time.
	if err := core.Used.Claim(head.Rand, head.Exp, core.Now()); err != nil {
		return Outcome{}, err
	}
	if err := core.Audit.Write(auditLine(checked)); err != nil {
		return Outcome{}, err
	}
	return host.Run(prepared)
}
