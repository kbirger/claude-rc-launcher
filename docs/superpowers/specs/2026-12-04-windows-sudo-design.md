# Sudo approval on Windows nodes: design

Status: draft for the owner's review, 2026-12-04. Some parts wait for the spike on KIRSTATION4. They are marked "Waits for the spike".

## Intent

A session on a Windows node must be able to run one command with administrator rights after the owner approves that exact command on the phone. The guarantees are the ones of the Linux design (`2026-12-02-sudo-approval-design.md`): the hub carries the request and the answer, but it cannot forge, widen or reuse an approval.

Today a Windows node refuses sudo requests (`WinInstances.ts`: "sudo requests need a Linux node"). The owner wants the same feature on Windows nodes, for any command that writes to stdout and stderr.

## Words used here

The words of the Linux design apply: request, ticket, helper, sudo application. New words:

- Elevate service: the Windows service `claude-rc-elevate`. It runs `claude-rc-elevate.exe serve` as LocalSystem. It checks tickets and starts approved commands.
- Command line: the one string that Windows passes to a new process. Each program splits it into arguments by its own rules.
- Restricted session: a session that the node starts with a restricted copy of the service token (see `server/src/platform/windows/token.ts`). Its Administrators group is deny-only and its integrity level is Medium.

## Goals

- The goals and anti-goals of the Linux design hold on Windows without change.
- The approved command runs as SYSTEM, the Windows equivalent of root. It does not run as the session's account.
- The authentik page shows the exact program path and the exact command line that Windows receives.
- The same Go helper code checks tickets on Linux and on Windows.
- Sudo works on a Windows node whatever the rights of the node service account.

## Non-goals

- Stdin. The approved command gets the NUL device as stdin, as on Linux (`elevate/run.go`, `startApproved`). An exception with a warning on the page is a possible later change for both systems.
- Console handles. A session's tools give a command a disk file or pipes, never a console (spike result, see "Spike results"). The elevate service refuses a console with a clear message. A person who runs `claude-rc sudo` in a terminal redirects the output.
- `claude-rc sudo --script` on Windows in the first version. The agent can send `powershell -NoProfile -Command "<text>"` as a normal command. The page then shows the text in full.
- A run-as account other than SYSTEM.
- Windows sudo (`sudo.exe`) and gsudo. Both show a UAC prompt. A session runs in session 0, which has no desktop, and nobody who approves from a phone sees that screen. The authentik approval is the human check.
- Hardening of claude-rc and authentik stays out of scope, as on Linux.

## Anti-goals

The anti-goals of the Linux design apply. One more for Windows:

- The approved command reads configuration that a session can write, and that configuration changes what the command does. Examples are `HKCU\Software\Microsoft\Command Processor\AutoRun`, a PowerShell profile, `.gitconfig` and `.npmrc` in the session account's profile.

## Approaches considered

For the elevation step:

1. Windows sudo or gsudo. Rejected. Both need a UAC prompt, and session 0 has no desktop to show it. gsudo's credential cache also needs one prompt to start.
2. The node service starts the helper with its own full token. The helper checks the ticket. Rejected after review. The command then runs as the session's own account, with full rights. It reads the session account's HKCU hive and profile, which a restricted session can write. A compromised hub could set `cmd.exe` AutoRun or a PowerShell profile, and every approved command would run hidden code. It also works only when the service account is an administrator.
3. A separate elevate service that runs as LocalSystem (chosen by the owner, 2026-12-04). The command runs as SYSTEM, with the SYSTEM profile and registry hive. A session cannot write those. The node service has no part in the run step. The costs are a second Windows service, a bug in the service runs as SYSTEM, and commands do not see the session account's per-user tools and settings.

For the command form:

- a. Keep the argument list of the Linux request and join it with the standard quoting rules. Rejected. `cmd.exe`, batch files and some other programs split the command line by their own rules. The approved list `cmd /c echo a&calc` would show `a&calc` as one argument, and `cmd.exe` would run `calc`.
- b. The Windows request carries the exact program path and the exact command line (chosen by the owner, 2026-12-04). The page shows both strings. The elevate service passes both to `CreateProcess` without a change.

For the stdin question, the owner kept stdin closed (2026-12-04).

## Design

### Overview

```
session (restricted, Medium)                      node service           hub        authentik
  claude-rc sudo -- <argv...>
    claude-rc-elevate.exe request -- <argv...>  -> v2 request (base64url)
    control pipe: {op: "sudo", nonce}          ->  SudoBroker        ->  pending -> push, link
                                                                                    owner taps passkey
    <- ticket                                  <-  SudoBroker        <-  callback, code exchange
    \\.\pipe\claude-rc-elevate: {ticket, stdout, stderr}
                                       -> elevate service (LocalSystem)
                                          checks caller, ticket, paths, claims rand, audit
                                          starts the command as SYSTEM with the session's stdout and stderr
    <- exit code
```

The approval half is the Linux flow without change. Only the request form and the run step differ.

### The request (version 2)

`claude-rc-elevate.exe request -- <argv...>` builds the request, as on Linux. The session runs it as its own account. It:

1. reads `elevate.json` (see "Node files"),
2. resolves `argv[0]` with the fixed `PATH` of the configuration. It uses the extensions in `.exe` only, and it refuses a name that it cannot find,
3. refuses a program whose name ends in `.bat` or `.cmd`. `CreateProcess` runs those through `cmd.exe` without saying so. To run a batch file, the agent names `cmd.exe` and the page shows the full line,
4. joins the resolved program path and `argv[1:]` into one command line with the standard C runtime quoting rules (Go `syscall.EscapeArg`). The program path is the first token,
5. takes the session account from its own token,
6. adds the fixed run-as value, the fixed folder, 16 random bytes and an expiry (default 300 seconds, at most 600),
7. prints the request in canonical form as base64url without padding.

The canonical form is JSON with these keys in this order: `v`, `node`, `user`, `runas`, `cwd`, `prog`, `cmdline`, `rand`, `exp`. `v` is `2`. `runas` is `SYSTEM`. `cwd` is the `System32` folder of the Windows installation, for example `C:\Windows\System32`. `user` is the session account as `COMPUTER\name`. The other rules of the Linux form apply: no spaces, Go's string escapes, and at most 5632 bytes.

The joined command line exists only to make the request. The ticket binds the string, and the page shows the string. The elevate service never joins or splits it again.

The Linux helper accepts only version 1. The Windows helper accepts only version 2. In Go, version 2 is a second request type with its own canonical encoder and decoder, and build tags choose which type each system accepts. The ticket checks that do not depend on the form stay shared.

The hub and the node treat the request as an opaque base64url string today (`SudoBroker`, the hub sudo service and the CLI's `nonceOf` do not read its fields). They need no change for version 2.

### What the authentik page shows

The three expressions in `server/src/authentik/expressions/` (`show.py`, `check.py`, `validate.py`) accept both key sets: version 1 with `argv`, version 2 with `prog` and `cmdline`. For version 2, `show.py` shows:

- Run as: `SYSTEM (administrator)`,
- Node, Asked by, Folder and Expires in, as for version 1,
- Program: the `prog` string,
- Command line: the `cmdline` string. A command line with a newline, or longer than 256 bytes, shows as a block of numbered lines with its size and SHA-256, as a long argument does today. Non-ASCII characters show as marked escapes, as today.

The release carries the new expressions. The node update applies the authentik blueprint on the authentik host (see the memory of PR #62), so no manual authentik step is needed.

### The run step

`claude-rc sudo` gets the ticket from the node as on Linux, and it checks that the ticket's nonce is its own request. Then it connects to `\\.\pipe\claude-rc-elevate` and sends one JSON line: the ticket and the handle values of its stdout and stderr (from `GetStdHandle`, through `bun:ffi`). It waits for one answer line with the exit code or an error.

The elevate service handles one connection like this. It stops at the first failure and sends the error text back.

1. It gets the client's process id with `GetNamedPipeClientProcessId`. It never takes a process id from the message.
2. It opens the client process and reads the account of its token. The account must be one of the session accounts in `elevate.json`. This replaces the `SUDO_USER` and `SUDO_UID` check of Linux: Windows, not the caller, names the caller.
3. It checks the ticket with the shared `CheckTicket` code. Checks 1 to 6, 8 and 10 of the Linux design are the same. Check 7 becomes: `v` is `2`, `node` is the configured node name, `user` is the account from step 2, and `runas` is `SYSTEM`. Check 9 becomes: `prog` is an absolute path to an existing `.exe` file, and `cwd` equals the fixed folder.
4. It applies the path rule (next section) to the program and the folder.
5. It copies the client's stdout and stderr handles into itself with `DuplicateHandle`. It refuses a handle for which `GetConsoleMode` succeeds, because a console is not supported (see "Non-goals"). `GetFileType` alone is not enough: the NUL device also reports a character device.
6. It claims `rand` in the used-number store under a file lock.
7. It writes the audit record to the Windows Event Log. Without the record, the command does not run.
8. It creates a job object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`. It starts the command suspended with `CreateProcess`: `lpApplicationName` is `prog`, `lpCommandLine` is `cmdline` unchanged, the folder is `cwd`, the environment is the fixed block (see "Environment"), stdin is the NUL device, stdout and stderr are the copied handles. A `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` holds only those three handles, so the command inherits nothing else. It puts the process in the job and resumes it.
9. It closes its own copies of the handles. It waits for the command or the client, whichever ends first. If the client ends first, it closes the job, and Windows ends the command and its children. The spike showed that a child outlives its client without this step.
10. It sends the exit code of the command and closes the connection.

The ticket holds the command. The message from the client holds only the ticket and two handle values. The service never reads a program, an argument or a process id from the message.

### The path rule

The rule is the Windows form of `rootOnly` in `elevate/paths.go`:

- The service resolves every link and junction of `prog` and `cwd` to the final path, and it uses the final path for the checks and for `CreateProcess`.
- For the file and every folder above it, the owner is SYSTEM, Administrators or TrustedInstaller.
- For the file and every folder above it, no access entry that allows write, append, delete, `WRITE_DAC` or `WRITE_OWNER` names another account. The session account is "another account", although it is an administrator, because a restricted session still has its user SID. Entries that are inherit-only do not count. `CREATOR OWNER` counts as another account.

The same rule applies to every folder of the fixed `PATH` in `elevate.json`. The service checks them at start and refuses to serve if one fails. A program in an admin-only folder loads DLLs from its own folder and from `PATH`, so a writable folder there would let a session plant a DLL.

The effect is that a program under `C:\Program Files` or `C:\Windows` passes. A program under the session account's profile is refused, as it is on Linux for a folder that a user can write.

### Environment

The command gets a fixed environment block and nothing from the client or the service:

- `SystemRoot`, `windir`, `SystemDrive`, `ComSpec`, `PATHEXT`, `ProgramData`, `ProgramFiles`, `ProgramFiles(x86)`, `ProgramW6432`, `CommonProgramFiles` and the other standard system folders, from the registry of the machine,
- `PATH` from `elevate.json`,
- `USERPROFILE`, `APPDATA` and `LOCALAPPDATA` of the SYSTEM profile (`%SystemRoot%\System32\config\systemprofile`),
- `TEMP` and `TMP` in a folder that only SYSTEM and Administrators can write. `C:\Windows\Temp` does not qualify, because users can create files there. The builder picks the folder (see "Left to the builder").

### Node files

The Windows install puts these files in place. Only SYSTEM and Administrators can write any of them.

- `C:\Program Files\claude-rc\bin\claude-rc-elevate.exe`. The folder `bin` already has an explicit ACL for SYSTEM and Administrators, and it is on the `PATH`, so a session finds the helper for `request` mode.
- `C:\ProgramData\claude-rc-elevate\elevate.json`, with the keys of the Linux file plus the session accounts (name and SID). It holds no secret.
- `C:\ProgramData\claude-rc-elevate\used\`, the used-number store.

The folder `C:\ProgramData\claude-rc-elevate` has a protected access list with SYSTEM and Administrators. The session accounts also get read access to the folder and to `elevate.json`, because `request` mode runs as the session and reads the node name and `PATH` there. A restricted session has Administrators as deny-only, so it cannot use the Administrators entry. `used\` gets no session access. It is not under `C:\ProgramData\claude-rc-launcher`, because that folder grants the node service account, and a restricted session has that account's SID.

The service `claude-rc-elevate` runs as LocalSystem and starts automatically. The pipe `\\.\pipe\claude-rc-elevate`:

- has a protected access list: SYSTEM full control, read and write for each session account SID in `elevate.json`, nothing else,
- is created with `FILE_FLAG_FIRST_PIPE_INSTANCE`, so the service fails at start if another process holds the name,
- rejects remote clients (`PIPE_REJECT_REMOTE_CLIENTS`),
- serves a fixed number of connections at once (the builder picks the number). A new connection must send its line within 5 seconds.

The install also registers the Event Log source `claude-rc-elevate` in the Application log.

### Node service changes

The node service has no part in the run step. It gets only the approval half, which Linux already has:

- `WinSshControl` gets the `sudo` operation of `LinuxSshControl`, and the Windows platform wires `SudoBroker` in.
- `WinInstances` accepts the `sudoRequests` setting when the elevate service is installed and running, and refuses it with a clear reason otherwise. It no longer depends on the platform name.

### The CLI

`cli/src/sudocmd.ts` changes:

- The Linux-only refusal goes. On Windows, `claude-rc sudo` uses the helper in `bin`.
- On Windows, the check before the request (`canRunHelper`) asks whether the elevate pipe exists, instead of `sudo -n -l`.
- On Windows, the run step (`runSudo`) is the pipe exchange of "The run step". The exit code of the command becomes the exit code of `claude-rc sudo`.
- `--script` and `--runas` are refused on Windows with a clear message.

### Install and update

- `deploy/windows/install.ps1` gets the sudo flags of `install-binary.sh`: `-Sudo`, `-SudoIssuer`, `-SudoClientId`, `-SudoApprover` (repeatable), `-SudoKeyFingerprint` or `-SudoKeyFile`. The session account is the service account. It installs the helper, writes `elevate.json` and the folder ACLs, registers the Event Log source and the service, and starts it. The key fingerprint is confirmed as on Linux.
- The node update updates the helper when it can: it stops the elevate service, swaps the binary, starts the service, and puts the old binary back if the service does not start. This needs administrator rights. A node service account without them leaves the helper as it was, and the update report says so, as it does today for the client.
- CI builds `windows/amd64` of the helper with `CGO_ENABLED=0`, runs `go vet` and `go test` for Windows, and adds the binary to the release assets and `SHA256SUMS`.

### Go dependencies

The Linux helper uses the standard library only (owner's decision, 2026-12-02). On Windows, the elevate service needs these Win32 parts:

- the service control dispatcher,
- security descriptors and access lists, for the pipe, the folders and the path rule,
- `GetNamedPipeClientProcessId`, `OpenProcessToken` and account lookups,
- `DuplicateHandle`, job objects and `CreateProcess` with an attribute list,
- `LockFileEx`,
- `ReportEvent`.

The standard library has none of these as ready functions. This is an open question for the owner (see "Open questions").

### The agent skill

The `sudo-access` skill gets a Windows part:

- the command runs as SYSTEM in `System32`, without the session account's tools and settings,
- the page shows the exact command line,
- stdin is closed, and output goes to the session as usual,
- a batch file needs `cmd.exe /c`, and a script needs `powershell -NoProfile -Command`,
- the program must be in a folder that only administrators can write.

### Audit

The three records of Linux exist on Windows too. The node record is an Event Log entry in the Application log with the same fields as the Linux syslog line. An administrator can change the Event Log. Shipping it to a separate server is out of scope, as on Linux.

### Tests

- Go: the shared vectors get version 2 cases: a valid request, a missing or extra key, a `.bat` program, a relative program, a wrong `runas`, a wrong folder, and non-canonical JSON. The command-line join gets its own table of cases, including spaces, quotes, trailing backslashes and empty arguments.
- Go on a Windows CI runner: the path rule against folders with known access lists, the environment block, the job kill when the client ends, and the stdout and stderr copy with files and pipes. A test that needs LocalSystem runs only where the test has that right.
- TypeScript: `show.py`, `check.py` and `validate.py` with version 2 requests, the CLI on Windows with a fake pipe, and the `WinInstances` setting check.
- End to end: the authentik harness gets a version 2 case, with the page text checked for the program and the command line.
- By hand on KIRSTATION4: install, one approved command, a refused ticket, a reused ticket, a client killed during a long command, and a command whose program is in the user profile (refused).

## Spike results

The spike ran on KIRSTATION4 on 2026-12-04, in the session "sudo spike".

- A session of the node runs in session 0, as `kirstation4\kir`, at Medium integrity, with Administrators deny-only and only `SeChangeNotifyPrivilege`.
- `sudo.exe` is present but not enabled. gsudo is on the `PATH`. Neither ran.
- A server process copied a client's stdin, stdout and stderr with `DuplicateHandle` after `GetNamedPipeClientProcessId`, and started a child with them. Disk files and pipes worked in both directions. The exit code came back. A pipe server with a full token needs an explicit access list for the session account, because the client's Administrators group is deny-only.
- A child outlives its client. The server must end it.
- A console needs `AttachConsole` in the same Windows session. This design does not support a console.
- Commands that an agent starts through its Bash or PowerShell tool have no console. Stdin is NUL. Stdout and stderr are one shared disk file. A pipeline in the command gives pipes.

Waits for the spike: every test above used a server at Medium integrity. The test with a high-integrity server, in the "(admin)" session "elevated-spike2", is still running. It answers whether `OpenProcess(PROCESS_DUP_HANDLE)` works from a higher level on a restricted client. A LocalSystem server is a different case again. The first hand test of the elevate service covers it.

## Known limits

- On a node whose service account is an administrator, the hub can start an "(admin)" session, which has full rights without an approval. This is the Windows form of the Linux limit "the hub can start a session as root". Out of scope, as on Linux.
- A bug in the elevate service runs as SYSTEM.
- A process of a session account can take the pipe name if the elevate service is not running. It then receives tickets. A ticket runs only its approved command once, so the process can only delay or drop approved commands. The service refuses to start while another process holds the name.
- Any process of a session account can send a ticket before `claude-rc sudo` does. It runs only the approved command, once. Linux has the same race.
- The approved command does not see the session account's per-user tools and settings.
- File contents are not bound, as on Linux.

## Calls made by the author (not yet agreed)

- The helper builds the version 2 request, so the join rule exists only in Go.
- `runas` stays in the key set with the fixed value `SYSTEM`, so the page and the audit name the account.
- The folder is always `System32`, as it is always `/` on Linux.
- `.exe` is the only program extension. `.com` is left out.
- The helper is in `bin`, next to the client. The configuration and the used-number store are in `C:\ProgramData\claude-rc-elevate`.
- The elevate service refuses console handles instead of attaching to the console.
- `--script` and `--runas` are refused on Windows in the first version.
- `sudoRequests` on Windows needs a running elevate service, not an administrator service account.

## Open questions

- Go dependencies for the Win32 parts: the standard library only, with hand-written `syscall` calls, or `golang.org/x/sys/windows` (maintained by the Go team, outside the standard library).

## Left to the builder

- The JSON names of the pipe messages and the error texts.
- The number of connections that the elevate service serves at once.
- The SYSTEM temp folder.
- How the CLI reads its handle values through `bun:ffi`.
- The Event Log event ids.
- The names of the new `install.ps1` parameters, if the ones above clash with existing ones.
