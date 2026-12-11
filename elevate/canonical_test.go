package main

import (
	"errors"
	"strings"
	"testing"
	"time"
)

func TestCanonicalJSONKeepsHTMLCharacters(t *testing.T) {
	got, err := canonicalJSON(struct {
		Text string `json:"text"`
	}{Text: "a<b>&c"})
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != `{"text":"a<b>&c"}` {
		t.Fatalf("got %q", got)
	}
}

func TestCanonicalJSONString(t *testing.T) {
	got, err := canonicalJSON(`C:\x "y"`)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != `"C:\\x \"y\""` {
		t.Fatalf("got %q", got)
	}
}

func TestCanonicalLimitGivesTheSize(t *testing.T) {
	if err := limitRequest(make([]byte, MaxRequestBytes)); err != nil {
		t.Fatalf("a request of the limit is refused: %v", err)
	}
	err := limitRequest(make([]byte, MaxRequestBytes+7))
	var tooLong *requestTooLongError
	if !errors.As(err, &tooLong) || tooLong.Size != MaxRequestBytes+7 {
		t.Fatalf("want a requestTooLongError with the size, got %v", err)
	}
	if !strings.Contains(err.Error(), "request is longer than 5632 bytes") {
		t.Fatalf("text: %v", err)
	}
}

type canonicalSample struct {
	Alpha int    `json:"a"`
	Beta  string `json:"b"`
}

func encodeSample(sample canonicalSample) ([]byte, error) { return canonicalJSON(sample) }

func TestCanonicalDecode(t *testing.T) {
	got, err := decodeCanonical([]byte(`{"a":1,"b":"x"}`), encodeSample)
	if err != nil || got.Alpha != 1 || got.Beta != "x" {
		t.Fatalf("got %+v, %v", got, err)
	}
	for name, raw := range map[string]string{
		"spacing":   `{"a": 1,"b":"x"}`,
		"key order": `{"b":"x","a":1}`,
		"missing":   `{"a":1}`,
	} {
		t.Run(name, func(t *testing.T) {
			_, err := decodeCanonical([]byte(raw), encodeSample)
			if err == nil || err.Error() != "request is not in canonical form" {
				t.Fatalf("want the canonical form error, got %v", err)
			}
		})
	}
	if _, err := decodeCanonical([]byte(`{"a":1,"b":"x","c":2}`), encodeSample); err == nil ||
		!strings.Contains(err.Error(), "unknown field") {
		t.Fatalf("want an unknown field error, got %v", err)
	}
}

func TestCanonicalRandAndExpiry(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	good := "AAAAAAAAAAAAAAAAAAAAAA"
	if err := validateRandAndExpiry(good, now.Unix()+60, now); err != nil {
		t.Fatalf("valid: %v", err)
	}
	cases := []struct {
		name, rand string
		exp        int64
		want       string
	}{
		{"short rand", "AAAA", now.Unix() + 60, "rand is not 16 bytes in base64url"},
		{"bad rand", "!!!!!!!!!!!!!!!!!!!!!!", now.Unix() + 60, "rand is not 16 bytes in base64url"},
		{"expired", good, now.Unix(), "request is expired"},
		{"too far", good, now.Unix() + maxLifetime + 1, "exp is more than 600 seconds ahead"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := validateRandAndExpiry(tc.rand, tc.exp, now)
			if err == nil || err.Error() != tc.want {
				t.Fatalf("want %q, got %v", tc.want, err)
			}
		})
	}
}

func TestRequestHeaders(t *testing.T) {
	one := Request{V: 1, Node: "n", User: "u", Runas: "r", Rand: "x", Exp: 9}
	two := RequestV2{V: 2, Node: "n", User: "u", Runas: "r", Rand: "x", Exp: 9}
	var requests = []approvableRequest{one, two}
	for _, request := range requests {
		head := request.header()
		if head.Node != "n" || head.User != "u" || head.Runas != "r" || head.Rand != "x" || head.Exp != 9 {
			t.Fatalf("header: %+v", head)
		}
	}
}
