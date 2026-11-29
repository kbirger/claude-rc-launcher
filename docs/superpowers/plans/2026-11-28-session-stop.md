# Session Stop Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A stop button ends one background or server session from the web UI. The play and stop buttons appear on the session list and in the session view.

**Architecture:** The stop logic of the start action moves into a shared module, together with the per-session lock. A new `stopSession` uses it: `claude stop` for a background session, the checked signal stop for a server session. The node gets `POST /instances/:id/sessions/:sid/stop`, the hub forwards it, and the session summary gains `live.background`. The web gets one actions module that both the session view and the session list use.

**Tech Stack:** Bun, TypeScript, Hono (node and hub), Svelte 5 with SvelteKit and vitest (web).

**Spec:** `docs/superpowers/specs/2026-11-28-session-stop-design.md`

## Global Constraints

- Work in the worktree `/root/git/claude-rc-launcher.bg-v034`, on branch `feat/background-remote-control-v034`. Run `export PATH=$HOME/.bun/bin:$PATH` before any `bun` command.
- Follow `server/CLAUDE.md`. The new server code goes in `server/src/sessions/background/`. A file with functions only has a lowercase name. Tests go in the matching folder under `server/test/`.
- Every Claude Code command and every signal follows the rules of the start action: `asUser` on Linux with programs from fixed paths, the restricted token on a Windows admin service, and the identity checks before any signal.
- Error texts and labels are the exact strings of the spec. No command output, file content or socket path goes into a log line or an answer.
- Write docs and screen text in plain English, under the rules of the simple-english plugin.
- Stage files by name. Never commit `.claude/` or `.superpowers/`. End commit messages with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. A stop and a start of the same session at once. Expected: the second gets 409 `Another action for this session is already running.` and no second process acts. Test: Task 1, `a stop while a start runs gets 409`.
2. A terminal session with Remote Control on. Expected: no stop button, and the node answers 409 `This session cannot be stopped from here.` Tests: Task 1, `a terminal session is refused`, and Task 4, `no stop button on a terminal session`.
3. A forged session file that names another process. Expected: 409 and no signal, as for the restart. Test: Task 1, `a server session with a changed process is refused`.
4. An older node without the stop route. Expected: `This node cannot stop sessions yet. Update the node first.` Test: Task 4, `a stop on an older node shows the update text`.
5. A click on a button in a list row. Expected: the action runs, and the session view does not open. Test: Task 5, `a button click does not open the session`.

---

### Task 1: Shared stop and lock, and `stopSession`

**Files:**
- Create: `server/src/sessions/background/stop.ts`, `server/src/sessions/background/lock.ts`
- Modify: `server/src/sessions/background/start.ts`
- Test: `server/test/sessions/background/stop.test.ts`, `server/test/sessions/background/start.test.ts`

**Interfaces:**
- Produces in `lock.ts`: `export async function withSessionLock<T>(key: string, busy: T, run: () => Promise<T>): Promise<T>`. If `key` is held, it gives `busy` at once. Otherwise it runs `run` and frees the key in `finally`.
- Produces in `stop.ts`:
  - `export type StopOutcome = "stopped" | "changed" | "stuck" | "stop-failed"`
  - `export async function stopLive(live: LiveProcess, deps: { sessionId: string; cwd: string; run: ClaudeRun; findProcess: () => Promise<LiveProcess | undefined>; stopPid: (p: LiveProcess) => Promise<StopResult>; sleep: (ms: number) => Promise<void> }): Promise<StopOutcome>`. For `kind: bg`, it runs `claude stop <short>` with a 10 s timeout. A failure gives `"stop-failed"`. Then it polls `findProcess` every 250 ms for 15 s, and a session that stays live gives `"stuck"`. For any other kind without `procStart`, it gives `"changed"`. Otherwise it gives the result of `stopPid`.
  - `export interface StopSessionDeps { sessionId: string; cwd: string; run: ClaudeRun; findProcess: () => Promise<LiveProcess | undefined>; stopPid: (p: LiveProcess) => Promise<StopResult>; lockKey: string; sleep?: (ms: number) => Promise<void> }`
  - `export type StopSessionResult = { ok: true } | { ok: false; status: 409 | 500 | 502; error: string }`
  - `export async function stopSession(deps: StopSessionDeps): Promise<StopSessionResult>`

`stopSession` works in this order, inside `withSessionLock(lockKey, …)`:

| Step | Condition | Result |
|---|---|---|
| 1 | the lock is held | 409 `Another action for this session is already running.` |
| 2 | `findProcess()` gives nothing | 409 `This session is not running.` |
| 3 | not `kind: bg` and not `isServerSessionId(sessionId)` | 409 `This session cannot be stopped from here.` |
| 4 | `stopLive` gives `"changed"` | 409 `The session's process changed. Try again.` |
| 4 | `stopLive` gives `"stop-failed"` | 502 `Claude Code could not stop the background session.` |
| 4 | `stopLive` gives `"stuck"` | 500 `The session did not stop.` |
| 5 | `stopLive` gives `"stopped"` | `{ ok: true }` |

`startBackground` changes in two places. Its step 6 calls `stopLive` and maps the outcomes to its existing texts. Its lock uses `withSessionLock` with the text `Another action for this session is already running.`

- [ ] **Step 1: Write the failing tests** in `stop.test.ts` with a fake `ClaudeRun`, fake `findProcess` and `stopPid`, and a `sleep` that resolves at once:
  - `a background session is stopped with claude stop`: a live `kind: bg` process, then none. The calls are `stop 14fc543e`, and the result is `{ ok: true }`.
  - `a server session is stopped with the checked stop`: the id `2c82c1e2-c87f-5ad0-8721-058760173de5`, a live `kind: interactive` process with `procStart`, and `stopPid` gives `"stopped"`. No `claude` command runs.
  - `a server session with a changed process is refused`: `stopPid` gives `"changed"`. 409 with the fixed text.
  - `a server session without procStart is refused`: 409 with the "changed" text, and `stopPid` is not called.
  - `a terminal session is refused`: a v4 id with `kind: interactive`. 409 `This session cannot be stopped from here.`, and nothing runs.
  - `a session that is not live is refused`: 409 `This session is not running.`
  - `a failing claude stop gives 502` and `a background session that stays live gives 500`.
  - `a stop while a start runs gets 409`: hold the lock with a start that waits on a promise, then call `stopSession` with the same `lockKey`.
  In `start.test.ts`, change the expected lock text to `Another action for this session is already running.`
- [ ] **Step 2: Run the tests.** `bun test server/test/sessions/background`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** `lock.ts`, `stop.ts` and the changes in `start.ts`. Move the stop code out of `startBackground`, do not copy it.
- [ ] **Step 4: Run the tests.** Same command, then `bun run typecheck`. Expected: PASS, and the existing start tests still pass.
- [ ] **Step 5: Commit.** `git commit -m "feat(background): stop one session, with a lock shared with the start"`

### Task 2: `live.background` in the session summary

**Files:**
- Modify: `server/src/sessions/live.ts`, `server/src/sessions/InstanceSessions.ts` (`liveOf`)
- Test: `server/test/sessions/live.test.ts`, the test of `liveOf` (find it with `grep -rn liveOf server/test`)

**Interfaces:**
- `LiveInfo` gains `background?: true`. Only a session file with `kind: "bg"` sets it.
- `liveOf(info)` gives `{ status?: string; remoteControl: boolean; background?: true }`. It copies a true `background` and leaves out any other value.

- [ ] **Step 1: Write the failing tests:** `readLiveSessions marks a background session` (`"kind":"bg"` gives `background: true`), `readLiveSessions leaves other kinds unmarked` (`"kind":"interactive"` gives no `background` field), and `liveOf copies background`.
- [ ] **Step 2: Run the tests.** `bun test server/test/sessions/live.test.ts` and the `liveOf` test file. Expected: FAIL.
- [ ] **Step 3: Implement** the field.
- [ ] **Step 4: Run the tests.** Same commands, then `bun run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(background): mark background sessions in the session list"`

### Task 3: The node route, the hub route and the idle limit

**Files:**
- Modify: `server/src/sessions/api/session.ts`, `server/src/hosts/api/forward.ts`, `server/src/roles.ts`, `server/src/serve.ts`
- Test: `server/test/sessions/api/session.test.ts`, `server/test/hosts/api/forward.sessions.test.ts`, `server/test/serve.test.ts`, `server/test/roles-routes.test.ts` (find the route-table test with `grep -rln "has a role in the policy" server/test`)

**Interfaces:**
- Consumes: Task 1 (`stopSession`, `StopSessionDeps`).
- Produces:
  - Node route `POST /instances/:id/sessions/:sid/stop`, no body. 200 `{ "stopped": true }`, or the result status with `{ "error": "<text>" }`. 501 `Background sessions are not available on this host.` under the same conditions as the start route.
  - Hub route `POST /api/hosts/:host/instances/:id/sessions/:sid/stop` (and under `/cli/api`), role `write`, audit line with `action=stop`, timeout constant `STOP_TIMEOUT_MS = 60_000`.
  - In `serve.ts`: the stop path gets an idle limit above 60 s, through the same mechanism as the start path.

The node route builds `findProcess`, `stopPid`, `run` and `lockKey` exactly as the start route does. Extract one function in `session.ts` that builds these for both routes, so the platform choice lives in one place. `cwd` is the real root of the session, through `PinnedRoot` as for the start. The route logs `stop session=<id> status=<n>` for every outcome, as the start route logs its line.

- [ ] **Step 1: Write the failing tests:**
  - In `session.test.ts`, with a fake `stop` dep (add `SessionApiDeps.stop?: typeof stopSession`, as for `background`): `stop passes the real root and the session id`, `stop maps a refusal` (409 `{"error":"x"}`), `stop for an unknown session` (404), `stop without a claude program` (501), and `stop writes a log line for every outcome`.
  - In `forward.sessions.test.ts`: `stop forwards and writes an audit line` (the log matches `audit user=\S+ role=write host=\S+ action=stop instance=<id> session=<sid> status=200`), and the hub calls the node with `timeoutMs` 60000.
  - In the route-table test: `stop needs the write role` (`read` gets 403, `write` does not).
  - In `serve.test.ts`: `POST` on the hub, CLI and node stop paths gets the long idle limit. `GET` and other leaves do not.
- [ ] **Step 2: Run the tests.** The four test files. Expected: FAIL.
- [ ] **Step 3: Implement** the routes, the role row (`` `${SESSION}/stop` `` in the `write` `POST` rows) and the idle limit.
- [ ] **Step 4: Run the tests.** The four files, then `bun test server` once and `bun run typecheck`. Expected: PASS, 0 failures.
- [ ] **Step 5: Commit.** `git commit -m "feat(background): node and hub routes to stop a session"`

### Task 4: The web actions and the session view

**Files:**
- Create: `web/src/lib/features/sessions/actions.ts`
- Modify: `web/src/lib/features/sessions/api.ts`, `web/src/lib/features/sessions/format.ts`, `web/src/lib/features/sessions/SessionView.svelte`
- Test: `web/src/lib/features/sessions/actions.test.ts`, `web/src/lib/features/sessions/format.test.ts`, `web/src/lib/features/sessions/SessionView.test.ts`

**Interfaces:**
- Consumes: Task 3 (the hub route), Task 2 (`live.background`).
- Produces:
  - In `api.ts`: `Session.live` gains `background?: true`. `export const stopSession = (host: string, instance: string, session: string) => request<{ stopped: true }>("POST", `${sessionBase(host, instance, session)}/stop`)`.
  - In `format.ts`: `export function stopOffer(session: Session): "background" | "server" | undefined`. It gives `"background"` for a live session with `live.background`, `"server"` for a live session with a version 5 id, else `undefined`.
  - In `actions.ts`: `export function actionError(error: unknown, kind: "start" | "stop"): string` and `export function stopSuccess(offer: "background" | "server"): string`. `actionError` gives the update text for a 404 whose `error` is absent or exactly `not found`: `This node cannot start background sessions yet. Update the node first.` for `"start"`, `This node cannot stop sessions yet. Update the node first.` for `"stop"`. Any other error gives its message. The session view's existing start error code moves here.

Copy (exact, from the spec): the stop button's aria-label and tooltip are `Stop this session` (`"background"`) or `Stop this session. It starts again when someone opens it.` (`"server"`). The success texts are `The session is stopped.` and `The session is stopped. It starts again when someone opens it.` The play button keeps its copy. Icons: `player-play` and `player-stop` from `@tabler/icons-svelte`, as `InstanceList.svelte` uses them.

- [ ] **Step 1: Write the failing tests:**
  - `actions.test.ts`: `actionError gives the update text for a catch-all 404` (both kinds), `actionError keeps other texts`, and `stopSuccess has the two texts`.
  - `format.test.ts`: `stopOffer` for a live background session, a live v5 session, a live terminal session (`undefined`) and an inactive session (`undefined`).
  - `SessionView.test.ts`: `a background session can be stopped` (a click calls `stopSession("h", "i", "s1")` with no dialog and shows `The session is stopped.`), `a server session shows the starts-again label`, `no stop button on a terminal session`, `no stop button for a reader`, and `a stop on an older node shows the update text`.
- [ ] **Step 2: Run the tests.** `bun run --cwd web test -- src/lib/features/sessions`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** The session view shows the stop button next to the start button, with the result in the same alert. Both buttons are disabled while either call runs.
- [ ] **Step 4: Run the tests.** Same command, then `bun run --cwd web check`. Expected: PASS, no errors.
- [ ] **Step 5: Commit.** `git commit -m "feat(background): stop button in the session view"`

### Task 5: Play and stop on the session list

**Files:**
- Modify: `web/src/lib/features/sessions/SessionCard.svelte`, `web/src/lib/features/sessions/GlobalSessionList.svelte`, `web/src/routes/sessions/+page.svelte`
- Test: `web/src/lib/features/sessions/GlobalSessionList.test.ts`

**Interfaces:**
- Consumes: Task 4 (`startBackground`, `stopSession`, `backgroundOffer`, `stopOffer`, `actionError`).
- Produces: `GlobalSessionList` prop `canWrite?: boolean` (default `false`), which the page passes as `shell.can("write")`. `SessionCard` props `canWrite`, plus callbacks for the two actions.

The buttons go in `Card.Action` (`web/src/lib/components/ui/card`). The card must stop being one `<a>` around everything, because a button inside a link is invalid. The rest of the row still opens the session view. Follow `InstanceList.svelte` for the row actions. Use icon buttons with aria-labels and one shared `ConfirmDialog` in the list for the "Stop and restart" warning, with the session view's copy. Show errors as alerts above the list. A button is disabled while its call runs. A success shows no text, because the sessions stream updates the row. The play button's aria-label is `Start in background with Remote Control`.

- [ ] **Step 1: Write the failing tests** in `GlobalSessionList.test.ts`:
  - `a writer sees play on an inactive session`, and its click calls `startBackground(host, instance, id, false)`.
  - `play on a live session asks first`: only `Stop and restart` calls it with `true`.
  - `a writer sees stop on a background session`, and its click calls `stopSession(host, instance, id)`.
  - `a button click does not open the session`: the page stays on the list after a click on play or stop (`goto` is not called).
  - `a failed action shows an alert above the list` with the `actionError` text.
  - `a reader sees no buttons`.
  - `the row still opens the session view`: the title link has the `sessionsHref` of the session.
- [ ] **Step 2: Run the tests.** `bun run --cwd web test -- src/lib/features/sessions`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** the card markup, the buttons, the dialog and the alerts.
- [ ] **Step 4: Run the tests.** Same command, then the full `bun run --cwd web test` and `bun run --cwd web check`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(background): play and stop buttons on the session list"`

### Task 6: Documentation and hand checks

**Files:**
- Modify: `docs/web-ui.md` (the section "Start a session in the background"), `docs/api.md` (the routes of that section)

- [ ] **Step 1: Write the docs.** In `docs/web-ui.md`, describe the stop button and the sessions that get it. Say what Stop does for a background session and for a server session. Say that both buttons are on the session list too. In `docs/api.md`, add the node and hub stop routes with their answers from the spec. Check each docs file with the plain-English hook. Commit with `git commit -m "docs: stop a session from the web UI"`.
- [ ] **Step 2: Full checks.** `bun test server ./cli`, `bun run --cwd web test`, `bun run typecheck`, and eslint on every changed source file (0 new problems). Expected: all pass.
- [ ] **Step 3: Hand checks, for the owner after a test build.** Stop a background session from the list: it leaves the list's live state, and play brings it back with the same claude.ai URL. Stop a server session: its process ends, and a message from the Claude app brings it back. Check that a terminal session shows no stop button.
