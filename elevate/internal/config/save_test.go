//go:build linux

package config

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

const (
	// configFile is the name of the config file in the temporary folder.
	configFile = "elevate.json"
	saveFailed = "SaveConfig: %v"
)

// savedConfig is a valid configuration with a device and a removed entry.
func savedConfig() Config {
	return Config{
		Node:    "n",
		RunAs:   []string{"root"},
		Path:    "/usr/bin",
		Devices: []Device{{Kid: DeviceID(testKey), Name: "phone", Approver: "kir", Key: testKey, AddedAt: 1, ChangedAt: 2}},
		Removed: []Removed{{Kid: "d-1", At: 3}},
	}
}

// writeOldConfig writes a config with another node name than savedConfig and returns its path.
func writeOldConfig(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), configFile)
	old := savedConfig()
	old.Node = "old"
	if err := SaveConfig(path, old); err != nil {
		t.Fatalf("SaveConfig old: %v", err)
	}
	return path
}

func TestSaveConfigThenLoadGivesTheSameConfig(t *testing.T) {
	path := filepath.Join(t.TempDir(), configFile)
	want := savedConfig()
	if err := SaveConfig(path, want); err != nil {
		t.Fatalf(saveFailed, err)
	}
	got, err := LoadConfig(path)
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}

func TestSaveConfigWritesMode0644ForANewFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), configFile)
	if err := SaveConfig(path, savedConfig()); err != nil {
		t.Fatalf(saveFailed, err)
	}
	info, err := os.Stat(path)
	if err != nil || info.Mode().Perm() != 0o644 {
		t.Fatalf("mode = %v, %v", info.Mode(), err)
	}
}

func TestSaveConfigKeepsTheModeOfTheExistingFile(t *testing.T) {
	path := writeOldConfig(t)
	if err := os.Chmod(path, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := SaveConfig(path, savedConfig()); err != nil {
		t.Fatalf(saveFailed, err)
	}
	if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("mode = %v, %v", info.Mode(), err)
	}
}

func TestSaveConfigAFailingRenameLeavesTheOldFileAndNoTempFile(t *testing.T) {
	path := writeOldConfig(t)
	failing := func(string, string) error { return errors.New("rename failed") }
	if err := saveConfigWith(path, savedConfig(), failing); err == nil {
		t.Fatal("want an error")
	}
	got, err := LoadConfig(path)
	if err != nil || got.Node != "old" {
		t.Fatalf("old file = %+v, %v", got, err)
	}
	entries, err := os.ReadDir(filepath.Dir(path))
	if err != nil || len(entries) != 1 {
		t.Fatalf("folder = %v, %v; want only elevate.json", entries, err)
	}
}

func TestSaveConfigRefusesAnInvalidConfig(t *testing.T) {
	path := filepath.Join(t.TempDir(), configFile)
	if err := SaveConfig(path, Config{Node: "n"}); err == nil {
		t.Fatal("want an error for a config without a signer")
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("file exists after a refused save: %v", err)
	}
}
