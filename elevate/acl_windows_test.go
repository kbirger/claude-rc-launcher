package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

const (
	sidUser          = "S-1-5-21-1-2-3-1001"
	sidAuthenticated = "S-1-5-11"
	sidCreatorOwner  = "S-1-3-0"
)

const (
	errIs          = "err = %v"
	finalPathFails = "finalPath: %v"
)

// systemTree is the access of the folders of a normal Windows disk, as far as the rule reads them. Authenticated
// Users may add folders to C:\, as on a fresh install.
func systemTree() map[string]aclInfo {
	return map[string]aclInfo{
		`C:\`:                           {Owner: sidTrustedInstaller, Appenders: []string{sidAuthenticated}},
		`C:\Windows`:                    {Owner: sidTrustedInstaller, Writers: []string{sidSystem, sidAdministrators}},
		`C:\Windows\System32`:           {Owner: sidTrustedInstaller, Writers: []string{sidTrustedInstaller}},
		`C:\Windows\System32\cmd.exe`:   {Owner: sidTrustedInstaller, Writers: []string{sidTrustedInstaller}},
		`C:\Tools`:                      {Owner: sidAdministrators, Writers: []string{sidUser}},
		`C:\Tools\tool.exe`:             {Owner: sidAdministrators},
		`C:\Mine`:                       {Owner: sidUser},
		`C:\Mine\tool.exe`:              {Owner: sidAdministrators},
		`C:\Shared`:                     {Owner: sidAdministrators, Appenders: []string{sidUser}},
		`C:\Shared\tool.exe`:            {Owner: sidAdministrators, Appenders: []string{sidUser}},
		`C:\Creator`:                    {Owner: sidAdministrators, Writers: []string{sidCreatorOwner}},
		`C:\Creator\tool.exe`:           {Owner: sidAdministrators},
		`C:\Windows\System32\other.exe`: {Owner: sidAdministrators},
	}
}

func fakeRead(tree map[string]aclInfo) func(string) (aclInfo, error) {
	return func(path string) (aclInfo, error) {
		info, ok := tree[path]
		if !ok {
			return aclInfo{}, errors.New(path + ": not in the fake tree")
		}
		return info, nil
	}
}

func TestAdminOnly(t *testing.T) {
	cases := map[string]struct{ path, message string }{
		"a system program":                   {`C:\Windows\System32\cmd.exe`, ""},
		"a folder that a user can write":     {`C:\Tools\tool.exe`, `C:\Tools can be written by ` + sidUser},
		"a folder of a user":                 {`C:\Mine\tool.exe`, `C:\Mine is owned by ` + sidUser + `, not SYSTEM, Administrators or TrustedInstaller`},
		"a file that a user can append to":   {`C:\Shared\tool.exe`, `C:\Shared\tool.exe can be written by ` + sidUser},
		"CREATOR OWNER counts":               {`C:\Creator\tool.exe`, `C:\Creator can be written by ` + sidCreatorOwner},
		"a relative path":                    {`tool.exe`, `tool.exe is not an absolute path`},
		"a network path":                     {`\\server\share\tool.exe`, `\\server\share\tool.exe is not an absolute path`},
		"a path that the reader cannot read": {`C:\Windows\System32\none.exe`, `C:\Windows\System32\none.exe: not in the fake tree`},
		"an admin file in an admin folder":   {`C:\Windows\System32\other.exe`, ""},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			err := adminOnly(tc.path, fakeRead(systemTree()))
			if tc.message == "" {
				if err != nil {
					t.Fatalf(errIs, err)
				}
				return
			}
			if err == nil || err.Error() != tc.message {
				t.Fatalf("err = %v, want %q", err, tc.message)
			}
		})
	}
}

func TestAdminOnlyCountsAddingToTheLastFolder(t *testing.T) {
	tree := systemTree()
	tree[`C:\Shared`] = aclInfo{Owner: sidAdministrators, Appenders: []string{sidUser}}
	err := adminOnly(`C:\Shared`, fakeRead(tree))
	if err == nil || err.Error() != `C:\Shared can be written by `+sidUser {
		t.Fatalf(errIs, err)
	}
}

func TestSummarizeEntries(t *testing.T) {
	entries := []aclEntry{
		{kind: aceAllowed, mask: fileWriteData, sid: sidUser},
		{kind: aceAllowed, flags: inheritOnly, mask: genericAll, sid: sidAuthenticated},
		{kind: aceDenied, mask: genericAll, sid: sidCreatorOwner},
		{kind: aceAllowed, mask: fileAppendData, sid: sidAuthenticated},
		{kind: aceAllowed, mask: fileReadData, sid: "S-1-5-32-545"},
		{kind: aceAllowedCallback, mask: writeDac, sid: sidCreatorOwner},
	}
	info, err := summarize(sidSystem, entries)
	if err != nil {
		t.Fatalf("summarize: %v", err)
	}
	if strings.Join(info.Writers, ",") != sidUser+","+sidCreatorOwner {
		t.Fatalf("writers = %v", info.Writers)
	}
	if strings.Join(info.Appenders, ",") != sidAuthenticated {
		t.Fatalf("appenders = %v", info.Appenders)
	}
}

func TestSummarizeRefusesAnEntryOfAnUnknownKind(t *testing.T) {
	_, err := summarize(sidSystem, []aclEntry{{kind: 5, mask: fileReadData, sid: sidUser}})
	if err == nil || err.Error() != "an access entry of kind 5 is not supported" {
		t.Fatalf(errIs, err)
	}
}

func TestAdminOnlyOnThisDisk(t *testing.T) {
	cmd := filepath.Join(os.Getenv("SystemRoot"), "System32", "cmd.exe")
	final, err := finalPath(cmd)
	if err != nil {
		t.Fatalf(finalPathFails, err)
	}
	if err := adminOnly(final, readACL); err != nil {
		t.Fatalf("cmd.exe: %v", err)
	}

	dir, err := finalPath(t.TempDir())
	if err != nil {
		t.Fatalf(finalPathFails, err)
	}
	if err := adminOnly(dir, readACL); err == nil {
		t.Fatalf("the temp folder %s passed", dir)
	}
}

func TestFinalPathFollowsAJunction(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "target")
	link := filepath.Join(root, "link")
	if err := os.Mkdir(target, 0o700); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("cmd.exe", "/c", "mklink", "/J", link, target).CombinedOutput(); err != nil {
		t.Fatalf("mklink: %v: %s", err, out)
	}
	viaLink, err := finalPath(link)
	if err != nil {
		t.Fatalf(finalPathFails, err)
	}
	direct, err := finalPath(target)
	if err != nil {
		t.Fatalf(finalPathFails, err)
	}
	if viaLink != direct || strings.HasPrefix(direct, `\\`) || !isWindowsAbs(direct) {
		t.Fatalf("link %q, target %q", viaLink, direct)
	}
}

func TestCheckPathFolders(t *testing.T) {
	system := filepath.Join(os.Getenv("SystemRoot"), "System32")
	if err := checkPathFolders(system + ";" + os.Getenv("SystemRoot")); err != nil {
		t.Fatalf("system folders: %v", err)
	}
	if err := checkPathFolders(system + ";" + t.TempDir()); err == nil {
		t.Fatal("a temp folder in PATH passed")
	}
	if err := checkPathFolders(system + ";;"); err == nil || err.Error() != "path: an entry is empty" {
		t.Fatalf(errIs, err)
	}
}
