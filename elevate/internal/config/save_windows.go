package config

import (
	"errors"
	"fmt"
	"os"
	"time"

	"golang.org/x/sys/windows"
)

// renameWait is how long a save tries the rename in all while another process holds the config open.
const renameWait = 5 * time.Second

// renameConfig renames the temp file over the config. A process that can read elevate.json, such as a session, can hold
// it open without delete sharing; the rename then fails with a sharing violation or access denied until it closes the
// file. The rename tries again for up to renameWait. After that the save fails, and the hub sends the change again.
func renameConfig(oldPath, newPath string) error {
	retry := renameRetry{rename: os.Rename, retryable: isSharingError, sleep: time.Sleep, wait: renameWait}
	return retry.run(oldPath, newPath)
}

// isSharingError reports whether err is the error of a file that another process holds open.
func isSharingError(err error) bool {
	return errors.Is(err, windows.ERROR_SHARING_VIOLATION) || errors.Is(err, windows.ERROR_ACCESS_DENIED) ||
		errors.Is(err, windows.ERROR_LOCK_VIOLATION)
}

// copyOwner does nothing on Windows: the owner and the access list are copied by copyAccess, after the temp file is
// closed, because they are set by path.
func copyOwner(_ *os.File, _ os.FileInfo) error {
	return nil
}

// copyAccess gives the temp file the access list of the existing config file, with the entries that were set on it
// itself, such as the read access that the installer gives to the session accounts, and the owner. Without it the new
// file would only have the entries that its folder passes on, and the sessions could no longer read the config. The
// protection flag of the access list is kept as it is. When the owner cannot be set (the caller may not give that
// owner), the access list is still copied. Nothing is done for a new config file.
func copyAccess(existingPath, tempPath string, existing os.FileInfo) error {
	if existing == nil {
		return nil
	}
	descriptor, dacl, owner, err := readAccess(existingPath)
	if err != nil {
		return err
	}
	info := windows.SECURITY_INFORMATION(windows.DACL_SECURITY_INFORMATION | protectionOf(descriptor))
	if setNamedSecurity(tempPath, info|windows.OWNER_SECURITY_INFORMATION, owner, dacl) == nil {
		return nil
	}
	if err := setNamedSecurity(tempPath, info, nil, dacl); err != nil {
		return fmt.Errorf("cannot copy the access list: %w", err)
	}
	return nil
}

// readAccess reads the security descriptor, the access list and the owner of path.
func readAccess(path string) (*windows.SECURITY_DESCRIPTOR, *windows.ACL, *windows.SID, error) {
	descriptor, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT,
		windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return nil, nil, nil, fmt.Errorf("cannot read the access list: %w", err)
	}
	dacl, _, err := descriptor.DACL()
	if err != nil || dacl == nil {
		return nil, nil, nil, fmt.Errorf("cannot read the access list of %s", path)
	}
	owner, _, err := descriptor.Owner()
	if err != nil {
		return nil, nil, nil, fmt.Errorf("cannot read the owner: %w", err)
	}
	return descriptor, dacl, owner, nil
}

func setNamedSecurity(path string, info windows.SECURITY_INFORMATION, owner *windows.SID, dacl *windows.ACL) error {
	return windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, info, owner, nil, dacl, nil)
}

// protectionOf is the flag that makes the access list of the new file protected or not, as the old one is.
func protectionOf(descriptor *windows.SECURITY_DESCRIPTOR) windows.SECURITY_INFORMATION {
	control, _, err := descriptor.Control()
	if err == nil && control&windows.SE_DACL_PROTECTED != 0 {
		return windows.PROTECTED_DACL_SECURITY_INFORMATION
	}
	return windows.UNPROTECTED_DACL_SECURITY_INFORMATION
}

// syncFolder does nothing on Windows, which cannot sync a folder. The file itself was synced before the rename.
func syncFolder(_ string) error {
	return nil
}
