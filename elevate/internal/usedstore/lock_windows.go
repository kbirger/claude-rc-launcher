package usedstore

import (
	"math"
	"os"

	"golang.org/x/sys/windows"
)

// lockFile takes an exclusive lock on the whole of file and waits for it. unlock releases it; closing the file also
// unlocks.
func lockFile(file *os.File) (unlock func(), err error) {
	handle := windows.Handle(file.Fd())
	if err := windows.LockFileEx(handle, windows.LOCKFILE_EXCLUSIVE_LOCK, 0, math.MaxUint32, math.MaxUint32, new(windows.Overlapped)); err != nil {
		return nil, err
	}
	return func() {
		windows.UnlockFileEx(handle, 0, math.MaxUint32, math.MaxUint32, new(windows.Overlapped)) //nolint:errcheck // closing the file also unlocks
	}, nil
}
