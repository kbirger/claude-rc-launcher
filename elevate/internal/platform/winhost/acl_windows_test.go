package winhost

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/request"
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

// admin is a path that only the admin accounts own and write.
var admin = aclInfo{Owner: config.SidTrustedInstaller, Grants: []grant{{SID: config.SidSystem, Mask: genericAll}}}

// owned is a path of an admin owner where one account has the given rights.
func owned(sid string, mask uint32) aclInfo {
	return aclInfo{Owner: config.SidAdministrators, Grants: []grant{{SID: config.SidAdministrators, Mask: genericAll}, {SID: sid, Mask: mask}}}
}

// asFolder marks info as the access of a folder.
func asFolder(info aclInfo) aclInfo {
	info.Folder = true
	return info
}

// systemTree is the access of the folders of a normal Windows disk, as far as the rule reads them. Authenticated
// Users may add folders to C:\, as on a fresh install.
func systemTree() map[string]aclInfo {
	return map[string]aclInfo{
		`C:\`:                         asFolder(owned(sidAuthenticated, fileAppendData)),
		`C:\Windows`:                  asFolder(admin),
		`C:\Windows\System32`:         asFolder(admin),
		`C:\Windows\System32\cmd.exe`: admin,
	}
}

// fakeWin32Files is a Windows machine made of a map. finals maps a path to its final path; any other path is final.
type fakeWin32Files struct {
	tree   map[string]aclInfo
	finals map[string]string
	system string
}

func (files fakeWin32Files) finalPath(path string) (string, error) {
	if final, ok := files.finals[path]; ok {
		return final, nil
	}
	return path, nil
}

func (files fakeWin32Files) readACL(path string) (aclInfo, error) {
	info, ok := files.tree[path]
	if !ok {
		return aclInfo{}, errors.New(path + ": not in the fake tree")
	}
	return info, nil
}

func (files fakeWin32Files) systemFolder() (string, error)  { return files.system, nil }
func (files fakeWin32Files) windowsFolder() (string, error) { return filepath.Dir(files.system), nil }

// machineRule is the path rule on the files of the machine that runs the test.
var machineRule = ACLPathRule{Files: Win32FileSystem{}}

// adminOnlyIn runs the rule on a path of systemTree with more entries.
func adminOnlyIn(path string, more map[string]aclInfo) error {
	tree := systemTree()
	for key, info := range more {
		tree[key] = info
	}
	return ACLPathRule{Files: fakeWin32Files{tree: tree, system: `C:\Windows\System32`}}.check(path)
}

func TestAdminOnly(t *testing.T) {
	cases := map[string]struct {
		path    string
		more    map[string]aclInfo
		message string
	}{
		"a system program": {`C:\Windows\System32\cmd.exe`, nil, ""},
		"a folder whose parent lets users add folders": {`C:\Windows`, nil, ""},
		"a file whose folder lets users add folders": {`C:\Windows\System32\cmd.exe`,
			map[string]aclInfo{`C:\Windows\System32`: asFolder(owned(sidUser, fileAppendData))},
			`C:\Windows\System32 can be written by ` + sidUser},
		"a folder that a user can write": {`C:\Tools\tool.exe`,
			map[string]aclInfo{`C:\Tools`: owned(sidUser, fileWriteData), `C:\Tools\tool.exe`: admin},
			`C:\Tools can be written by ` + sidUser},
		"a folder of a user": {`C:\Mine\tool.exe`,
			map[string]aclInfo{`C:\Mine`: {Owner: sidUser}, `C:\Mine\tool.exe`: admin},
			`C:\Mine is owned by ` + sidUser + `, not SYSTEM, Administrators or TrustedInstaller`},
		"a file that a user can append to": {`C:\Tools\tool.exe`,
			map[string]aclInfo{`C:\Tools`: admin, `C:\Tools\tool.exe`: owned(sidUser, fileAppendData)},
			`C:\Tools\tool.exe can be written by ` + sidUser},
		"a user may add a folder next to the program": {`C:\Apps\tool.exe`,
			map[string]aclInfo{`C:\Apps`: owned(sidUser, fileAppendData), `C:\Apps\tool.exe`: admin},
			`C:\Apps can be written by ` + sidUser},
		"a user may add files and folders two levels up": {`C:\Apps\bin\tool.exe`,
			map[string]aclInfo{`C:\Apps`: owned(sidUser, fileWriteData|fileAppendData|fileWriteEA|fileWriteAttributes),
				`C:\Apps\bin`: admin, `C:\Apps\bin\tool.exe`: admin},
			""},
		"a user may delete children two levels up": {`C:\Apps\bin\tool.exe`,
			map[string]aclInfo{`C:\Apps`: owned(sidUser, fileDeleteChild), `C:\Apps\bin`: admin, `C:\Apps\bin\tool.exe`: admin},
			`C:\Apps can be written by ` + sidUser},
		"a user may change the access two levels up": {`C:\Apps\bin\tool.exe`,
			map[string]aclInfo{`C:\Apps`: owned(sidUser, writeDac), `C:\Apps\bin`: admin, `C:\Apps\bin\tool.exe`: admin},
			`C:\Apps can be written by ` + sidUser},
		"a user may delete the drive root's child": {`C:\Apps\bin\tool.exe`,
			map[string]aclInfo{`C:\`: owned(sidUser, deleteRight), `C:\Apps`: admin, `C:\Apps\bin`: admin,
				`C:\Apps\bin\tool.exe`: admin},
			`C:\ can be written by ` + sidUser},
		"CREATOR OWNER counts": {`C:\Creator\tool.exe`,
			map[string]aclInfo{`C:\Creator`: owned(sidCreatorOwner, genericAll), `C:\Creator\tool.exe`: admin},
			`C:\Creator can be written by ` + sidCreatorOwner},
		"an owner of the user on the file": {`C:\Windows\System32\mine.exe`,
			map[string]aclInfo{`C:\Windows\System32\mine.exe`: {Owner: sidUser}},
			`C:\Windows\System32\mine.exe is owned by ` + sidUser + `, not SYSTEM, Administrators or TrustedInstaller`},
		"a relative path":                    {`tool.exe`, nil, `tool.exe is not an absolute path`},
		"a network path":                     {`\\server\share\tool.exe`, nil, `\\server\share\tool.exe is not an absolute path`},
		"a path that the reader cannot read": {`C:\Windows\System32\none.exe`, nil, `C:\Windows\System32\none.exe: not in the fake tree`},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			err := adminOnlyIn(tc.path, tc.more)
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
	err := adminOnlyIn(`C:\Shared`, map[string]aclInfo{`C:\Shared`: asFolder(owned(sidUser, fileAppendData))})
	if err == nil || err.Error() != `C:\Shared can be written by `+sidUser {
		t.Fatalf(errIs, err)
	}
}

func TestSummarizeEntries(t *testing.T) {
	entries := []aclEntry{
		{kind: aceAllowed, mask: fileWriteData | fileReadData, sid: sidUser},
		{kind: aceAllowed, flags: inheritOnly, mask: genericAll, sid: sidAuthenticated},
		{kind: aceDenied, mask: genericAll, sid: sidCreatorOwner},
		{kind: aceAllowed, mask: fileAppendData, sid: sidAuthenticated},
		{kind: aceAllowed, mask: fileReadData, sid: "S-1-5-32-545"},
		{kind: aceAllowedCallback, mask: writeDac, sid: sidCreatorOwner},
	}
	info, err := summarize(config.SidSystem, entries)
	if err != nil {
		t.Fatalf("summarize: %v", err)
	}
	want := []grant{{SID: sidUser, Mask: fileWriteData}, {SID: sidAuthenticated, Mask: fileAppendData},
		{SID: sidCreatorOwner, Mask: writeDac}}
	if info.Owner != config.SidSystem || len(info.Grants) != len(want) {
		t.Fatalf("info = %+v", info)
	}
	for index, entry := range want {
		if info.Grants[index] != entry {
			t.Fatalf("grant %d = %+v, want %+v", index, info.Grants[index], entry)
		}
	}
}

func TestSummarizeRefusesAnEntryOfAnUnknownKind(t *testing.T) {
	_, err := summarize(config.SidSystem, []aclEntry{{kind: 5, mask: fileReadData, sid: sidUser}})
	if err == nil || err.Error() != "an access entry of kind 5 is not supported" {
		t.Fatalf(errIs, err)
	}
}

func TestAdminOnlyOnThisDisk(t *testing.T) {
	cmd := filepath.Join(os.Getenv("SystemRoot"), "System32", "cmd.exe")
	final, err := machineRule.Files.finalPath(cmd)
	if err != nil {
		t.Fatalf(finalPathFails, err)
	}
	if err := machineRule.check(final); err != nil {
		t.Fatalf("cmd.exe: %v", err)
	}

	dir, err := machineRule.Files.finalPath(t.TempDir())
	if err != nil {
		t.Fatalf(finalPathFails, err)
	}
	if err := machineRule.check(dir); err == nil {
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
	viaLink, err := machineRule.Files.finalPath(link)
	if err != nil {
		t.Fatalf(finalPathFails, err)
	}
	direct, err := machineRule.Files.finalPath(target)
	if err != nil {
		t.Fatalf(finalPathFails, err)
	}
	if viaLink != direct || strings.HasPrefix(direct, `\\`) || !request.IsWindowsAbs(direct) {
		t.Fatalf("link %q, target %q", viaLink, direct)
	}
}

func TestCheckPathFolders(t *testing.T) {
	system := filepath.Join(os.Getenv("SystemRoot"), "System32")
	if err := machineRule.checkPathFolders(system + ";" + os.Getenv("SystemRoot")); err != nil {
		t.Fatalf("system folders: %v", err)
	}
	if err := machineRule.checkPathFolders(system + ";" + t.TempDir()); err == nil {
		t.Fatal("a temp folder in PATH passed")
	}
	if err := machineRule.checkPathFolders(system + ";;"); err == nil || err.Error() != "path: an entry is empty" {
		t.Fatalf(errIs, err)
	}
}
