package main

import (
	"errors"
	"fmt"
	"os"
	"syscall"
)

// checkConfigOwner refuses a config file that group or others can write, or (when the process runs as root) that
// root does not own.
func checkConfigOwner(_ *os.File, fi os.FileInfo) error {
	if fi.Mode().Perm()&0o022 != 0 {
		return errors.New("config: file is writable by group or others")
	}
	if os.Getuid() == 0 {
		st, ok := fi.Sys().(*syscall.Stat_t)
		if !ok || st.Uid != 0 {
			return errors.New("config: file is not owned by root")
		}
	}
	return nil
}

func osLstat(p string) (fileInfo, error) {
	st, err := os.Lstat(p)
	if err != nil {
		return fileInfo{}, err
	}
	sys, ok := st.Sys().(*syscall.Stat_t)
	if !ok {
		return fileInfo{}, fmt.Errorf("%s: cannot read the owner", p)
	}
	return fileInfo{uid: sys.Uid, mode: st.Mode()}, nil
}
