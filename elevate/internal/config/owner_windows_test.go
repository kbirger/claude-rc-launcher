package config

import (
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"
)

// ownedConfigJSON is a valid configuration without session accounts, for the tests of the owner of the config file.
const ownedConfigJSON = `{"node":"kirstation4","issuer":"https://auth.test/app/","clientId":"rc",` +
	`"keys":[{"kid":"k1","kty":"EC","crv":"P-256","x":"AA","y":"AA"}],"accounts":[]}`

// currentSid is the user SID of the test process.
func currentSid(t *testing.T) *windows.SID {
	t.Helper()
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		t.Fatalf("token user: %v", err)
	}
	sid, err := user.User.Sid.Copy()
	if err != nil {
		t.Fatalf("copy SID: %v", err)
	}
	return sid
}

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
		skipOutsideCI(t, "cannot set the owner %s: %v", owner, err)
	}
	return path
}

// skipOutsideCI skips a test that needs administrator rights. On CI the runner has them, so there the test fails
// instead, and a check that never ran cannot pass unseen.
func skipOutsideCI(t *testing.T, format string, args ...any) {
	t.Helper()
	if os.Getenv("CI") != "" {
		t.Fatalf(format, args...)
	}
	t.Skipf(format, args...)
}

func TestLoadConfigRefusesAFileOfAnotherOwner(t *testing.T) {
	sid := currentSid(t)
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
