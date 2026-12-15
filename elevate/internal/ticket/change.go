package ticket

import (
	"encoding/json"
	"slices"
	"time"

	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/request"
)

// CheckedChange is a version 3 change whose token passed the checks: the change, the subject that approved it, the
// kid of the device that signed (empty for authentik) and the token iat, which decision 12 of the design uses as the
// time of the change.
type CheckedChange struct {
	Change  request.Change
	Subject string
	Device  string
	Iat     int64
}

// CheckChange runs the ticket checks for a version 3 device change. Checks 1 to 3 and 5 are those of a ticket. Check 4
// (the token exp) is replaced by the version 3 rule, because authentik's token lives 5 minutes and a change can be
// delivered up to 24 hours after the approval: the token iat must be at most MaxChangeLifetime seconds ago, with the
// same skew. The nonce must be a canonical Change, this node must be in its nodes, its exp must be in the future and at
// most MaxChangeLifetime after the token iat, and it must pass Validate. It reads no file and claims no number.
func CheckChange(token string, cfg config.Config, now time.Time) (CheckedChange, error) {
	verified, err := verifyTokenWith(token, cfg, now, checkChangeTokenLife)
	if err != nil {
		return CheckedChange{}, err
	}
	change, err := decodeChangeNonce(verified.nonce)
	if err != nil {
		return CheckedChange{}, err
	}
	if !slices.Contains(change.Nodes, cfg.Node) {
		return CheckedChange{}, Refuse("node is not in the change")
	}
	if change.Exp <= now.Unix() {
		return CheckedChange{}, Refuse("request is expired")
	}
	if change.Exp > verified.iat+request.MaxChangeLifetime {
		return CheckedChange{}, Refuse("request exp is more than %d seconds after iat", request.MaxChangeLifetime)
	}
	if err := change.Validate(now); err != nil {
		return CheckedChange{}, Refuse("request is not valid: %v", err)
	}
	return CheckedChange{Change: change, Subject: verified.subject, Device: verified.device, Iat: verified.iat}, nil
}

// checkChangeTokenLife replaces check 4 for a version 3 change: the token iat is at most MaxChangeLifetime seconds
// ago, with the skew of check 4.
func checkChangeTokenLife(claims jwtClaims, now time.Time) error {
	iat, ok := claimInt(claims.Iat)
	if !ok {
		return Refuse("token has no iat")
	}
	if iat > now.Unix()+tokenSkew {
		return Refuse("token iat is in the future")
	}
	if now.Unix() > iat+request.MaxChangeLifetime+tokenSkew {
		return Refuse("token is too old")
	}
	return nil
}

// decodeChangeNonce reads the nonce as a canonical version 3 change. It reads v first, so a version 1 or 2 request
// gets "version is not 3" and not a decode error.
func decodeChangeNonce(raw []byte) (request.Change, error) {
	var head struct {
		V json.RawMessage `json:"v"`
	}
	if err := json.Unmarshal(raw, &head); err != nil {
		return request.Change{}, Refuse("nonce is not a canonical change")
	}
	if string(head.V) != "3" {
		return request.Change{}, Refuse("version is not 3")
	}
	change, err := request.DecodeChange(raw)
	if err != nil {
		return request.Change{}, Refuse("nonce is not a canonical change: %v", err)
	}
	return change, nil
}
