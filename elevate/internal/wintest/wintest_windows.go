package wintest

import (
	"os"
	"testing"

	"golang.org/x/sys/windows"
)

// CurrentSid is the user SID of the test process.
func CurrentSid(t *testing.T) *windows.SID {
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

// SkipOutsideCI skips a test that needs administrator rights or a console. On CI the runner has them, so there the
// test fails instead, and a check that never ran cannot pass unseen.
func SkipOutsideCI(t *testing.T, format string, args ...any) {
	t.Helper()
	if os.Getenv("CI") != "" {
		t.Fatalf(format, args...)
	}
	t.Skipf(format, args...)
}
