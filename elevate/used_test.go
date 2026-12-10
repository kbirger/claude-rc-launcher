package main

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestUsedStoreClaim(t *testing.T) {
	s := UsedStore{Dir: t.TempDir()}
	now := time.Unix(1_800_000_000, 0)
	if err := s.Claim("AAAA", now.Unix()+300, now); err != nil {
		t.Fatal(err)
	}
	err := s.Claim("AAAA", now.Unix()+300, now)
	if err == nil || err.Error() != "ticket: already used" {
		t.Fatalf("got %v", err)
	}
	if err := s.Claim("BBBB", now.Unix()+300, now); err != nil {
		t.Fatal(err)
	}
}

func TestUsedStorePrunes(t *testing.T) {
	dir := t.TempDir()
	s := UsedStore{Dir: dir}
	now := time.Unix(1_800_000_000, 0)
	if err := s.Claim("OLD1", now.Unix()+10, now); err != nil {
		t.Fatal(err)
	}
	later := now.Add(time.Minute)
	if err := s.Claim("NEW1", later.Unix()+300, later); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(filepath.Join(dir, "used"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(b), "OLD1") || !strings.Contains(string(b), "NEW1") {
		t.Fatalf("used file: %q", b)
	}
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if e.Name() != "used" && e.Name() != "lock" {
			t.Fatalf("stray file %s", e.Name())
		}
	}
}

func TestUsedStoreConcurrent(t *testing.T) {
	s := UsedStore{Dir: t.TempDir()}
	now := time.Unix(1_800_000_000, 0)
	var wins atomic.Int32
	var wg sync.WaitGroup
	errs := make(chan error, 20)
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := s.Claim("SAME", now.Unix()+300, now); err != nil {
				errs <- err
				return
			}
			wins.Add(1)
		}()
	}
	wg.Wait()
	close(errs)
	if wins.Load() != 1 {
		t.Fatalf("%d claims succeeded", wins.Load())
	}
	// Every other claim lost to the lock, not to a file error.
	for err := range errs {
		if err.Error() != "ticket: already used" {
			t.Fatalf("a losing claim got %v", err)
		}
	}
}

func TestUsedStoreRefusesBadInput(t *testing.T) {
	s := UsedStore{Dir: t.TempDir()}
	now := time.Unix(1_800_000_000, 0)
	for _, r := range []string{"", "a b", "a\nb"} {
		if err := s.Claim(r, now.Unix()+300, now); err == nil {
			t.Fatalf("accepted %q", r)
		}
	}
}

func TestUsedStoreCorruptFileFailsClosed(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "used"), []byte("garbage\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1_800_000_000, 0)
	if err := (UsedStore{Dir: dir}).Claim("AAAA", now.Unix()+300, now); err == nil {
		t.Fatal("accepted")
	}
}

func TestUsedStoreRefusesReplayAfterPrune(t *testing.T) {
	s := UsedStore{Dir: t.TempDir()}
	t0 := time.Unix(1_800_000_000, 0)
	exp := t0.Unix() + 300
	if err := s.Claim("TTTT", exp, t0); err != nil {
		t.Fatal(err)
	}
	// Another claim after exp prunes TTTT.
	if err := s.Claim("OTHER", exp+100, time.Unix(exp+1, 0)); err != nil {
		t.Fatal(err)
	}
	err := s.Claim("TTTT", exp, time.Unix(exp+2, 0))
	if err == nil || err.Error() != "ticket: request is expired" {
		t.Fatalf("got %v", err)
	}
}

func TestUsedStoreRefusesKnownWhilePresent(t *testing.T) {
	s := UsedStore{Dir: t.TempDir()}
	t0 := time.Unix(1_800_000_000, 0)
	if err := s.Claim("TTTT", t0.Unix()+300, t0); err != nil {
		t.Fatal(err)
	}
	if err := s.Claim("OTHER", t0.Unix()+300, t0.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	err := s.Claim("TTTT", t0.Unix()+300, t0.Add(2*time.Second))
	if err == nil || err.Error() != "ticket: already used" {
		t.Fatalf("got %v", err)
	}
}
