package config

import (
	"os"
	"path/filepath"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// usersSid is the Users group, a SID that the installer-made ACE of a session account stands for in this test.
const usersSid = "S-1-5-32-545"

// hasExplicitEntry says whether the access list of path has an entry for sid that is not inherited.
func hasExplicitEntry(t *testing.T, path, sid string) bool {
	t.Helper()
	descriptor, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}
	dacl, _, err := descriptor.DACL()
	if err != nil || dacl == nil {
		t.Fatalf("no access list: %v", err)
	}
	for index := uint32(0); index < uint32(dacl.AceCount); index++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, index, &ace); err != nil {
			t.Fatal(err)
		}
		entrySid := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
		if ace.Header.AceFlags&windows.INHERITED_ACE == 0 && entrySid.String() == sid {
			return true
		}
	}
	return false
}

// grantRead adds an explicit read entry for sid to the access list of path.
func grantRead(t *testing.T, path, sid string) {
	t.Helper()
	trustee, err := windows.StringToSid(sid)
	if err != nil {
		t.Fatal(err)
	}
	descriptor, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}
	old, _, err := descriptor.DACL()
	if err != nil {
		t.Fatal(err)
	}
	merged, err := windows.ACLFromEntries([]windows.EXPLICIT_ACCESS{{
		AccessPermissions: windows.GENERIC_READ,
		AccessMode:        windows.GRANT_ACCESS,
		Trustee: windows.TRUSTEE{
			TrusteeForm:  windows.TRUSTEE_IS_SID,
			TrusteeType:  windows.TRUSTEE_IS_GROUP,
			TrusteeValue: windows.TrusteeValueFromSID(trustee),
		},
	}}, old)
	if err != nil {
		t.Fatal(err)
	}
	err = windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION, nil, nil, merged, nil)
	if err != nil {
		t.Fatal(err)
	}
}

func TestIsSharingErrorKnowsTheErrorsOfAFileThatIsOpen(t *testing.T) {
	for _, err := range []error{windows.ERROR_SHARING_VIOLATION, windows.ERROR_ACCESS_DENIED, windows.ERROR_LOCK_VIOLATION} {
		if !isSharingError(&os.LinkError{Op: "rename", Old: "a", New: "b", Err: err}) {
			t.Fatalf("%v must be retried", err)
		}
	}
	if isSharingError(&os.LinkError{Op: "rename", Old: "a", New: "b", Err: windows.ERROR_FILE_NOT_FOUND}) {
		t.Fatal("a missing file must not be retried")
	}
}

// A reader that holds elevate.json open without delete sharing, as a session can, makes the rename fail. The save
// tries again and works once the reader closes the file.
func TestSaveConfigWaitsForAReaderThatHoldsTheFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "elevate.json")
	cfg, err := parseConfig([]byte(ownedConfigJSON))
	if err != nil {
		t.Fatal(err)
	}
	if err := SaveConfig(path, cfg); err != nil {
		t.Fatal(err)
	}
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		t.Fatal(err)
	}
	handle, err := windows.CreateFile(name, windows.GENERIC_READ, windows.FILE_SHARE_READ, nil, windows.OPEN_EXISTING, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		time.Sleep(500 * time.Millisecond)
		_ = windows.CloseHandle(handle)
	}()
	cfg.Node = "next"
	if err := SaveConfig(path, cfg); err != nil {
		t.Fatalf("the save did not wait for the reader: %v", err)
	}
	if got, err := LoadConfig(path); err != nil || got.Node != "next" {
		t.Fatalf("saved %+v, %v", got, err)
	}
}

// A save keeps an entry that the old file had for itself. The installer gives the session accounts read access this way,
// and a save that dropped it would stop `request` for every session.
func TestSaveConfigKeepsTheExplicitEntriesOfTheOldFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "elevate.json")
	cfg, err := parseConfig([]byte(ownedConfigJSON))
	if err != nil {
		t.Fatal(err)
	}
	if err := SaveConfig(path, cfg); err != nil {
		t.Fatal(err)
	}
	grantRead(t, path, usersSid)
	if !hasExplicitEntry(t, path, usersSid) {
		t.Fatal("the test could not set the entry")
	}

	cfg.Node = "next"
	if err := SaveConfig(path, cfg); err != nil {
		t.Fatal(err)
	}
	if !hasExplicitEntry(t, path, usersSid) {
		t.Fatal("the save dropped the explicit entry of the old file")
	}
}
