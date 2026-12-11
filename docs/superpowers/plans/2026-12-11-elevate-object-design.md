# Elevate Helper Object Design Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the Go helper a platform-neutral core with injected platform parts. Keep one copy of each shared rule, and remove the test hook from production code. No wire format or error text changes.

**Architecture:** First a shared request and ticket layer. Then an approval core that holds the order "check, prepare, claim, audit, run" and takes its parts through interfaces. Then the Linux and Windows parts, named after what they reach and built only in `wiring_<os>.go`. Then lint. An optional last task splits the files into `internal/` packages.

**Tech Stack:** Go (version from `elevate/go.mod`), `golang.org/x/sys/windows`, golangci-lint.

**Spec:** `docs/superpowers/specs/2026-12-11-elevate-object-design-design.md`

## Global Constraints

- No change of behavior in production, apart from the two allowed changes in the spec.
- `testdata/vectors.json`, the canonical forms, the audit line texts and the pipe messages stay byte for byte.
- Error texts stay. A test that checks a text keeps that text.
- No test is removed unless something else covers its behavior. List each removal and its cover in the commit body.
- The Linux binary holds no Windows code, and the Windows binary holds no Linux code.
- Names of two characters or more in new and changed code.
- "Verify" means `go vet ./...`, `go test ./...` and `GOOS=windows go vet ./...` in `elevate/`. From Task 9 on, it also means `golangci-lint run` for Linux and Windows. All pass. The Windows tests run only in CI.
- Each task is one commit. Commit messages end with the attribution line of the session.
- Base branch: `feat/windows-sudo-cli`.

## Review Focus

- A refusal in `prepare` (bad path, unknown run-as user, console handle) leaves the ticket unused (Tasks 4 to 6).
- A failed audit write runs nothing, on both platforms (Task 4).
- Version 2 still answers "version is not 2" to a version 1 ticket (Task 3).
- The audit line of each version is the same text as before, including the SHA-256 form of long arguments (Task 1).
- On Windows, the output handles are copied before the claim, and a client that leaves ends the job (Task 6).
- `depguard` lets no test import a production part constructor except the tests of that part (Task 9).

---

### Task 1: One canonical JSON code and shared request checks

**Files:**
- Create: `elevate/canonical.go`, `elevate/canonical_test.go`
- Modify: `request.go`, `request_v2.go`, `request_linux.go`, `request_windows.go`, `run.go`

**Interfaces:**
- Produces: `canonicalJSON(value any) ([]byte, error)`, `limitRequest(encoded []byte) error` (returns `*requestTooLongError{Size int}`), `decodeCanonical[T any](raw []byte, encode func(T) ([]byte, error)) (T, error)`, `validateRandAndExpiry(rand string, exp int64, now time.Time) error`, `type requestHeader struct{ V int; Node, User, Runas, Rand string; Exp int64 }`, and an `approvableRequest` interface with `header()`, `Validate(now)` and `auditLine(subject)`.
- `EncodeRequest`, `DecodeRequest`, `EncodeRequestV2` and `DecodeRequestV2` keep their signatures as wrappers.

- [ ] **Step 1: Write the failing tests** in `canonical_test.go`: `canonicalJSON` keeps `<`, `>` and `&` and has no trailing newline; `limitRequest` gives the size in its error; `decodeCanonical` refuses a non-canonical form with "request is not in canonical form"; `validateRandAndExpiry` gives the three texts of today.
- [ ] **Step 2:** Run `go test -run 'Canonical|RandAndExpiry' ./...`. Expected: FAIL (undefined).
- [ ] **Step 3:** Implement. Replace the four encoder copies (`EncodeRequest`, `encodeV2`, `encodedSize`, `quoteJSON`) and the two decoders. `auditLine` and `auditLineV2` become `Request.auditLine` and `RequestV2.auditLine`, with the same texts.
- [ ] **Step 4:** Use `requestTooLongError.Size` in both `buildRequest` functions.
- [ ] **Step 5:** Verify. `TestVectors` and the audit tests pass unchanged. Commit `refactor(elevate): one canonical JSON code for both request versions`.

### Task 2: A pure CheckTicket

**Files:**
- Modify: `ticket.go` (check 9 leaves), `run_linux.go` (`checkRequestPaths` gets check 9 first), `ticket_test.go`, `main_test.go` or a new `run_linux_test.go`

- [ ] **Step 1:** Move the five check-9 cases of `ticket_test.go:99-103` to a `checkRequestPaths` table test, with the same texts: "argv[0] is not an executable file" and "cwd is not a folder". Run it. Expected: FAIL.
- [ ] **Step 2:** Move the two `os.Stat` checks from `CheckTicket` into the start of `checkRequestPaths`.
- [ ] **Step 3:** Verify. Commit `refactor(elevate): the ticket check reads no file`. The body names allowed change 2 of the spec.

### Task 3: One ticket checker for both versions

**Files:**
- Modify: `ticket.go`, `ticket_v2.go`, `run.go` (`tokenSubject` goes), `run_linux.go`, `runwin_windows.go`

**Interfaces:**
- `verifyToken(token, cfg, now) (nonce []byte, iat int64, subject string, err error)`
- `type ticketChecker[R approvableRequest] struct { cfg Config; decode func([]byte) (R, error); runasAllowed func(string) bool; runasRefusal string; preDecode func([]byte) error }`. `preDecode` is the early `v` check of version 2, and nil for version 1.
- `type approved[R approvableRequest] struct { request R; subject string }`
- `func (c ticketChecker[R]) check(token string, caller Caller, now time.Time) (approved[R], error)`
- `CheckTicket` and `CheckTicketV2` stay as wrappers that return `.request`.

- [ ] **Step 1:** Add a test that `check` returns the `sub` of the token as `subject`. Run it. Expected: FAIL.
- [ ] **Step 2:** Implement checks 7 and 8 once. Keep the order: node, user, runas, exp > now, exp ≤ iat+600, `Validate`.
- [ ] **Step 3:** Replace `tokenSubject(token)` with `approved.subject` in both run steps, and delete `tokenSubject`.
- [ ] **Step 4:** Verify. Every test in `ticket_test.go` and `ticket_v2_test.go` passes unchanged. Commit `refactor(elevate): share ticket checks 7 and 8 between versions`.

### Task 4: The approval core

**Files:**
- Create: `elevate/approval.go`, `elevate/approval_test.go`

**Interfaces:**
- `type usedNumbers interface { Claim(rand string, exp int64, now time.Time) error }`. `UsedStore` already fits.
- `type auditLog interface { write(line string) error }`
- `type commandHost[R approvableRequest, P any] interface { prepare(request R) (P, error); run(prepared P) (outcome, error) }`
- `type outcome struct { exit uint32; killed bool }`
- `type approval[R approvableRequest] struct { tickets ticketChecker[R]; used usedNumbers; audit auditLog; now func() time.Time }`
- `func runApproved[R approvableRequest, P any](core approval[R], host commandHost[R, P], token string, caller Caller) (outcome, error)`

- [ ] **Step 1: Write the failing tests** with a fake host, a fake used store and a fake audit that record calls: the happy path calls check, prepare, claim, audit and run in that order; a `prepare` error claims nothing; a claim error writes no audit; an audit error ("cannot write the audit record: ...") runs nothing; the claim gets a second clock read, not the read of the check.
- [ ] **Step 2:** Run `go test -run Approval ./...`. Expected: FAIL.
- [ ] **Step 3:** Implement `runApproved`.
- [ ] **Step 4:** Verify. Commit `feat(elevate): a platform-neutral approval core`.

### Task 5: Linux parts and the app

**Files:**
- Create: `elevate/wiring_linux.go`, `elevate/host_linux.go`, `elevate/host_linux_test.go`
- Modify: `main.go`, `main_linux.go`, `run_linux.go`, `paths.go`, `owner_linux.go`, `main_test.go`

**Interfaces:**
- `type platformPaths struct { config, used string }`
- `type app struct { paths platformPaths; modes map[string]mode }`, with `func (a app) cli(args []string, stdout, stderr io.Writer) int`. `main()` calls `newApp().cli(...)`, and `newApp` lives in `wiring_<os>.go`.
- `type linuxFiles interface { lstat(path string) (fileInfo, error); evalSymlinks(path string) (string, error); stat(path string) (os.FileInfo, error) }`. The production type is `linuxFileSystem`.
- `type posixPathRule struct { files linuxFiles }` with `check(path string) error` (today's `rootOnly`).
- `type linuxExecHost struct { files linuxFiles; rule posixPathRule; lookupUser func(string) (*user.User, error); shell func(string) string; term string; path string; exec func(prog string, argv, env []string, creds creds, cwd string) error }`, which implements `commandHost[Request, linuxLaunch]`.
- `type syslogAudit struct{}` implements `auditLog`.

- [ ] **Step 1: Write the failing tests** in `host_linux_test.go` with fake files and a fake `exec`: `prepare` refuses a group-writable folder with today's text; an unknown run-as user gives "run-as user: ..."; `run` passes the resolved program, `req.Argv` and the built environment to `exec`. Add an `app` test for request mode with a config in `t.TempDir()`.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement. `runMode` keeps the euid check, loads the config from `a.paths.config`, gets the caller from `CallerFromEnv` and calls `runApproved`.
- [ ] **Step 4:** Delete the `ELEVATE_REQUEST_CONFIG` read in `main.go`. Change the `runSelf` calls in `main_test.go:113-160` to in-process `app` calls. Keep `TestStartApproved` and its child process for the real `setuid` and `exec`.
- [ ] **Step 5:** Verify. Commit `refactor(elevate): Linux run step on the approval core`. The body says that production code no longer reads a test variable.

### Task 6: Windows parts

**Files:**
- Create: `elevate/wiring_windows.go`, `elevate/host_windows.go`, `elevate/host_windows_test.go`
- Modify: `acl_windows.go`, `owner_windows.go`, `job_windows.go`, `runwin_windows.go`, `service_windows.go`, `request_windows.go`, `audit_windows.go`, `filterpath_windows.go`

**Interfaces:**
- `type win32Files interface { finalPath(string) (string, error); readACL(string) (aclInfo, error); systemFolder() (string, error); windowsFolder() (string, error) }`. The production type is `win32FileSystem`.
- `type aclPathRule struct { files win32Files }` with `check(path string) error` (today's `adminOnly`, without its `read` parameter) and `checkFinal(path string) (string, error)` (today's `adminOnlyFinal`, used by all four callers).
- One `adminSids` list, with the sets `configOwners` and `pathOwners`. `checkConfigOwner` and `isAdminSid` read it.
- `type launcher interface { start(app, cmdline, cwd string, stdio [3]windows.Handle) (runningCommand, error) }`. The production type is `jobObjectLauncher`, and it builds the environment itself.
- `type eventLogAudit struct{ source string }` implements `auditLog`.
- `type pipeClient interface { Handle() windows.Handle; watchClose() (<-chan struct{}, func()); writeExit(uint32) error }`
- `type windowsRunHost struct { client windows.Handle; message runMessage; rule aclPathRule; launcher launcher; conn pipeClient }`, which implements `commandHost[RequestV2, windowsLaunch]`.
- `runDeps` becomes `approval[RequestV2]` plus `win32Files` and `launcher`.

- [ ] **Step 1: Write the failing tests** in `host_windows_test.go` with fake files, a fake launcher and a fake pipe client: a program path that is not final is refused before any handle copy; a folder other than System32 is refused; a fake launcher's exit code reaches `writeExit`; a closed `watchClose` channel gives `killed` and no answer.
- [ ] **Step 2:** Implement. Every System32 lookup goes through `systemFolder()`. Delete the hard-coded fallback in `systemProfile` (allowed change 1).
- [ ] **Step 3:** Keep the end-to-end tests in `runwin_windows_test.go` that use the real pipe and `cmd.exe`. They now run through `wiring_windows.go`.
- [ ] **Step 4:** Verify, and push to run the CI `windows` job. Commit `refactor(elevate): Windows run step on the approval core`.

### Task 7: The pipe transport in its own file

**Files:**
- Create: `elevate/pipe_windows.go`
- Modify: `serve_windows.go`, `serve_windows_test.go`

- [ ] **Step 1:** Move `pipeServer`, `overlapped`, `pipeConn` and their read and write code to `pipe_windows.go`. `answer`, `writeExit` and `writeError` stay with the run step.
- [ ] **Step 2:** Verify. Commit `refactor(elevate): the pipe transport apart from the run protocol`.

### Task 8: Names and files

**Files:**
- Rename: `runwin_windows.go` to `run_windows.go`, and its test.
- Modify: `run.go`, `request.go`, `cmdline_windows.go`, `request_linux.go`

- [ ] **Step 1:** Move `resolveProgram` and `isExecutable` to `request_linux.go`, and `isAbs` to the version 1 code. Rename `resolveProgramWindows` to `resolveProgram`. `run.go` keeps only shared code, or goes away.
- [ ] **Step 2:** Verify for both platforms. Commit `refactor(elevate): platform code in platform files`.

### Task 9: Go lint

**Files:**
- Create: `elevate/.golangci.yml`
- Modify: `.github/workflows/ci.yml` (Linux and Windows jobs), every Go file with findings

- [ ] **Step 1:** Add the config: `cyclop` max 7, `funlen` 60 lines, `revive` `argument-limit` 4, `varnamelen` (min 2, no ignore list), `dupl`, `errcheck`, `depguard` (only `wiring_*.go` and the tests of each part may construct `linuxFileSystem`, `win32FileSystem`, `syslogAudit`, `eventLogAudit` and `jobObjectLauncher`). No `max-issues` caps.
- [ ] **Step 2:** Run `golangci-lint run` and `GOOS=windows golangci-lint run`. Fix every finding: rename the one-letter names and split the functions that are too complex (likely `runMode`, `parseConfig`, `verifySignedClaims`, `adminOnly` and `startSuspended`). Each `nolint` gets a reason.
- [ ] **Step 3:** Add a lint step to both CI jobs with `golangci/golangci-lint-action`, pinned by SHA.
- [ ] **Step 4:** Verify. Commit `ci(elevate): golangci-lint with the limits of the TypeScript lint`.

### Task 10 (optional, owner's choice): internal packages

**Files:**
- Create: `elevate/internal/request/`, `internal/ticket/`, `internal/approval/`, `internal/usedstore/`, `internal/platform/linuxhost/`, `internal/platform/winhost/`
- Modify: `main.go`, `wiring_*.go`, `.golangci.yml` (`depguard` paths)

- [ ] **Step 1:** Move one package at a time, starting with the leaves (`request`, then `ticket`, then `usedstore`, then `approval`, then the platforms). Export only the names that cross a package. Move the tests with their code. `testdata/vectors.json` moves with `request`, and the TypeScript test that reads it gets the new path.
- [ ] **Step 2:** Verify after each move. One commit for each package: `refactor(elevate): <name> package`.

### Task 11: Documentation

**Files:**
- Modify: `CLAUDE.md` (Commands: the Go lint), `docs/development.md` (the elevate layout and how to add a platform part)

- [ ] **Step 1:** Write the changes.
- [ ] **Step 2:** Commit `docs(elevate): the helper layout and its lint`.
