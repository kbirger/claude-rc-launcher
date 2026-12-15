package devices

import "errors"

// Refusal is a final refusal of a change ticket: the check of the ticket failed, or the node decided against the change
// it carries (a newer change of the device was applied, the node would have no signer, the key is wrong). The same
// ticket is refused again whenever it comes, so the hub records it and stops sending it. Any other error of Apply, such
// as a config that cannot be read or saved, may pass: the hub sends the ticket again later.
type Refusal struct {
	cause error
}

func (refusal *Refusal) Error() string {
	return refusal.cause.Error()
}

func (refusal *Refusal) Unwrap() error {
	return refusal.cause
}

// refused marks err as a Refusal.
func refused(err error) error {
	return &Refusal{cause: err}
}

// IsRefusal reports whether err is a final refusal of the ticket.
func IsRefusal(err error) bool {
	var refusal *Refusal
	return errors.As(err, &refusal)
}
