package main

import (
	"bytes"
	"strings"
	"testing"

	"github.com/claude-rc-launcher/elevate/internal/request"
)

// verifyToken runs the checks that do not depend on the request version, so both platforms run this test.

func TestVerifyTokenReturnsNonce(t *testing.T) {
	key := newKey(t)
	ticket := newCase(t, key)
	want, err := request.EncodeRequest(ticket.req)
	if err != nil {
		t.Fatal(err)
	}
	verified, err := verifyToken(ticket.token(t), testConfig(t, key), testNow)
	if err != nil {
		t.Fatalf("verifyToken: %v", err)
	}
	if !bytes.Equal(verified.nonce, want) {
		t.Fatalf("nonce: got %s want %s", verified.nonce, want)
	}
	if verified.iat != testNow.Unix() {
		t.Fatalf("iat: got %d want %d", verified.iat, testNow.Unix())
	}
	if verified.subject != "alice" {
		t.Fatalf("subject: got %q want alice", verified.subject)
	}
}

func TestVerifyTokenRefusesAStranger(t *testing.T) {
	key := newKey(t)
	ticket := newCase(t, key)
	ticket.claims["sub"] = "mallory"
	_, err := verifyToken(ticket.token(t), testConfig(t, key), testNow)
	if err == nil || !strings.Contains(err.Error(), "ticket: subject is not an approver") {
		t.Fatalf("want the approver error, got %v", err)
	}
}

func TestVerifyTokenNeedsIat(t *testing.T) {
	key := newKey(t)
	ticket := newCase(t, key)
	delete(ticket.claims, "iat")
	_, err := verifyToken(ticket.token(t), testConfig(t, key), testNow)
	if err == nil || !strings.Contains(err.Error(), "ticket: token has no iat") {
		t.Fatalf("want the iat error, got %v", err)
	}
}
