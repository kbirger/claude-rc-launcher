package winhost

import (
	"errors"
	"fmt"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"unicode/utf16"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	jobError   = "job: %w"
	startError = "start: %w"
)

// jobProcess is an approved command in its own job. Closing the job ends the command and every process it started.
type jobProcess struct {
	job     windows.Handle
	process windows.Handle
}

// childCommand is the command to start: the program, the command line as the client gave it, the working folder and
// the whole environment.
type childCommand struct {
	app, cmdline, cwd string
	env               []string
}

// startInJob starts the app of command with its cmdline, unchanged, in its cwd with its env. The child inherits the
// three handles of stdio (stdin, stdout, stderr) and no other handle. It starts suspended and runs only once it is in
// a job that ends its whole tree when the job closes.
func startInJob(command childCommand, stdio [3]windows.Handle) (*jobProcess, error) {
	job, err := newKillJob()
	if err != nil {
		return nil, err
	}
	info, err := startSuspended(command, stdio)
	if err != nil {
		_ = windows.CloseHandle(job)
		return nil, err
	}
	defer closeHandle(info.Thread)
	if err := windows.AssignProcessToJobObject(job, info.Process); err != nil {
		_ = windows.TerminateProcess(info.Process, 1)
		_ = windows.CloseHandle(info.Process)
		_ = windows.CloseHandle(job)
		return nil, fmt.Errorf(jobError, err)
	}
	if _, err := windows.ResumeThread(info.Thread); err != nil {
		_ = windows.CloseHandle(job) // ends the suspended process
		_ = windows.CloseHandle(info.Process)
		return nil, fmt.Errorf(startError, err)
	}
	return &jobProcess{job: job, process: info.Process}, nil
}

// newKillJob makes a job that ends all its processes when its last handle closes.
func newKillJob() (windows.Handle, error) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return 0, fmt.Errorf(jobError, err)
	}
	var limits windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	_, err = windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits)))
	if err != nil {
		_ = windows.CloseHandle(job)
		return 0, fmt.Errorf(jobError, err)
	}
	return job, nil
}

// startSuspended creates the process. PROC_THREAD_ATTRIBUTE_HANDLE_LIST limits the inherited handles to stdio.
func startSuspended(command childCommand, stdio [3]windows.Handle) (*windows.ProcessInformation, error) {
	inherit := uniqueHandles(stdio[:])
	for _, handle := range inherit {
		if err := windows.SetHandleInformation(handle, windows.HANDLE_FLAG_INHERIT, windows.HANDLE_FLAG_INHERIT); err != nil {
			return nil, fmt.Errorf(startError, err)
		}
	}
	attributes, err := windows.NewProcThreadAttributeList(1)
	if err != nil {
		return nil, fmt.Errorf(startError, err)
	}
	defer attributes.Delete()
	err = attributes.Update(windows.PROC_THREAD_ATTRIBUTE_HANDLE_LIST, unsafe.Pointer(&inherit[0]),
		uintptr(len(inherit))*unsafe.Sizeof(inherit[0]))
	if err != nil {
		return nil, fmt.Errorf(startError, err)
	}
	startup := &windows.StartupInfoEx{ProcThreadAttributeList: attributes.List()}
	startup.Cb = uint32(unsafe.Sizeof(*startup))
	startup.Flags = windows.STARTF_USESTDHANDLES
	startup.StdInput, startup.StdOutput, startup.StdErr = stdio[0], stdio[1], stdio[2]

	strs, err := newChildStrings(command)
	if err != nil {
		return nil, fmt.Errorf(startError, err)
	}
	var info windows.ProcessInformation
	flags := uint32(windows.CREATE_SUSPENDED | windows.EXTENDED_STARTUPINFO_PRESENT | windows.CREATE_UNICODE_ENVIRONMENT |
		windows.CREATE_NO_WINDOW)
	err = windows.CreateProcess(&strs.app[0], &strs.cmdline[0], nil, nil, true, flags, &strs.env[0], &strs.cwd[0],
		&startup.StartupInfo, &info)
	runtime.KeepAlive(inherit)
	if err != nil {
		return nil, fmt.Errorf("start: %s: %w", filepath.Base(command.app), err)
	}
	return &info, nil
}

// childStrings are the UTF-16 strings that CreateProcess takes. The command line must be a buffer it can write.
type childStrings struct {
	app, cmdline, cwd, env []uint16
}

func newChildStrings(command childCommand) (*childStrings, error) {
	strs := &childStrings{}
	var err error
	if strs.app, err = windows.UTF16FromString(command.app); err != nil {
		return nil, err
	}
	if strs.cmdline, err = windows.UTF16FromString(command.cmdline); err != nil {
		return nil, err
	}
	if strs.cwd, err = windows.UTF16FromString(command.cwd); err != nil {
		return nil, err
	}
	strs.env, err = envBlock(command.env)
	return strs, err
}

func uniqueHandles(handles []windows.Handle) []windows.Handle {
	var unique []windows.Handle
	for _, handle := range handles {
		seen := false
		for _, kept := range unique {
			seen = seen || kept == handle
		}
		if !seen {
			unique = append(unique, handle)
		}
	}
	return unique
}

// envBlock is env as a Windows environment block: each entry ends with a NUL, and the block ends with one more.
func envBlock(env []string) ([]uint16, error) {
	var block []uint16
	for _, entry := range env {
		if strings.ContainsRune(entry, 0) || !strings.Contains(entry, "=") {
			return nil, errors.New("environment: an entry is not valid")
		}
		block = append(block, utf16.Encode([]rune(entry))...)
		block = append(block, 0)
	}
	return append(block, 0), nil
}

// wait waits for the command. If clientGone closes first, it ends the job, and with it the command and every process
// that the command started. When the command ends on its own, the job closes too, so no process of it stays behind.
func (command *jobProcess) wait(clientGone <-chan struct{}) (exit uint32, killed bool) {
	exited := make(chan struct{})
	go func() {
		_, _ = windows.WaitForSingleObject(command.process, windows.INFINITE) // a failed wait cannot be helped; the job ends below
		close(exited)
	}()
	select {
	case <-exited:
	case <-clientGone:
		killed = true
		_ = windows.TerminateJobObject(command.job, 1)
		<-exited
	}
	_ = windows.GetExitCodeProcess(command.process, &exit) // the process ended, so the code is there
	_ = windows.CloseHandle(command.job)
	_ = windows.CloseHandle(command.process)
	return exit, killed
}

// runningCommand is a started command. wait ends it when clientGone closes first.
type runningCommand interface {
	wait(clientGone <-chan struct{}) (exit uint32, killed bool)
}

// Launcher starts a prepared command.
type Launcher interface {
	start(launch windowsLaunch) (runningCommand, error)
}

// JobObjectLauncher starts an approved command as SYSTEM in its own job, with stdin from NUL, the output handles of
// the client and the fixed environment. Path is the PATH of the command, from the config.
type JobObjectLauncher struct {
	Files win32Files
	Path  string
}

func (launcher JobObjectLauncher) start(launch windowsLaunch) (runningCommand, error) {
	env, err := launcher.environment()
	if err != nil {
		return nil, err
	}
	stdin, err := openNul()
	if err != nil {
		return nil, err
	}
	defer closeHandle(stdin) // the command holds its own copy
	command := childCommand{app: launch.prog, cmdline: launch.request.Cmdline, cwd: launch.cwd, env: env}
	process, err := startInJob(command, [3]windows.Handle{stdin, launch.output.stdout, launch.output.stderr})
	if err != nil {
		return nil, err
	}
	return process, nil
}

// environment is the environment of an approved command: the variables of the machine from the registry, PATH from
// the configuration, and the profile and temp folders of SYSTEM. Nothing comes from the client or the service. The
// temp folder of the SYSTEM profile is one that only SYSTEM and Administrators can write.
func (launcher JobObjectLauncher) environment() ([]string, error) {
	systemDir, err := launcher.Files.systemFolder()
	if err != nil {
		return nil, fmt.Errorf("environment: cannot find the System32 folder: %w", err)
	}
	machine, err := machineEnv()
	if err != nil {
		return nil, fmt.Errorf("environment: %w", err)
	}
	return fixedEnv(machine, launcher.Path, filepath.Join(systemDir, "config", "systemprofile")), nil
}

// fixedEnv sets PATH and the profile and temp folders of SYSTEM over the variables of the machine.
func fixedEnv(machine []string, path, profile string) []string {
	local := filepath.Join(profile, "AppData", "Local")
	fixed := map[string]string{
		"PATH":         path,
		"USERPROFILE":  profile,
		"APPDATA":      filepath.Join(profile, "AppData", "Roaming"),
		"LOCALAPPDATA": local,
		"TEMP":         filepath.Join(local, "Temp"),
		"TMP":          filepath.Join(local, "Temp"),
	}
	var env []string
	for _, entry := range machine {
		key, _, _ := strings.Cut(entry, "=")
		if _, replaced := fixed[strings.ToUpper(key)]; !replaced && key != "" {
			env = append(env, entry)
		}
	}
	for key, value := range fixed {
		env = append(env, key+"="+value)
	}
	// Windows keeps the block sorted by name, without regard to case.
	sort.Slice(env, func(left, right int) bool { return envKey(env[left]) < envKey(env[right]) })
	return env
}

// machineEnv is the environment block of no user: with a NULL token, CreateEnvironmentBlock gives the variables of
// the machine only.
func machineEnv() ([]string, error) {
	var block *uint16
	if err := windows.CreateEnvironmentBlock(&block, 0, false); err != nil {
		return nil, err
	}
	defer windows.DestroyEnvironmentBlock(block) //nolint:errcheck // nothing to do when the free fails
	var env []string
	for entry := block; *entry != 0; {
		text := windows.UTF16PtrToString(entry)
		env = append(env, text)
		// Step over the entry and its NUL: the next one starts right after it.
		entry = (*uint16)(unsafe.Add(unsafe.Pointer(entry), (len(utf16.Encode([]rune(text)))+1)*2))
	}
	return env, nil
}

// openNul opens the NUL device for the stdin of the command.
func openNul() (windows.Handle, error) {
	name, err := windows.UTF16PtrFromString("NUL")
	if err != nil {
		return 0, err
	}
	handle, err := windows.CreateFile(name, windows.GENERIC_READ, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil,
		windows.OPEN_EXISTING, 0, 0)
	if err != nil {
		return 0, fmt.Errorf("stdin: %w", err)
	}
	return handle, nil
}

func envKey(entry string) string {
	key, _, _ := strings.Cut(entry, "=")
	return strings.ToUpper(key)
}
