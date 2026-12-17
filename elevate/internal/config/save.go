package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// newConfigMode is the mode of a config file that does not exist yet.
const newConfigMode os.FileMode = 0o644

// SaveConfig writes cfg to path so that a reader sees the old file or the new one, never a part of one. It writes a
// temp file in the same folder, syncs it, renames it over the config and syncs the folder. The new file keeps the mode
// of the old file (0644 for a new file) and, on Linux when the process is root, its owner and group. On Windows the
// rename tries again for a short time while another process holds the config open (renameConfig).
func SaveConfig(path string, cfg Config) error {
	return saveConfigWith(path, cfg, renameConfig)
}

// saveConfigWith is SaveConfig with the rename as a parameter, so a test can make it fail.
func saveConfigWith(path string, cfg Config, rename func(oldPath, newPath string) error) error {
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return fmt.Errorf(configError, err)
	}
	data = append(data, '\n')
	// Refuse a config that LoadConfig would refuse, so a bad save cannot lock the helper out.
	if _, err := parseConfig(data); err != nil {
		return err
	}
	mode, existing := newConfigMode, os.FileInfo(nil)
	if info, statErr := os.Stat(path); statErr == nil {
		mode, existing = info.Mode().Perm(), info
	} else if !errors.Is(statErr, os.ErrNotExist) {
		return fmt.Errorf(configError, statErr)
	}
	tempPath, err := writeTempConfig(filepath.Dir(path), data, mode, existing)
	if err != nil {
		return err
	}
	if err := replaceFile(tempPath, path, existing, rename); err != nil {
		_ = os.Remove(tempPath)
		return fmt.Errorf(configError, err)
	}
	return syncFolder(filepath.Dir(path))
}

// replaceFile gives the temp file the access of the old file, then renames it over the old file.
func replaceFile(tempPath, path string, existing os.FileInfo, rename func(oldPath, newPath string) error) error {
	if err := copyAccess(path, tempPath, existing); err != nil {
		return err
	}
	return rename(tempPath, path)
}

// writeTempConfig writes data to a new file in dir, with the mode and the owner of the existing file, and syncs it. It
// removes the file when it fails.
func writeTempConfig(dir string, data []byte, mode os.FileMode, existing os.FileInfo) (string, error) {
	file, err := os.CreateTemp(dir, ".elevate-*.tmp")
	if err != nil {
		return "", fmt.Errorf(configError, err)
	}
	tempPath := file.Name()
	fail := func(cause error) (string, error) {
		_ = file.Close()
		_ = os.Remove(tempPath)
		return "", fmt.Errorf(configError, cause)
	}
	if err := file.Chmod(mode); err != nil {
		return fail(err)
	}
	if err := copyOwner(file, existing); err != nil {
		return fail(err)
	}
	if _, err := file.Write(data); err != nil {
		return fail(err)
	}
	if err := file.Sync(); err != nil {
		return fail(err)
	}
	if err := file.Close(); err != nil {
		_ = os.Remove(tempPath)
		return "", fmt.Errorf(configError, err)
	}
	return tempPath, nil
}
