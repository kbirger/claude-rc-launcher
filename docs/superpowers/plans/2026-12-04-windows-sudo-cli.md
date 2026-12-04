# Windows sudo, CLI model: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **Status:** written for comparison with `2026-12-04-windows-sudo-tool.md`. The design is not approved. Do not execute this plan until the owner picks a model. The comparison is in `2026-12-04-windows-sudo-comparison.md`.

**Goal:** A session on a Windows node runs `claude-rc sudo -- <argv>`, the owner approves the exact program and command line on the authentik page, and a LocalSystem elevate service runs it as SYSTEM with the session's stdout and stderr.

**Architecture:** The approval half is the Linux flow: helper `request` mode, control pipe `sudo` op, `SudoBroker`, hub, authentik. A new version 2 request carries `prog` and `cmdline`. A new Windows service, `claude-rc-elevate.exe serve`, checks the ticket and starts the command with handles that it copies from the client with `DuplicateHandle`.

**Tech Stack:** Go (helper and service, `golang.org/x/sys/windows`), Bun and TypeScript (node, CLI), Python expressions in authentik, PowerShell (`install.ps1`), GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-04-windows-sudo-design.md`

## Global Constraints

- The Linux helper keeps accepting only version 1. The Windows helper accepts only version 2. Shared ticket code has no build tag.
- Request limit: 5632 bytes canonical JSON. Expiry default 300 s, at most 600 s.
- `runas` is the fixed string `SYSTEM`. `cwd` is the System32 folder of the machine.
- Program extension: `.exe` only. `.bat` and `.cmd` are refused.
- Stdin of the command is the NUL device. A console handle is refused.
- Pipe name `\\.\pipe\claude-rc-elevate`. Service name `claude-rc-elevate`. Event Log source `claude-rc-elevate` in the Application log.
- Files: `C:\Program Files\claude-rc\bin\claude-rc-elevate.exe`, `C:\ProgramData\claude-rc-elevate\elevate.json`, `C:\ProgramData\claude-rc-elevate\used\`.
- Go dependency: ASSUMPTION `golang.org/x/sys/windows`, pending the owner's decision (spec "Open questions"). If the owner picks the standard library, tasks C1 and E1 to E6 replace each `windows.X` call with a hand-written `syscall` binding.
- Server code follows `server/CLAUDE.md`: Windows-only code in `server/src/platform/windows/`, the feature holds the interface.
- Commit footers: a change to `install.ps1` that needs an install step on existing nodes gets a `MANUAL-UPDATE-NODE:` footer with every step.
- Before each commit: `bun run test`, `bun run typecheck`, `bun run lint`, and in `elevate/`: `go vet ./...`, `go test ./...`, `GOOS=windows go vet ./...`.

## Review Focus

1. A restricted session must read `elevate.json` in `request` mode, but the spec gives the folder SYSTEM and Administrators only. Expected: `request` works for a session account. Pinned in task I1 (read access for session SIDs on the folder and `elevate.json`, not on `used\`).
2. The agent runs `claude-rc sudo` with output to a disk file that the Bash tool shares for stdout and stderr. Expected: both handle values copy, and the output keeps its order. Pinned in task E6 (same handle value for both streams).
3. The client is killed while the owner has not approved yet. Expected: nothing runs later, and the ticket stays unused. Pinned in task F1 (abort before the pipe exchange).
4. A program path with spaces (`C:\Program Files\Git\cmd\git.exe`). Expected: the command line quotes it, and the page shows it. Pinned in task C3.
5. The elevate service is stopped while `sudoRequests` is on. Expected: `claude-rc sudo` fails before the request with "sudo requests are not set up on this node", and the setting shows the reason. Pinned in tasks C6 and F1.

---

## Phase 1: Shared core

### Task C1: Go helper split by platform

**Files:**
- Create: `elevate/run_linux.go` (move `runMode`, `startApproved`, `creds`, `credentials`, `lookupShell`, `buildEnv`, `audit` from `run.go`), `elevate/main_linux.go`, `elevate/main_windows.go`, `elevate/lock_linux.go`, `elevate/lock_windows.go`, `elevate/owner_linux.go`, `elevate/owner_windows.go`
- Modify: `elevate/run.go` (keeps `auditLine`, `tokenSubject`, `resolveProgram`, `isExecutable`), `elevate/main.go` (keeps `usage`, `fail`, `requestMode` dispatch through `platformModes`), `elevate/used.go` (lock through `lockFile`), `elevate/config.go` (owner check through `checkConfigOwner`), `elevate/paths.go` (`osLstat` moves to `owner_linux.go`), `elevate/go.mod` (add `golang.org/x/sys`), `.github/workflows/ci.yml` (the `windows` job gets `actions/setup-go` and runs `go vet ./...` and `go test ./...` in `elevate/`, so the Windows Go tests of later tasks run in CI)
- Test: existing `elevate/*_test.go`; tests that use Linux calls get `//go:build linux`

**Interfaces:**
- Produces: `func lockFile(f *os.File) (unlock func(), err error)`, `func checkConfigOwner(fi os.FileInfo) error`, `var platformModes map[string]func(args []string, stdout, stderr io.Writer) int` (Linux: `run`; Windows: `serve`, empty until E4).

- [ ] **Step 1:** Run `GOOS=windows go vet ./...` in `elevate/`. Expected: FAIL (`syscall.Flock`, `syscall.Stat_t`, `log/syslog`).
- [ ] **Step 2:** Move the code as listed. No behavior change on Linux.
- [ ] **Step 3:** Run `go test ./...` and `GOOS=windows go vet ./...`. Expected: both PASS.
- [ ] **Step 4:** Commit `refactor(elevate): split the helper by platform`.

### Task C2: Shared token check

**Files:**
- Modify: `elevate/ticket.go`
- Test: `elevate/ticket_test.go`

**Interfaces:**
- Produces: `func verifyToken(token string, cfg Config, now time.Time) (nonce []byte, iat int64, err error)` runs checks 1 to 6 and returns the decoded nonce bytes. `CheckTicket` calls it, then checks 7 to 9 for version 1.

- [ ] **Step 1:** Add `TestVerifyTokenReturnsNonce`: a token from the existing test signer, nonce `base64url(canonical v1 request)`. Assert the bytes equal the canonical request and `iat` equals the signed value.
- [ ] **Step 2:** Run `go test -run TestVerifyToken ./...`. Expected: FAIL, `verifyToken` undefined.
- [ ] **Step 3:** Extract `verifyToken` from `CheckTicket`. Error texts stay the same.
- [ ] **Step 4:** Run `go test ./...`. Expected: PASS, all old ticket vectors unchanged.
- [ ] **Step 5:** Commit `refactor(elevate): share the token checks between request versions`.

### Task C3: Request version 2

**Files:**
- Create: `elevate/request_v2.go` (no build tag), `elevate/cmdline_windows.go`, `elevate/ticket_v2.go` (no build tag)
- Modify: `elevate/main.go` (`requestMode` builds v2 on Windows)
- Test: `elevate/request_v2_test.go`, `elevate/cmdline_windows_test.go`, `elevate/ticket_v2_test.go`

**Interfaces:**
- Produces:
  - `type RequestV2 struct { V int; Node, User, Runas, Cwd, Prog, Cmdline, Rand string; Exp int64 }`, JSON keys in order `v`, `node`, `user`, `runas`, `cwd`, `prog`, `cmdline`, `rand`, `exp`.
  - `func EncodeRequestV2(r RequestV2) ([]byte, error)`, `func DecodeRequestV2(b []byte) (RequestV2, error)` (canonical, unknown keys refused, 5632-byte limit), `func (r RequestV2) Validate(now time.Time) error`.
  - `func joinCommandLine(prog string, args []string) string` (Windows only, `syscall.EscapeArg` on each part).
  - `func CheckTicketV2(token string, cfg Config, caller Caller, now time.Time) (RequestV2, error)`: `verifyToken`, then `v` is 2, `node`, `user` equals `caller.User`, `runas` is `SYSTEM`, exp rules, `Validate`. File checks are not in it (E3 runs them).

- [ ] **Step 1:** Write `TestRequestV2Canonical` (round trip of a valid request equals the input bytes), `TestRequestV2Refuses` with cases: missing `cmdline`, extra key `argv`, `v` 1, `prog` relative (`git.exe`), `prog` ending `.bat`, `prog` ending `.CMD`, `runas` `kir`, non-canonical spacing, 5633 bytes.
- [ ] **Step 2:** Write `TestJoinCommandLine` (Windows build): `["C:\Program Files\Git\cmd\git.exe", "status"]` gives `"C:\Program Files\Git\cmd\git.exe" status`. Also: an empty argument gives `""`, `a"b` gives `"a\"b"`, a trailing backslash with a space gives `"a b\\"`.
- [ ] **Step 3:** Write `TestCheckTicketV2` cases: valid, user mismatch (`ticket: user is not the sudo user`), `runas` not SYSTEM, v1 nonce (`ticket: version is not 2`).
- [ ] **Step 4:** Run `go test ./...` (Linux) and the Windows CI job. Expected: FAIL, undefined names.
- [ ] **Step 5:** Implement. On Windows, `requestMode` resolves `argv[0]` with `cfg.Path` and the `.exe` extension only, refuses `.bat` and `.cmd`, takes `User` from the process token as `COMPUTER\name`, sets `Cwd` to `windows.GetSystemDirectory()`, and prints `base64url(EncodeRequestV2(...))`.
- [ ] **Step 6:** Run the tests. Expected: PASS.
- [ ] **Step 7:** Commit `feat(elevate): request version 2 with program and command line`.

### Task C4: Expressions accept version 2

**Files:**
- Modify: `server/src/authentik/expressions/show.py`, `check.py`, `validate.py`
- Test: `server/test/authentik/expressions.test.ts`, `server/test/authentik/sudo.test.ts`

**Interfaces:**
- Consumes: the v2 key set of C3.

- [ ] **Step 1:** Add tests: `check.py` and `validate.py` accept a v2 nonce with keys `{"v","node","user","runas","cwd","prog","cmdline","rand","exp"}` and `v` 2, and refuse a mix of v1 and v2 keys. `show.py` for v2 shows `Run as: SYSTEM (administrator)`, `Program: C:\Program Files\Git\cmd\git.exe`, and `Command line:` with the exact string. A command line over 256 bytes shows as numbered lines with its size and SHA-256.
- [ ] **Step 2:** Run `bun test server/test/authentik`. Expected: FAIL.
- [ ] **Step 3:** Implement. Choose the key set by `v`.
- [ ] **Step 4:** Run the tests. Expected: PASS. Run the blueprint tests too (`blueprint.test.ts`).
- [ ] **Step 5:** Commit `feat(authentik): show version 2 sudo requests`.

### Task C5: Sudo op on the Windows control pipe

**Files:**
- Modify: `server/src/platform/windows/WinSshControl.ts`, `server/src/platform/windows/ssh.ts` (`issueEnv`), `cli/src/sshcmd.ts` (`askControlTwice` over a pipe)
- Test: `server/test/platform/windows/WinSshControl.test.ts`, `cli/test/sshcmd.test.ts`

**Interfaces:**
- Consumes: the `sudo` option type of `LinuxSshControl` (`sudo(input: { instanceId: string; nonce: string; reason?: string }, onLink: (link: string) => void, signal: AbortSignal): Promise<{ token: string }>`).
- Produces:
  - `WinSshControl.register(instanceId: string, allow: { ssh: boolean; sudo: boolean }): string`.
  - `WinSshControlOptions.sudo?` with the type above.
  - A handler can write more than one line: `type Handler = (instanceId: string, message: Record<string, unknown>, reply: Reply) => Promise<Record<string, unknown>>` with `Reply { write(answer: Record<string, unknown>): void; endAfterAnswer(): void; signal: AbortSignal }`.
  - `issueEnv` adds `CLAUDE_RC_CONTROL_ALLOW` (`ssh`, `sudo`, or both, comma-separated), as `unit.ts` does on Linux.
  - `askControlTwice(control: string, message: object, onFirst: (first: Record<string, unknown>) => void, token?: string)`.

- [ ] **Step 1:** Add tests: op `sudo` with `allow.sudo` false answers `sudo requests are off for this instance`. With it on, the pipe gets `{ok:true, link}` then `{ok:true, token}` and the connection ends. A missing `nonce` answers `nonce is required`. A client that disconnects aborts the `signal`. An `ssh` op of an instance with only `sudo` allowed answers the SSH-off error.
- [ ] **Step 2:** Add a CLI test: `askControlTwice` against a fake pipe server returns the second line and calls `onFirst` with the link.
- [ ] **Step 3:** Run `bun test server/test/platform/windows/WinSshControl.test.ts cli/test/sshcmd.test.ts`. Expected: FAIL.
- [ ] **Step 4:** Implement. Port the `sudo` handler of `LinuxSshControl` unchanged. Keep `MAX_PENDING` 4.
- [ ] **Step 5:** Run the tests. Expected: PASS.
- [ ] **Step 6:** Commit `feat(windows): sudo op on the control pipe`.

### Task C6: SudoBroker on Windows and the setting gate

**Files:**
- Create: `server/src/platform/windows/WinElevateStatus.ts`
- Modify: `server/src/sudo/node/types.ts` (interface), `server/src/sudo/index.ts`, `server/src/platform/windows/ssh.ts` (wire `SudoBroker`, token for sudo-only instances), `server/src/platform/windows/WinInstances.ts:126` (gate), `server/src/platform/driver.ts`
- Test: `server/test/platform/windows/ssh.win.test.ts`, `server/test/platform/windows/WinInstances.test.ts`, `server/test/platform/windows/WinElevateStatus.test.ts`

**Interfaces:**
- Produces: `interface ElevateServiceStatus { refusal(): Promise<string | undefined> }` in `server/src/sudo/node/types.ts`. `WinElevateStatus` runs `sc.exe query claude-rc-elevate` and answers `undefined` for `STATE : 4 RUNNING`, else `sudo requests need the claude-rc-elevate service; install it with install.ps1 -Sudo`. `WinInstances` takes `sudoGate: ElevateServiceStatus`.

- [ ] **Step 1:** Tests: `WinInstances` rejects `sudoRequests: true` with the gate's text when the gate refuses, and accepts it when the gate answers `undefined`. `WinElevateStatus` parses a running, a stopped and a missing service (`sc.exe` exit 1060). The Windows ssh wiring gives a token to an instance with only `sudoRequests` on, and its sudo request reaches `SudoBroker.request`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement. The text `sudo requests need a Linux node` goes away.
- [ ] **Step 4:** Run the tests. Expected: PASS. Run `bun test server/test/platform-boundary.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(windows): sudo requests when the elevate service runs`.

## Phase 2: Elevate service

### Task E1: Windows configuration and caller

**Files:**
- Modify: `elevate/config.go` (`Accounts`), `elevate/owner_windows.go`
- Create: `elevate/caller_windows.go`
- Test: `elevate/config_test.go`, `elevate/caller_windows_test.go`

**Interfaces:**
- Produces: `type Account struct { Name string `json:"name"`; SID string `json:"sid"` }`, `Config.Accounts []Account `json:"accounts,omitempty"``, `Caller.SID string`. `func callerFromPipe(h windows.Handle, accounts []Account) (Caller, error)`: `GetNamedPipeClientProcessId`, `OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION)`, `OpenProcessToken`, token user SID. The SID must match an account. `Caller.User` is that account's `Name`.

- [ ] **Step 1:** Tests: `LoadConfig` on Windows refuses a file whose owner is not SYSTEM or Administrators, and refuses `accounts` with an empty SID. `callerFromPipe` against an in-test pipe returns the test process's account when it is listed, and `caller: account is not a session account` when it is not.
- [ ] **Step 2:** Run on the Windows CI job. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat(elevate): Windows configuration and pipe caller`.

### Task E2: Path rule on Windows

**Files:**
- Create: `elevate/acl_windows.go`
- Test: `elevate/acl_windows_test.go`

**Interfaces:**
- Produces: `func adminOnly(path string, read func(string) (aclInfo, error)) error` and `type aclInfo struct { Owner string; Writers []string }` (SIDs). `func checkPathFolders(path string) error` for every `cfg.Path` entry. Allowed owners and writers: `S-1-5-18`, `S-1-5-32-544`, `S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464`. Inherit-only entries do not count. `CREATOR OWNER` counts as another account. The final path comes from `GetFinalPathNameByHandle`.

- [ ] **Step 1:** Table test with a fake `read`: `C:\Windows\System32\cmd.exe` passes. A folder with an allow-write entry for `S-1-5-21-...-1001` fails with its path. A folder with an inherit-only write entry for that SID passes. `CREATOR OWNER` write fails. An owner of the user SID fails.
- [ ] **Step 2:** One real test: a temp folder that the test makes is refused.
- [ ] **Step 3:** Run. Expected: FAIL.
- [ ] **Step 4:** Implement with `windows.GetNamedSecurityInfo`.
- [ ] **Step 5:** Run. Expected: PASS.
- [ ] **Step 6:** Commit `feat(elevate): the admin-only path rule on Windows`.

### Task E3: Used store lock and Event Log

**Files:**
- Modify: `elevate/lock_windows.go`
- Create: `elevate/audit_windows.go`
- Test: `elevate/used_test.go` (runs on both), `elevate/audit_windows_test.go`

**Interfaces:**
- Produces: `lockFile` with `LockFileEx(LOCKFILE_EXCLUSIVE_LOCK)`. `func auditEvent(sub string, line string) error` with `ReportEvent`, source `claude-rc-elevate`, the text of `auditLine` for v2 (`prog`, `cmdline`). A failure stops the run.

- [ ] **Step 1:** Tests: two goroutines claim the same `rand`; one gets `ticket: request was used`. `auditEvent` with an unregistered source returns an error.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat(elevate): lock and audit on Windows`.

### Task E4: Pipe server and service skeleton

**Files:**
- Create: `elevate/serve_windows.go`, `elevate/service_windows.go`
- Test: `elevate/serve_windows_test.go`

**Interfaces:**
- Produces: `func serve(ctx context.Context, cfg Config, handle func(conn *pipeConn) error) error`. The pipe has SDDL `D:P(A;;GA;;;SY)` plus `(A;;GRGW;;;<sid>)` for each account, `FILE_FLAG_FIRST_PIPE_INSTANCE`, `PIPE_REJECT_REMOTE_CLIENTS`, at most 4 connections at once, and a 5-second limit for the first line of 16 KiB at most. `platformModes["serve"]` runs it under `svc.Run` when started by the service manager and in the foreground otherwise.

- [ ] **Step 1:** Tests: a second `serve` on the same name fails at start. A client that sends nothing is closed after 5 s. A line over 16 KiB is closed. A fifth connection waits until one ends.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat(elevate): the elevate pipe server`.

### Task E5: Job object and client death

**Files:**
- Create: `elevate/job_windows.go`
- Test: `elevate/job_windows_test.go`

**Interfaces:**
- Produces: `func startInJob(app, cmdline, cwd string, env []string, stdin, stdout, stderr windows.Handle) (*jobProcess, error)` with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, `CREATE_SUSPENDED`, `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` of the three handles, and the environment of the spec. `func (p *jobProcess) wait(clientGone <-chan struct{}) (exit uint32, killed bool)`. `func fixedEnv(cfg Config) []string`.

- [ ] **Step 1:** Tests: a child that starts a grandchild (`cmd /c start /b ping -n 30 localhost`) is gone after `clientGone` closes. `fixedEnv` holds `PATH` from the config and no variable of the test process. The child inherits no handle other than the three (a marker handle made inheritable in the test is not open in the child).
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat(elevate): approved commands run in a job`.

### Task E6: Run step

**Files:**
- Create: `elevate/runwin_windows.go`
- Test: `elevate/runwin_windows_test.go`

**Interfaces:**
- Consumes: `callerFromPipe` (E1), `CheckTicketV2` (C3), `adminOnly` (E2), `UsedStore.Claim`, `auditEvent` (E3), `startInJob` (E5).
- Produces: `func handleRun(conn *pipeConn, cfg Config, now func() time.Time) error`. Message in: `{"ticket": string, "stdout": number, "stderr": number}`. Answer: `{"ok":true,"exit":n}` or `{"ok":false,"error":text}`. Order of the spec's run step, steps 1 to 10. `DuplicateHandle` from the client process (`PROCESS_DUP_HANDLE`) for both values. A handle for which `GetConsoleMode` succeeds is refused with `a console is not supported: redirect the output`.

- [ ] **Step 1:** Tests with a signed test ticket and a client process in the test: output to a file arrives. The same handle value for stdout and stderr works and keeps the order. A console handle is refused. A ticket for another user is refused before any copy. A reused ticket is refused. The exit code 3 of `cmd.exe /c exit 3` comes back.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat(elevate): run an approved command with the client's output`.

## Phase 3: Front end

### Task F1: `claude-rc sudo` on Windows

**Files:**
- Create: `cli/src/winelevate.ts`
- Modify: `cli/src/sudocmd.ts`
- Test: `cli/test/sudocmd.test.ts`, `cli/test/winelevate.test.ts`

**Interfaces:**
- Consumes: `askControlTwice` with token (C5), the run protocol (E6).
- Produces: `SudoDeps.runElevated?: (token: string) => Promise<number>`. `runElevatedWindows(token: string): Promise<number>`: reads the stdout and stderr handle values with `GetStdHandle(-11)` and `GetStdHandle(-12)` through `bun:ffi`, sends the line, returns `exit`, or throws `ExitError(error, 1)`. On Windows, `canRunHelper` runs `sc.exe query claude-rc-elevate`. The helper path is `join(dirname(process.execPath), "claude-rc-elevate.exe")`.

- [ ] **Step 1:** Tests with fake deps and `platform: "win32"`: the flow calls the helper, the control and `runElevated`, and returns its exit code. `--script` and `--runas` give exit 2 with `not supported on Windows`. A stopped service gives `sudo requests are not set up on this node` before any request. An abort of the control wait does not call `runElevated`.
- [ ] **Step 2:** Test `runElevatedWindows` against a fake pipe server: the line holds the token and two numbers, and an `{"ok":false}` answer becomes an `ExitError`.
- [ ] **Step 3:** Run. Expected: FAIL.
- [ ] **Step 4:** Implement. `LINUX_ONLY_MESSAGE` goes away.
- [ ] **Step 5:** Run. Expected: PASS.
- [ ] **Step 6:** Commit `feat(cli): claude-rc sudo on Windows nodes`.

### Task FS: Sudo skill on Windows

**Files:**
- Modify: `server/src/sudo/node/skill.ts` (Windows part), `server/src/platform/windows/ssh.ts` (`deployWindowsSkill` also deploys `sudo-access` when an instance has sudo on)
- Test: `server/test/sudo/node/skill.test.ts`, `server/test/platform/windows/ssh.win.test.ts`

**Interfaces:**
- Produces: `sudoSkill(platform: "linux" | "windows"): string`. `SUDO_SKILL` stays the Linux text.

- [ ] **Step 1:** Tests: the Windows text says SYSTEM, `System32`, exact command line, closed stdin, `cmd.exe /c` for a batch file, `powershell -NoProfile -Command` for a script, admin-only program folders. It does not mention `/dev/null`, `--script` or `--runas`. The Windows ssh wiring deploys `sudo-access` only when an instance has `sudoRequests` on.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat(sudo): the sudo skill on Windows nodes`.

## Phase 4: Install, update, CI

### Task I1: install.ps1 installs the elevate service

**Files:**
- Modify: `deploy/windows/install.ps1`, `docs/install.md`
- Test: `server/test/win-install.test.ts` (runs in `bun run test:win` on the Windows CI job)

**Interfaces:**
- Produces: parameters `-Sudo`, `-SudoIssuer`, `-SudoClientId`, `-SudoApprover` (repeatable), `-SudoKeyFingerprint` or `-SudoKeyFile`, `-ElevateBinary`. It writes `elevate.json` with `accounts` = the service account (name and SID) and `path` = the machine `PATH` folders that pass the path rule. Folder ACL: protected, SYSTEM and Administrators full control, read and execute for each session SID on the folder and on `elevate.json` only. `used\` gets no session access. It registers the Event Log source, creates the service as LocalSystem with automatic start, and starts it. `-Uninstall` removes all of it.

- [ ] **Step 1:** Tests in `win-install.test.ts`: the ACL of `used\` grants no session SID. `elevate.json` holds the account SID. A second run changes nothing. `-Uninstall` removes the service and the source.
- [ ] **Step 2:** Run on the Windows CI job. Expected: FAIL.
- [ ] **Step 3:** Implement. The key fingerprint is confirmed as on Linux.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat(windows): install.ps1 installs the elevate service` with a `MANUAL-UPDATE-NODE:` footer that gives the full `install.ps1 -Sudo ...` command.

### Task I2: Node update swaps the helper

**Files:**
- Modify: `server/src/platform/windows/update.ts`
- Test: `server/test/platform/windows/update.test.ts`

**Interfaces:**
- Produces: the update stops `claude-rc-elevate`, swaps the binary, starts it, and puts the old binary back when the start fails. Without administrator rights, the report says `Update the sudo helper by hand: run install.ps1 -Sudo in an elevated PowerShell`.

- [ ] **Step 1:** Tests with a fake service manager: success, start failure with rollback, no rights.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat(windows): the node update updates the elevate service`.

### Task I3: CI and release

**Files:**
- Modify: `scripts/ci/compile-binaries.sh` (`GOOS=windows GOARCH=amd64 CGO_ENABLED=0` build of `claude-rc-elevate.exe`), `scripts/ci/publish-release.sh` (asset and `SHA256SUMS`)
- Test: the CI run itself

- [ ] **Step 1:** Add the steps.
- [ ] **Step 2:** With the owner's OK to push, read the CI result of the branch. Expected: both jobs pass, and the dry-run release lists `claude-rc-elevate.exe`.
- [ ] **Step 3:** Commit `ci: build and test the Windows elevate helper`.

## Phase 5: Hand checks

### Task H1: KIRSTATION4

Not code. Run each check and write the result in the PR.

- [ ] Install with `install.ps1 -Sudo ...` in an elevated PowerShell.
- [ ] One approved command: `claude-rc sudo --reason test -- C:\Windows\System32\whoami.exe` prints `nt authority\system`.
- [ ] A refused ticket, a reused ticket, an expired request.
- [ ] A client killed during `ping -n 60 localhost`: the ping ends.
- [ ] A program in `C:\Users\kir\` is refused before the request.
- [ ] First run under LocalSystem: `DuplicateHandle` from a restricted client works. This is the open spike question of the spec.
