//go:build linux

// Version 1 requests are Linux only: their paths are Linux paths.

package request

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
	var file vectorFile
	if err := json.Unmarshal(raw, &file); err != nil {
		t.Fatal(err)
	}
	return file
}

// check runs the full request path: decode, then validate.
func check(data []byte, now time.Time) error {
	request, err := DecodeRequest(data)
	if err != nil {
		return err
	}
	return request.Validate(now)
}

func TestVectors(t *testing.T) {
	file := loadVectors(t)
	now := time.Unix(file.Now, 0)
	for _, entry := range file.Vectors {
		t.Run(entry.Name, func(t *testing.T) {
			err := check([]byte(entry.RequestJSON), now)
			if entry.Valid {
				if err != nil {
					t.Fatalf("want valid, got %v", err)
				}
				return
			}
			if err == nil {
				t.Fatal("want an error, got none")
			}
			if !strings.Contains(err.Error(), entry.Error) {
				t.Fatalf("error %q does not contain %q", err, entry.Error)
			}
		})
	}
}

func TestEncodeRoundTrip(t *testing.T) {
	for _, entry := range loadVectors(t).Vectors {
		if !entry.Valid {
			continue
		}
		t.Run(entry.Name, func(t *testing.T) {
			request, err := DecodeRequest([]byte(entry.RequestJSON))
			if err != nil {
				t.Fatal(err)
			}
			data, err := EncodeRequest(request)
			if err != nil {
				t.Fatal(err)
			}
			if string(data) != entry.RequestJSON {
				t.Fatalf("got %s want %s", data, entry.RequestJSON)
			}
		})
	}
}

func TestEncodeTooBig(t *testing.T) {
	request := Request{V: 1, Argv: []string{"/bin/true", strings.Repeat("a", 5700)}}
	_, err := EncodeRequest(request)
	if err == nil || !strings.Contains(err.Error(), "5632") {
		t.Fatalf("want an error with 5632, got %v", err)
	}
}
