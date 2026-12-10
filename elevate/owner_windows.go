package main

import (
	"errors"
	"fmt"
	"os"

	"golang.org/x/sys/windows"
)

// checkConfigOwner refuses a config file whose owner is not SYSTEM or Administrators. It reads the owner from the open
// handle, so the file cannot change between the check and the read. The mode bits of a Windows file say nothing about
// who can write it, so the Linux check does not apply. The access entries of the file are the path rule's work.
func checkConfigOwner(f *os.File, _ os.FileInfo) error {
	sd, err := windows.GetSecurityInfo(windows.Handle(f.Fd()), windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION)
	if err != nil {
		return fmt.Errorf("config: cannot read the owner: %w", err)
	}
	owner, _, err := sd.Owner()
	if err != nil || owner == nil {
		return errors.New("config: cannot read the owner")
	}
	if !owner.IsWellKnown(windows.WinLocalSystemSid) && !owner.IsWellKnown(windows.WinBuiltinAdministratorsSid) {
		return errors.New("config: the owner of the file is not SYSTEM or Administrators")
	}
	return nil
}
