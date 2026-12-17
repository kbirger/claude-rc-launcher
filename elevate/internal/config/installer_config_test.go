package config

import (
	"os"
	"testing"
)

// TestLoadConfigOfTheInstaller reads the file that the TypeScript installer of the node wrote. The TypeScript test
// sets ELEVATE_CONFIG_FILE. Without the variable the test is skipped, so a plain `go test` does not need it.
func TestLoadConfigOfTheInstaller(t *testing.T) {
	path := os.Getenv("ELEVATE_CONFIG_FILE")
	if path == "" {
		t.Skip("ELEVATE_CONFIG_FILE is not set")
	}
	cfg, err := LoadConfig(path)
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	want := os.Getenv("ELEVATE_EXPECT_NODE")
	if want == "" {
		t.Fatal("ELEVATE_EXPECT_NODE is not set")
	}
	expectInstallerConfig(t, cfg, want)
}

// expectInstallerConfig checks the shape of the config that the installer writes for the node wantNode.
func expectInstallerConfig(t *testing.T, cfg Config, wantNode string) {
	t.Helper()
	if cfg.Node != wantNode || len(cfg.Keys) != 1 || cfg.Keys[0].Kty != "EC" || cfg.Keys[0].Crv != "P-256" {
		t.Fatalf("unexpected config: %+v", cfg)
	}
	if len(cfg.RunAs) != 2 || len(cfg.Approvers) != 1 || cfg.Path == "" {
		t.Fatalf("unexpected config: %+v", cfg)
	}
}

// TestLoadConfigOfTheInstallerWithDevices reads the file that the TypeScript installer wrote for a node with two
// devices and authentik. ELEVATE_DEVICE_CONFIG_FILE is set by the TypeScript test; without it the test is skipped.
func TestLoadConfigOfTheInstallerWithDevices(t *testing.T) {
	path := os.Getenv("ELEVATE_DEVICE_CONFIG_FILE")
	if path == "" {
		t.Skip("ELEVATE_DEVICE_CONFIG_FILE is not set")
	}
	cfg, err := LoadConfig(path)
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if len(cfg.Devices) != 2 || len(cfg.Keys) != 1 || len(cfg.Approvers) != 1 {
		t.Fatalf("unexpected config: %+v", cfg)
	}
}

// TestLoadConfigOfTheInstallerDevicesOnly reads the file for a node with devices and no authentik.
func TestLoadConfigOfTheInstallerDevicesOnly(t *testing.T) {
	path := os.Getenv("ELEVATE_DEVICE_ONLY_CONFIG_FILE")
	if path == "" {
		t.Skip("ELEVATE_DEVICE_ONLY_CONFIG_FILE is not set")
	}
	cfg, err := LoadConfig(path)
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if len(cfg.Devices) != 1 || len(cfg.Keys) != 0 || cfg.Issuer != "" {
		t.Fatalf("unexpected config: %+v", cfg)
	}
}
