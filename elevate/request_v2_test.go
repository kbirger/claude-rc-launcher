package main

import (
	"strings"
	"testing"
	"time"
)

// validV2 is a valid version 2 request at testNow, in canonical form.
const validV2 = `{"v":2,"node":"node1","user":"KIR\\bob","runas":"SYSTEM","cwd":"C:\\Windows\\System32",` +
	`"prog":"C:\\Program Files\\Git\\cmd\\git.exe","cmdline":"\"C:\\Program Files\\Git\\cmd\\git.exe\" status",` +
	`"rand":"AAAAAAAAAAAAAAAAAAAAAA","exp":1800000300}`

// checkV2 runs the full request path: decode, then validate.
func checkV2(b []byte, now time.Time) error {
	r, err := DecodeRequestV2(b)
	if err != nil {
		return err
	}
	return r.Validate(now)
}

func TestRequestV2Canonical(t *testing.T) {
	r, err := DecodeRequestV2([]byte(validV2))
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if err := r.Validate(testNow); err != nil {
		t.Fatalf("validate: %v", err)
	}
	b, err := EncodeRequestV2(r)
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != validV2 {
		t.Fatalf("got  %s\nwant %s", b, validV2)
	}
	if r.Prog != `C:\Program Files\Git\cmd\git.exe` || r.User != `KIR\bob` || r.Runas != "SYSTEM" {
		t.Fatalf("fields: %+v", r)
	}
}

func TestRequestV2Refuses(t *testing.T) {
	replace := func(old, new string) string {
		if !strings.Contains(validV2, old) {
			t.Fatalf("the valid request has no %s", old)
		}
		return strings.Replace(validV2, old, new, 1)
	}
	big := RequestV2{V: 2, Node: "node1", User: `KIR\bob`, Runas: "SYSTEM", Cwd: `C:\Windows\System32`,
		Prog: `C:\x.exe`, Cmdline: `C:\x.exe `, Rand: "AAAAAAAAAAAAAAAAAAAAAA", Exp: 1800000300}
	big.Cmdline += strings.Repeat("a", MaxRequestBytes+1-len(mustEncodeV2(t, big)))
	cases := []struct {
		name, json, want string
	}{
		{"missing cmdline", replace(`"cmdline":"\"C:\\Program Files\\Git\\cmd\\git.exe\" status",`, ""), "canonical"},
		{"extra key argv", replace(`"rand"`, `"argv":["x"],"rand"`), "unknown field"},
		{"version 1", replace(`"v":2`, `"v":1`), "unsupported version 1"},
		{"relative program", replace(`"prog":"C:\\Program Files\\Git\\cmd\\git.exe"`, `"prog":"git.exe"`), "prog is not an absolute path"},
		{"batch program", strings.ReplaceAll(validV2, `git.exe`, `git.bat`), "prog is a batch file"},
		{"command program", strings.ReplaceAll(validV2, `git.exe`, `git.CMD`), "prog is a batch file"},
		{"other extension", strings.ReplaceAll(validV2, `git.exe`, `git.ps1`), "prog is not an .exe file"},
		{"run as kir", replace(`"runas":"SYSTEM"`, `"runas":"kir"`), "runas is not SYSTEM"},
		{"relative folder", replace(`"cwd":"C:\\Windows\\System32"`, `"cwd":"System32"`), "cwd is not an absolute path"},
		{"cmdline of another program", replace(`"\"C:\\Program Files\\Git\\cmd\\git.exe\" status"`, `"cmd.exe /c del x"`), "cmdline does not start with prog"},
		{"non-canonical spacing", replace(`"v":2,`, `"v": 2,`), "canonical"},
		{"5633 bytes", string(mustEncodeV2Unchecked(t, big)), "5632"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			err := checkV2([]byte(c.json), testNow)
			if err == nil || !strings.Contains(err.Error(), c.want) {
				t.Fatalf("want an error with %q, got %v", c.want, err)
			}
		})
	}
	if n := len(mustEncodeV2Unchecked(t, big)); n != MaxRequestBytes+1 {
		t.Fatalf("the long case is %d bytes, not %d", n, MaxRequestBytes+1)
	}
}

func TestRequestV2Expiry(t *testing.T) {
	r, err := DecodeRequestV2([]byte(validV2))
	if err != nil {
		t.Fatal(err)
	}
	if err := r.Validate(time.Unix(r.Exp, 0)); err == nil || !strings.Contains(err.Error(), "expired") {
		t.Fatalf("want expired, got %v", err)
	}
	if err := r.Validate(time.Unix(r.Exp-maxLifetime-1, 0)); err == nil || !strings.Contains(err.Error(), "seconds ahead") {
		t.Fatalf("want too far ahead, got %v", err)
	}
}

func mustEncodeV2(t *testing.T, r RequestV2) []byte {
	t.Helper()
	b, err := EncodeRequestV2(r)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// mustEncodeV2Unchecked encodes r without the size limit, to build a request that is too long.
func mustEncodeV2Unchecked(t *testing.T, r RequestV2) []byte {
	t.Helper()
	b, err := canonicalJSON(r)
	if err != nil {
		t.Fatal(err)
	}
	return b
}
