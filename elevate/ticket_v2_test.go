package main

import (
	"strings"
	"testing"
)

var testCallerV2 = Caller{User: `KIR\bob`}

// v2Case is a token whose nonce is the version 2 request r.
func v2Case(t *testing.T, r RequestV2) (*ticketCase, Config) {
	t.Helper()
	key := newKey(t)
	c := newCase(t, key)
	nonce := b64(mustEncodeV2(t, r))
	c.nonce = &nonce
	return c, testConfig(t, key)
}

func validRequestV2(t *testing.T) RequestV2 {
	t.Helper()
	r, err := DecodeRequestV2([]byte(validV2))
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func TestCheckTicketV2Valid(t *testing.T) {
	c, cfg := v2Case(t, validRequestV2(t))
	got, err := CheckTicketV2(c.token(t), cfg, testCallerV2, testNow)
	if err != nil {
		t.Fatalf("CheckTicketV2: %v", err)
	}
	if got.Prog != `C:\Program Files\Git\cmd\git.exe` || got.Cmdline != `"C:\Program Files\Git\cmd\git.exe" status` {
		t.Fatalf("request: %+v", got)
	}
}

func TestTicketCheckerV2GivesTheSubject(t *testing.T) {
	c, cfg := v2Case(t, validRequestV2(t))
	c.claims["sub"] = "carol"
	cfg.Approvers = append(cfg.Approvers, "carol")
	got, err := v2Tickets(cfg).check(c.token(t), testCallerV2, testNow)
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
		change func(r *RequestV2, c *Caller)
		want   string
	}{
		{"user mismatch", func(_ *RequestV2, c *Caller) { c.User = `KIR\eve` }, "ticket: user is not the sudo user"},
		{"no caller", func(_ *RequestV2, c *Caller) { c.User = "" }, "ticket: user is not the sudo user"},
		{"run as kir", func(r *RequestV2, _ *Caller) { r.Runas = "kir" }, "ticket: run-as user is not SYSTEM"},
		{"other node", func(r *RequestV2, _ *Caller) { r.Node = "node2" }, "ticket: node is not node1"},
		{"expired", func(r *RequestV2, _ *Caller) { r.Exp = testNow.Unix() }, "ticket: request is expired"},
		{"exp after iat", func(r *RequestV2, _ *Caller) { r.Exp = testNow.Unix() + maxLifetime + 1 }, "after iat"},
		{"batch program", func(r *RequestV2, _ *Caller) {
			r.Prog = `C:\x.bat`
			r.Cmdline = `C:\x.bat`
		}, "ticket: request is not valid: prog is a batch file"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := validRequestV2(t)
			caller := testCallerV2
			tc.change(&r, &caller)
			c, cfg := v2Case(t, r)
			_, err := CheckTicketV2(c.token(t), cfg, caller, testNow)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("want %q, got %v", tc.want, err)
			}
		})
	}
}

func TestCheckTicketV2RefusesVersion1(t *testing.T) {
	key := newKey(t)
	c := newCase(t, key) // its nonce is a version 1 request
	_, err := CheckTicketV2(c.token(t), testConfig(t, key), testCallerV2, testNow)
	if err == nil || err.Error() != "ticket: version is not 2" {
		t.Fatalf("want the version error, got %v", err)
	}
}

func TestCheckTicketV2KeepsTheTokenChecks(t *testing.T) {
	c, cfg := v2Case(t, validRequestV2(t))
	c.claims["sub"] = "mallory"
	_, err := CheckTicketV2(c.token(t), cfg, testCallerV2, testNow)
	if err == nil || !strings.Contains(err.Error(), "subject is not an approver") {
		t.Fatalf("want the approver error, got %v", err)
	}
}
