package main

import (
	"encoding/json"
	"time"

	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/request"
)

// CheckTicketV2 runs the ticket checks for a version 2 request, in the order of the design, and stops at the first
// failure. Checks 1 to 6 are shared with version 1 (verifyToken). Check 7 is: v is 2, the node, the user from the
// pipe caller, and runas SYSTEM. Check 8 is the request expiry. The checks of the files on the node (the program, the
// folder, the path rule) are not here: the elevate service runs them in its run step.
func CheckTicketV2(token string, cfg config.Config, caller config.Caller, now time.Time) (request.RequestV2, error) {
	result, err := v2Tickets(cfg).check(token, caller, now)
	return result.request, err
}

// v2Tickets checks version 2 tickets: the run-as user is always SYSTEM.
func v2Tickets(cfg config.Config) ticketChecker[request.RequestV2] {
	return ticketChecker[request.RequestV2]{
		cfg:          cfg,
		version:      2,
		preDecode:    requireVersion2,
		decode:       request.DecodeRequestV2,
		runasAllowed: func(runas string) bool { return runas == request.RunasSystem },
		runasRefusal: "run-as user is not SYSTEM",
	}
}

// requireVersion2 reads v before the decode, so a version 1 request gets a clear error and not a decode error.
func requireVersion2(raw []byte) error {
	var head struct {
		V json.RawMessage `json:"v"`
	}
	if err := json.Unmarshal(raw, &head); err != nil {
		return refuse("nonce is not a canonical request")
	}
	if string(head.V) != "2" {
		return refuse("version is not 2")
	}
	return nil
}
