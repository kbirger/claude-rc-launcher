package usedstore

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const (
	// alreadyUsedText is the error text of Claim for a number that is in the list.
	alreadyUsedText = "ticket: already used"
	// gotErrorFormat is the failure text of a test that got the wrong error.
	gotErrorFormat = "got %v"
)

func TestUsedStoreClaim(t *testing.T) {
	store := UsedStore{Dir: t.TempDir()}
	now := time.Unix(1_800_000_000, 0)
	if err := store.Claim("AAAA", now.Unix()+300, now); err != nil {
		t.Fatal(err)
	}
	err := store.Claim("AAAA", now.Unix()+300, now)
	if err == nil || err.Error() != alreadyUsedText {
		t.Fatalf(gotErrorFormat, err)
	}
	if err := store.Claim("BBBB", now.Unix()+300, now); err != nil {
		t.Fatal(err)
	}
}

func TestUsedStorePrunes(t *testing.T) {
	dir := t.TempDir()
	store := UsedStore{Dir: dir}
	now := time.Unix(1_800_000_000, 0)
	if err := store.Claim("OLD1", now.Unix()+10, now); err != nil {
		t.Fatal(err)
	}
	later := now.Add(time.Minute)
	if err := store.Claim("NEW1", later.Unix()+300, later); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(dir, "used"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), "OLD1") || !strings.Contains(string(data), "NEW1") {
		t.Fatalf("used file: %q", data)
	}
	entries, _ := os.ReadDir(dir)
	for _, entry := range entries {
		if entry.Name() != "used" && entry.Name() != "lock" {
			t.Fatalf("stray file %s", entry.Name())
		}
	}
}

func TestUsedStoreConcurrent(t *testing.T) {
	store := UsedStore{Dir: t.TempDir()}
	now := time.Unix(1_800_000_000, 0)
	var wins atomic.Int32
	var wg sync.WaitGroup
	errs := make(chan error, 20)
	for index := 0; index < 20; index++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := store.Claim("SAME", now.Unix()+300, now); err != nil {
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
		if err.Error() != alreadyUsedText {
			t.Fatalf("a losing claim got %v", err)
		}
	}
}

func TestUsedStoreRefusesBadInput(t *testing.T) {
	store := UsedStore{Dir: t.TempDir()}
	now := time.Unix(1_800_000_000, 0)
	for _, random := range []string{"", "a b", "a\nb"} {
		if err := store.Claim(random, now.Unix()+300, now); err == nil {
			t.Fatalf("accepted %q", random)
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
	store := UsedStore{Dir: t.TempDir()}
	t0 := time.Unix(1_800_000_000, 0)
	exp := t0.Unix() + 300
	if err := store.Claim("TTTT", exp, t0); err != nil {
		t.Fatal(err)
	}
	// Another claim after exp prunes TTTT.
	if err := store.Claim("OTHER", exp+100, time.Unix(exp+1, 0)); err != nil {
		t.Fatal(err)
	}
	err := store.Claim("TTTT", exp, time.Unix(exp+2, 0))
	if err == nil || err.Error() != "ticket: request is expired" {
		t.Fatalf(gotErrorFormat, err)
	}
}

func TestUsedStoreRefusesKnownWhilePresent(t *testing.T) {
	store := UsedStore{Dir: t.TempDir()}
	t0 := time.Unix(1_800_000_000, 0)
	if err := store.Claim("TTTT", t0.Unix()+300, t0); err != nil {
		t.Fatal(err)
	}
	if err := store.Claim("OTHER", t0.Unix()+300, t0.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	err := store.Claim("TTTT", t0.Unix()+300, t0.Add(2*time.Second))
	if err == nil || err.Error() != alreadyUsedText {
		t.Fatalf(gotErrorFormat, err)
	}
}
