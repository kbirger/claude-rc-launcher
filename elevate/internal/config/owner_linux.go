package config

import (
	"errors"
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
