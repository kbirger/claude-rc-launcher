package main

import (
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"unsafe"

	"github.com/claude-rc-launcher/elevate/internal/request"
	"golang.org/x/sys/windows"
)

// The accounts that may own and write the program, its folders and the folders of PATH.
const (
	sidSystem           = "S-1-5-18"
	sidAdministrators   = "S-1-5-32-544"
	sidTrustedInstaller = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"
)

// The kinds of access entry that the rule reads. An allow entry with a condition counts as a plain allow entry.
const (
	aceAllowed         = 0
	aceDenied          = 1
	aceAllowedCallback = 9
)

// pathError puts the path in front of an error.
const pathError = "%s: %w"

// inheritOnly marks an entry that applies only to the children of a folder, not to the folder itself.
const inheritOnly = 0x8

// The access rights that the rule reads.
const (
	fileReadData        = 0x1
	fileWriteData       = 0x2 // a file: write; a folder: add a file
	fileAppendData      = 0x4 // a file: append; a folder: add a folder
	fileWriteEA         = 0x10
	fileDeleteChild     = 0x40
	fileWriteAttributes = 0x100
	deleteRight         = 0x10000
	writeDac            = 0x40000
	writeOwner          = 0x80000
	genericAll          = 0x10000000
	genericWrite        = 0x40000000
)

// replaceRights let an account delete, rename or replace an entry that is already there, or take it over. The rule
// counts them on every folder. GENERIC_WRITE adds nothing of these, but it counts so that the rule fails closed.
const replaceRights = fileDeleteChild | deleteRight | writeDac | writeOwner | genericAll | genericWrite

// writeRights are every right that writes. The rule counts them on the path itself and on its own folder: a file
// added there, or a folder of a private assembly, is loaded next to the program.
const writeRights = replaceRights | fileWriteData | fileAppendData | fileWriteEA | fileWriteAttributes

// grant is the rights that one allow entry gives one account.
type grant struct {
	SID  string
	Mask uint32
}

// aclInfo is what the rule needs to know about one path: its owner and the write rights of its allow entries. The
// SIDs are in text form.
type aclInfo struct {
	Owner  string
	Grants []grant
	// Folder is true for a folder. For a file, its own folder gets the full check too.
	Folder bool
}

// aclEntry is one access entry of a list.
type aclEntry struct {
	kind  uint8
	flags uint8
	mask  uint32
	sid   string
}

// The admin accounts. pathOwners may own and write the program, its folders and the folders of PATH. configOwners may
// own the config file: TrustedInstaller owns system files, but the installer never makes it the owner of the config.
var (
	pathOwners   = []string{sidSystem, sidAdministrators, sidTrustedInstaller}
	configOwners = []string{sidSystem, sidAdministrators}
)

func isAdminSid(sid string) bool {
	return slices.Contains(pathOwners, sid)
}

// win32Files reads the files of a Windows node: the final path of a path, the owner and the access list of a path,
// and the two system folders.
type win32Files interface {
	finalPath(path string) (string, error)
	readACL(path string) (aclInfo, error)
	systemFolder() (string, error)
	windowsFolder() (string, error)
}

// win32FileSystem is the file system of the machine.
type win32FileSystem struct{}

// systemFolder is the System32 folder. Every caller asks here, so there is one lookup.
func (win32FileSystem) systemFolder() (string, error) {
	return windows.GetSystemDirectory()
}

// windowsFolder is the Windows folder.
func (win32FileSystem) windowsFolder() (string, error) {
	return windows.GetWindowsDirectory()
}

// aclPathRule is the path rule of a Windows node. It reads the machine through files.
type aclPathRule struct {
	files win32Files
}

// checkFinal applies the rule to the final path of path, and returns that final path.
func (rule aclPathRule) checkFinal(path string) (string, error) {
	final, err := rule.files.finalPath(path)
	if err != nil {
		return "", err
	}
	return final, rule.check(final)
}

// approvedFinal returns the final path of path, and refuses a path that is not final itself: the owner approved the
// path as the request names it. Letter case is not part of the check, because Windows ignores it.
func (rule aclPathRule) approvedFinal(path string) (string, error) {
	final, err := rule.files.finalPath(path)
	if err != nil {
		return "", err
	}
	if !strings.EqualFold(final, path) {
		return "", fmt.Errorf("%s is not the approved path: it leads to %s through a link, a junction or a short name", path, final)
	}
	return final, nil
}

// check is the Windows form of the Linux path rule. It checks that path and every folder above it is owned by SYSTEM,
// Administrators or TrustedInstaller, and that no other account may change it. path must be a final path: absolute,
// on a drive, with no link or junction. Every write right of another account counts on the folders that Windows loads
// code from: path itself, and the folder of path when path is a file. On any other folder above, only replaceRights
// count: a right to add a file or a folder there cannot change an entry that is already below it. Without this, a
// fresh C:\, which lets Authenticated Users add folders, would refuse every program. The check runs upward, so the
// error names the deepest path that fails.
func (rule aclPathRule) check(path string) error {
	if !request.IsWindowsAbs(path) {
		return fmt.Errorf("%s is not an absolute path", path)
	}
	full := 1 // how many paths, from path upward, get the check of every write right
	for depth, current := 0, filepath.Clean(path); ; depth, current = depth+1, filepath.Dir(current) {
		info, err := rule.files.readACL(current)
		if err != nil {
			return err
		}
		if depth == 0 {
			full = fullCheckDepth(info)
		}
		if err := checkOne(current, info, rightsAt(depth, full)); err != nil {
			return err
		}
		if filepath.Dir(current) == current {
			return nil
		}
	}
}

// fullCheckDepth is how many paths, from the checked path upward, get the check of every write right: the path
// alone when it is a folder, and the path and its folder when it is a file.
func fullCheckDepth(info aclInfo) int {
	if info.Folder {
		return 1
	}
	return 2
}

// rightsAt gives the rights that count at depth: every write right below full, and only replaceRights above.
func rightsAt(depth, full int) uint32 {
	if depth < full {
		return writeRights
	}
	return replaceRights
}

// checkOne applies the rule to one path: an admin owner, and no right in rights for another account.
func checkOne(path string, info aclInfo, rights uint32) error {
	if !isAdminSid(info.Owner) {
		return fmt.Errorf("%s is owned by %s, not SYSTEM, Administrators or TrustedInstaller", path, info.Owner)
	}
	for _, entry := range info.Grants {
		if entry.Mask&rights != 0 && !isAdminSid(entry.SID) {
			return fmt.Errorf("%s can be written by %s", path, entry.SID)
		}
	}
	return nil
}

// summarize keeps the write rights of the allow entries of a list. Deny entries and inherit-only entries do not count.
// An entry of another kind is refused, so that a kind the rule cannot read never passes.
func summarize(owner string, entries []aclEntry) (aclInfo, error) {
	info := aclInfo{Owner: owner}
	for _, entry := range entries {
		switch entry.kind {
		case aceDenied:
			continue
		case aceAllowed, aceAllowedCallback:
		default:
			return aclInfo{}, fmt.Errorf("an access entry of kind %d is not supported", entry.kind)
		}
		if entry.flags&inheritOnly == 0 && entry.mask&writeRights != 0 {
			info.Grants = append(info.Grants, grant{SID: entry.sid, Mask: entry.mask & writeRights})
		}
	}
	return info, nil
}

// readACL reads the owner and the access list of a path.
func (win32FileSystem) readACL(path string) (aclInfo, error) {
	owner, dacl, err := securityOf(path)
	if err != nil {
		return aclInfo{}, err
	}
	entries, err := aclEntries(dacl)
	if err != nil {
		return aclInfo{}, fmt.Errorf(pathError, path, err)
	}
	info, err := summarize(owner.String(), entries)
	if err != nil {
		return aclInfo{}, fmt.Errorf(pathError, path, err)
	}
	info.Folder, err = isFolder(path)
	if err != nil {
		return aclInfo{}, fmt.Errorf(pathError, path, err)
	}
	return info, nil
}

// securityOf reads the owner and the access list of path. It refuses a path with no access list.
func securityOf(path string) (*windows.SID, *windows.ACL, error) {
	descriptor, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT,
		windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return nil, nil, fmt.Errorf(pathError, path, err)
	}
	owner, _, err := descriptor.Owner()
	if err != nil || owner == nil {
		return nil, nil, fmt.Errorf("%s: cannot read the owner", path)
	}
	dacl, _, err := descriptor.DACL()
	if err != nil || dacl == nil {
		return nil, nil, fmt.Errorf("%s has no access list, so any account may change it", path)
	}
	return owner, dacl, nil
}

func isFolder(path string) (bool, error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return false, err
	}
	attributes, err := windows.GetFileAttributes(name)
	if err != nil {
		return false, err
	}
	return attributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0, nil
}

// aclEntries reads the entries of an access list. The SID is read only for the kinds whose SID follows the mask.
func aclEntries(dacl *windows.ACL) ([]aclEntry, error) {
	entries := make([]aclEntry, 0, dacl.AceCount)
	for index := uint32(0); index < uint32(dacl.AceCount); index++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, index, &ace); err != nil {
			return nil, err
		}
		entry := aclEntry{kind: ace.Header.AceType, flags: ace.Header.AceFlags, mask: uint32(ace.Mask)}
		if entry.kind == aceAllowed || entry.kind == aceDenied || entry.kind == aceAllowedCallback {
			entry.sid = (*windows.SID)(unsafe.Pointer(&ace.SidStart)).String()
		}
		entries = append(entries, entry)
	}
	return entries, nil
}

// finalPath resolves every link and junction of path with GetFinalPathNameByHandle. It refuses a path on a network
// share.
func (win32FileSystem) finalPath(path string) (string, error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return "", err
	}
	handle, err := windows.CreateFile(name, windows.FILE_READ_ATTRIBUTES,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return "", fmt.Errorf(pathError, path, err)
	}
	defer closeHandle(handle)
	final, err := finalName(handle)
	if err != nil {
		return "", fmt.Errorf(pathError, path, err)
	}
	if strings.HasPrefix(final, `\\?\UNC\`) || !strings.HasPrefix(final, `\\?\`) {
		return "", fmt.Errorf("%s is not on a local drive", path)
	}
	return strings.TrimPrefix(final, `\\?\`), nil
}

// finalName is the normalized DOS name of an open file, with its \\?\ prefix.
func finalName(handle windows.Handle) (string, error) {
	buf := make([]uint16, windows.MAX_PATH)
	for {
		length, err := windows.GetFinalPathNameByHandle(handle, &buf[0], uint32(len(buf)), 0)
		if err != nil {
			return "", err
		}
		if int(length) < len(buf) {
			return windows.UTF16ToString(buf[:length]), nil
		}
		buf = make([]uint16, length+1)
	}
}

// checkPathFolders applies the rule to every folder of the fixed PATH. A program loads DLLs from PATH, so a folder
// there that a session can write would let it plant one.
func (rule aclPathRule) checkPathFolders(path string) error {
	for _, entry := range strings.Split(path, ";") {
		if entry == "" {
			return errors.New("path: an entry is empty")
		}
		if _, err := rule.checkFinal(entry); err != nil {
			return fmt.Errorf("path: %w", err)
		}
	}
	return nil
}
