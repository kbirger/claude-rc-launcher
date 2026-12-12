# Windows sudo, tool model: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **Status:** written for comparison with `2026-12-04-windows-sudo-cli.md`. The design is not approved. Do not execute this plan until the owner picks a model. The comparison is in `2026-12-04-windows-sudo-comparison.md`. Tasks with the same id in both plans have the same text, except where a task says "Differs from the CLI plan".

**Goal:** A session on a Windows node calls the MCP tool `sudo` with a PowerShell script and a reason, the owner approves the exact script on the authentik page, and a LocalSystem elevate service runs it as SYSTEM in a fixed, empty work folder and returns the exit code and the output. The move of Linux to the same tool is in its own plan, `2026-12-04-linux-sudo-tool.md`.

**Architecture:** The approval half is the Linux flow: helper `request` mode, control pipe `sudo` op, `SudoBroker`, hub, authentik. A new version 2 request carries `shell` and `script`. A new Windows service, `claude-rc-elevate.exe serve`, checks the ticket, starts `powershell.exe -EncodedCommand` with pipes that it creates itself, and sends the output back. The tool server `claude-rc mcp` runs as the session account, asks for the approval, waits and returns the result.

**Tech Stack:** Go (helper and service, `golang.org/x/sys/windows`), Bun and TypeScript (node, CLI, tool server with `@modelcontextprotocol/sdk`), Python expressions in authentik, PowerShell (`install.ps1`), GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-04-sudo-tool-design.md`. It refers to `2026-12-04-windows-sudo-design.md` for the shared parts, so read both.

## Global Constraints

- The Linux helper keeps accepting only version 1. The Windows helper accepts only version 2. Shared ticket code has no build tag.
- Request limit: 5632 bytes canonical JSON. Expiry default 300 s, at most 600 s.
- `runas` is the fixed string `SYSTEM`. `cwd` is the work folder `C:\ProgramData\claude-rc-elevate\work`. `shell` is `powershell`.
- Interpreter: `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` with `-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand <base64 of UTF-16LE script>`.
- Stdin of the script is the NUL device. The environment adds `NoDefaultCurrentDirectoryInExePath=1`.
- Pipe name `\\.\pipe\claude-rc-elevate`. Service name `claude-rc-elevate`. Event Log source `claude-rc-elevate` in the Application log.
- Files: `C:\Program Files\claude-rc\bin\claude-rc-elevate.exe`, `C:\ProgramData\claude-rc-elevate\elevate.json`, `C:\ProgramData\claude-rc-elevate\used\`, `C:\ProgramData\claude-rc-elevate\work\`.
- Output encoding: the elevate service sends UTF-8 only. It converts the script's output from the OEM code page. The tool server does not decode code pages, because `TextDecoder` of Bun 1.4.4 refuses `ibm850` and `ibm437`.
- Tool: server name `claude-rc`, tool `sudo`, full name `mcp__claude-rc__sudo`, inputs `script` and `reason` (both required strings). Progress every 60 s. Each output stream keeps at most 1 MiB (head and tail).
- No streaming (owner, 2026-12-04).
- Go dependency: ASSUMPTION `golang.org/x/sys/windows`, pending the owner's decision (spec "Open questions"). If the owner picks the standard library, tasks C1 and E1 to E6 replace each `windows.X` call with a hand-written `syscall` binding.
- Server code follows `server/CLAUDE.md`: Windows-only code in `server/src/platform/windows/`, the feature holds the interface.
- Commit footers: a change to `install.ps1` that needs an install step on existing nodes gets a `MANUAL-UPDATE-NODE:` footer with every step.
- Before each commit: `bun run test`, `bun run typecheck`, `bun run lint`, and in `elevate/`: `go vet ./...`, `go test ./...`, `GOOS=windows go vet ./...`.

## Review Focus

1. A restricted session must read `elevate.json` in `request` mode, but the spec gives the folder SYSTEM and Administrators only. Expected: `request` works for a session account. Pinned in task I1 (read access for session SIDs on the folder and `elevate.json`, not on `used\`).
2. A script with non-ASCII text, quotes, `$` and backticks (for example `Write-Output "naïve `$x"`). Expected: the script that runs is byte for byte the approved one. Pinned in task C3 (`-EncodedCommand` round trip).
3. The session ends (the tool server dies) while the owner has not approved yet. Expected: nothing runs later, and the ticket stays unused. Pinned in task F2 (abort before the pipe exchange).
4. A script that prints more than 1 MiB, or prints nothing for 10 minutes. Expected: the result keeps the head and the tail with a dropped-byte count, and the call stays alive. Pinned in task F2.
5. The elevate service is stopped while `sudoRequests` is on. Expected: the tool answers "sudo requests are not set up on this node" before any request, and the setting shows the reason. Pinned in tasks C6 and F2.
6. Non-ASCII output. Windows PowerShell 5.1 with redirected output writes in the OEM code page, not UTF-8, so `Write-Output 'é'` would arrive garbled. Expected: the result shows `é`. Pinned in task E6 (the service converts each chunk from the code page `GetOEMCP()` to UTF-8 before it sends the chunk). Whether PowerShell progress output arrives on stderr as `#< CLIXML` text is a test in E6.
7. The tool server needs the control variables of the instance. Expected: an MCP server process of a Remote Control session inherits them. Spike S0 did not test this. Pinned in task S1, which runs before F2.
8. Sudo goes off for the last instance of an account. Expected: the MCP entry and the allow rule go away. Pinned in task F3 (`remove`).

---

## Phase 0: Spike

### Task S0: The tool model works in Remote Control sessions

Done on 2026-12-04 on KIRSTATION4 with Claude Code 2.1.336. Items 1 to 3 passed. Item 4 (the permission prompt in the default mode) has no answer yet and is a hand check in H1. The results are in the spec, section "Spike results". The steps below stay as the record of what ran.

### Task S1: The tool server gets the control variables

Not product code. Spike S0 did not test this. It needs the owner's OK first, because it writes to the `kir` account's Claude configuration. Run it before task F2. If it fails, stop and change the design: the tool server needs another way to find the control address and the token of its instance.

- [ ] **Step 1:** Write a throwaway stdio MCP server with one tool `env()` that returns the names (not the values) of its environment variables that start with `CLAUDE_RC_`. Install it with `claude mcp add --scope user rc-env -- bun <file>`.
- [ ] **Step 2:** In a new session of a launcher instance on KIRSTATION4 that has `sshAccess` on, call `env()`. Expected: the list holds `CLAUDE_RC_SSH_CONTROL` and every other variable that `issueEnv` in `server/src/platform/windows/ssh.ts` sets.
- [ ] **Step 3:** Remove the server (`claude mcp remove --scope user rc-env`). Write the result into the spec's "Spike results" section.

### Record of S0

- [x] **Step 1:** On KIRSTATION4, record `claude --version`. On each Linux node, record it too.
- [ ] **Step 2:** Write a throwaway stdio MCP server (scratchpad, about 40 lines with the SDK) with one tool `wait(seconds)` that sleeps and sends `notifications/progress` every 20 s when the request has a `progressToken`. Install it with `claude mcp add --scope user rc-spike -- bun <file>`.
- [ ] **Step 3:** In a new session of a `claude remote-control` instance, check that the tool is listed. Expected: `mcp__rc-spike__wait` is there.
- [ ] **Step 4:** Call `wait(150)`. Expected: after 2 minutes the call moves to the background, the agent can answer a message, and a task notification arrives at the end.
- [ ] **Step 5:** Do not change a launcher instance. Start `claude remote-control` by hand in a scratch folder, in a shell with `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT=60000`, and stop it after the test. In a session of it, call `wait(120)`. Expected: the call succeeds, which shows that a `progressToken` came and progress keeps the call alive. Log whether the token was present.
- [ ] **Step 6:** Note whether the first call asked for permission, then add `mcp__rc-spike__wait` to `~/.claude/settings.json` `permissions.allow` and check that a new session does not ask.
- [ ] **Step 7:** Remove the server (`claude mcp remove --scope user rc-spike`) and the rule.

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

Differs from the CLI plan: a script form instead of program and command line.

**Files:**
- Create: `elevate/request_v2.go` (no build tag), `elevate/pwsh.go` (no build tag), `elevate/ticket_v2.go` (no build tag)
- Modify: `elevate/main.go` (`requestMode` on Windows: `request --script` reads the script from stdin and builds v2)
- Test: `elevate/request_v2_test.go`, `elevate/pwsh_test.go`, `elevate/ticket_v2_test.go`

**Interfaces:**
- Produces:
  - `type RequestV2 struct { V int; Node, User, Runas, Cwd, Shell, Script, Rand string; Exp int64 }`, JSON keys in order `v`, `node`, `user`, `runas`, `cwd`, `shell`, `script`, `rand`, `exp`.
  - `func EncodeRequestV2(r RequestV2) ([]byte, error)`, `func DecodeRequestV2(b []byte) (RequestV2, error)` (canonical, unknown keys refused, 5632-byte limit), `func (r RequestV2) Validate(now time.Time) error` (`shell` is `powershell`, `script` not empty and valid UTF-8).
  - `func encodedCommand(script string) string` (base64 of the UTF-16LE bytes) and `func powershellCommandLine(script string) string` (the fixed flags of the Global Constraints, then `encodedCommand`).
  - `func CheckTicketV2(token string, cfg Config, caller Caller, now time.Time) (RequestV2, error)`: `verifyToken`, then `v` is 2, `node`, `user` equals `caller.User`, `runas` is `SYSTEM`, `cwd` equals `cfg.WorkDir`, exp rules, `Validate`.
  - `Config.WorkDir string `json:"workDir,omitempty"``.

- [ ] **Step 1:** Write `TestRequestV2Canonical` (round trip of a valid request equals the input bytes), `TestRequestV2Refuses` with cases: missing `script`, empty `script`, extra key `argv`, `v` 1, `shell` `cmd`, `runas` `kir`, invalid UTF-8 in `script`, non-canonical spacing, 5633 bytes.
- [ ] **Step 2:** Write `TestEncodedCommand`: `"Write-Output \"naïve `$x\"\r\n"` decodes back from base64 UTF-16LE to the same string. A character outside the BMP (an emoji) round-trips as a surrogate pair. `powershellCommandLine("x")` equals `powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand eAA=`.
- [ ] **Step 3:** Write `TestCheckTicketV2` cases: valid, user mismatch (`ticket: user is not the sudo user`), `runas` not SYSTEM, `cwd` not the work folder, v1 nonce (`ticket: version is not 2`).
- [ ] **Step 4:** Run `go test ./...`. Expected: FAIL, undefined names.
- [ ] **Step 5:** Implement. On Windows, `requestMode` accepts only `--script` (with `--expires`), reads stdin up to 5632 bytes, takes `User` from the process token as `COMPUTER\name`, sets `Cwd` to `cfg.WorkDir`, and prints `base64url(EncodeRequestV2(...))`.
- [ ] **Step 6:** Run the tests. Expected: PASS.
- [ ] **Step 7:** Commit `feat(elevate): request version 2 with a PowerShell script`.

### Task C4: Expressions accept version 2

**Files:**
- Modify: `server/src/authentik/expressions/show.py`, `check.py`, `validate.py`
- Test: `server/test/authentik/expressions.test.ts`, `server/test/authentik/sudo.test.ts`

**Interfaces:**
- Consumes: the v2 key set of C3.

Differs from the CLI plan: the v2 keys and the script display.

- [ ] **Step 1:** Add tests: `check.py` and `validate.py` accept a v2 nonce with keys `{"v","node","user","runas","cwd","shell","script","rand","exp"}` and `v` 2, and refuse a mix of v1 and v2 keys. `show.py` for v2 shows `Run as: SYSTEM (administrator)`, `Folder: C:\ProgramData\claude-rc-elevate\work`, `Interpreter: Windows PowerShell`, and the script as numbered lines with its size and SHA-256, as a v1 `/bin/bash -c` script shows today. Non-ASCII characters show as marked escapes.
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
- Produces: `lockFile` with `LockFileEx(LOCKFILE_EXCLUSIVE_LOCK)`. `func auditEvent(sub string, line string) error` with `ReportEvent`, source `claude-rc-elevate`, the text of `auditLine` for v2 (`shell`, `script` with its SHA-256). A failure stops the run. Differs from the CLI plan only in these fields.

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

Differs from the CLI plan: the service creates the output pipes and sends the output over the connection. No `DuplicateHandle`, no console check.

**Interfaces:**
- Consumes: `callerFromPipe` (E1), `CheckTicketV2` and `powershellCommandLine` (C3), `adminOnly` (E2), `UsedStore.Claim`, `auditEvent` (E3), `startInJob` (E5).
- Produces: `func handleRun(conn *pipeConn, cfg Config, now func() time.Time) error`. Message in: `{"ticket": string}`. Messages out, one JSON object per line: `{"stream":"stdout"|"stderr","data":<base64>}` for each chunk (at most 32 KiB of data, UTF-8), then `{"ok":true,"exit":n}`, or `{"ok":false,"error":text}` before the start. Order: caller, ticket, path rule on `powershell.exe` and `cfg.WorkDir`, claim, audit, pipes and job, start, relay, exit. The interpreter path is `GetSystemDirectory() + \WindowsPowerShell\v1.0\powershell.exe`, never from the message.
  - `func newOEMDecoder(codePage uint32) *oemDecoder` and `func (d *oemDecoder) write(chunk []byte) []byte`: converts bytes of the code page to UTF-8 with `windows.MultiByteToWideChar`. It keeps a lead byte of a double-byte code page (`IsDBCSLeadByteEx`) that ends a chunk and puts it before the next chunk. One decoder for each stream. The code page is `GetOEMCP()`.

- [ ] **Step 1:** Tests with a signed test ticket and a client in the test: the script `Write-Output a; [Console]::Error.WriteLine("b"); exit 3` gives a stdout chunk `a\r\n`, a stderr chunk `b\r\n` and exit 3. A ticket for another user is refused before any process starts. A reused ticket is refused. A missing work folder is refused with its path. A script that reads stdin (`[Console]::In.ReadToEnd()`) gets an empty string and ends. `Write-Output 'é'` arrives as the UTF-8 bytes `C3 A9`.
- [ ] **Step 1a:** Decoder tests: the byte `0x82` with code page 850 gives `é`. With code page 932, a two-byte character that is split over two chunks gives one character and no replacement character.
- [ ] **Step 1b:** A test for progress output: the script `Write-Progress -Activity x -Status y; Write-Output done` gives stdout `done` and a stderr that does not hold `#< CLIXML`. If the test fails, add `-OutputFormat Text` to the fixed flags (Global Constraints, task C3 and the spec) and run it again. If it still fails, the service drops stderr text from a line that starts with `#< CLIXML` to the end of that line, and the tool description says so.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat(elevate): run an approved script and relay its output`.

## Phase 3: Front end

### Task F1: Approval module shared by the CLI and the tool

Tool plan only.

**Files:**
- Create: `cli/src/sudoapproval.ts`
- Modify: `cli/src/sudocmd.ts` (uses it, no behavior change)
- Test: `cli/test/sudoapproval.test.ts`, `cli/test/sudocmd.test.ts` (unchanged, must stay green)

**Interfaces:**
- Consumes: `askControlTwice` with token (C5).
- Produces: `interface ApprovalDeps { environ; platform; runHelper; canRunHelper; askControl; onLink: (link: string) => void; signal?: AbortSignal }` (the fields of `SudoDeps` that the approval half uses). `async function askApproval(input: { helperArgs: string[]; stdin?: string; reason?: string }, deps: ApprovalDeps): Promise<{ token: string }>`: control and allow checks, helper `request`, nonce format check, control `sudo` op, `nonceOf(token) === nonce`. Errors are `ExitError` with the existing texts (`SUDO_OFF_MESSAGE`, `NOT_SET_UP_MESSAGE`, `BAD_REQUEST_MESSAGE`, `NO_MATCH_MESSAGE`). `RunHelper` gains an optional stdin: `runHelper(argv: string[], stdin?: string)`.

- [ ] **Step 1:** Tests: `askApproval` returns the token. A token whose nonce differs throws `NO_MATCH_MESSAGE`. An abort of `signal` during the control wait rejects and closes the connection. A helper answer that is not base64url throws `BAD_REQUEST_MESSAGE`. `stdin` reaches `runHelper`.
- [ ] **Step 2:** Run `bun test cli/test/sudoapproval.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Move the code out of `sudoCommand`.
- [ ] **Step 4:** Run `bun test cli/test`. Expected: PASS, `sudocmd.test.ts` unchanged.
- [ ] **Step 5:** Commit `refactor(cli): share the sudo approval steps`.

### Task F2: Tool server `claude-rc mcp`

Tool plan only. It replaces task F1 of the CLI plan.

**Files:**
- Create: `cli/src/mcpserver.ts`, `cli/src/sudorun.ts`, `cli/src/outputcap.ts`
- Modify: `cli/src/index.ts` (command `mcp`), `cli/package.json` (add `@modelcontextprotocol/sdk`), `cli/src/sudocmd.ts` (on Windows, `claude-rc sudo` exits 1 with `on Windows, use the sudo tool of the session`)
- Test: `cli/test/mcpserver.test.ts`, `cli/test/sudorun.test.ts`, `cli/test/outputcap.test.ts`

**Interfaces:**
- Consumes: `askApproval` (F1), the run protocol of E6.
- Produces:
  - `interface RunStep { run(token: string, signal: AbortSignal): Promise<RunResult> }`, `interface RunResult { exit: number; stdout: CappedText; stderr: CappedText }`.
  - `class WindowsPipeRun implements RunStep` (connects to `\\.\pipe\claude-rc-elevate`, sends `{"ticket"}`, decodes chunks, ends on `exit`). The chunks are UTF-8 (task E6). `LinuxSudoRun` comes in the Linux plan.
  - `class OutputCap { constructor(limit = 1024 * 1024); push(chunk: Uint8Array): void; result(): CappedText }`, `interface CappedText { text: string; dropped: number }`. It keeps the first half and the last half of the limit.
  - `function startMcpServer(deps: McpDeps): Promise<void>` with tool `sudo` (input schema: `script` string, `reason` string, both required). Result text: `exit code: <n>`, then `stdout:` and `stderr:` blocks, each with `[<n> bytes dropped]` when cut. A refusal is a tool result with `isError: true` and the `ExitError` text.
  - The tool description (constant `SUDO_TOOL_DESCRIPTION`) says: the script is Windows PowerShell and runs as SYSTEM in the work folder, stdin is closed, use absolute paths, the owner reads the whole script, never run a script file by name, start the script with `$ErrorActionPreference = 'Stop'`, and end it with `exit $LASTEXITCODE` after a native program, because PowerShell otherwise returns only 0 or 1.
  - Progress: every `PROGRESS_MS = 60_000` while the call runs, `notifications/progress` when the request has a `progressToken`.
  - The helper is called as `request --script` with the script on stdin. On Windows the helper path is `join(dirname(process.execPath), "claude-rc-elevate.exe")`.

- [ ] **Step 1:** `outputcap.test.ts`: 3 MiB in 1 KiB chunks keeps the first 512 KiB and the last 512 KiB and reports 2 MiB dropped. A UTF-8 character cut at the border shows as one replacement character, not a crash.
- [ ] **Step 2:** `sudorun.test.ts` with a fake pipe server: chunks of both streams arrive in order, `{"ok":true,"exit":3}` gives exit 3, `{"ok":false,"error":"x"}` throws `ExitError("x", 1)`, a chunk with the UTF-8 bytes of `é` shows as `é`, a dropped connection before `exit` throws `the elevate service ended the connection`.
- [ ] **Step 3:** `mcpserver.test.ts` with the SDK's in-memory transport and fakes for `askApproval` and `RunStep`: `tools/list` shows exactly `sudo`, and its description holds `$ErrorActionPreference = 'Stop'` and `exit $LASTEXITCODE`. A call returns the exit code and both streams. A call with a `progressToken` gets a progress notification each 60 s of fake time while waiting for approval and while running. A call without `CLAUDE_RC_SSH_CONTROL` returns `isError` with `sudo requests are off for this instance`. A cancelled call aborts `askApproval` and does not start `RunStep`. A `notifications/cancelled` during the run aborts the `RunStep` signal, and `WindowsPipeRun` closes the pipe at once (spike S0 showed that `TaskStop` sends this cancel).
- [ ] **Step 4:** Run `bun test cli/test`. Expected: FAIL.
- [ ] **Step 5:** Implement.
- [ ] **Step 6:** Run `bun test cli/test` and `bun run build:cli`. Expected: PASS, and the binary answers `claude-rc mcp` on stdin with an `initialize` result.
- [ ] **Step 7:** Commit `feat(cli): the sudo tool server`.

### Task F3: Node installs the tool server and the allow rule

Tool plan only.

**Files:**
- Create: `server/src/sudo/node/McpEntry.ts`
- Modify: `server/src/sudo/index.ts`, `server/src/sessions/index.ts` (export `SettingsFile`), `server/src/platform/windows/ssh.ts` (`deployWindowsSkill` also runs the MCP entry when an instance has sudo on)
- Test: `server/test/sudo/node/McpEntry.test.ts`, `server/test/platform/windows/ssh.win.test.ts`

**Interfaces:**
- Produces: `class McpEntry { constructor(deps: { run: (argv: string[], user: SkillUser) => Promise<{ code: number; stdout: string }>; settings: (home: string, ownerUid?: number) => SettingsFile; log: (line: string) => void }); ensure(user: SkillUser & { uid?: number }, claudeBin: string, cliBin: string): Promise<"installed" | "unchanged" | "failed">; remove(user: SkillUser & { uid?: number }, claudeBin: string): Promise<"removed" | "unchanged" | "failed"> }`.
  - `cliBin` is the absolute path of the `claude-rc` binary. The entry never holds the bare name, because the plan does not put `claude-rc` on the session's `PATH`. On Windows the caller passes `join(dirname(process.execPath), "claude-rc.exe")`. If that file is missing, `ensure` returns `"failed"` and logs the path.
  - `ensure` runs `<claude> mcp get claude-rc` as the account. When that exits non-zero, it runs `<claude> mcp add --scope user claude-rc -- <cliBin> mcp` as the account. When the entry is there but the output of `mcp get` does not hold `cliBin`, it runs `mcp remove --scope user claude-rc` and then the `mcp add`. Then it adds `mcp__claude-rc__sudo` to `permissions.allow` of `<home>/.claude/settings.json` when it is missing, with `SettingsFile.addRule` (scope `user`).
  - `remove` runs `<claude> mcp remove --scope user claude-rc` when `mcp get` finds the entry, and takes the rule out with `SettingsFile.removeRule`. The Windows wiring calls it when no instance of the account has `sudoRequests` on: at node start, and after a settings change that turns the last one off.
  - When the node runs as root (Linux, in the Linux plan), the `SettingsFile` gets `ownerUid` = the account's uid, so a link to a file of another owner is refused.

- [ ] **Step 1:** Tests with a fake runner and a temp home: a first `ensure` runs `mcp add` and writes the rule. A second one runs only `mcp get` and changes no file. A failing `mcp add` returns `"failed"` and logs one line with the user name. An existing user rule list keeps its other rules. With `ownerUid` set, a `settings.json` that links to a file of another owner is refused and logged, and that file is unchanged. The `mcp add` command holds the absolute `cliBin`. An entry whose `mcp get` output holds another path is removed and added again. A missing `cliBin` file returns `"failed"`. `remove` after `ensure` runs `mcp remove`, takes out only the rule `mcp__claude-rc__sudo`, and a second `remove` returns `"unchanged"`.
- [ ] **Step 2:** Test the Windows wiring: an instance with `sudoRequests` on leads to one `ensure` for the service account. With no such instance, one `remove` and no `ensure`. A settings change that turns the last one off leads to one `remove`.
- [ ] **Step 3:** Run. Expected: FAIL.
- [ ] **Step 4:** Implement.
- [ ] **Step 5:** Run. Expected: PASS.
- [ ] **Step 6:** Commit `feat(sudo): the node installs the sudo tool for the session account`.

### Task FS: Sudo skill on Windows

Differs from the CLI plan: the text tells the agent to use the tool.

**Files:**
- Modify: `server/src/sudo/node/skill.ts` (Windows part), `server/src/platform/windows/ssh.ts` (`deployWindowsSkill` also deploys `sudo-access` when an instance has sudo on)
- Test: `server/test/sudo/node/skill.test.ts`, `server/test/platform/windows/ssh.win.test.ts`

**Interfaces:**
- Produces: `sudoSkill(platform: "linux" | "windows"): string`. `SUDO_SKILL` stays the Linux text until the Linux plan.

- [ ] **Step 1:** Tests: the Windows text holds the exact tool name `mcp__claude-rc__sudo` and says to load it by that name when it is not in the tool list (spike S0: the tool is deferred). It holds `$ErrorActionPreference = 'Stop'` as the first line of every script, and `exit $LASTEXITCODE` after a native program. The text says: call the tool with the whole script and a reason, give the owner the link, the script is Windows PowerShell and runs as SYSTEM in `C:\ProgramData\claude-rc-elevate\work`, stdin is closed, use absolute paths, never run a script file by name, the 5632-byte limit. It does not mention `claude-rc sudo`, `/dev/null` or `run_in_background`. The Windows ssh wiring deploys `sudo-access` only when an instance has `sudoRequests` on.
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
- Produces: parameters `-Sudo`, `-SudoIssuer`, `-SudoClientId`, `-SudoApprover` (repeatable), `-SudoKeyFingerprint` or `-SudoKeyFile`, `-ElevateBinary`. It writes `elevate.json` with `accounts` = the service account (name and SID), `path` = the machine `PATH` folders that pass the path rule, and `workDir` = `C:\ProgramData\claude-rc-elevate\work`. It creates the work folder with no session access (differs from the CLI plan only in this folder). Folder ACL: protected, SYSTEM and Administrators full control, read and execute for each session SID on the folder and on `elevate.json` only. `used\` gets no session access. It registers the Event Log source, creates the service as LocalSystem with automatic start, and starts it. `-Uninstall` removes all of it. `-Uninstall` cannot run `claude` as the session account, so it prints the two steps that are left for that account: `claude mcp remove --scope user claude-rc`, and the removal of `mcp__claude-rc__sudo` from `permissions.allow` in `.claude\settings.json`. `docs/install.md` gives the same steps.

- [ ] **Step 1:** Tests in `win-install.test.ts`: the ACLs of `used\` and `work\` grant no session SID. The output of `-Uninstall` holds `claude mcp remove --scope user claude-rc`. `elevate.json` holds the account SID. A second run changes nothing. `-Uninstall` removes the service and the source.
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

## Phase 5: Hand checks on Windows

### Task H1: KIRSTATION4

Not code. Run each check and write the result in the PR.

- [ ] Install with `install.ps1 -Sudo ...` in an elevated PowerShell.
- [ ] A new session lists `mcp__claude-rc__sudo` and does not ask for permission before the call.
- [ ] One approved script: `whoami` returns `nt authority\system`, and `(Get-Location).Path` returns the work folder.
- [ ] A refused ticket, a reused ticket, an expired request.
- [ ] `Start-Sleep 150; 'done'`: the call moves to the background after 2 minutes, the agent answers a message meanwhile, and the notification brings `done`.
- [ ] The session ends during `Start-Sleep 300`: the PowerShell process ends.
- [ ] `TaskStop` on a background call during `Start-Sleep 300`: the PowerShell process ends within a few seconds.
- [ ] A session in the default permission mode (start the instance with `defaultMode` `default`, not `auto`): the first call does not ask for permission. This answers item 4 of spike S0. Then take the allow rule out by hand and note whether the call asks.
- [ ] Turn `sudoRequests` off for the last instance: `claude mcp get claude-rc` fails for the account, and the allow rule is gone.
- [ ] A script of 5.6 KiB is refused by the helper with the size message.
- [ ] `Write-Output 'é'; Get-ChildItem C:\` shows `é` and readable output. `Invoke-WebRequest https://example.com -UseBasicParsing | Out-Null` leaves no `#< CLIXML` text in stderr (task E6 has the test for it).

## Linux

The move of Linux to the tool is in `2026-12-04-linux-sudo-tool.md` (tasks L1 to L3 and H2). It is its own plan and its own PR, and it waits for a design decision. Until then Linux keeps `claude-rc sudo` as today.
