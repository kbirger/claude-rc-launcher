package main

import (
	"math"
	"os"

	"golang.org/x/sys/windows"
)

// lockFile takes an exclusive lock on the whole of f and waits for it. unlock releases it; closing the file also
// unlocks.
func lockFile(f *os.File) (unlock func(), err error) {
	handle := windows.Handle(f.Fd())
	if err := windows.LockFileEx(handle, windows.LOCKFILE_EXCLUSIVE_LOCK, 0, math.MaxUint32, math.MaxUint32, new(windows.Overlapped)); err != nil {
		return nil, err
	}
	return func() {
		windows.UnlockFileEx(handle, 0, math.MaxUint32, math.MaxUint32, new(windows.Overlapped)) //nolint:errcheck // closing the file also unlocks
	}, nil
}
