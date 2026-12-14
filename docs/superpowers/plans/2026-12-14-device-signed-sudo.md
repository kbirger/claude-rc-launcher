# Sudo Tickets Signed by a Device Key Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A node accepts sudo tickets from pinned device keys next to (or instead of) authentik, and the owner adds or removes a device on every node with one approval from the web UI.

**Architecture:** The Go helper learns a second signer (`devices` in `elevate.json`) and a new request kind, version 3, that changes the device list and that the helper applies itself. The node gets two routes that run the helper. The hub keeps the enrolled devices, makes the version 3 requests, gets them approved through authentik or a device, and carries them to each node with retries. The web UI gets a Sudo devices page and the device approvals. A software signer script stands in for the phone of phase 4.

**Tech Stack:** Go 1.x (`elevate/`, golangci-lint 2.15.0), Bun and TypeScript (Hono, `bun test`), SvelteKit with shadcn-svelte (Vitest), authentik blueprint expressions in Python.

**Spec:** `docs/superpowers/specs/2026-12-14-device-signed-sudo-design.md` (approved 2026-12-14). Read it before any task. Decision numbers below refer to it.

## Global Constraints

- The hub never decides which signer a node accepts, and never writes `elevate.json`. Only the helper writes it, as root (Linux) or as the elevate service or an administrator (Windows).
- Device ticket claims: `iss` = `claude-rc-device`, `aud` = `claude-rc-elevate`, `sub` = the approver of the device, `nonce` = the canonical request in base64url, `iat`, `exp`. Header `alg` = `ES256`, `kid` = the device id.
- Device id: `d-` plus the first 16 hex characters of the fingerprint. Fingerprint: SHA-256 of the RFC 7638 JWK thumbprint input (`{"crv":…,"kty":"EC","x":…,"y":…}`), lowercase hex. Short form in the UI: the first 16 hex characters in four groups of four.
- Version 3 request: `{"v":3,"op":"device-add"|"device-remove","nodes":[…],"device":{…},"rand":…,"exp":…}` in that field order, canonical like versions 1 and 2. `device` for an add: `{"kid","name","approver","key":{"crv","kty","x","y"}}` in that order. For a removal: `{"kid"}` only. `exp` at most 86400 seconds after the token `iat`.
- Token life of version 3 (decision 7, option a): the helper skips check 4 for version 3 and requires `iat` within the last 86400 seconds (30 seconds of skew) and the request `exp` in the future and at most 86400 seconds after `iat`. Versions 1 and 2 keep every current check, including check 4 and `MaxLifetime` = 600.
- Ordering (decision 12): the node keeps, for each `kid`, the token `iat` of the newest change it applied (`changedAt` on a device, and a `removed` list of `{kid, at}` kept 86400 seconds). It refuses a change of a `kid` whose `iat` is not newer.
- A device change always lists every node that reports sudo. The UI offers no subset (decision 10).
- The authentik fields of `elevate.json` (`issuer`, `clientId`, `keys`, `approvers`) are all present or all absent. A file needs at least one signer. A removal that would leave no signer is refused.
- Exact texts: the change approval warning "This lets the device approve every sudo command on these nodes". The request row on a device-only node: "Approve on your phone".
- Code rules of the repo: names of two characters or more; complexity 7 (5 in `server/src/**/api/` files); a route file only connects paths to handlers; a handler parses, calls one service method and maps the result; Svelte autofixer after each `.svelte` change; no plain `button`/`input` outside `components/ui/`.
- Verify means: `bun run test`, `bun run typecheck`, `bun run lint`, `bun run --cwd web check`, and in `elevate/`: `go vet ./...`, `go test ./...`, `golangci-lint run ./...`, plus `GOOS=windows go vet ./...` and `GOOS=windows golangci-lint run ./...`.
- Each task is one commit on the branch of PR 215 or a branch from it. Commit messages end with the session's attribution lines.

## Review Focus

- A device ticket whose `kid` is pinned but whose `sub` is another approver, or an authentik token whose header `kid` names a device: both refused (Task 2).
- Delivery out of order: a removal applied before the older add, then the add: the add is refused (Task 4).
- An authentik-approved change delivered 6 hours after approval passes; a sudo ticket 6 minutes after its token `exp` is still refused (Task 3).
- A crash between writing the temp file and the rename leaves the old `elevate.json` whole and loadable (Task 1).
- A node that is offline for the whole 24 hours shows `expired` on the hub, and a later approval of the same device works (Task 8).

---

### Task 1: Config: devices, optional authentik fields, atomic save

**Files:**

- Modify: `elevate/internal/config/config.go`, `elevate/internal/config/config_test.go`
- Create: `elevate/internal/config/devices.go`, `elevate/internal/config/devices_test.go`, `elevate/internal/config/save.go`, `elevate/internal/config/save_test.go`

**Interfaces:**

- Produces:
  - `type DeviceKey struct { Crv, Kty, X, Y string }` (JSON `crv`, `kty`, `x`, `y`).
  - `type Device struct { Kid, Name, Approver string; Key DeviceKey; AddedAt, ChangedAt int64 }` (JSON `kid`, `name`, `approver`, `key`, `addedAt`, `changedAt`).
  - `type Removed struct { Kid string; At int64 }` (JSON `kid`, `at`).
  - `Config` gains `Devices []Device` (`devices,omitempty`) and `Removed []Removed` (`removed,omitempty`). `Issuer`, `ClientID`, `Keys`, `Approvers` get `omitempty`.
  - `func Fingerprint(key DeviceKey) string` (64 hex chars), `func DeviceID(key DeviceKey) string` (`d-` + 16 hex), `func ShortFingerprint(fp string) string` (`abcd efgh ijkl mnop`).
  - `func (cfg Config) HasAuthentik() bool`, `func (cfg Config) FindDevice(kid string) (Device, bool)`.
  - `func SaveConfig(path string, cfg Config, owner FileOwner) error`: temp file in the same folder, the same mode (0644 Linux), fsync, rename, fsync of the folder. `FileOwner` is the per-platform owner setter already used by the installer path (`owner_linux.go`, `owner_windows.go`); add a small interface there if none exists.

- [ ] **Step 1:** Tests in `devices_test.go`: the fingerprint of a fixed P-256 test key equals a pinned hex literal (compute it once from the thumbprint input with `sha256sum` and write it into the test; the RFC 7638 example key is RSA, so it does not apply); `DeviceID` is `d-` + the first 16 chars; `ShortFingerprint` groups. Tests in `config_test.go`: a file with only `devices` loads; a file with some but not all authentik fields is refused ("config: the authentik fields are all or none"); a file with no signer is refused ("config: no signer"); two devices with one `kid` are refused; a device whose `kid` is not `DeviceID(key)` is refused; a key that is not P-256 is refused; today's files still load unchanged.
- [ ] **Step 2:** Tests in `save_test.go`: a save then load gives the same config; a failing rename (inject through a small `renamer` field or by making the target folder read-only) leaves the old file loadable and no temp file behind; the saved file has mode 0644 on Linux.
- [ ] **Step 3:** Run `cd elevate && go test ./internal/config/...`. Expected: FAIL.
- [ ] **Step 4:** Implement. `checkRequiredFields` checks `Node`, `RunAs`, `Path` as today, then the signer rules above.
- [ ] **Step 5:** Run the Go part of Verify. Expected: PASS. Commit `feat(elevate): device signers in elevate.json, atomic save`.

### Task 2: Device tickets for sudo commands

**Files:**

- Modify: `elevate/internal/ticket/ticket.go`, `elevate/internal/ticket/ticket_test.go`, `elevate/internal/ticket/ticket_v2_test.go`, `elevate/internal/request/request.go`, `elevate/internal/request/request_v2.go`
- Create: `elevate/internal/ticket/signer.go`, `elevate/internal/ticket/signer_test.go`, `elevate/internal/ticket/testsigner_test.go` (a helper that makes a P-256 key and signs a device ticket)

**Interfaces:**

- Consumes: Task 1 `Config.Devices`, `FindDevice`, `HasAuthentik`.
- Produces:
  - `const DeviceIssuer = "claude-rc-device"`, `const DeviceAudience = "claude-rc-elevate"`.
  - `type signer struct { key config.JWK; device string }` and `func pickSigner(headerKid, iss string, cfg config.Config) (signer, error)`: `iss` = `DeviceIssuer` uses `cfg.Devices` only; `iss` = `cfg.Issuer` (when `HasAuthentik`) uses `cfg.Keys` only. Any other issuer, or a `kid` not in the chosen set, is refused.
  - `verifySignedClaims` now decodes the claims before it picks the key (the claims are not trusted until the signature passes; only `iss` is read to choose the set), then verifies the signature with the chosen key.
  - `checkClaims` for a device: `aud` = `DeviceAudience`, `sub` = that device's `Approver`, check 4 as today. For authentik: unchanged.
  - `Approved[R]` gains `Device string` (empty for authentik). `AuditLine(subject string)` callers pass `subject`, and when `Device` is set the line gets ` device=<kid>` after `approver=<sub>`. Keep `AuditLine`'s signature; add the device part in `approval.Run` by appending.

- [ ] **Step 1:** Failing tests in `signer_test.go` from the spec's Tests list: a device ticket that passes (v1 and v2); wrong `kid`; wrong `aud`; `sub` not the device's approver; an authentik-issued token with a device `kid` in its header; a device ticket on a node with no devices; an expired device ticket; a device ticket with `iss` = the authentik issuer; an authentik ticket on a device-only node.
- [ ] **Step 2:** Run `go test ./internal/ticket/...`. Expected: FAIL.
- [ ] **Step 3:** Implement as in Interfaces. The audit line test in `approval_test.go` checks `approver=kirill device=d-…`.
- [ ] **Step 4:** Verify (Go part). Commit `feat(elevate): sudo tickets signed by a pinned device`.

### Task 3: Version 3 requests and the change checker

**Files:**

- Create: `elevate/internal/request/change.go`, `elevate/internal/request/change_test.go`, `elevate/internal/ticket/change.go`, `elevate/internal/ticket/change_test.go`

**Interfaces:**

- Consumes: Task 2 `pickSigner`, `checkClaims` parts.
- Produces:
  - `const MaxChangeLifetime = 86400`.
  - `type ChangeDevice struct { Kid, Name, Approver string; Key *config.DeviceKey }` (fields after `Kid` omitted for a removal), `type Change struct { V int; Op string; Nodes []string; Device ChangeDevice; Rand string; Exp int64 }`.
  - `func EncodeChange(change Change) ([]byte, error)`, `func DecodeChange(raw []byte) (Change, error)` through `decodeCanonical`, `func (change Change) Validate(now time.Time) error`: `v` = 3, `op` one of the two, `nodes` non-empty without duplicates, an add has every field and `kid` = `DeviceID(key)`, a removal has only `kid`, `rand` 16 bytes, `exp` in the future and at most `MaxChangeLifetime` ahead.
  - `func (change Change) AuditLine(subject, device string) string`: `device-change op=… kid=… name=… nodes=… approver=… [device=…]`.
  - `type CheckedChange struct { Change request.Change; Subject, Device string; Iat int64 }` and `func CheckChange(token string, cfg config.Config, now time.Time) (CheckedChange, error)`: checks 1 to 3 and 5 as for tickets; check 4 replaced by the version 3 rule (Global Constraints); the nonce decodes as a `Change`; `cfg.Node` must be in `Nodes` ("node is not in the change"); request `exp` > now and ≤ `iat` + 86400; `Validate`.

- [ ] **Step 1:** Failing tests in `request/change_test.go`: canonical vectors for an add and a removal (pin the exact bytes); a removal with a `name` is refused; a duplicate node; `exp` over 24 hours; a 5632-byte limit does not apply (a change with 50 node names passes).
- [ ] **Step 2:** Failing tests in `ticket/change_test.go`: an authentik-approved change checked 6 hours after its token `exp` passes; `iat` 24 hours and 31 seconds ago is refused; request `exp` past, or more than 86400 after `iat`, is refused; a node not in the list; a device-approved change passes; a version 1 nonce given to `CheckChange` is refused; and in `ticket_test.go`, a version 1 ticket 6 minutes after its token `exp` is still refused.
- [ ] **Step 3:** Run `go test ./internal/request/... ./internal/ticket/...`. Expected: FAIL.
- [ ] **Step 4:** Implement.
- [ ] **Step 5:** Verify (Go part). Commit `feat(elevate): version 3 device changes and their checks`.

### Task 4: Apply, list and remove (shared core and Linux modes)

**Files:**

- Create: `elevate/internal/devices/devices.go`, `elevate/internal/devices/devices_test.go`, `elevate/internal/platform/linuxhost/devices_linux.go`, `elevate/internal/platform/linuxhost/devices_linux_test.go`
- Modify: `elevate/wiring_linux.go`, `elevate/internal/cli/cli.go` (usage)

**Interfaces:**

- Consumes: Tasks 1 and 3; `usedstore.UsedStore.Claim`; the audit writers.
- Produces:
  - `type Result string` with `Applied = "applied"`, `Already = "already"`.
  - `func Apply(cfg config.Config, checked ticket.CheckedChange, now time.Time) (config.Config, Result, error)`: pure. Ordering rule of decision 12 first (compare `checked.Iat` with the device's `ChangedAt` or the `Removed` entry; not newer: refuse "a newer change of this device was applied"). Add of a present key: `Already` (and update `ChangedAt`). Removal of an absent `kid`: `Already` (record `Removed`). Removal that leaves no signer: refuse "the node would have no signer". Drop `Removed` entries older than 86400 seconds.
  - `type Lister` output: `func List(cfg config.Config) Signers` with `type Signers struct { Authentik bool; Issuer string; Devices []ListedDevice }` and `ListedDevice{Kid, Name, Approver, Fingerprint string}`; printed as JSON.
  - `func Remove(cfg config.Config, kid string, now time.Time) (config.Config, error)`: the local removal, same "no signer" rule, records `Removed` with `now`.
  - Linux modes (root only, `Geteuid() == 0`, else exit 1 "devices: needs root"): `devices apply <ticket>` (load, `CheckChange`, `Apply`, claim the number with `exp`, audit, `SaveConfig`, print `applied` or `already`), `devices list` (JSON on stdout), `devices remove <kid>` (load, `Remove`, audit `device-remove-local kid=…`, save, print `removed`). Order in apply: check, apply in memory, claim, audit, save. A save failure after the claim prints the error and exits 1; the hub then shows `refused` for that node and the owner approves again.

- [ ] **Step 1:** Failing tests in `devices_test.go`: add, add again (`Already`), removal, removal of an absent key (`Already`), removal before the older add then the add (refused), re-add after removal with a newer `iat` (applied), the last signer cannot go, old `Removed` entries are dropped.
- [ ] **Step 2:** Failing tests in `devices_linux_test.go` with the fake clock and a temp folder: apply prints `applied` and writes the file; a replay of the same ticket is refused by the used store; a non-root caller is refused; `list` prints the JSON; `remove` writes and audits.
- [ ] **Step 3:** Run `go test ./...`. Expected: FAIL.
- [ ] **Step 4:** Implement and wire `"devices": devicesMode.Command` in `wiring_linux.go`.
- [ ] **Step 5:** Verify (Go part). Commit `feat(elevate): apply, list and remove device changes on Linux`.

### Task 5: Windows: pipe operations and admin modes

**Files:**

- Modify: `elevate/internal/platform/winhost/serve_windows.go`, `elevate/internal/platform/winhost/serve_windows_test.go`, `elevate/wiring_windows.go`
- Create: `elevate/internal/platform/winhost/devices_windows.go`, `elevate/internal/platform/winhost/devices_windows_test.go`

**Interfaces:**

- Consumes: Task 4 `devices.Apply`, `devices.List`, `devices.Remove`.
- Produces: two new pipe request lines next to today's run request, told apart by an `op` field: `{"op":"devices-apply","ticket":"…"}` answers `{"result":"applied"|"already"}` or `{"error":"…"}`; `{"op":"devices-list"}` answers the `Signers` JSON. The pipe's access list stays the session accounts of `elevate.json`, which on a Windows node include the node service account. CLI modes for an elevated PowerShell: `devices list` and `devices remove <kid>` (need an administrator token; else "devices: needs an administrator").

- [ ] **Step 1:** Failing tests (Windows build tag, run with `GOOS=windows go vet` locally and on CI): the two pipe ops through the existing test pipe harness; a line with an unknown `op` is refused; `devices remove` without admin is refused.
- [ ] **Step 2:** Implement; the audit goes to the Application log as today.
- [ ] **Step 3:** Verify (Go part, both GOOS). Commit `feat(elevate): device changes through the Windows elevate service`.

### Task 6: Node routes and the platform part

**Files:**

- Create: `server/src/sudo/node/ElevateSigners.ts` (interface and types), `server/src/platform/linux/LinuxElevateSigners.ts`, `server/src/platform/windows/WinElevateSigners.ts`, `server/src/sudo/api/handlers/nodeDevices.ts`, `server/test/sudo/node/devices.test.ts`, `server/test/platform/linux/LinuxElevateSigners.test.ts`, `server/test/platform/windows/WinElevateSigners.test.ts`
- Modify: `server/src/sudo/node/types.ts`, `server/src/sudo/api/node.ts`, `server/src/platform/driver.ts`, `server/src/platform/linux/index.ts`, `server/src/platform/windows/index.ts`, `server/src/sudo/index.ts`, `shared/contracts/` only if a stream type changes (it should not)

**Interfaces:**

- Produces:
  - `interface ElevateSigners { list(): Promise<SignerList | undefined>; apply(ticket: string): Promise<ApplyOutcome> }`, `type SignerList = { authentik: boolean; devices: { kid: string; name: string; approver: string; fingerprint: string }[] }`, `type ApplyOutcome = { result: "applied" | "already" } | { error: string }`. `list` gives `undefined` when the helper is missing or not set up.
  - Linux: runs `ELEVATE_HELPER_PATH devices list|apply <ticket>` with the driver's `run` runner, as the node service user (root). If the service is not root, `apply` answers `{ error: "the node service does not run as root" }`.
  - Windows: one pipe client call per operation, as in Task 5.
  - `PlatformDriver` gains `elevateSigners?: () => ElevateSigners`.
  - Node routes in `sudoNodeApi` (hub-only token, as the other node sudo routes): `GET /api/sudo/signers` → 200 `SignerList` or 404 when `undefined`; `POST /api/sudo/devices/apply` with `{ ticket }` → 200 `ApplyOutcome` (an `error` is still 200: the hub records it).

- [ ] **Step 1:** Failing tests: the two routes with a fake `ElevateSigners`; the Linux part with a fake runner (argv exactly `[helper, "devices", "apply", ticket]`, parse of the JSON, the not-root answer); the Windows part with a fake pipe.
- [ ] **Step 2:** Run `bun test server/test/sudo server/test/platform`. Expected: FAIL.
- [ ] **Step 3:** Implement. `server/test/platform-boundary.test.ts` must stay green.
- [ ] **Step 4:** Verify. Commit `feat(sudo): node routes for signers and device changes`.

### Task 7: Hub: device store and change requests

**Files:**

- Create: `server/src/sudo/hub/SudoDeviceStore.ts`, `server/src/sudo/hub/SudoChangeService.ts`, `server/src/sudo/hub/change.ts` (canonical encode of version 3, fingerprint, device id), `server/test/sudo/hub/SudoDeviceStore.test.ts`, `server/test/sudo/hub/SudoChangeService.test.ts`, `server/test/sudo/hub/change.test.ts`
- Modify: `server/src/dependency-injection/sudo.ts`, `server/src/sudo/index.ts`

**Interfaces:**

- Produces:
  - `change.ts`: `encodeChange(change: ChangeRequest): string` (base64url of the exact canonical bytes of Task 3; the test reuses the Go vectors as literals), `fingerprint(key: DeviceKey): string`, `deviceId(key): string`, `shortFingerprint(fp): string`.
  - `SudoDeviceStore` (`<state_dir>/sudo/devices.json`, mode 600, folder 700): `devices(): EnrolledDevice[]`, `changes(): ChangeRecord[]`, `save…` methods. `EnrolledDevice = { kid, name, approver, key, fingerprint, addedAt }`. `ChangeRecord = { id, op, device, nodes, nonce, exp, createdAt, state: "pending" | "approved" | "denied" | "expired", ticket?: string, perNode: Record<string, "waiting" | "applied" | "already" | "expired" | { refused: string }> }`. No secret is stored; the ticket is a signed public value.
  - `SudoChangeService`: `beginAdd(input: { name, approver, key }, by: string): ChangeRecord` (node list = every host whose `GET /api/sudo/signers` answered, from a cached map that `refreshSigners()` fills), `beginRemove(kid, by)`, `pending(): ChangeRecord[]`, `approve(id, ticket): Promise<void>` (stores the ticket, delivers), `deny(id, by)`, `deliver(id)`, `listen(bus)` (on `host.online` delivers every approved change still `waiting` for that host; on a timer, marks `expired` after `exp`), `stop()`. Delivery posts `POST /api/sudo/devices/apply` through the host client and records the outcome. After an `applied` add on every node, the device enters `devices()`; after a removal is approved, the device leaves `devices()` at once and the per-node states show the progress.
  - A change entry is also an approval for the authentik path: `SudoService` gains `addChange(record: { id, nonce, exp }): void` and routes its callback ticket for such an entry to `SudoChangeService.approve`, not to a node. `/sudo/open/:id` works for it as for a sudo request.

- [ ] **Step 1:** Failing tests in `change.test.ts`: the Go vectors; fingerprint and id of the Task 1 key.
- [ ] **Step 2:** Failing tests in `SudoChangeService.test.ts` with fake hosts and fake timers: an add goes to every node that reports sudo; an offline node gets it on `host.online`; a node offline until `exp` shows `expired`; a `refused` answer is recorded; a deny ends the change; a second approval of a finished change is refused; the store holds no field named like a secret (`secret`, `private`, `d`).
- [ ] **Step 3:** Run `bun test server/test/sudo/hub`. Expected: FAIL.
- [ ] **Step 4:** Implement; wire in `dependency-injection/sudo.ts` (start and stop through `Lifecycle`).
- [ ] **Step 5:** Verify. Commit `feat(sudo): hub device store and change requests`.

### Task 8: Hub routes, device tickets and sudo without authentik

**Files:**

- Create: `server/src/sudo/api/handlers/devices.ts` (hub handlers), `server/test/sudo/api/devices.test.ts`
- Modify: `server/src/sudo/api/hub.ts`, `server/src/sudo/api/handlers/hub.ts`, `server/src/sudo/hub/SudoService.ts`, `server/test/sudo/hub/SudoService.test.ts`, `server/src/dependency-injection/sudo.ts`, `cli/src/sudocmd.ts` only if the waiting text needs it (it should not)

**Interfaces:**

- Consumes: Task 7.
- Produces (all `admin`):
  - `POST /api/sudo/requests/:id/device-ticket` `{ ticket }`: the request must be pending and the ticket a compact JWS with three parts; the hub forwards it to the node with the same `ticket` post as an authentik ticket. First valid wins; 409 when not pending.
  - `GET /api/sudo/devices` → `{ devices: EnrolledDevice[], changes: ChangeRecord[] }` (without `ticket`).
  - `POST /api/sudo/devices` `{ name, approver?, key }` → 201 `ChangeRecord` (with `fingerprint` and `shortFingerprint`); 400 for a key that is not P-256.
  - `DELETE /api/sudo/devices/:kid` → 201 `ChangeRecord`.
  - `POST /api/sudo/devices/changes/:id/device-ticket` `{ ticket }` → 204; `POST /api/sudo/devices/changes/:id/deny` → 204.
  - `SudoService` without `oidc`: it no longer refuses every request. It accepts requests, posts the link `<public_url>/access` to the node (so `claude-rc sudo` prints a useful line), and waits for a device ticket. `/sudo/open/:id` answers 409 "authentik is not set up" in that case.

- [ ] **Step 1:** Failing route tests: each route's happy path and its 400/404/409; a non-admin gets 403; the device-ticket route forwards exactly once; a hub with no `[sudo]` table accepts a request and gives the `/access` link.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement; handlers stay thin (parse, one service call, map).
- [ ] **Step 4:** Verify. Commit `feat(sudo): hub routes for device tickets and device changes`.

### Task 9: authentik blueprint: version 3

**Files:**

- Modify: `server/src/authentik/expressions/show.py`, `server/src/authentik/expressions/check.py`, `server/src/authentik/expressions/validate.py`, their tests (find them with `grep -rl "show.py" server/test scripts`), `scripts/authentik/blueprint-model.ts` only if the model changes (it should not), the generated blueprint asset through `scripts/authentik/gen-blueprint.ts`

**Interfaces:**

- Produces: the authentik page shows, for `v` = 3: "Add device" or "Remove device", the device name, the short fingerprint (computed in Python with `hashlib` from the same thumbprint input), and the node list, one per line. The check refuses a version 3 request whose `exp` is more than 86400 seconds after now, and any `op` other than the two.

- [ ] **Step 1:** Failing tests that run the expressions on the Task 3 vectors: the shown text, the fingerprint equal to Go's, the 24-hour refusal, a version 1 and 2 request still shown and checked as before.
- [ ] **Step 2:** Implement; regenerate the blueprint and commit the generated file.
- [ ] **Step 3:** Verify. Commit `feat(authentik): the sudo page shows and checks device changes`.

### Task 10: Install flags

**Files:**

- Modify: `server/src/sudo/node/ElevateInstaller.ts` and its test, the `elevate install` command parser (find with `grep -rn "key-fingerprint" server/src cli/src`), `cli/src` node setup (`--sudo-*` flags) and its test, `deploy/install-binary.sh`, `deploy/windows/install.ps1`, `server/test/deploy` tests for those scripts if present

**Interfaces:**

- Produces: `ElevateInstallOptions` gains `devices?: { keyFile: string; fingerprint?: string; name?: string; approver?: string }[]`; `issuer`, `clientId`, `approvers` become optional together. Flags repeat as a group: the nth `--device-fingerprint`, `--device-name`, `--device-approver` belong to the nth `--device-key`. `--device-approver` defaults to the only authentik approver, else to the device name. Each key's full fingerprint must match, or `--interactive` asks; a mismatch stops before any write. Node setup: `--sudo-device-key`, `--sudo-device-fingerprint`, `--sudo-device-name` (repeatable, same grouping). `install.ps1`: `-SudoDeviceKey`, `-SudoDeviceFingerprint`, `-SudoDeviceName` (arrays).

- [ ] **Step 1:** Failing tests: install with only devices; with authentik and two devices; a fingerprint mismatch writes nothing; a device flag count that does not match the keys stops; authentik flags given partly stop.
- [ ] **Step 2:** Implement.
- [ ] **Step 3:** Verify. Commit `feat(sudo): install flags for device signers`.

### Task 11: Web UI

**Files:**

- Create: `web/src/routes/settings/sudo-devices/+page.svelte`, `web/src/lib/features/sudo/devices/` (`SudoDevicesPage.svelte`, `AddDeviceSheet.svelte`, `ChangeApproval.svelte`, `devicesQuery` in `queries.ts`, `api.ts` additions, view model `devices.svelte.ts`, tests and harnesses beside them)
- Modify: `web/src/lib/features/sudo/SudoRequestRow.svelte` and test, `web/src/lib/features/access/AccessPage.svelte` and test, the Settings navigation (find with `grep -rn "settings/ssh" web/src/lib`)

**Interfaces:**

- Consumes: the Task 8 routes.
- Produces:
  - Settings, Sudo devices (admin only): each device with name and short fingerprint, and a row per node (`applied`, `waiting`, `expired`, `refused: …`, or `missing`). Add device: a sheet with name and a pasted JWK (textarea from `components/ui`), shows the short fingerprint in large type before it sends. Remove device: a confirm that also says to remove a lost phone on each node by hand if the hub may be compromised.
  - Access requests: a pending change shows its own heading, the warning text of Global Constraints, the fingerprint in large type and the node list, with Open (authentik) when the hub has authentik, and Deny.
  - A sudo request on a node whose signers have no authentik shows "Approve on your phone" and no authentik button.

- [ ] **Step 1:** Failing Vitest tests for each item above (fake fetch, as `AccessPage.test.ts` does).
- [ ] **Step 2:** Implement with shadcn-svelte components; run the Svelte autofixer on each changed `.svelte` file.
- [ ] **Step 3:** Verify. Commit `feat(web): sudo devices and device change approvals`.

### Task 12: Software signer for tests

**Files:**

- Create: `scripts/dev/sudo-device-sign.ts`, `scripts/dev/sudo-device-sign.test.ts`

**Interfaces:**

- Produces: `bun scripts/dev/sudo-device-sign.ts keygen <file>` (P-256 private JWK in `<file>`, mode 600; prints the public JWK, the full and short fingerprint); `sign --key <file> --hub <url> --request <id> --approver <name>` (reads the request's nonce from `GET /api/sudo/requests`, signs a device ticket, posts it to the device-ticket route, with the CLI login of `claude-rc`); `sign-change --key <file> --hub <url> --change <id> --approver <name>` (the same for a change). The script prints, once, that a key in a file gives none of the hardware proof.

- [ ] **Step 1:** Failing test: a keygen then a sign makes a ticket that the Go vectors' format matches (header, claims, `nonce` unchanged), checked by decoding, and the fingerprint equals `change.ts`.
- [ ] **Step 2:** Implement with `node:crypto` (`ieee-p1363` signature encoding).
- [ ] **Step 3:** Verify. Commit `feat(dev): a software signer for device tickets`.

### Task 13: Docs and an end-to-end check

**Files:**

- Modify: `docs/sudo-approval.md` (signers, device tickets, the change flow, the 24-hour window, ordering, the removal limit as known behavior, device-only nodes and their repair, diagrams), `docs/security.md` (who the node trusts, the version 3 token rule, what the hub can do: carry, delay, hold back a removal, show a false "applied"; the software signer warning), `docs/install.md` and `docs/cli.md` (flags), `docs/api.md` (routes), `docs/web-ui.md` (Sudo devices page)

- [ ] **Step 1:** Write the docs in the repo's plain-English style.
- [ ] **Step 2:** End-to-end check on a dev hub with one Linux node (`bun run dev:local` and a node from the same checkout, helper from `go build`): keygen, install with the device key, a sudo command approved by `sign`, a second device added through the UI and approved by the first device's `sign-change`, a removal, and the out-of-order case by hand (approve add, approve remove, deliver remove first with the node offline). Write the outcome in the PR body.
- [ ] **Step 3:** Verify. Commit `docs(sudo): device signers`.
