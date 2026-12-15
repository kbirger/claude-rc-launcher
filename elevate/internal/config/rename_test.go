package config

import (
	"errors"
	"testing"
	"time"
)

var (
	errBusy  = errors.New("busy")
	errOther = errors.New("other")
)

// fakeRename fails with the errors of fails, one for each call, then works.
type fakeRename struct {
	fails  []error
	calls  int
	slept  []time.Duration
	waited time.Duration
}

func (fake *fakeRename) retry(wait time.Duration) renameRetry {
	return renameRetry{
		rename: func(string, string) error {
			fake.calls++
			if fake.calls <= len(fake.fails) {
				return fake.fails[fake.calls-1]
			}
			return nil
		},
		retryable: func(err error) bool { return errors.Is(err, errBusy) },
		sleep: func(delay time.Duration) {
			fake.slept = append(fake.slept, delay)
			fake.waited += delay
		},
		wait: wait,
	}
}

func TestRenameRetryTriesAgainWhileTheFileIsBusy(t *testing.T) {
	fake := &fakeRename{fails: []error{errBusy, errBusy, errBusy}}
	if err := fake.retry(5*time.Second).run("a", "b"); err != nil {
		t.Fatalf("got %v", err)
	}
	if fake.calls != 4 {
		t.Fatalf("calls = %d, want 4", fake.calls)
	}
	// The delay grows between the tries.
	if len(fake.slept) != 3 || fake.slept[0] >= fake.slept[1] || fake.slept[1] >= fake.slept[2] {
		t.Fatalf("slept = %v", fake.slept)
	}
}

func TestRenameRetryGivesUpAfterTheWait(t *testing.T) {
	fails := make([]error, 1000)
	for index := range fails {
		fails[index] = errBusy
	}
	fake := &fakeRename{fails: fails}
	if err := fake.retry(5*time.Second).run("a", "b"); !errors.Is(err, errBusy) {
		t.Fatalf("got %v, want the busy error", err)
	}
	if fake.waited < 5*time.Second || fake.waited > 6*time.Second {
		t.Fatalf("waited %v, want about 5s", fake.waited)
	}
}

func TestRenameRetryDoesNotRetryAnotherError(t *testing.T) {
	fake := &fakeRename{fails: []error{errOther}}
	if err := fake.retry(5*time.Second).run("a", "b"); !errors.Is(err, errOther) {
		t.Fatalf("got %v", err)
	}
	if fake.calls != 1 || len(fake.slept) != 0 {
		t.Fatalf("calls = %d, slept = %v", fake.calls, fake.slept)
	}
}
