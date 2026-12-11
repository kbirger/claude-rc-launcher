package main

import (
	"strings"
	"testing"

	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/request"
)

var testCallerV2 = config.Caller{User: `KIR\bob`}

// validV2 is a valid version 2 request at testNow, in canonical form.
const validV2 = `{"v":2,"node":"node1","user":"KIR\\bob","runas":"SYSTEM","cwd":"C:\\Windows\\System32",` +
	`"prog":"C:\\Program Files\\Git\\cmd\\git.exe","cmdline":"\"C:\\Program Files\\Git\\cmd\\git.exe\" status",` +
	`"rand":"AAAAAAAAAAAAAAAAAAAAAA","exp":1800000300}`

func mustEncodeV2(t *testing.T, req request.RequestV2) []byte {
	t.Helper()
	data, err := request.EncodeRequestV2(req)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

// v2Case is a token whose nonce is the version 2 request.
func v2Case(t *testing.T, request request.RequestV2) (*ticketCase, config.Config) {
	t.Helper()
	key := newKey(t)
	ticket := newCase(t, key)
	nonce := b64(mustEncodeV2(t, request))
	ticket.nonce = &nonce
	return ticket, testConfig(t, key)
}

func validRequestV2(t *testing.T) request.RequestV2 {
	t.Helper()
	req, err := request.DecodeRequestV2([]byte(validV2))
	if err != nil {
		t.Fatal(err)
	}
	return req
}

func TestCheckTicketV2Valid(t *testing.T) {
	ticket, cfg := v2Case(t, validRequestV2(t))
	got, err := CheckTicketV2(ticket.token(t), cfg, testCallerV2, testNow)
	if err != nil {
		t.Fatalf("CheckTicketV2: %v", err)
	}
	if got.Prog != `C:\Program Files\Git\cmd\git.exe` || got.Cmdline != `"C:\Program Files\Git\cmd\git.exe" status` {
		t.Fatalf("request: %+v", got)
	}
}

func TestTicketCheckerV2GivesTheSubject(t *testing.T) {
	ticket, cfg := v2Case(t, validRequestV2(t))
	ticket.claims["sub"] = "carol"
	cfg.Approvers = append(cfg.Approvers, "carol")
	got, err := v2Tickets(cfg).check(ticket.token(t), testCallerV2, testNow)
	if err != nil {
		t.Fatal(err)
	}
	if got.subject != "carol" || got.request.Prog != `C:\Program Files\Git\cmd\git.exe` {
		t.Fatalf("got subject %q and request %+v", got.subject, got.request)
	}
}

func TestCheckTicketV2Refuses(t *testing.T) {
	cases := []struct {
		name   string
		change func(request *request.RequestV2, caller *config.Caller)
		want   string
	}{
		{"user mismatch", func(_ *request.RequestV2, caller *config.Caller) { caller.User = `KIR\eve` }, "ticket: user is not the sudo user"},
		{"no caller", func(_ *request.RequestV2, caller *config.Caller) { caller.User = "" }, "ticket: user is not the sudo user"},
		{"run as kir", func(request *request.RequestV2, _ *config.Caller) { request.Runas = "kir" }, "ticket: run-as user is not SYSTEM"},
		{"other node", func(request *request.RequestV2, _ *config.Caller) { request.Node = "node2" }, "ticket: node is not node1"},
		{"expired", func(request *request.RequestV2, _ *config.Caller) { request.Exp = testNow.Unix() }, "ticket: request is expired"},
		{"exp after iat", func(req *request.RequestV2, _ *config.Caller) { req.Exp = testNow.Unix() + request.MaxLifetime + 1 }, "after iat"},
		{"batch program", func(request *request.RequestV2, _ *config.Caller) {
			request.Prog = `C:\x.bat`
			request.Cmdline = `C:\x.bat`
		}, "ticket: request is not valid: prog is a batch file"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			request := validRequestV2(t)
			caller := testCallerV2
			tc.change(&request, &caller)
			ticket, cfg := v2Case(t, request)
			_, err := CheckTicketV2(ticket.token(t), cfg, caller, testNow)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("want %q, got %v", tc.want, err)
			}
		})
	}
}

func TestCheckTicketV2RefusesVersion1(t *testing.T) {
	key := newKey(t)
	ticket := newCase(t, key) // its nonce is a version 1 request
	_, err := CheckTicketV2(ticket.token(t), testConfig(t, key), testCallerV2, testNow)
	if err == nil || err.Error() != "ticket: version is not 2" {
		t.Fatalf("want the version error, got %v", err)
	}
}

func TestCheckTicketV2KeepsTheTokenChecks(t *testing.T) {
	ticket, cfg := v2Case(t, validRequestV2(t))
	ticket.claims["sub"] = "mallory"
	_, err := CheckTicketV2(ticket.token(t), cfg, testCallerV2, testNow)
	if err == nil || !strings.Contains(err.Error(), "subject is not an approver") {
		t.Fatalf("want the approver error, got %v", err)
	}
}
