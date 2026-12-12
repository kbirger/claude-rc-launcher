package ticket

import (
	"bytes"
	"strings"
	"testing"

	"github.com/claude-rc-launcher/elevate/internal/request"
	"github.com/claude-rc-launcher/elevate/internal/ticket/tickettest"
)

// verifyToken runs the checks that do not depend on the request version, so both platforms run this test.

func TestVerifyTokenReturnsNonce(t *testing.T) {
	key := tickettest.NewKey(t)
	ticket := tickettest.NewCase(t, key)
	want, err := request.EncodeRequest(ticket.Request)
	if err != nil {
		t.Fatal(err)
	}
	verified, err := verifyToken(ticket.Token(t), tickettest.Config(t, key), tickettest.Now)
	if err != nil {
		t.Fatalf("verifyToken: %v", err)
	}
	if !bytes.Equal(verified.nonce, want) {
		t.Fatalf("nonce: got %s want %s", verified.nonce, want)
	}
	if verified.iat != tickettest.Now.Unix() {
		t.Fatalf("iat: got %d want %d", verified.iat, tickettest.Now.Unix())
	}
	if verified.subject != "alice" {
		t.Fatalf("subject: got %q want alice", verified.subject)
	}
}

func TestVerifyTokenRefusesAStranger(t *testing.T) {
	key := tickettest.NewKey(t)
	ticket := tickettest.NewCase(t, key)
	ticket.Claims["sub"] = "mallory"
	_, err := verifyToken(ticket.Token(t), tickettest.Config(t, key), tickettest.Now)
	if err == nil || !strings.Contains(err.Error(), "ticket: subject is not an approver") {
		t.Fatalf("want the approver error, got %v", err)
	}
}

func TestVerifyTokenNeedsIat(t *testing.T) {
	key := tickettest.NewKey(t)
	ticket := tickettest.NewCase(t, key)
	delete(ticket.Claims, "iat")
	_, err := verifyToken(ticket.Token(t), tickettest.Config(t, key), tickettest.Now)
	if err == nil || !strings.Contains(err.Error(), "ticket: token has no iat") {
		t.Fatalf("want the iat error, got %v", err)
	}
}
