package config

import "time"

const (
	// renameFirstDelay is the wait after the first failed try of a rename, and renameMaxDelay the longest wait between
	// two tries. The wait doubles after each try.
	renameFirstDelay = 50 * time.Millisecond
	renameMaxDelay   = time.Second
)

// renameRetry is a rename that tries again for a short time while retryable says that the error can pass, such as a
// file that another process holds open on Windows. It gives up after wait in all and returns the last error.
type renameRetry struct {
	rename    func(oldPath, newPath string) error
	retryable func(err error) bool
	sleep     func(delay time.Duration)
	wait      time.Duration
}

func (retry renameRetry) run(oldPath, newPath string) error {
	delay, waited := renameFirstDelay, time.Duration(0)
	for {
		err := retry.rename(oldPath, newPath)
		if err == nil || !retry.retryable(err) || waited >= retry.wait {
			return err
		}
		delay = min(delay, retry.wait-waited)
		retry.sleep(delay)
		waited += delay
		delay = min(delay*2, renameMaxDelay)
	}
}
