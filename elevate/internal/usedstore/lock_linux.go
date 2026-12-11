package usedstore

import (
	"os"
	"syscall"
)

// lockFile takes an exclusive lock on file and waits for it. unlock releases it; closing the file also unlocks.
func lockFile(file *os.File) (unlock func(), err error) {
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX); err != nil {
		return nil, err
	}
	return func() { syscall.Flock(int(file.Fd()), syscall.LOCK_UN) }, nil //nolint:errcheck // closing the file also unlocks
}
