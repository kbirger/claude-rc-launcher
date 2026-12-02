# Sudo Approval Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A session runs one root command after the owner approves that exact command on the authentik page with a passkey. A Go helper behind sudo checks the authentik-signed ticket and runs the command.

**Architecture:** `claude-rc sudo` asks the helper (`claude-rc-elevate request`) for a canonical request and sends it over the instance control socket to the node. The node passes it to the hub as a `sudo.request` event. The hub builds an authentik authorize link with the request as `nonce`, pushes it, and lists it on the web page. Authentik shows the request, asks for the passkey and redirects to the hub callback. The hub exchanges the code and gives the ID token to the node, the node gives it to the waiting CLI, and the CLI runs `sudo -n /usr/local/libexec/claude-rc-elevate run <token>`. The helper checks everything and calls `execve`.

**Tech Stack:** Bun 1.4.4 and TypeScript (hub, node, CLI, setup scripts), Hono, openid-client 6, Svelte 5 with shadcn-svelte (web), Go with the standard library only (helper), authentik 2026.8.4.

**Spec:** `docs/superpowers/specs/2026-12-02-sudo-approval-design.md`. The tested authentik expressions and the spike harness are in `docs/superpowers/specs/2026-12-02-sudo-approval-spike/`.

## Global Constraints

- The helper uses the Go standard library only. No third-party Go module. `go.mod` pins the Go version.
- The helper reads a command only from the signed `nonce`. It never takes a command from an argument, the environment or a file.
- Canonical request: JSON keys in the order `v`, `node`, `user`, `runas`, `cwd`, `argv`, `rand`, `exp`, no spaces, Go `encoding/json` string rules, `v` = 1, `rand` = 16 random bytes as base64url without padding, at most 4096 bytes in total.
- Request expiry: 300 seconds by default, at most 600. Clock skew allowed for the token `exp`: 30 seconds.
- The ticket must be ES256, from a pinned key id, with `iss` and `aud` equal to the configured values.
- Node files: `/usr/local/libexec/claude-rc-elevate` (755), `/etc/claude-rc/elevate.json` (644), `/var/lib/claude-rc-elevate/` (700), `/etc/sudoers.d/claude-rc-elevate` (440, checked with `visudo -cf`). All belong to root.
- Sudoers line for each session user: `<user> ALL=(root) NOPASSWD: /usr/local/libexec/claude-rc-elevate run *`.
- Authentik flow check of the request: only prompt expressions and prompt validation policies. Never a flow policy or a stage binding policy, because authentik caches those results.
- The `sudo_check` prompt field is type `text`. Never `hidden`, `static` or read-only.
- Provider: confidential, grant types exactly `["authorization_code"]`, `sub_mode` `user_username`, one strict redirect `<public_url>/sudo/callback`, a dedicated ES256 key.
- The authentik API token comes from `AUTHENTIK_TOKEN` only, never from a flag.
- Run lint as `bun run lint`, never `bunx eslint` (under Node, import-x reports false errors).
- Hub text never shows the command. Only the authentik page shows it.
- No Windows support. The `sudoRequests` setting does not exist on Windows nodes.
- The node updater never changes the helper. Only `claude-rc-launcher elevate install` writes it.
- Before each commit, run `bun run test`, `bun run typecheck`, `bun run lint` and `bun run --cwd web check`. Go tasks also run `go vet ./...` and `go test ./...` in `elevate/`.
- Documents follow the project's plain English rules (simple-english skill).

## Review Focus

1. Arguments with `<`, `&`, non-ASCII letters, newlines and bidi characters. The request must survive canonical encoding, and the authentik page must show them escaped. Pinned in Task 1 (vectors) and Task 15 (page text).
2. Two `run` calls with the same ticket at the same moment. Exactly one runs. Pinned in Task 2 (`TestUsedStoreConcurrent`).
3. The helper started without sudo (no `SUDO_USER`), or with a `SUDO_USER` whose uid differs from `SUDO_UID`. It must refuse. Pinned in Task 2.
4. The session ends, the instance turns `sudoRequests` off, or the hub restarts while `claude-rc sudo` waits. The command must stop with a clear message and never hang. Pinned in Task 5 and Task 6.
5. A request bigger than 4096 bytes. The helper must refuse it in `request` mode with a message that names the limit. Pinned in Task 3.

---

### Task 1: Go module and canonical request

**Files:**
- Create: `elevate/go.mod`, `elevate/request.go`, `elevate/request_test.go`, `elevate/testdata/vectors.json`
- Modify: `.github/workflows/ci.yml`, `CLAUDE.md`, `docs/development.md`

**Interfaces:**
- Produces (Go, package `main`):
  - `type Request struct { V int; Node, User, Runas, Cwd string; Argv []string; Rand string; Exp int64 }` with JSON tags `v,node,user,runas,cwd,argv,rand,exp` in that field order.
  - `func EncodeRequest(r Request) ([]byte, error)`: canonical bytes. Error when longer than `MaxRequestBytes = 4096`.
  - `func DecodeRequest(b []byte) (Request, error)`: `json.Decoder` with `DisallowUnknownFields`, then `EncodeRequest` again and `bytes.Equal` with the input. Error text `request is not in canonical form` on a mismatch.
  - `func (r Request) Validate(now time.Time) error`: `v == 1`, non-empty `argv`, `argv[0]` absolute, `cwd` absolute, `rand` decodes to 16 bytes, `exp > now`, `exp <= now + 600`.
- Produces: `elevate/testdata/vectors.json`, a list of `{ "name", "requestJson", "valid", "error" }` cases. Task 12 reads the same file from TypeScript.

- [ ] **Step 1: Write `vectors.json` and the failing tests**

Vector cases (names): `valid-simple` (`["/usr/bin/apt-get","install","-y","jq"]`), `valid-special-chars` (an argument `</code><h1>x</h1>`, an argument `é`, an argument with `\n`, an argument with U+202E), `duplicate-key` (`exp` twice), `unknown-key` (extra `"x":1`), `key-order` (`node` before `v`), `spaces` (`{"v": 1,...}`), `relative-program` (`["apt-get"]`), `empty-argv`, `short-rand` (8 bytes), `too-big` (one argument of 4100 bytes), `v2`.

```go
func TestVectors(t *testing.T)          // for each vector: DecodeRequest + Validate(fixedNow) gives valid/error as listed
func TestEncodeRoundTrip(t *testing.T)  // EncodeRequest(DecodeRequest(b)) == b for every valid vector
func TestEncodeTooBig(t *testing.T)     // error contains "4096"
```

- [ ] **Step 2: Run the tests and see them fail**

Run: `cd elevate && go test ./...`
Expected: FAIL, `undefined: DecodeRequest`.

- [ ] **Step 3: Implement `request.go`**

Use `json.NewEncoder` with `SetEscapeHTML(false)` and trim the trailing newline, so `<` stays `<`. Record this choice in the canonical form comment.

- [ ] **Step 4: Run the tests and see them pass**

Run: `cd elevate && go vet ./... && go test ./...`
Expected: PASS.

- [ ] **Step 5: Add Go to CI and the docs**

In `ci.yml` job `test`, add `actions/setup-go@v5` with `go-version-file: elevate/go.mod`, then `go vet ./...` and `go test ./...` with `working-directory: elevate`. In `CLAUDE.md` (Commands) and `docs/development.md`, say that Go builds the helper in `elevate/` and give the two commands.

- [ ] **Step 6: Commit**

```bash
git add elevate .github/workflows/ci.yml CLAUDE.md docs/development.md
git commit -m "feat(elevate): canonical sudo request in a Go helper module"
```

### Task 2: Ticket checks, configuration and the used-number store

**Files:**
- Create: `elevate/config.go`, `elevate/ticket.go`, `elevate/used.go`, `elevate/ticket_test.go`, `elevate/used_test.go`

**Interfaces:**
- Consumes: `Request`, `DecodeRequest`, `Validate` (Task 1).
- Produces:
  - `type Config struct { Node, Issuer, ClientID string; Keys []JWK; Approvers, RunAs []string; Path string }`, JSON keys `node, issuer, clientId, keys, approvers, runAs, path`. `func LoadConfig(path string) (Config, error)` refuses a file that is not owned by root or is writable by group or others (skip the owner check when `os.Getuid() != 0`, for tests).
  - `type JWK struct { Kid, Kty, Crv, X, Y string }` (P-256 only).
  - `type Caller struct { User string; UID int }` from `SUDO_USER` and `SUDO_UID`. `func CallerFromEnv(getenv func(string) string, lookup func(string) (*user.User, error)) (Caller, error)` refuses a missing `SUDO_USER`, a bad `SUDO_UID`, or a uid that differs from the passwd uid.
  - `func CheckTicket(token string, cfg Config, caller Caller, now time.Time) (Request, error)`: checks 1 to 9 of the spec section "The checks in the helper", in that order. The error text names the failed check, for example `ticket: audience is not claude-rc-sudo`.
  - `type UsedStore struct { Dir string }`. `func (s UsedStore) Claim(rand string, exp int64, now time.Time) error`: takes `flock` on `<Dir>/lock`, refuses a known `rand` with `ticket: already used`, appends `rand exp`, drops expired lines, writes through a temp file and `rename`.

- [ ] **Step 1: Write the failing tests**

Tests make a P-256 key with `ecdsa.GenerateKey`, sign tokens in the test, and build the config from the public key.

```go
func TestCheckTicketValid(t *testing.T)
func TestCheckTicketRefuses(t *testing.T) // table: alg HS256, alg none, unknown kid, bad signature, wrong iss,
                                          // aud other, aud list with two ids, token exp 31 s ago, sub not approver,
                                          // nonce not canonical, node other, user other, runas not allowed,
                                          // request exp > iat+600, request expired. Each case asserts the error text.
func TestCheckTicketSkew(t *testing.T)    // token exp 20 s ago passes
func TestCallerFromEnv(t *testing.T)      // missing SUDO_USER, SUDO_UID "abc", uid mismatch: all refuse
func TestUsedStoreClaim(t *testing.T)     // second Claim of the same rand fails with "already used"
func TestUsedStorePrunes(t *testing.T)    // an expired entry is gone after the next Claim
func TestUsedStoreConcurrent(t *testing.T) // 20 goroutines Claim the same rand: exactly one nil error
```

- [ ] **Step 2: Run the tests and see them fail**

Run: `cd elevate && go test ./...`
Expected: FAIL, undefined names.

- [ ] **Step 3: Implement `config.go`, `ticket.go` and `used.go`**

Verify ES256 with `ecdsa.Verify` on the raw 64-byte `r||s` signature split into two big integers. Use `syscall.Flock` for the lock.

- [ ] **Step 4: Run the tests and see them pass**

Run: `cd elevate && go vet ./... && go test ./...`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add elevate
git commit -m "feat(elevate): check authentik tickets and keep used numbers"
```

### Task 3: The `request` and `run` modes, and the release build

**Files:**
- Create: `elevate/main.go`, `elevate/run.go`, `elevate/main_test.go`
- Modify: `scripts/ci/compile-binaries.sh`, `.github/workflows/release.yml`

**Interfaces:**
- Consumes: Tasks 1 and 2.
- Produces: the binary `claude-rc-elevate` with two modes. Fixed paths: `/etc/claude-rc/elevate.json`, `/var/lib/claude-rc-elevate`.
  - `claude-rc-elevate request [--runas <user>] [--expires <seconds>] -- <argv...>`: runs as the session user, without sudo. Resolves `argv[0]` with `Config.Path` (refuses `program not found: <name>`), takes the user from the real uid and the folder from `os.Getwd`, fills `rand` and `exp` (`--expires` defaults to 300, at most 600), and prints the base64url request on one line. Refuses more than 4096 bytes with `the command is too long: the request is <n> bytes, the limit is 4096`.
  - `claude-rc-elevate run <token>`: needs euid 0. Loads the config, `CallerFromEnv`, `CheckTicket`, `UsedStore.Claim`, writes the syslog line (`log/syslog`, `LOG_AUTHPRIV|LOG_NOTICE`, tag `claude-rc-elevate`, text `approved by <sub>: user=<u> runas=<r> cwd=<json> argv=<json> rand=<rand>`), switches to the run-as user (`syscall.Setgroups` from `user.LookupGroupIds`, `Setgid`, `Setuid`), `Chdir`, builds the environment (`PATH` from the config, `HOME`, `USER`, `LOGNAME`, `SHELL` of the run-as user, `TERM` if set) and calls `syscall.Exec`. Exit code 1 with `claude-rc-elevate: <reason>` on stderr for every refusal.
  - `func buildEnv(target *user.User, shell, path, term string) []string` and `func resolveProgram(name, path string) (string, error)` are the testable parts.

- [ ] **Step 1: Write the failing tests**

```go
func TestResolveProgram(t *testing.T)   // "sh" resolves to an absolute path; "/bin/sh" stays; "no-such-x" fails
func TestBuildEnv(t *testing.T)         // exactly PATH, HOME, USER, LOGNAME, SHELL, TERM; no LD_PRELOAD from the caller
func TestRequestModeTooBig(t *testing.T) // re-exec the test binary in request mode with 5000 bytes: exit 1, message names 4096
func TestRunNeedsRoot(t *testing.T)     // run mode as a normal user: exit 1, "must run through sudo"
```

Use the `TestMain` re-exec pattern (`os.Args[0]` with an environment flag) for the mode tests.

- [ ] **Step 2: Run the tests and see them fail**

Run: `cd elevate && go test ./...`
Expected: FAIL.

- [ ] **Step 3: Implement `main.go` and `run.go`**

`request` mode reads the config only for `Node` and `Path`. It must work for a normal user, so `elevate.json` stays mode 644.

- [ ] **Step 4: Run the tests and see them pass**

Run: `cd elevate && go vet ./... && go test ./...`
Expected: PASS.

- [ ] **Step 5: Add the helper to the release**

In `compile-binaries.sh`, before `sha256sum`, build `CGO_ENABLED=0 GOOS=linux GOARCH=amd64` to `dist/claude-rc-elevate-linux-x64` and `GOARCH=arm64` to `dist/claude-rc-elevate-linux-arm64`, with `-trimpath -ldflags "-s -w -X main.version=$version"`. In `release.yml`, add `actions/setup-go@v5` with `go-version-file: elevate/go.mod` before "Compile binaries".

- [ ] **Step 6: Commit**

```bash
git add elevate scripts/ci/compile-binaries.sh .github/workflows/release.yml
git commit -m "feat(elevate): request and run modes, release build"
```

### Task 4: The `sudoRequests` instance setting and the control socket

**Files:**
- Modify: `server/src/instances/settings.ts`, `server/src/instances/ChangeLock.ts`, `server/src/app.ts`, `server/src/platform/linux/LinuxInstances.ts`, `server/src/platform/linux/unit.ts`, `server/src/platform/linux/ssh.ts`, `server/src/platform/linux/LinuxSshControl.ts`, the settings form in `web/src/lib/features/instances/` that shows `sshRequests`
- Test: the matching files in `server/test/instances/`, `server/test/platform/linux/`, `web/src/lib/features/instances/`

**Interfaces:**
- Produces: `InstanceSettings.sudoRequests: boolean` (default `false`), with help text "A session can ask to run one command as root with claude-rc sudo. The owner approves each command on the authentik page." The Windows help list filters it out, as it does `sshRequests`.
- Produces: the control socket of an instance exists when `sshRequests || sudoRequests`. `LinuxSshControl` gets `options.allow: { ssh: boolean; sudo: boolean }`. The ops `targets` and `request` answer `{ ok: false, error: "SSH requests are off for this instance" }` when `allow.ssh` is false. The `sudo` op (Task 5) answers `"sudo requests are off for this instance"` when `allow.sudo` is false.

- [ ] **Step 1: Write the failing tests**

Tests: the setting round-trips through the settings patch and the unit file; a unit with only `sudoRequests` has `CLAUDE_RC_SSH_CONTROL`; the control socket of a sudo-only instance refuses `request` with the SSH message; turning both off stops the socket and emits `ssh.instance-off` (existing behavior) and `sudo.instance-off` (new event, `{ type: "sudo.instance-off"; instanceId }` in `NodeEvent`).

- [ ] **Step 2: Run the tests and see them fail**

Run: `bun test server/test/instances server/test/platform/linux`
Expected: FAIL.

- [ ] **Step 3: Implement the setting and the gating**

Follow every place that handles `sshRequests` (found with `grep -rn sshRequests server/src web/src`). Do not rename the control socket or `CLAUDE_RC_SSH_CONTROL`.

- [ ] **Step 4: Run the tests and see them pass**

Run: `bun run test && bun run typecheck && bun run lint && bun run --cwd web check`
Expected: PASS. Run the Svelte autofixer on each changed `.svelte` file.

- [ ] **Step 5: Commit**

```bash
git commit -am "feat(instances): sudoRequests setting opens the control socket"
```

### Task 5: Node side of a sudo request

**Files:**
- Create: `server/src/sudo/index.ts`, `server/src/sudo/node/SudoBroker.ts`, `server/src/sudo/api/node.ts`
- Modify: `server/src/hosts/NodeEvents.ts`, `server/src/platform/linux/LinuxSshControl.ts`, `server/src/platform/linux/ssh.ts`, `server/src/nodemain.ts`, `server/src/app.ts`
- Test: `server/test/sudo/node/SudoBroker.test.ts`, `server/test/sudo/api/node.test.ts`, `server/test/platform/linux/LinuxSshControl.test.ts`

**Interfaces:**
- Produces: `NodeEvent` `{ type: "sudo.request"; requestId: string; instanceId: string; nonce: string; reason?: string }`.
- Produces: `class SudoBroker` with `request(input: { instanceId: string; nonce: string; reason?: string }, onLink: (url: string) => void): Promise<{ token: string }>`, `link(requestId: string, url: string): boolean`, `ticket(requestId: string, token: string): boolean`, `reject(requestId: string, reason: string): void`, `endInstance(instanceId: string, reason: string): void`. Timeout 660 000 ms (the 600 s request limit plus one minute), message `no answer from the hub`.
- Produces: node routes under `/api/sudo`, hub-signed like `/api/ssh`: `POST /requests/:id/link {url}`, `POST /requests/:id/ticket {token}`, `POST /requests/:id/reject {reason}`. Unknown id: 404.
- Produces: control socket op `sudo` `{op:"sudo", nonce, reason?}`. The answer is two lines: first `{ ok: true, link: <url> }` when the hub sends the link, then `{ ok: true, token }` or `{ ok: false, error }`. The CLI (Task 8) reads both.

- [ ] **Step 1: Write the failing tests**

Tests: `request` emits `sudo.request` with a fresh `requestId` and the socket's instance id (a field `instanceId` in the message is ignored); `link` calls `onLink`; `ticket` resolves; `reject` rejects with the reason; `endInstance` rejects with `the instance stopped sudo requests`; an unknown id gives 404 on each route; the control op writes the link line and then the token line; a nonce longer than 5600 characters (4096 bytes in base64url is 5462 characters) is refused with `request is too long`.

- [ ] **Step 2: Run the tests and see them fail**

Run: `bun test server/test/sudo server/test/platform/linux/LinuxSshControl.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the broker, the routes and the op**

The `sudo.instance-off` event of Task 4 calls `endInstance`. Add `sudo.request` and `sudo.instance-off` to the hub-only list in `NodeEvents.emit`. The control socket line limit (16 KiB) stays.

- [ ] **Step 4: Run the tests and see them pass**

Run: `bun run test && bun run typecheck && bun run lint`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/src server/test
git commit -m "feat(sudo): node broker, control op and node routes"
```

### Task 6: Hub sudo service and configuration

**Files:**
- Create: `server/src/sudo/hub/SudoService.ts`, `server/src/sudo/hub/SudoPending.ts`, `server/src/sudo/hub/notify.ts`
- Modify: `server/src/config/parse.ts`, `server/src/push/PushService.ts`, `server/src/hubmain.ts`, `deploy/config.example.toml`, `docs/configuration.md`
- Test: `server/test/sudo/hub/SudoService.test.ts`, `server/test/sudo/hub/notify.test.ts`, `server/test/config/` (new cases)

**Interfaces:**
- Produces: hub configuration table `[sudo]` with `issuer` (https), `client_id`, `client_secret_file` (relative to the config folder, mode 600). `Config.sudo?: { issuer: string; clientId: string; clientSecret: string }`. Without the table, sudo is off and a `sudo.request` is refused with `sudo approval is not set up on the hub`.
- Produces: `PushMessage.sudoRequestId?: string`.
- Produces: `function sudoRequestMessage(pending: PendingSudo, nodeName: string, instanceName: string): PushMessage` with title `Sudo approval requested`, body `<node> on <instance>[: <reason cut to 120>]`, `url` = the authentik link, `tag` = `sudo-<id>`. It never holds the nonce text.
- Produces: `type PendingSudo = { id: string; nodeId: string; requestId: string; instanceId: string; reason?: string; createdAt: number; expiresAt: number; link: string }`. `SudoPending` stores each entry together with its PKCE `codeVerifier` and the `nonce`, and `list()` returns only `PendingSudo` objects.
- Produces: `class SudoService` with `onNodeEvent(hostId: string, type: string, data: unknown): void`, `callback(url: URL): Promise<{ ok: true } | { ok: false; error: string }>`, `deny(id: string, by: string): Promise<boolean>`, `list(): PendingSudo[]`, `onNodeOffline(hostId: string): void`, `stop(): void`. `expiresAt` comes from the request `exp` (decode the nonce JSON, read only `exp`), at most 600 s.
- The link: openid-client discovery on `issuer`, `buildAuthorizationUrl` with `redirect_uri` = `<public_url>/sudo/callback`, `scope` = `openid`, `state` = the pending id, `nonce` = the request, `code_challenge` (PKCE S256; keep the verifier in the pending entry). The callback uses `authorizationCodeGrant` with `expectedState` and `expectedNonce`, and sends `tokens.id_token` to the node route `/requests/:requestId/ticket`.

- [ ] **Step 1: Write the failing tests**

Use a fake openid-client configuration (inject `discover` and `exchange` functions). Tests: a `sudo.request` creates one pending entry, sends the link to the node and one push; the push body has no argument text; `callback` with an unknown state gives `{ ok: false, error: "unknown or finished request" }`; `callback` sends the token and removes the entry; `deny` calls the node reject route with `the owner refused` and closes the push (`close: true`, same tag); the entry ends at `expiresAt` and the node gets `the request expired`; `sudo.instance-off` and `onNodeOffline` end the entries of that node with `the node went offline`; `stop()` (hub restart) rejects every entry with `the hub restarted`; config: missing `client_secret_file` and an http issuer are errors; each new entry and each end writes one hub audit line (same style as `sshAudit`) with the id, node, instance and end reason, and never the nonce or the argument text.

- [ ] **Step 2: Run the tests and see them fail**

Run: `bun test server/test/sudo/hub server/test/config`
Expected: FAIL.

- [ ] **Step 3: Implement the service, the config table and the push message**

Wire it in `hubmain.ts` next to the SSH service, for node streams and the local broker (`LOCAL_HOST`), in the same way as the `ssh.*` events. Clean the reason with the same `plain()` rule as `server/src/ssh/hub/notify.ts`. Move `plain()` into `server/src/push/` and export it, so both features use one copy.

- [ ] **Step 4: Run the tests and see them pass**

Run: `bun run test && bun run typecheck && bun run lint`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server deploy docs
git commit -m "feat(sudo): hub service, configuration and push message"
```

### Task 7: Hub routes

**Files:**
- Create: `server/src/sudo/api/hub.ts`
- Modify: `server/src/app.ts`
- Test: `server/test/sudo/api/hub.test.ts`

**Interfaces:**
- Consumes: `SudoService` (Task 6).
- Produces: `GET /sudo/callback` on the app root (no hub login, like `/auth`). It calls `callback(new URL(request.url))` and answers a small HTML page: `Approved. The command runs now. You can close this page.` or `Not approved: <escaped error>`. Status 200 or 400.
- Produces: `GET /api/sudo/requests` (admin role) gives `PendingSudo[]` without the PKCE verifier. `POST /api/sudo/requests/:id/deny` (admin role) gives 204, or 404 for an unknown id. Mount the same router on the CLI API, as `/ssh` is.

- [ ] **Step 1: Write the failing tests**

Tests: the callback needs no session cookie; the list and deny need the admin role (403 for write and read); the list has no `codeVerifier` field; the callback page escapes `<script>` in an error.

- [ ] **Step 2: Run the tests and see them fail**

Run: `bun test server/test/sudo/api/hub.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the routes**

Route handlers only parse and map. All logic stays in `SudoService`.

- [ ] **Step 4: Run the tests and see them pass**

Run: `bun run test && bun run typecheck && bun run lint`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server
git commit -m "feat(sudo): hub callback, list and deny routes"
```

### Task 8: `claude-rc sudo`

**Files:**
- Create: `cli/src/sudocmd.ts`
- Modify: `cli/src/index.ts`, `cli/src/sshcmd.ts` (export `ask` as `askControl` and add a two-line variant), `docs/cli.md`
- Test: `cli/test/sudocmd.test.ts`

**Interfaces:**
- Consumes: the control op `sudo` (Task 5), the helper modes (Task 3).
- Produces: `claude-rc sudo [--reason <text>] [--runas <user>] -- <argv...>`. Steps: run `/usr/local/libexec/claude-rc-elevate request [--runas] -- <argv>`; send `{op:"sudo", nonce, reason}`; print `waiting for approval: <link>`; on the token, run `sudo -n /usr/local/libexec/claude-rc-elevate run <token>` with `stdio: "inherit"` and exit with its code. Error texts: `sudo requests are not set up on this node` (no helper file), `the owner refused`, and the text of the node.
- Produces: `async function sudoCommand(args: string[], deps: SudoDeps): Promise<number>` with `SudoDeps = { environ, runHelper, askControl, runSudo, out, err }`, so tests inject every process call.

- [ ] **Step 1: Write the failing tests**

Tests: no `--` gives the usage and exit 2; no `CLAUDE_RC_SSH_CONTROL` gives `sudo requests are off for this instance` and exit 1; the helper failure text reaches stderr with exit 1; the link line prints before the wait; the token is passed as one argument to `sudo -n <helper> run`; the exit code of `runSudo` is the exit code of the command.

- [ ] **Step 2: Run the tests and see them fail**

Run: `bun test ./cli/test/sudocmd.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `sudocmd.ts` and register `sudo` in `index.ts`**

`sudo` needs no hub login, like `ssh request`.

- [ ] **Step 4: Run the tests and see them pass**

Run: `bun run test && bun run typecheck && bun run lint`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add cli docs
git commit -m "feat(cli): claude-rc sudo asks for one approved root command"
```

### Task 9: Web list and push actions

**Files:**
- Create: `web/src/lib/features/sudo/SudoRequestList.svelte`, `web/src/lib/features/sudo/api.ts`, `web/src/lib/features/sudo/queries.ts`, `web/src/lib/features/sudo/index.ts`, `web/src/lib/features/sudo/SudoRequestList.test.ts`, `web/src/lib/features/sudo/SudoRequestListHarness.svelte`
- Modify: `web/src/lib/features/ssh/SshPage.svelte`, `web/src/service-worker.ts` (and its click handler module), `docs/web-ui.md`

**Interfaces:**
- Consumes: `GET /api/sudo/requests`, `POST /api/sudo/requests/:id/deny` (Task 7), `PushMessage.sudoRequestId` (Task 6).
- Produces: a "Sudo requests" card on the SSH page, above the grant list, shown only to the admin role and only when the list is not empty. Each row: node, instance, reason, time left. Buttons: `Open` (an `<a>` with the authentik link, `target="_blank"`, `rel="noopener noreferrer"`, styled as a button) and `Deny`. The query refreshes every 5 seconds while the list is not empty.
- Produces: the service worker Deny action posts to `/api/sudo/requests/<id>/deny` when the data has `sudoRequestId`, and to the SSH route otherwise. Open goes to `data.url`.

- [ ] **Step 1: Write the failing tests**

Tests: the card is hidden with an empty list and for a non-admin; a row shows the four values; Deny calls the route once and removes the row; Open has the link as `href` and never shows a command; the click handler picks the sudo deny route for `sudoRequestId`.

- [ ] **Step 2: Run the tests and see them fail**

Run: `bun run --cwd web test -- sudo`
Expected: FAIL.

- [ ] **Step 3: Implement the list and the worker change**

Use the shadcn-svelte `Card`, `Button` and `Badge` components, found with the `shadcn-svelte` MCP. Follow `GrantList.svelte` for layout and query style.

- [ ] **Step 4: Run the tests and see them pass**

Run: `bun run test && bun run --cwd web check && bun run lint`
Expected: PASS. Run the Svelte autofixer on each changed `.svelte` file and fix every issue.

- [ ] **Step 5: Commit**

```bash
git add web docs
git commit -m "feat(web): Sudo requests list with Open and Deny"
```

### Task 10: The `sudo-access` skill

**Files:**
- Create: `server/src/sudo/node/skill.ts`
- Modify: `server/src/ssh/node/skill.ts` (take the skill folder name as a parameter), `server/src/platform/linux/ssh.ts`
- Test: `server/test/sudo/node/skill.test.ts`, `server/test/ssh/node/skill.test.ts`

**Interfaces:**
- Produces: `ensureSkill(user, deps)` gets `deps.dir` (default `"ssh-access"`). `SUDO_SKILL` text with the four points of the spec section "The agent skill", and the messages `waiting for approval: <link>`, `the owner refused`, `the request expired`, `sudo requests are off for this instance`, `program not found`, `the command is too long`.
- The Linux control code deploys `sudo-access` for each instance with `sudoRequests` on, through the same runner as `ssh-access`.

- [ ] **Step 1: Write the failing tests**

Tests: the sudo skill lands in `<home>/.claude/skills/sudo-access/SKILL.md`; an edited file stays; the SSH skill still lands in `ssh-access`; the text says to use `claude-rc sudo` and never plain `sudo`.

- [ ] **Step 2: Run the tests and see them fail**

Run: `bun test server/test/sudo/node/skill.test.ts server/test/ssh/node/skill.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the parameter and the skill text**

- [ ] **Step 4: Run the tests and see them pass**

Run: `bun run test && bun run typecheck && bun run lint`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server
git commit -m "feat(sudo): deploy the sudo-access skill"
```

### Task 11: Move the authentik setup into the hub binary

**Files:**
- Move: `scripts/authentik/*.ts` to `server/src/authentik/` (one feature folder; `index.ts` exports `runSetup`, `parseSettings`, `askSettings`)
- Modify: `scripts/authentik-setup.ts` (thin entry that imports `server/src/authentik`), `server/src/index.ts` (subcommand `authentik-setup`), `docs/authentication.md`
- Move tests: `server/test/authentik-*.test.ts` to `server/test/authentik/`

**Interfaces:**
- Produces: `claude-rc-launcher authentik-setup [flags]` with the same flags, environment variables and output as `bun scripts/authentik-setup.ts`.

- [ ] **Step 1: Write the failing test**

`server/test/authentik/entry.test.ts`: `authentikSetupMain(["--public-url","https://rc.example.com"], env, fakeFetch)` prints the plan line `plan only:` and exits 0. The existing setup tests still pass from the new folder.

- [ ] **Step 2: Run the test and see it fail**

Run: `bun test server/test/authentik`
Expected: FAIL, the module does not exist.

- [ ] **Step 3: Move the files and add the subcommand**

Keep file names in PascalCase only where a file holds one class (server layout rules). Fix the imports. Run `bun run lint` for the layout rules.

- [ ] **Step 4: Run all checks**

Run: `bun run test && bun run typecheck && bun run lint`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -A scripts server docs
git commit -m "refactor(authentik): setup code in the hub binary as authentik-setup"
```

### Task 12: The sudo part of the authentik setup

**Files:**
- Create: `server/src/authentik/sudo.ts`, `server/src/authentik/expressions/show.py`, `server/src/authentik/expressions/check.py`, `server/src/authentik/expressions/validate.py` (start from `docs/superpowers/specs/2026-12-02-sudo-approval-spike/expressions/`)
- Modify: `server/src/authentik/settings.ts`, `server/src/authentik/prompt.ts`, `server/src/authentik/hubconfig.ts`, the run function, `docs/authentication.md`
- Test: `server/test/authentik/sudo.test.ts`, `server/test/authentik/expressions.test.ts`

**Interfaces:**
- Consumes: `elevate/testdata/vectors.json` (Task 1), the fake fetch in `server/test/authentik-fake.ts`.
- Produces: settings `sudo: boolean` (flag `--sudo`, env `CLAUDERC_SUDO=1`) and `sudoSlug` (flag `--sudo-slug`, env `CLAUDERC_SUDO_SLUG`, default `claude-rc-sudo`). Interactive question after the existing ones: `Set up sudo approval for sessions? [y/N]`, then the slug.
- Produces: `async function ensureSudo(ctx, settings, publicUrl): Promise<SudoResult>` with `SudoResult = { issuer: string; clientId: string; clientSecret?: string; jwk: { kid: string; kty: "EC"; crv: "P-256"; x: string; y: string }; fingerprint: string }`. Object names: key pair `<slug> signing`, stages `<slug> passkey` and `<slug> prompt`, fields `<slug> show` (`sudo_display`) and `<slug> check` (`sudo_check`), policy `<slug> validate`, flow slug `<slug>-authorization`, provider `Provider for <slug>`, application `<slug>`. Settings of each object as listed in the spec section "Authentik setup script", points 1 to 8. Access: a binding for the admin role group only.
- Produces: after `--apply`, printed issuer, client id, JWK and fingerprint (SHA-256 of the canonical JWK `{"crv","kty","x","y"}` in that order, hex). With `--write-hub-config`: `[sudo]` keys and `sudo-client.secret` (mode 600).
- A 403 answer names the object and says `the token needs admin rights in authentik`.

- [ ] **Step 1: Write the failing tests**

Tests: plan mode lists every object and writes nothing; a second run against a fake that already holds the objects reports 0 changes; a changed expression is reported and patched; the provider body has `grant_types: ["authorization_code"]`, `sub_mode: "user_username"` and one strict redirect; the `sudo_check` field has `type: "text"`; no flow policy binding is created; 403 gives the admin message; the interactive answer `n` skips the part. `expressions.test.ts` runs the three Python files with `python3 -I` against a stub `request` object for each valid vector of `vectors.json` and checks that `show.py` escapes HTML and that `validate.py` marks the plan refused on a fingerprint mismatch. Skip the Python test with a clear reason when `python3` is missing.

- [ ] **Step 2: Run the tests and see them fail**

Run: `bun test server/test/authentik`
Expected: FAIL.

- [ ] **Step 3: Implement `sudo.ts` and the settings**

Read the expressions with Bun's text import, so they are in the compiled binary.

- [ ] **Step 4: Run the tests and see them pass**

Run: `bun run test && bun run typecheck && bun run lint`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server docs
git commit -m "feat(authentik): set up the sudo approval application"
```

### Task 13: `claude-rc-launcher elevate install|remove|status`

**Files:**
- Create: `server/src/sudo/node/ElevateInstaller.ts` (interface `ElevateMachine` and the logic), `server/src/platform/linux/LinuxElevateMachine.ts`, `server/src/platform/linux/elevatecommand.ts`
- Modify: `server/src/platform/linux/index.ts`, `server/src/index.ts`, `docs/install.md`, `docs/security.md` (a section "Sudo approval" with the guarantee and the known limits of the spec)
- Test: `server/test/sudo/node/ElevateInstaller.test.ts`, `server/test/platform/linux/elevatecommand.test.ts`

**Interfaces:**
- Consumes: `downloadAsset` from `server/src/updates`, `VERSION`.
- Produces: `claude-rc-launcher elevate install --issuer <url> --client-id <id> --user <name>... --approver <name>... [--node-name <n>] [--runas <user>...] [--key-fingerprint <hex> | --key-file <path>] [--helper <file>] [--interactive]`, `elevate remove`, `elevate status`. Exit codes like `sshd-dropin`: 0 done, 1 error, 2 usage.
- `install` steps: get the helper (`--helper` file, else `downloadAsset("claude-rc-elevate-linux-<arch>", "v" + VERSION)`); get the key (`--key-file`, else fetch `<issuer>/.well-known/openid-configuration`, then its `jwks_uri`, directly over HTTPS); print the fingerprint (same rule as Task 12) and compare with `--key-fingerprint`, or ask `Is this the fingerprint that the authentik setup printed? [y/N]` with `--interactive`, else refuse; write the four files with their modes (`elevate.json` with the keys of Task 2: `node`, `issuer`, `clientId`, `keys`, `approvers`, `runAs`, `path`, where `path` is `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`); write the sudoers file to a temp file, run `visudo -cf`, then rename; node name defaults to the hostname.
- `remove` deletes the four files. `status` prints each file with its mode and owner, the node name, the key id, and whether `visudo -c` passes.

- [ ] **Step 1: Write the failing tests**

Tests with a fake `ElevateMachine`: install writes exactly the four paths with modes 755, 644, 700 and 440; a fingerprint mismatch writes nothing and exits 1; no fingerprint and no `--interactive` exits 1 with `confirm the key: pass --key-fingerprint or --interactive`; a failing `visudo -cf` leaves no sudoers file; a user name with a space or a comma is refused; status reports a missing file; the command on a non-Linux platform exits 1.

- [ ] **Step 2: Run the tests and see them fail**

Run: `bun test server/test/sudo/node server/test/platform/linux/elevatecommand.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the installer, the Linux machine and the command**

Follow `sshdcommand.ts` and `SshdDropin.ts` for structure and deps injection.

- [ ] **Step 4: Run the tests and see them pass**

Run: `bun run test && bun run typecheck && bun run lint`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server docs
git commit -m "feat(sudo): elevate install, remove and status on Linux"
```

### Task 14: Install script and node setup flags

**Files:**
- Modify: `deploy/install-binary.sh`, `cli/src/nodesetup.ts`, `docs/install.md`, `docs/cli.md`
- Test: `server/test/install.test.ts`, `cli/test/nodesetup.test.ts`

**Interfaces:**
- Consumes: `claude-rc-launcher authentik-setup` (Task 11 and 12), `claude-rc-launcher elevate install` (Task 13).
- Produces, `install-binary.sh` with `--service` (hub): `--authentik-url <url>`, `--public-url <url>`, `--admin-user <name>`, `--sudo`, `--interactive`. With `--authentik-url`, it runs `"$DEST" authentik-setup --public-url ... [--admin-user ...] [--sudo] --apply --write-hub-config "$CONFIG_DIR"` with `AUTHENTIK_URL` set and `AUTHENTIK_TOKEN` from the environment (refuses with `set AUTHENTIK_TOKEN in the environment` when empty), before the readiness check. With `--sudo` on a hub, it also runs `"$DEST" elevate install` with the issuer, client id and fingerprint from the setup output, and `--user` from `--sudo-user`.
- Produces, `install-binary.sh` with `--service --node` and `claude-rc node setup`: `--sudo`, `--sudo-issuer <url>`, `--sudo-client-id <id>`, `--sudo-user <name>` (repeatable), `--sudo-approver <name>` (repeatable), `--sudo-key-fingerprint <hex>`, `--sudo-key-file <path>`. They pass through to `elevate install`.
- Produces, `--interactive` in `install-binary.sh`: `Set up authentik now? [y/N]`, then the authentik address, the hub address, the admin user, the token (read with `read -rs`, exported only to the child), `Set up sudo approval for sessions? [y/N]`. For a node: `Set up sudo approval on this node? [y/N]` and the sudo values. Without a terminal (`[ -t 0 ]` false), it stops with `--interactive needs a terminal`.

- [ ] **Step 1: Write the failing tests**

In `install.test.ts` (with `SKIP_SYSTEMCTL=1` and a fake binary that records its arguments): `--authentik-url` without `AUTHENTIK_TOKEN` stops; with it, the fake binary sees `authentik-setup ... --apply --write-hub-config <dir>` and the token is not in its argument list; `--node --sudo` calls `elevate install` with every flag; `--interactive` without a terminal stops with the message. In `nodesetup.test.ts`: `--sudo` with the values calls `elevate install` through `sys.sudo`.

- [ ] **Step 2: Run the tests and see them fail**

Run: `bun test server/test/install.test.ts ./cli/test/nodesetup.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the flags and the interactive mode**

Update the help block at the top of `install-binary.sh`.

- [ ] **Step 4: Run the tests and see them pass**

Run: `bun run test && bun run typecheck && bun run lint`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add deploy cli server/test docs
git commit -m "feat(install): authentik and sudo setup flags with an interactive mode"
```

### Task 15: End-to-end test against authentik in Docker

**Files:**
- Create: `scripts/e2e/sudo-authentik.ts`, `scripts/e2e/sudo-compose.yml`, `scripts/e2e/README.md`
- Modify: `package.json` (script `e2e:sudo`), `docs/development.md`

**Interfaces:**
- Consumes: `claude-rc-launcher authentik-setup --sudo` (Task 12), the Go helper (Task 3), the harness in `docs/superpowers/specs/2026-12-02-sudo-approval-spike/harness/`.
- Produces: `bun run e2e:sudo`. It runs under Bun, never Node. It starts authentik 2026.8.4 on `127.0.0.1:19000` with generated secrets, runs the real sudo setup, enrolls a virtual passkey for a test user in headless Chromium (`playwright-core`, `chromium.launch()`, with the executable path from `PLAYWRIGHT_CHROMIUM` when set), and builds requests with the real helper's `request` mode. For the run step, it starts an `ubuntu:24.04` container with `sudo`, the helper, an `elevate.json` with the test key and a sudoers line, and runs `sudo -n claude-rc-elevate run <token>` for `/usr/bin/id -un`.

- [ ] **Step 1: Write the end-to-end cases**

Cases, each with its expected result: a valid request (code, ticket accepted, `id -un` prints `root`); the same ticket again (`ticket: already used`); a second request in the same session (a new passkey assertion); a garbage nonce right after a valid one (no code, the policy cache regression); an expired request (no code); `prompt=none` (no code); a command with `</code><h1>apt update</h1><code>` (shown as text); two tabs with two clicks on Continue (no code, page says `open a new link`); a swap while the passkey answer is held (no code).

- [ ] **Step 2: Run it**

Run: `bun run e2e:sudo`
Expected: every case prints `ok`, exit 0. It removes its containers and volumes at the end, also after a failure.

- [ ] **Step 3: Commit**

```bash
git add scripts/e2e package.json docs
git commit -m "test(sudo): end-to-end test against authentik in Docker"
```
