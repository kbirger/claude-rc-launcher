package winhost

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// childMarkerArg makes the test binary a child that reports whether a handle value is open in it.
const childMarkerArg = "child-marker="

func systemDir(t *testing.T) string {
	t.Helper()
	dir, err := windows.GetSystemDirectory()
	if err != nil {
		t.Fatal(err)
	}
	return dir
}

// machineLauncher is the job object launcher on the machine that runs the test, with path as the PATH of commands.
func machineLauncher(path string) JobObjectLauncher {
	return JobObjectLauncher{Files: Win32FileSystem{}, Path: path}
}

func testEnv(t *testing.T) []string {
	t.Helper()
	env, err := machineLauncher(systemDir(t) + ";" + filepath.Dir(systemDir(t))).environment()
	if err != nil {
		t.Fatalf("environment: %v", err)
	}
	return env
}

// nulHandle opens the NUL device for the stdin, stdout and stderr of a child.
func nulHandle(t *testing.T) windows.Handle {
	t.Helper()
	name, _ := windows.UTF16PtrFromString("NUL")
	handle, err := windows.CreateFile(name, windows.GENERIC_READ|windows.GENERIC_WRITE,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil, windows.OPEN_EXISTING, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = windows.CloseHandle(handle) })
	return handle
}

func startCmd(t *testing.T, cmdline string) *jobProcess {
	t.Helper()
	nul := nulHandle(t)
	cmd := filepath.Join(systemDir(t), "cmd.exe")
	process, err := startInJob(childCommand{app: cmd, cmdline: cmdline, cwd: systemDir(t), env: testEnv(t)},
		[3]windows.Handle{nul, nul, nul})
	if err != nil {
		t.Fatalf("startInJob: %v", err)
	}
	return process
}

// jobPids lists the processes in the job of process.
func jobPids(t *testing.T, process *jobProcess) []uint32 {
	t.Helper()
	var list struct {
		assigned, listed uint32
		ids              [64]uintptr
	}
	err := windows.QueryInformationJobObject(process.job, windows.JobObjectBasicProcessIdList,
		uintptr(unsafe.Pointer(&list)), uint32(unsafe.Sizeof(list)), nil)
	if err != nil {
		t.Fatalf("job process list: %v", err)
	}
	pids := make([]uint32, 0, list.listed)
	for _, id := range list.ids[:list.listed] {
		pids = append(pids, uint32(id))
	}
	return pids
}

func running(pid uint32) bool {
	process, err := windows.OpenProcess(windows.SYNCHRONIZE, false, pid)
	if err != nil {
		return false
	}
	defer func() { _ = windows.CloseHandle(process) }()
	event, _ := windows.WaitForSingleObject(process, 0)
	return event == uint32(windows.WAIT_TIMEOUT)
}

func TestJobReturnsTheExitCode(t *testing.T) {
	process := startCmd(t, `cmd.exe /c exit 7`)
	exit, killed := process.wait(make(chan struct{}))
	if exit != 7 || killed {
		t.Fatalf("exit = %d, killed = %v", exit, killed)
	}
}

func TestJobEndsTheWholeTreeWhenTheClientGoes(t *testing.T) {
	process := startCmd(t, `cmd.exe /c start /b ping -n 60 127.0.0.1 & ping -n 60 127.0.0.1`)
	var pids []uint32
	for deadline := time.Now().Add(10 * time.Second); len(pids) < 3; time.Sleep(50 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("the job holds %d processes, want cmd and two pings", len(pids))
		}
		pids = jobPids(t, process)
	}
	clientGone := make(chan struct{})
	close(clientGone)
	start := time.Now()
	_, killed := process.wait(clientGone)
	if !killed || time.Since(start) > 5*time.Second {
		t.Fatalf("killed = %v after %v", killed, time.Since(start))
	}
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(50 * time.Millisecond) {
		alive := 0
		for _, pid := range pids {
			if running(pid) {
				alive++
			}
		}
		if alive == 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d of %v still run", alive, pids)
		}
	}
}

func TestFixedEnv(t *testing.T) {
	t.Setenv("CLAUDE_RC_TEST_MARKER", "x")
	env, err := machineLauncher(`C:\One;C:\Two`).environment()
	if err != nil {
		t.Fatalf("environment: %v", err)
	}
	values := map[string][]string{}
	for _, entry := range env {
		key, value, ok := strings.Cut(entry, "=")
		if !ok {
			t.Fatalf("entry without =: %q", entry)
		}
		values[strings.ToUpper(key)] = append(values[strings.ToUpper(key)], value)
	}
	profile := filepath.Join(systemDir(t), "config", "systemprofile")
	want := map[string]string{
		"PATH":         `C:\One;C:\Two`,
		"USERPROFILE":  profile,
		"APPDATA":      filepath.Join(profile, "AppData", "Roaming"),
		"LOCALAPPDATA": filepath.Join(profile, "AppData", "Local"),
		"TEMP":         filepath.Join(profile, "AppData", "Local", "Temp"),
		"TMP":          filepath.Join(profile, "AppData", "Local", "Temp"),
	}
	for key, value := range want {
		if len(values[key]) != 1 || values[key][0] != value {
			t.Fatalf("%s = %v, want [%s]", key, values[key], value)
		}
	}
	for _, key := range []string{"SYSTEMROOT", "WINDIR", "COMSPEC", "PROGRAMFILES"} {
		if len(values[key]) != 1 {
			t.Fatalf("%s = %v", key, values[key])
		}
	}
	if _, ok := values["CLAUDE_RC_TEST_MARKER"]; ok {
		t.Fatal("the environment holds a variable of the test process")
	}
}

func TestJobPassesOnlyTheThreeHandles(t *testing.T) {
	sa := &windows.SecurityAttributes{InheritHandle: 1}
	sa.Length = uint32(unsafe.Sizeof(*sa))
	marker, err := windows.CreateEvent(sa, 1, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = windows.CloseHandle(marker) }()

	var read, write windows.Handle
	if err := windows.CreatePipe(&read, &write, nil, 0); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = windows.CloseHandle(read) }()
	nul := nulHandle(t)
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmdline := fmt.Sprintf(`%s -test.run=^TestHandleChild$ %s%d`, windows.EscapeArg(exe), childMarkerArg, marker)
	process, err := startInJob(childCommand{app: exe, cmdline: cmdline, cwd: systemDir(t), env: testEnv(t)},
		[3]windows.Handle{nul, write, write})
	_ = windows.CloseHandle(write) // the child holds its own copy; the read ends when the child ends
	if err != nil {
		t.Fatalf("startInJob: %v", err)
	}
	var out bytes.Buffer
	buf := make([]byte, 4096)
	for {
		var done uint32
		if err := windows.ReadFile(read, buf, &done, nil); err != nil || done == 0 {
			break
		}
		out.Write(buf[:done])
	}
	process.wait(make(chan struct{}))
	if !strings.Contains(out.String(), "marker:closed") {
		t.Fatalf("child output:\n%s", out.String())
	}
}

// TestHandleChild runs only as the child of TestJobPassesOnlyTheThreeHandles.
func TestHandleChild(t *testing.T) {
	value := ""
	for _, arg := range os.Args {
		if strings.HasPrefix(arg, childMarkerArg) {
			value = strings.TrimPrefix(arg, childMarkerArg)
		}
	}
	if value == "" {
		t.Skip("runs only as a child")
	}
	number, err := strconv.ParseUint(value, 10, 64)
	if err != nil {
		t.Fatal(err)
	}
	self := windows.CurrentProcess()
	var copied windows.Handle
	err = windows.DuplicateHandle(self, windows.Handle(number), self, &copied, 0, false, windows.DUPLICATE_SAME_ACCESS)
	if err != nil {
		fmt.Println("marker:closed")
		return
	}
	_ = windows.CloseHandle(copied)
	fmt.Println("marker:open")
}
