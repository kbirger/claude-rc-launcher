package main

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"testing"
)

func TestAuditLineV2(t *testing.T) {
	req := RequestV2{V: 2, Node: "kirstation4", User: `KIRSTATION4\kir`, Runas: "SYSTEM", Cwd: `C:\Windows\System32`,
		Prog: `C:\Windows\System32\sc.exe`, Cmdline: `sc.exe query "a b"`, Rand: "r1", Exp: 1}
	got := auditLineV2("kir", req)
	want := `approved by kir: user="KIRSTATION4\\kir" runas=SYSTEM cwd="C:\\Windows\\System32" ` +
		`prog="C:\\Windows\\System32\\sc.exe" cmdline="sc.exe query \"a b\"" rand=r1`
	if got != want {
		t.Fatalf("auditLineV2 =\n%s\nwant\n%s", got, want)
	}
}

func TestAuditLineKeepsShortArguments(t *testing.T) {
	req := Request{User: "alice", Runas: "root", Cwd: "/home/alice", Argv: []string{"/usr/bin/apt-get", "install", "jq"}, Rand: "r1"}
	got := auditLine("kir", req)
	want := `approved by kir: user=alice runas=root cwd="/home/alice" argv=["/usr/bin/apt-get","install","jq"] rand=r1`
	if got != want {
		t.Fatalf("got  %s\nwant %s", got, want)
	}
}

func TestAuditLineHashesLongArguments(t *testing.T) {
	script := "set -e\n" + strings.Repeat("echo hello\n", 500)
	req := Request{User: "alice", Runas: "root", Cwd: "/", Argv: []string{"/bin/bash", "-c", script}, Rand: "r2"}
	got := auditLine("kir", req)
	sum := sha256.Sum256([]byte(script))
	if !strings.Contains(got, `"/bin/bash","-c","sha256:`+hex.EncodeToString(sum[:])+` bytes:5507"`) {
		t.Fatalf("the long argument is not its hash and length: %s", got)
	}
	if strings.Contains(got, "echo hello") || len(got) > 400 {
		t.Fatalf("the line holds the script text, or is too long (%d): %s", len(got), got)
	}
}

func TestAuditLineArgumentAtTheLimitStaysText(t *testing.T) {
	arg := strings.Repeat("a", auditArgMax)
	got := auditLine("kir", Request{Argv: []string{"/bin/echo", arg}})
	if !strings.Contains(got, arg) {
		t.Fatalf("an argument of %d bytes must stay text: %s", auditArgMax, got)
	}
}
