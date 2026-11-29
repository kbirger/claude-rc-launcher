# Background Remote Control Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A session that is not remote controlled gets a web action. The action starts it as a Claude Code background session with Remote Control on. After a reboot, the same action starts the session again.

**Architecture:** The node gets one route, `POST /instances/:id/sessions/:sid/background`. A shared orchestration trusts the folder first. If the caller allowed a restart, it stops a live process. Then it removes an old job, runs the platform's daemon step and resumes the session. The daemon step is the only platform seam: on Linux it starts a persistent daemon unit, on Windows it does nothing. The hub forwards the route with an audit line and a `write` role row. The web shows the action in the session view.

**Tech Stack:** Bun, TypeScript, Hono (node and hub), bun:ffi (Windows token code), Svelte 5 with SvelteKit and vitest (web).

**Spec:** `docs/superpowers/specs/2026-11-28-background-remote-control-design.md`

## Global Constraints

- Run `export PATH=$HOME/.bun/bin:$PATH` before any `bun` command.
- On Linux, every Claude Code command runs through `asUser(identity, claudeBin, args)` from `server/src/asuser.ts`. Never pass `process.env`.
- On Windows, every Claude Code command runs with the restricted token (`WinDeps.spawnRestricted`) on a node where `serviceIsAdmin()` is true.
- The working directory of a resume is the real root of the session (`PinnedRoot.real`).
- The short id is `sessionId.slice(0, 8)`.
- The node never runs `claude respawn` or `claude daemon stop`.
- No file content, no command output and no socket path goes into a log line or a hub answer. Error texts are the fixed strings in this plan.
- Write all user-facing text and docs in plain English, under the rules of the simple-english plugin.

## Review Focus

1. Two clicks, or two users, start the same session at once. Expected: the second request gets 409, and no second process exists. Test: Task 6, `a second start for the same session gets 409`.
2. The live pid belongs to another process by the time of the stop (pid reuse). Expected: no stop, 409. Tests: Task 4, `linuxStopPid refuses a changed start time`, and Task 5, `winStopPid refuses a changed start time`.
3. A session ran in the background before. Expected: the node removes the old job first, so Claude Code does not start a copy. Test: Task 6, `an old job is removed before the resume`. A copy in the output is a failure: Task 2, `parseBackgrounded refuses a copy`.
4. A node restart or Update on Linux kills the background sessions. Expected: they survive, because they run in the daemon unit with `KillMode=process`. Tests: Task 1 steps 2 and 3, Task 2 `renderDaemonUnit has the kill mode`, and Task 10 step 5.
5. A background session of the node after a reboot. Expected: it shows as inactive, and the action is offered again and brings it back. Tests: Task 9, `backgroundOffer` (an inactive session gives `"start"`), Task 6 `an old job is removed before the resume`, and Task 10 step 8.

---

### Task 1: Linux hand checks

No code. Run these on aihub in `/opt/rctest-tmp`, as root, with `env -i HOME=<home> USER=<user> LANG=C.UTF-8 PATH=<home>/.local/bin:/usr/local/bin:/usr/bin:/bin` for every Claude Code command. If a result differs from the expected one, stop and report it before Task 2.

- [ ] **Step 1: Persistent unit for a non-root user.** Pick a non-root user `U` with Claude Code signed in. Write `/etc/systemd/system/claude-rc-daemon-U.service` by hand from the spec. Run `systemctl daemon-reload` and `systemctl enable --now claude-rc-daemon-U`. Make a plain session as `U` and run `claude --bg --remote-control --resume <id>`.
  Expected: `claude daemon status` as `U` prints `origin:  foreground`. The output has no `Starting background service`. The session's `/proc/<pid>/cgroup` is `0::/system.slice/claude-rc-daemon-U.service`.
- [ ] **Step 2: Node restart.** This step restarts the live hub on aihub, so the web UI is down for a few seconds. Run `systemctl restart claude-rc-launcher`. Expected: the session pid is still alive.
- [ ] **Step 3: Daemon restart.** Run `systemctl restart claude-rc-daemon-U`. Expected: the session pid is still alive, and the daemon log has `bg adopt: adopted=1`.
- [ ] **Step 4: Trust of a child folder.** Make a folder `/opt/rctest-tmp/child` with no trust entry of its own. As `U`, make a plain session there and resume it in the background. Record whether the parent's trust covers it.
- [ ] **Step 5: Clean up.** As `U`, run `claude stop` and `claude rm` for each test session. Run `systemctl disable --now claude-rc-daemon-U`, delete the unit file and run `systemctl daemon-reload`.
- [ ] **Step 6: Record the results.** Add a section "Task 1 results" at the end of the spec. Commit it with `git commit -m "docs(background): record the Linux unit checks"`.

### Task 2: Pure helpers

**Files:**
- Create: `server/src/bgstart.ts`
- Test: `server/test/bgstart.test.ts`

**Interfaces:**
- Produces in `bgstart.ts`:
  - `export const isServerSessionId = (id: string): boolean`. It tests `/^[0-9a-f]{8}-[0-9a-f]{4}-5/`.
  - `export const shortId = (sessionId: string): string`
  - `export const resumeArgs = (sessionId: string): string[]` gives `["--bg", "--remote-control", "--resume", sessionId]`.
  - `export function parseBackgrounded(stdout: string, sessionId: string, ownDaemonFails: boolean): { ok: true } | { ok: false; error: string }`
  - `export function hasJob(agentsJson: string, sessionId: string): boolean`
  - `export function parseDaemonOrigin(statusStdout: string): "foreground" | "transient" | "other" | undefined`. It reads the `origin:` line. No `pid:` line gives `undefined`.
  - `export function renderDaemonUnit(o: { scope: "system" | "user"; user: string; home: string; path: string; claudeBin: string }): string`
  - `export const daemonUnitName = (user: string): string` gives `claude-rc-daemon-${user}.service`.

- [ ] **Step 1: Write the failing tests** in `bgstart.test.ts`:
  - `isServerSessionId tells v5 from v4`: true for `2c82c1e2-c87f-5ad0-8721-058760173de5`, false for `14fc543e-92c1-4df4-bd9d-676d81368707`.
  - `parseBackgrounded accepts the short id`: `"backgrounded · 14fc543e (idle — send a prompt to start)\n"` gives `{ ok: true }`.
  - `parseBackgrounded refuses a copy`: output with `started a copy as 8405a449` and `backgrounded · 8405a449` gives `{ ok: false, error: "Claude Code started a copy of the session instead of the session itself." }`.
  - `parseBackgrounded refuses its own daemon on Linux`: `"Starting background service…\nbackgrounded · 14fc543e"` with `ownDaemonFails: true` gives `{ ok: false, error: "The session started outside the daemon unit. A node restart stops it." }`. The same output with `ownDaemonFails: false` gives `{ ok: true }`.
  - `parseBackgrounded refuses other output`: `""` gives `{ ok: false, error: "Claude Code did not start the session in the background." }`.
  - `hasJob finds the session`: `'[{"id":"14fc543e","sessionId":"14fc543e-92c1-4df4-bd9d-676d81368707","kind":"background"}]'` gives true. `"not json"` gives false.
  - `parseDaemonOrigin reads the origin`: `"pid:     625316\norigin:  foreground\n"` gives `"foreground"`. A `transient — started on-demand …` origin gives `"transient"`. `"not running"` gives `undefined`.
  - `renderDaemonUnit has the kill mode`: the system unit for user `u` contains the lines `User=u`, `ExecStart=/home/u/.local/bin/claude daemon run`, `KillMode=process`, `Restart=always`, `RestartSec=5` and `WantedBy=multi-user.target`.
  - `renderDaemonUnit for user scope`: it has no `User=` line and has `WantedBy=default.target`.
  - `renderDaemonUnit quotes the environment`: a `HOME` with a space gives the same `Environment=` line as `envLine` in `unit.ts`. Reuse `envLine` and `execWord`, and export them from `unit.ts`.
- [ ] **Step 2: Run the tests.** `bun test server/test/bgstart.test.ts`. Expected: FAIL (the module does not exist).
- [ ] **Step 3: Implement** the helpers in `bgstart.ts`. `parseBackgrounded` checks for `started a copy as` first, then `Starting background service` (only with `ownDaemonFails`), then `backgrounded · <short id>`.
- [ ] **Step 4: Run the tests.** Same command. Expected: PASS.
- [ ] **Step 5: Commit.** `git add server/src/bgstart.ts server/test/bgstart.test.ts server/src/unit.ts` and `git commit -m "feat(background): pure helpers"`.

### Task 3: Live process lookup

**Files:**
- Modify: `server/src/livesessions.ts`
- Test: `server/test/livesessions.test.ts`

**Interfaces:**
- Produces:
  - `export interface LiveProcess { pid: number; procStart?: string; kind: "interactive" | "bg" | "other"; status?: "busy" | "idle"; remoteControl: boolean }`
  - `export function findSessionProcess(options: { home: string; sessionId: string; fs?: LiveFs; alive?: (pid: number) => boolean; proc?: ProcReads }): Promise<LiveProcess | undefined>`. It uses the same `liveEntries` and `newest` as `findSessionSocket`. LiveProcess stays inside the server.

- [ ] **Step 1: Write the failing tests** with the fake `LiveFs` and `ProcReads` of the file:
  - `findSessionProcess gives pid, kind and procStart`: `123.json` with `{"pid":123,"sessionId":<id>,"kind":"bg","procStart":"42","status":"idle"}` and start time `"42"` gives `{ pid: 123, procStart: "42", kind: "bg", status: "idle", remoteControl: false }`.
  - `findSessionProcess maps an unknown kind to other`: `"kind":"sdk"` gives `kind: "other"`.
  - `findSessionProcess skips a reused pid`: start time `"43"` with `procStart` `"42"` gives `undefined`.
  - `findSessionProcess keeps a Windows FILETIME`: with a `ProcReads` that reads nothing, `alive` true and `"procStart":"134403574778031049"`, `procStart` is `"134403574778031049"`.
- [ ] **Step 2: Run the tests.** `bun test server/test/livesessions.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** Add `pid`, `procStart` and `kind` to the internal `Entry`, and add `findSessionProcess`.
- [ ] **Step 4: Run the tests.** Same command. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(background): look up the live process of a session"`

### Task 4: Linux platform pieces

**Files:**
- Create: `server/src/bglinux.ts`
- Modify: `server/src/instances.ts` (the Linux `Instances` class)
- Test: `server/test/bglinux.test.ts`, `server/test/instances.test.ts`

**Interfaces:**
- Consumes: Task 2 (`renderDaemonUnit`, `daemonUnitName`, `parseDaemonOrigin`), Task 3 (`LiveProcess`).
- Produces:
  - `export type StopResult = "stopped" | "changed" | "stuck"`
  - `export async function linuxStopPid(p: LiveProcess, deps: { startTime: (pid: number) => Promise<string | undefined>; signal: (pid: number, sig: "SIGTERM" | "SIGKILL") => void; stillLive: () => Promise<boolean>; sleep: (ms: number) => Promise<void> }): Promise<StopResult>`. SIGTERM, then poll `stillLive` every 250 ms for 10 s, then SIGKILL and poll 5 s more. The default `startTime` reads `/proc/<pid>/stat` and uses the exported `statStartTime`.
  - `export const userRunner = (identity: Identity, claudeBin: string, run: Runner = bunRunner): ClaudeRun`, with `export type ClaudeRun = (args: string[], options: { cwd: string; timeoutMs: number }) => Promise<RunResult>`. It wraps `asUser`.
  - On the Linux `Instances` class: `async ensureDaemon(user?: string): Promise<{ ok: true } | { ok: false; status: 501 | 502; error: string }>`. A missing unit file gets written (mode 0644, in `cfg.unitDir`), then `daemon-reload` and `enable --now` run. Every call runs `start`. Then it polls `claude daemon status` as the user every 250 ms for 10 s until `parseDaemonOrigin` gives `"foreground"`. On a user-scope node it first checks `loginctl show-user <user> -p Linger`.
  - On the `Instances` interface: `ensureDaemon?(user?: string)`, and `trustFolder?(id: string, absPath: string): Promise<void>`. `trustFolder` first asks `this.trust.checker(home)`. Only for an untrusted folder does it call `this.trust.add` with the ids of `trustIds`.
  - `claudeHome(id)` also returns `claudeBin: target.runAs.claudeBin`, `user` (the unit user) and `scope: this.cfg.scope`.

Fixed errors of `ensureDaemon`: 501 `Lingering is off for the instance user, so a user unit cannot run without a login.`, 502 `The daemon unit did not start.`, 502 `The daemon unit runs, but the daemon did not answer.`

- [ ] **Step 1: Write the failing tests.**
  - In `bglinux.test.ts`: `linuxStopPid stops with SIGTERM` (`stillLive` true once, then false: only SIGTERM, result `"stopped"`), `linuxStopPid falls back to SIGKILL` (live for 10 s: SIGTERM, then SIGKILL), `linuxStopPid refuses a changed start time` (start time `"43"`, `procStart` `"42"`: no signal, `"changed"`), `linuxStopPid reports stuck` (always live: `"stuck"`), and `userRunner runs as the user` (the fake runner gets the `setpriv` argv of `asUser` and the `cwd`).
  - In `instances.test.ts`, with the existing fake `systemctl` runner and a temp unit folder:
    - `ensureDaemon writes and enables the unit once`: after two calls, the file `claude-rc-daemon-u.service` exists. `enable --now` ran once, and `start` ran twice.
    - `ensureDaemon waits for the foreground daemon`: the status fake gives `transient` once, then `foreground`.
    - `ensureDaemon refuses a user unit without lingering`: user scope and `Linger=no` give 501.
    - `trustFolder adds an untrusted folder to the instance user's trust`.
    - `trustFolder writes nothing for a trusted folder`: the fake `TrustStore.add` is not called.
- [ ] **Step 2: Run the tests.** `bun test server/test/bglinux.test.ts server/test/instances.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** `bglinux.ts` and the `Instances` changes.
- [ ] **Step 4: Run the tests.** Same command. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(background): Linux daemon unit, stop and runner"`

### Task 5: Windows platform pieces

**Files:**
- Create: `server/src/win/bgwin.ts`
- Modify: `server/src/win/instances.ts` (`WinInstances`)
- Test: `server/test/win-bgwin.test.ts`

**Interfaces:**
- Consumes: Task 3 (`LiveProcess`), Task 4 (`StopResult`, `ClaudeRun`).
- Produces:
  - `export function winRunner(deps: { spawn: WinDeps["spawn"]; killTree: WinDeps["killTree"]; claudeBin: string; logDir: string }): ClaudeRun`. It spawns the command into a new temp log file in `logDir`. It waits for `exited`, and at the timeout it calls `killTree`. Then it reads the file as `stdout`, deletes it, and returns `{ code, stdout, stderr: "" }`. On an admin service, `WinInstances` passes `spawnRestricted`. Otherwise it passes `spawn`.
  - `export async function winStopPid(p: LiveProcess, deps: { fileTime: (pid: number) => Promise<string | undefined>; kill: (pid: number) => void; stillLive: () => Promise<boolean>; sleep: (ms: number) => Promise<void> }): Promise<StopResult>`. It compares `fileTime(pid)` with `procStart`, kills once, and polls `stillLive` every 250 ms for 5 s. The default `fileTime` runs `powershell.exe -NoProfile -NonInteractive -Command "(Get-Process -Id <pid>).StartTime.ToFileTimeUtc()"` with the plain runner and trims the output.
  - `WinInstances.claudeHome(id)` also returns `claudeBin: this.o.claudeBin` and `scope: "system"`. `WinInstances.trustFolder(id, absPath)` uses its `TrustStore`. `WinInstances` has no `ensureDaemon`.

- [ ] **Step 1: Write the failing tests** with fake spawn and kill functions: `winRunner returns the log file as stdout`, `winRunner kills the tree at the timeout` (result `timedOut: true`), `winStopPid refuses a changed start time` (`fileTime` gives `"134403574778031050"`, `procStart` is `"134403574778031049"`: no kill, `"changed"`), `winStopPid stops a matching process`, and `winStopPid reports stuck`.
- [ ] **Step 2: Run the tests.** `bun test server/test/win-bgwin.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `bgwin.ts` and the `WinInstances` changes.
- [ ] **Step 4: Run the tests.** Same command. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(background): Windows runner and stop"`

### Task 6: The start orchestration

**Files:**
- Modify: `server/src/bgstart.ts`
- Test: `server/test/bgstart.test.ts`

**Interfaces:**
- Consumes: Tasks 2 to 5.
- Produces:
  - `export interface BackgroundDeps { sessionId: string; cwd: string; restart: boolean; run: ClaudeRun; findProcess: () => Promise<LiveProcess | undefined>; stopPid: (p: LiveProcess) => Promise<StopResult>; ensureDaemon?: () => Promise<{ ok: true } | { ok: false; status: 501 | 502; error: string }>; trust: () => Promise<void>; ownDaemonFails: boolean; lockKey: string; sleep?: (ms: number) => Promise<void> }`. A missing `ensureDaemon` means no daemon step (Windows).
  - `export type BackgroundResult = { ok: true; short: string } | { ok: false; status: 409 | 500 | 501 | 502; error: string }`
  - `export async function startBackground(deps: BackgroundDeps): Promise<BackgroundResult>`

The order and the fixed error texts:

| Step | Condition | Result |
|---|---|---|
| 1 | `isServerSessionId` | 409 `A Remote Control server owns this session.` |
| 2 | a start for `lockKey` runs | 409 `A start for this session is already running.` |
| 3 | live and `remoteControl` | 409 `This session is already remote controlled.` |
| 4 | live and not `restart` | 409 `This session is running. Allow the restart to stop it first.` |
| 5 | `trust()` throws | 500 `The folder of the session could not be trusted.` |
| 6 | live kind `bg`: `claude stop <short>` fails | 502 `Claude Code could not stop the background session.` |
| 6 | live, other kind: `stopPid` gives `"changed"` | 409 `The session's process changed. Try again.` |
| 6 | `stopPid` gives `"stuck"`, or still live 15 s after `claude stop` | 500 `The session did not stop.` |
| 7 | `hasJob` and `claude rm <short>` fails | 502 `Claude Code could not remove the old background job.` |
| 8 | `ensureDaemon` fails | its status and text |
| 9 | the resume output fails `parseBackgrounded(…, ownDaemonFails)` | 502 with the parse error text |

Step 2 holds a module-level `Set<string>` for the whole call and frees it in `finally`. Timeouts: 10 s for each Claude Code command, 45 s for the resume. The worst case of the whole call is about 120 s.

- [ ] **Step 1: Write the failing tests** with a fake `ClaudeRun` that records each argv and answers by subcommand:
  - `an inactive session starts at once`: no live process, no job. The calls end with the resume args, `trust` ran, and the result is `{ ok: true, short: "14fc543e" }`.
  - `a server session is refused`: a v5 id gives 409 and no call.
  - `a live session needs the restart flag`: live interactive and `restart: false` give 409, and `stopPid` is not called.
  - `a live terminal session is stopped, then resumed`: `stopPid` gives `"stopped"`, and the resume runs after it.
  - `a changed process is refused`: `stopPid` gives `"changed"`. Result 409, and no resume.
  - `a live background session is stopped with claude stop`: kind `bg`. The calls contain `stop 14fc543e`, and `stopPid` is not called.
  - `an old job is removed before the resume`: `agents` answers a job. `rm 14fc543e` comes before the resume.
  - `the daemon step runs before the resume`: `ensureDaemon` is called after `rm` and before the resume.
  - `a daemon failure stops the start`: `ensureDaemon` gives 502. No resume.
  - `a second start for the same session gets 409`: one call waits on a promise in the fake runner, and a second call with the same `lockKey` gets 409.
- [ ] **Step 2: Run the tests.** `bun test server/test/bgstart.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** `startBackground`. Follow the table in order.
- [ ] **Step 4: Run the tests.** Same command. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(background): stop, clean up and start a session in the background"`

### Task 7: The node route

**Files:**
- Modify: `server/src/pinnedroot.ts`, `server/src/sessionapi.ts`
- Test: `server/test/sessionapi.test.ts`

**Interfaces:**
- Consumes: Tasks 4 to 6.
- Produces:
  - `PinnedRoot.background(options: Omit<BackgroundDeps, "cwd" | "sessionId">, start: typeof startBackground = startBackground): Promise<BackgroundResult>`. It passes `cwd: this.real` and `sessionId: this.session.id`.
  - `SessionApiDeps.background?: typeof startBackground`.
  - Route `POST /instances/:id/sessions/:sid/background`, body `{ "restart"?: boolean }`. 200 `{ "short": "<8 hex>" }`, or the result status with `{ "error": "<text>" }`.

The route builds the deps per platform. On Linux: `userRunner`, `linuxStopPid` and `ensureDaemon(user)`, with `ownDaemonFails: true`. On Windows: `winRunner`, `winStopPid`, no `ensureDaemon` and `ownDaemonFails: false`. On both: `trust` calls `instances.trustFolder(id, real root)`. `lockKey` is `${home}\u0000${sessionId}`.

- [ ] **Step 1: Write the failing tests** with the existing fixtures and a fake `background`:
  - `background passes the real root and restart`: `{"restart":true}` calls the fake with `restart: true`, the transcript's session id and `cwd` equal to the real session folder. The answer is 200 `{"short":"…"}`.
  - `background maps a refusal`: the fake gives `{ ok: false, status: 409, error: "x" }`. The answer is 409 `{"error":"x"}`.
  - `background refuses a bad body`: `{"restart":"yes"}` gives 400 `{"error":"restart must be true or false"}`, and the fake is not called.
  - `background for an unknown session`: 404.
  - `background without a claude program`: a `claudeHome` with no `claudeBin` gives 501 `{"error":"Background sessions are not available on this host."}`.
- [ ] **Step 2: Run the tests.** `bun test server/test/sessionapi.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** `PinnedRoot.background` and the route, after `/:sid/changed`. The route logs one line: `background session=<id> status=<n>`. Add the route to the list in the comment at the top of `sessionapi.ts`.
- [ ] **Step 4: Run the tests.** `bun test server/test/sessionapi.test.ts`, then `bun run typecheck`. Expected: PASS and no type errors.
- [ ] **Step 5: Commit.** `git commit -m "feat(background): node route to start a session in the background"`

### Task 8: The hub route

**Files:**
- Modify: `server/src/hosts.ts` (after the `/instances/:id/sessions/:sid/blocked` route), `server/src/roles.ts`
- Test: `server/test/hosts-sessions.test.ts`, `server/test/roles-routes.test.ts`

**Interfaces:**
- Consumes: Task 7 (the node route).
- Produces: hub route `POST /api/hosts/:host/instances/:id/sessions/:sid/background`, with the same body and answers. Role `write`.

- [ ] **Step 1: Write the failing tests** in `hosts-sessions.test.ts`, with its fake host client:
  - `background forwards restart and writes an audit line`: `{"restart":true}` reaches the node as `{"restart":true}`. The log has one line that matches `audit user=\S+ role=write host=\S+ action=background instance=<id> session=<sid> restart=on status=200`.
  - `background refuses a bad body at the hub`: `{"restart":1}` gives 400, and the node gets no call.
  - `background needs the write role`: a `read` user gets 403.
  The route-table test in `roles-routes.test.ts` fails for a route with no row, so it covers the new row.
- [ ] **Step 2: Run the tests.** `bun test server/test/hosts-sessions.test.ts server/test/roles-routes.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Add the route with `forwardJson`. Use the same `who` and `logToken` rules as `ruleEdit`. Add `BACKGROUND_TIMEOUT_MS = 150_000`, because the node call takes up to about 120 s. Add `` `${SESSION}/background` `` to the `write` `POST` rows in `roles.ts`.
- [ ] **Step 4: Run the tests.** Same command. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(background): hub route with audit line and write role"`

### Task 9: The web action

**Files:**
- Modify: `web/src/lib/features/sessions/api.ts`, `web/src/lib/features/sessions/format.ts`, `web/src/lib/features/sessions/SessionView.svelte`, `web/src/routes/sessions/+page.svelte`
- Test: `web/src/lib/features/sessions/format.test.ts`, `web/src/lib/features/sessions/SessionView.test.ts`

**Interfaces:**
- Consumes: Task 8 (the hub route).
- Produces:
  - In `api.ts`: `export const startBackground = (host: string, instance: string, session: string, restart: boolean) => request<{ short: string }>("POST", `${sessionBase(host, instance, session)}/background`, { restart })`.
  - In `format.ts`: `export function backgroundOffer(session: Session): "start" | "restart" | undefined`. A session with `live?.remoteControl` true, or with a version 5 id, gives `undefined`. Any other live session gives `"restart"`. Any other session gives `"start"`.
  - `SessionView` prop `canWrite?: boolean` (default `false`). The page passes `shell.can("write")`.

Copy (exact):
- Button: `Start in background with Remote Control`
- Dialog title: `Restart this session in the background?`
- Dialog body: `This session runs in another process now. The launcher must stop that process first, and then start the session again in the background with Remote Control. A reply in progress stops, and work that the process did not save is lost. The conversation itself is kept.`
- Busy addition: for `live.status` `busy`, the body ends with ` The session is busy now.`
- Dialog action: `Stop and restart` (destructive).
- Success: `The session runs in the background with Remote Control. Open it on claude.ai or in the Claude app.`
- A 404 answer with no `error` field in its body (an older node has no such route): `This node cannot start background sessions yet. Update the node first.`
- Any other error: the `error` text of the answer, for example `session not found`.

- [ ] **Step 1: Write the failing tests.**
  - In `format.test.ts`, `backgroundOffer`: no `live` gives `"start"`. `live: { remoteControl: false }` gives `"restart"`. `live: { remoteControl: true }` gives `undefined`. An inactive session with id `2c82c1e2-c87f-5ad0-8721-058760173de5` gives `undefined`.
  - In `SessionView.test.ts` (mock `startBackground` in the existing `vi.mock("./api")`): these seven tests.
    - `an inactive session starts without a dialog`.
    - `a live session asks first`: only `Stop and restart` calls `startBackground("h", "i", "s1", true)`.
    - `a busy session says so`.
    - `a 404 shows the update text`: `new ApiError(404, "Not Found")` with an empty body.
    - `a missing session shows its own text`: `new ApiError(404, "session not found", { error: "session not found" })`.
    - `no button for a reader`.
    - `no button for a remote controlled session`.
- [ ] **Step 2: Run the tests.** `bun run --cwd web test -- src/lib/features/sessions`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** In `SessionView.svelte`, show the button under the header. The conditions are `canWrite` and a value from `backgroundOffer(summary)`. Use the shared `ConfirmDialog` component (`#lib/shared/ui/ConfirmDialog.svelte`) for `"restart"`. Show the result in an `Alert` with `role="status"` or `variant="destructive"` with `role="alert"`, as `RuleSheet.svelte` does. Disable the button while the call runs. Pass `canWrite={shell.can("write")}` in `routes/sessions/+page.svelte`.
- [ ] **Step 4: Run the tests.** Same command, then `bun run --cwd web check`. Expected: PASS and no errors.
- [ ] **Step 5: Commit.** `git commit -m "feat(background): session action to start it in the background with Remote Control"`

### Task 10: Documentation and hand checks

**Files:**
- Modify: `README.md` (a section after the session recovery section)

- [ ] **Step 1: Write the README section** "Start a session in the background". It says what the action does and describes the two cases. It names the sessions that do not get it: server sessions and remote controlled sessions. It says that a reboot ends them, and that the same action starts each one again. It lists the limits from the spec: no SSH delegation in these sessions, and no access from claude.ai after `claude stop` until the next resume. It says that Linux uses a daemon unit per user, and that a user-scope node needs lingering. Commit with `git commit -m "docs: start a session in the background"`.
- [ ] **Step 2: Full test run.** `bun test server ./cli && bun run --cwd web test`, then `bun run typecheck` and `bun run lint`. Expected: all pass, except the known sandbox failures in the memory note `bun-not-on-path`. Check any other failure at the base commit before you call it unrelated.
- [ ] **Step 3: Linux, inactive case.** Build and install the node by hand, as for earlier features. In a scratch instance, make a terminal session, exit it, and use the action. Expected: the success text, the Remote Control icon in the list, and an answer to a message from the Claude app.
- [ ] **Step 4: Linux, active case.** Start a terminal session in a pty and leave it open. Use the action, then click `Stop and restart` in the dialog. Expected: the terminal process exits, and the session comes back in the background with its history.
- [ ] **Step 5: Linux, node restart.** Run `systemctl restart claude-rc-launcher`. Expected: the background session of step 4 is still live and reachable.
- [ ] **Step 6: Windows.** Repeat steps 3 and 4 on KIRSTATION4 with the Windows build. Expected: the same results, and the daemon's parent is `WmiPrvSE.exe`.
- [ ] **Step 7: A slow start through the public hub.** Open the web UI at the public hub address. Use the active case on a busy session, so that the stop waits. Expected: the success text. If a proxy answers 502 or 504 first, stop and report it. The route then needs a shorter call.
- [ ] **Step 8: Real reboot.** On a test machine that the owner names, reboot with one background session live. Expected: after the boot, the session shows as inactive with the action. The action brings it back with the same claude.ai URL and its history.
- [ ] **Step 9: Clean up** the scratch sessions with `claude stop` and `claude rm` as the instance user.
