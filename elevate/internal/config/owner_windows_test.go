package config

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/claude-rc-launcher/elevate/internal/wintest"
	"golang.org/x/sys/windows"
)

// ownedConfigJSON is a valid configuration without session accounts, for the tests of the owner of the config file.
const ownedConfigJSON = `{"node":"kirstation4","issuer":"https://auth.test/app/","clientId":"rc",` +
	`"keys":[{"kid":"k1","kty":"EC","crv":"P-256","x":"AA","y":"AA"}],"accounts":[]}`

// configFileOwnedBy writes a valid configuration and sets its owner. It skips the test when this process may not set
// that owner.
func configFileOwnedBy(t *testing.T, owner *windows.SID) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "elevate.json")
	if err := os.WriteFile(path, []byte(ownedConfigJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	err := windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION, owner, nil, nil, nil)
	if err != nil {
		wintest.SkipOutsideCI(t, "cannot set the owner %s: %v", owner, err)
	}
	return path
}

func TestLoadConfigRefusesAFileOfAnotherOwner(t *testing.T) {
	sid := wintest.CurrentSid(t)
	if sid.IsWellKnown(windows.WinLocalSystemSid) {
		t.Skip("the test runs as SYSTEM")
	}
	_, err := LoadConfig(configFileOwnedBy(t, sid))
	if err == nil || err.Error() != "config: the owner of the file is not SYSTEM or Administrators" {
		t.Fatalf("err = %v", err)
	}
}

func TestLoadConfigReadsAFileOfAdministrators(t *testing.T) {
	admins, err := windows.CreateWellKnownSid(windows.WinBuiltinAdministratorsSid)
	if err != nil {
		t.Fatal(err)
	}
	cfg, err := LoadConfig(configFileOwnedBy(t, admins))
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if cfg.Node != "kirstation4" {
		t.Fatalf("node = %q", cfg.Node)
	}
}
