// Package usedstore keeps the numbers of the tickets that the helper has accepted, so that a ticket works only once.
package usedstore

import (
	"bufio"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// UsedStore keeps the numbers (rand) of tickets that the helper has accepted.
// Dir holds two files: "lock" for flock, and "used" with one line "rand exp"
// for each number.
type UsedStore struct {
	Dir string
}

// usedError wraps an error of the file system in the store.
const usedError = "used numbers: %w"

// Claim records rand as used until exp. It refuses a number that is already
// in the list. It also drops the entries whose expiry has passed. The whole
// step runs under an exclusive lock, and the new list replaces the old file
// with a rename, so a crash leaves either the old or the new list.
//
// Claim refuses exp <= now. The caller must read now at claim time, with a
// fresh time.Now() after CheckTicket returns, not reuse the time of the checks.
func (store UsedStore) Claim(rand string, exp int64, now time.Time) error {
	if rand == "" || strings.ContainsAny(rand, " \t\r\n") {
		return errors.New("ticket: rand is not valid")
	}
	release, err := store.lock()
	if err != nil {
		return err
	}
	defer release()

	// An expired request is refused here, under the lock. Without this, a
	// ticket whose entry was pruned after its expiry could be claimed again.
	if exp <= now.Unix() {
		return errors.New("ticket: request is expired")
	}

	file := filepath.Join(store.Dir, "used")
	lines, err := readUsed(file)
	if err != nil {
		return err
	}
	kept, err := keepUnexpired(lines, rand, now)
	if err != nil {
		return err
	}
	kept = append(kept, rand+" "+strconv.FormatInt(exp, 10))
	return writeUsed(store.Dir, file, kept)
}

// lock creates the folder and takes the exclusive lock of the store. release unlocks and closes the lock file.
func (store UsedStore) lock() (release func(), err error) {
	if err := os.MkdirAll(store.Dir, 0o700); err != nil {
		return nil, fmt.Errorf(usedError, err)
	}
	lockHandle, err := os.OpenFile(filepath.Join(store.Dir, "lock"), os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return nil, fmt.Errorf(usedError, err)
	}
	unlock, err := lockFile(lockHandle)
	if err != nil {
		_ = lockHandle.Close()
		return nil, fmt.Errorf(usedError, err)
	}
	return func() {
		unlock()
		_ = lockHandle.Close()
	}, nil
}

// keepUnexpired refuses rand if the list has it, and gives the lines of the entries that have not expired.
func keepUnexpired(lines []usedLine, rand string, now time.Time) ([]string, error) {
	var kept []string
	for _, line := range lines {
		if line.rand == rand {
			return nil, errors.New("ticket: already used")
		}
		if line.exp > now.Unix() {
			kept = append(kept, line.rand+" "+strconv.FormatInt(line.exp, 10))
		}
	}
	return kept, nil
}

type usedLine struct {
	rand string
	exp  int64
}

// readUsed fails on a malformed line: the helper then refuses every ticket
// until root repairs the file, which is safer than a list that lost entries.
func readUsed(file string) ([]usedLine, error) {
	handle, err := os.Open(file)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf(usedError, err)
	}
	defer func() { _ = handle.Close() }()
	var out []usedLine
	scanner := bufio.NewScanner(handle)
	for scanner.Scan() {
		line, err := parseUsedLine(scanner.Text())
		if err != nil {
			return nil, err
		}
		out = append(out, line)
	}
	if err := scanner.Err(); err != nil {
		return nil, fmt.Errorf(usedError, err)
	}
	return out, nil
}

func parseUsedLine(text string) (usedLine, error) {
	parts := strings.Split(text, " ")
	if len(parts) != 2 || parts[0] == "" {
		return usedLine{}, errors.New("used numbers: the list has a malformed line")
	}
	exp, err := strconv.ParseInt(parts[1], 10, 64)
	if err != nil {
		return usedLine{}, errors.New("used numbers: the list has a malformed line")
	}
	return usedLine{parts[0], exp}, nil
}

func writeUsed(dir, file string, lines []string) (err error) {
	tmp, err := os.CreateTemp(dir, "used-*.tmp")
	if err != nil {
		return fmt.Errorf(usedError, err)
	}
	defer func() {
		if err != nil {
			_ = os.Remove(tmp.Name())
		}
	}()
	if err = writeAndClose(tmp, strings.Join(lines, "\n")+"\n"); err != nil {
		return fmt.Errorf(usedError, err)
	}
	if err = os.Rename(tmp.Name(), file); err != nil {
		return fmt.Errorf(usedError, err)
	}
	syncFolder(dir)
	return nil
}

// writeAndClose writes text, syncs it to the disk and closes the file. The file is closed also when a step fails.
func writeAndClose(file *os.File, text string) error {
	if _, err := file.WriteString(text); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Sync(); err != nil {
		_ = file.Close()
		return err
	}
	return file.Close()
}

// syncFolder is best effort: the rename already happened.
func syncFolder(dir string) {
	if folder, err := os.Open(dir); err == nil {
		_ = folder.Sync()
		_ = folder.Close()
	}
}
