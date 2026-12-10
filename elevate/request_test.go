//go:build linux

// Version 1 requests are Linux only: their paths are Linux paths.

package main

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"
)

type vector struct {
	Name        string `json:"name"`
	RequestJSON string `json:"requestJson"`
	Valid       bool   `json:"valid"`
	Error       string `json:"error"`
}

type vectorFile struct {
	Now     int64    `json:"now"`
	Vectors []vector `json:"vectors"`
}

func loadVectors(t *testing.T) vectorFile {
	t.Helper()
	raw, err := os.ReadFile("testdata/vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var f vectorFile
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	return f
}

// check runs the full request path: decode, then validate.
func check(b []byte, now time.Time) error {
	r, err := DecodeRequest(b)
	if err != nil {
		return err
	}
	return r.Validate(now)
}

func TestVectors(t *testing.T) {
	f := loadVectors(t)
	now := time.Unix(f.Now, 0)
	for _, v := range f.Vectors {
		t.Run(v.Name, func(t *testing.T) {
			err := check([]byte(v.RequestJSON), now)
			if v.Valid {
				if err != nil {
					t.Fatalf("want valid, got %v", err)
				}
				return
			}
			if err == nil {
				t.Fatal("want an error, got none")
			}
			if !strings.Contains(err.Error(), v.Error) {
				t.Fatalf("error %q does not contain %q", err, v.Error)
			}
		})
	}
}

func TestEncodeRoundTrip(t *testing.T) {
	for _, v := range loadVectors(t).Vectors {
		if !v.Valid {
			continue
		}
		t.Run(v.Name, func(t *testing.T) {
			r, err := DecodeRequest([]byte(v.RequestJSON))
			if err != nil {
				t.Fatal(err)
			}
			b, err := EncodeRequest(r)
			if err != nil {
				t.Fatal(err)
			}
			if string(b) != v.RequestJSON {
				t.Fatalf("got %s want %s", b, v.RequestJSON)
			}
		})
	}
}

func TestEncodeTooBig(t *testing.T) {
	r := Request{V: 1, Argv: []string{"/bin/true", strings.Repeat("a", 5700)}}
	_, err := EncodeRequest(r)
	if err == nil || !strings.Contains(err.Error(), "5632") {
		t.Fatalf("want an error with 5632, got %v", err)
	}
}
