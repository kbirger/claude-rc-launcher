package main

import (
	"encoding/json"
	"time"
)

// CheckTicketV2 runs the ticket checks for a version 2 request, in the order of the design, and stops at the first
// failure. Checks 1 to 6 are shared with version 1 (verifyToken). Check 7 is: v is 2, the node, the user from the
// pipe caller, and runas SYSTEM. Check 8 is the request expiry. The checks of the files on the node (the program, the
// folder, the path rule) are not here: the elevate service runs them in its run step.
func CheckTicketV2(token string, cfg Config, caller Caller, now time.Time) (RequestV2, error) {
	raw, iat, err := verifyToken(token, cfg, now)
	if err != nil {
		return RequestV2{}, err
	}
	// The version comes first, so a version 1 request gets a clear error and not a decode error.
	var head struct {
		V json.RawMessage `json:"v"`
	}
	if err := json.Unmarshal(raw, &head); err != nil {
		return RequestV2{}, refuse("nonce is not a canonical request")
	}
	if string(head.V) != "2" {
		return RequestV2{}, refuse("version is not 2")
	}
	req, err := DecodeRequestV2(raw)
	if err != nil {
		return RequestV2{}, refuse("nonce is not a canonical request: %v", err)
	}

	// 7. Node, user, run-as user.
	if req.Node != cfg.Node {
		return RequestV2{}, refuse("node is not %s", cfg.Node)
	}
	if caller.User == "" || req.User != caller.User {
		return RequestV2{}, refuse("user is not the sudo user")
	}
	if req.Runas != runasSystem {
		return RequestV2{}, refuse("run-as user is not SYSTEM")
	}

	// 8. Request exp: in the future and at most 600 seconds after the token iat. Validate also bounds exp by now+600.
	if req.Exp <= now.Unix() {
		return RequestV2{}, refuse("request is expired")
	}
	if req.Exp > iat+maxLifetime {
		return RequestV2{}, refuse("request exp is more than %d seconds after iat", maxLifetime)
	}
	if err := req.Validate(now); err != nil {
		return RequestV2{}, refuse("request is not valid: %v", err)
	}
	return req, nil
}
