package main

import (
	"bufio"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// UsedStore keeps the numbers (rand) of tickets that the helper has accepted.
// Dir holds two files: "lock" for flock, and "used" with one line "rand exp"
// for each number.
type UsedStore struct {
	Dir string
}

// Claim records rand as used until exp. It refuses a number that is already
// in the list. It also drops the entries whose expiry has passed. The whole
// step runs under an exclusive lock, and the new list replaces the old file
// with a rename, so a crash leaves either the old or the new list.
//
// Claim refuses exp <= now. The caller must read now at claim time, with a
// fresh time.Now() after CheckTicket returns, not reuse the time of the checks.
func (s UsedStore) Claim(rand string, exp int64, now time.Time) error {
	if rand == "" || strings.ContainsAny(rand, " \t\r\n") {
		return errors.New("ticket: rand is not valid")
	}
	if err := os.MkdirAll(s.Dir, 0o700); err != nil {
		return fmt.Errorf("used numbers: %w", err)
	}
	lock, err := os.OpenFile(filepath.Join(s.Dir, "lock"), os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return fmt.Errorf("used numbers: %w", err)
	}
	defer lock.Close()
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX); err != nil {
		return fmt.Errorf("used numbers: %w", err)
	}
	defer syscall.Flock(int(lock.Fd()), syscall.LOCK_UN) //nolint:errcheck // closing the file also unlocks

	// An expired request is refused here, under the lock. Without this, a
	// ticket whose entry was pruned after its expiry could be claimed again.
	if exp <= now.Unix() {
		return errors.New("ticket: request is expired")
	}

	file := filepath.Join(s.Dir, "used")
	lines, err := readUsed(file)
	if err != nil {
		return err
	}
	var kept []string
	for _, l := range lines {
		if l.rand == rand {
			return errors.New("ticket: already used")
		}
		if l.exp > now.Unix() {
			kept = append(kept, l.rand+" "+strconv.FormatInt(l.exp, 10))
		}
	}
	kept = append(kept, rand+" "+strconv.FormatInt(exp, 10))
	return writeUsed(s.Dir, file, kept)
}

type usedLine struct {
	rand string
	exp  int64
}

// readUsed fails on a malformed line: the helper then refuses every ticket
// until root repairs the file, which is safer than a list that lost entries.
func readUsed(file string) ([]usedLine, error) {
	f, err := os.Open(file)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("used numbers: %w", err)
	}
	defer f.Close()
	var out []usedLine
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		parts := strings.Split(sc.Text(), " ")
		if len(parts) != 2 || parts[0] == "" {
			return nil, errors.New("used numbers: the list has a malformed line")
		}
		exp, err := strconv.ParseInt(parts[1], 10, 64)
		if err != nil {
			return nil, errors.New("used numbers: the list has a malformed line")
		}
		out = append(out, usedLine{parts[0], exp})
	}
	if err := sc.Err(); err != nil {
		return nil, fmt.Errorf("used numbers: %w", err)
	}
	return out, nil
}

func writeUsed(dir, file string, lines []string) (err error) {
	tmp, err := os.CreateTemp(dir, "used-*.tmp")
	if err != nil {
		return fmt.Errorf("used numbers: %w", err)
	}
	defer func() {
		if err != nil {
			os.Remove(tmp.Name())
		}
	}()
	if _, err = tmp.WriteString(strings.Join(lines, "\n") + "\n"); err != nil {
		tmp.Close()
		return fmt.Errorf("used numbers: %w", err)
	}
	if err = tmp.Sync(); err != nil {
		tmp.Close()
		return fmt.Errorf("used numbers: %w", err)
	}
	if err = tmp.Close(); err != nil {
		return fmt.Errorf("used numbers: %w", err)
	}
	if err = os.Rename(tmp.Name(), file); err != nil {
		return fmt.Errorf("used numbers: %w", err)
	}
	if d, derr := os.Open(dir); derr == nil {
		d.Sync() //nolint:errcheck // best effort: the rename already happened
		d.Close()
	}
	return nil
}
