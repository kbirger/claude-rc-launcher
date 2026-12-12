package ticket

import (
	"strings"
	"testing"

	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/request"
	"github.com/claude-rc-launcher/elevate/internal/ticket/tickettest"
)

var testCallerV2 = config.Caller{User: `KIR\bob`}

// validV2 is a valid version 2 request at tickettest.Now, in canonical form.
const validV2 = `{"v":2,"node":"node1","user":"KIR\\bob","runas":"SYSTEM","cwd":"C:\\Windows\\System32",` +
	`"prog":"C:\\Program Files\\Git\\cmd\\git.exe","cmdline":"\"C:\\Program Files\\Git\\cmd\\git.exe\" status",` +
	`"rand":"AAAAAAAAAAAAAAAAAAAAAA","exp":1800000300}`

// v2Case is a token whose nonce is the version 2 request.
func v2Case(t *testing.T, request request.RequestV2) (*tickettest.Case, config.Config) {
	t.Helper()
	key := tickettest.NewKey(t)
	ticket := tickettest.NewCase(t, key)
	nonce := tickettest.B64(tickettest.MustEncodeV2(t, request))
	ticket.Nonce = &nonce
	return ticket, tickettest.Config(t, key)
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
	got, err := CheckTicketV2(ticket.Token(t), cfg, testCallerV2, tickettest.Now)
	if err != nil {
		t.Fatalf("CheckTicketV2: %v", err)
	}
	if got.Prog != `C:\Program Files\Git\cmd\git.exe` || got.Cmdline != `"C:\Program Files\Git\cmd\git.exe" status` {
		t.Fatalf("request: %+v", got)
	}
}

func TestTicketCheckerV2GivesTheSubject(t *testing.T) {
	ticket, cfg := v2Case(t, validRequestV2(t))
	ticket.Claims["sub"] = "carol"
	cfg.Approvers = append(cfg.Approvers, "carol")
	got, err := V2Tickets(cfg).Check(ticket.Token(t), testCallerV2, tickettest.Now)
	if err != nil {
		t.Fatal(err)
	}
	if got.Subject != "carol" || got.Request.Prog != `C:\Program Files\Git\cmd\git.exe` {
		t.Fatalf("got subject %q and request %+v", got.Subject, got.Request)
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
		{"expired", func(request *request.RequestV2, _ *config.Caller) { request.Exp = tickettest.Now.Unix() }, "ticket: request is expired"},
		{"exp after iat", func(req *request.RequestV2, _ *config.Caller) {
			req.Exp = tickettest.Now.Unix() + request.MaxLifetime + 1
		}, "after iat"},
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
			_, err := CheckTicketV2(ticket.Token(t), cfg, caller, tickettest.Now)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("want %q, got %v", tc.want, err)
			}
		})
	}
}

func TestCheckTicketV2RefusesVersion1(t *testing.T) {
	key := tickettest.NewKey(t)
	ticket := tickettest.NewCase(t, key) // its nonce is a version 1 request
	_, err := CheckTicketV2(ticket.Token(t), tickettest.Config(t, key), testCallerV2, tickettest.Now)
	if err == nil || err.Error() != "ticket: version is not 2" {
		t.Fatalf("want the version error, got %v", err)
	}
}

func TestCheckTicketV2KeepsTheTokenChecks(t *testing.T) {
	ticket, cfg := v2Case(t, validRequestV2(t))
	ticket.Claims["sub"] = "mallory"
	_, err := CheckTicketV2(ticket.Token(t), cfg, testCallerV2, tickettest.Now)
	if err == nil || !strings.Contains(err.Error(), "subject is not an approver") {
		t.Fatalf("want the approver error, got %v", err)
	}
}
