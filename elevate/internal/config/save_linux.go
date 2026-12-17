package config

import (
	"fmt"
	"os"
	"syscall"
)

// copyOwner gives the file the owner and group of the existing config file. Only root may do that, and only when there
// is an existing file; otherwise the file keeps the owner of the process.
func copyOwner(file *os.File, existing os.FileInfo) error {
	if existing == nil || os.Getuid() != 0 {
		return nil
	}
	stat, ok := existing.Sys().(*syscall.Stat_t)
	if !ok {
		return nil
	}
	if err := file.Chown(int(stat.Uid), int(stat.Gid)); err != nil {
		return fmt.Errorf("cannot copy the owner: %w", err)
	}
	return nil
}

// renameConfig is a plain rename on Linux: an open file does not stop a rename over it.
func renameConfig(oldPath, newPath string) error {
	return os.Rename(oldPath, newPath)
}

// copyAccess does nothing on Linux: the mode and the owner were copied to the file already.
func copyAccess(_, _ string, _ os.FileInfo) error {
	return nil
}

// syncFolder syncs the folder, so the rename is on disk.
func syncFolder(dir string) error {
	folder, err := os.Open(dir)
	if err != nil {
		return fmt.Errorf(configError, err)
	}
	defer func() { _ = folder.Close() }()
	if err := folder.Sync(); err != nil {
		return fmt.Errorf(configError, err)
	}
	return nil
}
