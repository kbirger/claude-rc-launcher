# Elevate helper: object design and dependency injection

Status: draft for the owner. It comes from the review of the Go code on `feat/windows-sudo-cli` (PR #204).

## Intent

The owner wants the Go helper in `elevate/` to follow the same design as the TypeScript server after DI level 3 (#162) and the shared-code cleanup (#177). That means a shared core, small injected platform parts named after what they talk to, one copy of each rule, and no test logic in production code.

Today the helper is one `package main` of free functions. The Linux and Windows files define functions of the same name, and the build tag picks one. The ticket and request code of version 1 (Linux) and version 2 (Windows) exists twice. The Windows run step receives some of its parts, but the Linux run step receives none. `requestMode` reads `ELEVATE_REQUEST_CONFIG`, which exists only for the tests.

## Goals

- One copy each of the canonical JSON code, the request checks that both versions share, ticket checks 7 and 8, and the order "check, prepare, claim, audit, run".
- A platform-neutral core that holds that order. It receives its platform parts through interfaces, and unit tests drive it with fakes on any OS.
- The Linux run step can be unit-tested without root and without starting a copy of the test binary, except for the final `setuid` and `exec`.
- The Windows run step can be unit-tested without a real `cmd.exe`, real System32 access lists or a named pipe, except in the tests of the Windows parts themselves.
- Production code reads no test environment variable.
- Production parts are named after what they reach, such as `linuxFiles`, `syslogAudit` and `jobObjectLauncher`. No name starts with `real` or `default`.
- CI holds the Go code to the TypeScript limits: complexity 7, 60 lines and 4 parameters for a function, names of two characters or more, and no duplicated blocks.

## Non-goals

- A change of the wire formats. `testdata/vectors.json`, the canonical request forms, the token checks and the pipe messages stay byte for byte. The TypeScript side and authentik read the same forms.
- A change of the error texts that the CLI, the skill or the tests show.
- A third platform.
- Changes to `install.ps1`, `deploy/` or the sudoers line.

## Anti-goals

- A refusal before the claim uses up a ticket.
- A command runs, or is logged as approved, before its number is claimed.
- A command runs without its audit record.
- A test is removed and nothing else covers its behavior.
- The Linux binary holds Windows code, or the Windows binary holds Linux code.

## Constraints

- No change of behavior in production, apart from the two exceptions under "Allowed changes".
- `go vet ./...` and `go test ./...` pass for Linux after each task. `GOOS=windows go vet ./...` passes after each task. The Windows tests run only in the CI `windows` job, so that job must pass before the PR merges.
- The build commands in `scripts/ci/compile-binaries.sh` keep working: `go -C elevate build .` with `-X main.version`.
- The work lands on a branch from `feat/windows-sudo-cli`, so the duplicated version 2 code never reaches `main`.

### Allowed changes

1. `systemProfile` (job_windows.go:180) falls back to `C:\Windows\System32` when `GetSystemDirectory` fails. With one System32 lookup, the run step fails instead. This fails closed, in a case that does not happen in practice.
2. Ticket check 9 of version 1 (the program and the folder exist) moves from `CheckTicket` to `checkRequestPaths`. The run step calls `checkRequestPaths` right after `CheckTicket` and before the claim, so the order of effects stays. The error texts stay.

## Approaches

### Platform choice

| Way | Trade-off |
| --- | --- |
| A. Build tags pick free functions of the same name (today) | Simple, but no seam: a test cannot replace a part, and the two platforms copy the shared steps |
| B. Build tags pick a platform struct that implements core interfaces; the core gets it through its constructor | One seam for each part, with fakes in tests. Same shape as `LinuxMachine` and `WindowsMachine` |
| C. Runtime choice by `runtime.GOOS` | Puts the code of both platforms in each binary. Refused by the anti-goals |

The design uses B. Build tags stay, but they pick only which wiring file builds the parts. They no longer pick the shared logic.

### Package layout

| Way | Trade-off |
| --- | --- |
| 1. One `package main`, with types and interfaces | Smallest diff. Unexported fields and functions are visible to every file, so the boundaries hold only by convention |
| 2. `internal/` packages for the core, the request, the ticket, the used numbers and each platform | Go's unit of encapsulation. A platform package cannot reach into the core, like the `index.ts` rule of the server. Bigger diff: names that cross a package must be exported, and tests move with their code |

Recommendation: do the design in one package first (tasks 1 to 9 of the plan), then split it into packages as a separate, mechanical task (task 10). The owner decides whether task 10 runs.

## Design

### 1. Requests

- One `canonicalJSON(value any) ([]byte, error)` replaces `EncodeRequest`, `encodeV2`, `encodedSize` and `quoteJSON`. The size limit is a separate step that returns `*requestTooLongError{Size int}`, so `buildRequest` on both platforms formats its message from the error and does not encode again.
- One `decodeCanonical[T any]` replaces `DecodeRequest` and `DecodeRequestV2`. The exported names stay as one-line wrappers, because the vector tests use them.
- Both request types return a shared `requestHeader` (`V`, `Node`, `User`, `Runas`, `Rand`, `Exp`) from a method. The header is not embedded in the structs, because embedding would change the JSON key order.
- One `validateRandAndExpiry(rand string, exp int64, now time.Time) error` holds the shared tail of both `Validate` methods.
- Both types implement:

```go
type approvableRequest interface {
    header() requestHeader
    Validate(now time.Time) error
    auditLine(subject string) string // the same text as auditLine and auditLineV2 today
}
```

### 2. Tickets

- `verifyToken` (checks 1 to 6) also returns the subject. `tokenSubject`, which parses the token a second time, goes away.
- One generic checker holds checks 7 and 8:

```go
type ticketChecker[R approvableRequest] struct {
    cfg          Config
    decode       func([]byte) (R, error)
    runasAllowed func(runas string) bool // cfg.RunAs on Linux, SYSTEM on Windows
    runasRefusal string                  // the error text of each version, unchanged
}

type approved[R approvableRequest] struct {
    request R
    subject string
}

func (c ticketChecker[R]) check(token string, caller Caller, now time.Time) (approved[R], error)
```

- Version 2 keeps its early check of `v`, so a version 1 request still gets "version is not 2". `CheckTicket` and `CheckTicketV2` stay as wrappers, so their tests do not change.
- `CheckTicket` does no file I/O after this (allowed change 2).

### 3. The approval core

A platform-neutral file holds the order that both run steps follow today:

```go
type usedNumbers interface { Claim(rand string, exp int64, now time.Time) error } // UsedStore
type auditLog interface { write(line string) error }                              // syslogAudit, eventLogAudit

// commandHost checks a request against the machine and runs it. prepare has no effects: a refusal there does not
// use up the ticket. run starts the command; on Linux it returns only on failure.
type commandHost[R approvableRequest, P any] interface {
    prepare(request R) (P, error)
    run(prepared P) (outcome, error)
}

type approval[R approvableRequest] struct {
    tickets ticketChecker[R]
    used    usedNumbers
    audit   auditLog
    now     func() time.Time
}

func runApproved[R approvableRequest, P any](core approval[R], host commandHost[R, P], token string, caller Caller) (outcome, error)
```

`runApproved` does what `runMode` and `handleRun` do today: check the ticket, `prepare`, claim with a fresh clock read, write the audit line, `run`. Unit tests cover the order with fakes: a refusal in `prepare` claims nothing, a failed claim writes no audit line, and a failed audit runs nothing.

### 4. Linux parts

- `linuxFiles` reads the machine: `lstat` with the owner, `EvalSymlinks` and `Stat`. `rootOnly` becomes a method of `posixPathRule`, which receives a `linuxFiles`. The test passes a fake reader, as today.
- `linuxExecHost` implements `commandHost[Request, linuxLaunch]`. `prepare` resolves and checks the paths (with check 9), looks up the run-as user and builds the environment. `run` is today's `startApproved`. Its parts are the user lookup, the passwd shell lookup, `TERM` and the `exec` function, and a test gives fakes.
- `syslogAudit` implements `auditLog`.
- The caller stays `CallerFromEnv`, which already receives `getenv` and `lookup`.
- The tests of the real `setuid` and `exec` keep the child process.

### 5. Windows parts

- `win32Files` reads the machine: `finalPath`, `readACL`, `systemFolder` and `windowsFolder`. Every caller uses it, so there is one System32 lookup (today there are four) and one "final path, then the path rule" helper (today it is written out in four places).
- `aclPathRule` holds `adminOnly` and receives a `win32Files`. Its `read` parameter goes away.
- One list of admin SIDs, with two named sets: `configOwners` (SYSTEM, Administrators) and `pathOwners` (also TrustedInstaller). The owner check of the config and the path rule read the same list, and today's difference stays explicit.
- `jobObjectLauncher` holds `startInJob`, `fixedEnv`, `machineEnv` and `openNul`. It returns a `runningCommand` with `wait(clientGone) (exit uint32, killed bool)`.
- `eventLogAudit` implements `auditLog`.
- One `windowsRunHost` is built for each connection. It holds the client process, the message and the parts above. `prepare` checks the program and the folder and copies the output handles. `run` starts the command in its job and watches the client.
- `handleRun` depends on a narrow `pipeClient` interface (`Handle`, `watchClose`, `writeExit`). The pipe transport (`pipeServer`, `overlapped`, `pipeConn`) moves to `pipe_windows.go`, and the reply protocol stays with the run step.

### 6. The entry point and the wiring

- `main.go` keeps `main()` and the `version` variable. `cli` becomes a method of an `app` struct that holds `platformPaths` (the config path and the used-numbers folder) and the platform modes.
- `wiring_linux.go` and `wiring_windows.go` build the production `app` and parts. They are the only files that name `linuxFiles`, `win32Files`, `syslogAudit`, `eventLogAudit` and `jobObjectLauncher`.
- `ELEVATE_REQUEST_CONFIG` goes away. Tests build an `app` with a temporary config path and call it in the process.
- `ELEVATE_TEST_AS_MAIN` and `ELEVATE_TEST_START` stay, because they are read only in `main_test.go`.

### 7. Names and files

- Code for one platform leaves the shared files: `resolveProgram` and `isExecutable` (run.go), `isAbs` (request.go) and `auditLineV2` (run.go). Both platforms name their program search `resolveProgram`.
- `runwin_windows.go` becomes `run_windows.go`.
- Names of two characters or more in every Go file, enforced by the linter (section 8).

### 8. Lint

- Add `elevate/.golangci.yml` with `cyclop` (max 7), `funlen` (60 lines), `varnamelen` (the `id-length` rule), `dupl`, `errcheck`, `revive` and the standard set. There are no warning caps and no `nolint` without a reason, like the ESLint rules.
- CI runs it in the Linux job and the Windows job, with the action pinned by SHA, like the other actions.
- A `depguard` rule lets only `wiring_*.go` and their tests import the constructors of production parts. This is the Go form of the server rule that keeps tests away from the real builders.

### 9. Optional: packages

If the owner approves, the files move into `elevate/internal/{request,ticket,approval,usedstore,platform/linuxhost,platform/winhost}`. `main` keeps the CLI and the wiring. Only names that cross a package become exported. This is task 10 of the plan, and it changes no logic.

## Order of work

1. The canonical JSON code and the shared request checks.
2. A pure `CheckTicket` (check 9 moves).
3. The generic ticket checker, with the subject.
4. The approval core with fake parts.
5. The Linux parts and the `app`, and `ELEVATE_REQUEST_CONFIG` goes away.
6. The Windows parts.
7. The pipe transport split from the run step.
8. Names and files.
9. Lint, and fixes until it passes.
10. Optional: the package split.
11. Update `CLAUDE.md` and `docs/development.md` for the Go lint.

## Left to the builder

- The exact names of the private types, within the naming rule.
- Whether `outcome` is a struct or two return values.
- How the test helpers in `ticketkit_test.go` share fakes between the two platforms.
