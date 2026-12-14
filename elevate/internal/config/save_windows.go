package config

import "os"

// copyOwner does nothing on Windows: the new file takes the access entries that the folder passes on, and the folder
// is one that only SYSTEM and Administrators can write.
func copyOwner(_ *os.File, _ os.FileInfo) error {
	return nil
}

// syncFolder does nothing on Windows, which cannot sync a folder. The file itself was synced before the rename.
func syncFolder(_ string) error {
	return nil
}
