package main

import (
	"os"
	"syscall"
)

// lockFile takes an exclusive lock on f and waits for it. unlock releases it; closing the file also unlocks.
func lockFile(f *os.File) (unlock func(), err error) {
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX); err != nil {
		return nil, err
	}
	return func() { syscall.Flock(int(f.Fd()), syscall.LOCK_UN) }, nil //nolint:errcheck // closing the file also unlocks
}
