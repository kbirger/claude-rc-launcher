# Session memory and process tree Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show the memory of each running session in the session lists, and a live process tree for one session (issue #142).

**Architecture:** Each platform gives one `ProcessReader` that lists the process tree under a pid. `SessionIndex` uses it for totals on session rows. A watch on the node samples one tree while the hub beats it, and sends `processes` events on the node stream. The hub keeps the latest sample for each watched session and serves one SSE stream for each open dialog.

**Tech Stack:** Bun, Hono, bun:ffi (Windows), SvelteKit with Svelte 5, TanStack Query, shadcn-svelte.

**Spec:** `docs/superpowers/specs/2026-12-05-session-memory-design.md`

## Global Constraints

- Read and edit code with Serena.
- Read `server/CLAUDE.md` before server work and `web/CLAUDE.md` before web work. Run the Svelte autofixer on each changed Svelte file.
- Names have two characters or more. Lint warning caps are 0: complexity limits apply to all new code.
- `sessions/` never imports `platform/`. A platform folder imports a feature only through its `index.ts`.
- A node never opens a connection to the hub. A full command line never leaves the node. No CLI change.
- Values: sample every 5 s, hub beat every 20 s, watch expiry 60 s, at most 8 watches on a node, at most 200 processes in an event, target at most 80 characters, tree step 1 MB (1024²), total step 16 MB and 5 percent, total read time limit 3 s.
- A task that adds a Windows test file adds it to `test:win` in `package.json`.
- Set `export PATH="$HOME/.bun/bin:$PATH"` before bun commands.

## Review Focus

- A secret in the arguments (`npx -y pkg --token abc`, `node -r x --key abc app.js`, `sh KEY=abc`) must not become a target. Test in Task 1.
- A live file that names a pid of another user, or a reused pid, must give no tree. Tests in Tasks 2 and 3.
- A parent pid loop or a reused parent pid must not hang or count twice. Tests in Tasks 2 and 3.
- A session that ends while its dialog is open must show "ended", not the last tree. Tests in Tasks 5 and 8.
- A process read that hangs must not delay the session list or pile up reads. Tests in Tasks 4 and 5.

---

### Task 1: The types and the target rule

**Files:** Create `server/src/sessions/processes.ts`, `server/src/sessions/target.ts`, `server/test/sessions/target.test.ts`. Modify `server/src/sessions/index.ts` (export all new names).

**Interfaces, produces:**

```ts
// processes.ts
export interface ProcessRow { pid: number; ppid: number; name: string; target?: string; bytes: number }
/** `uid` is set on Linux: each process of the tree must run as it. `procStart` is checked on Windows. */
export interface SessionRoot { pid: number; procStart?: string; uid?: number }
export interface ProcessReader {
  /** The rows of the tree under each root, by root pid. A root that is gone or refused has no entry. One call reads the process table once. */
  read(roots: SessionRoot[], options: { targets: boolean }): Promise<Map<number, ProcessRow[]>>;
}
// target.ts
export function labelOf(comm: string, argv: readonly string[]): { name: string; target?: string };
```

These rules come from real processes on aihub (2026-12-05).

Name:
- If `argv[0]` starts with `npm `, npm replaced its title: split `argv[0]` at spaces, drop empty parts, and use that as `argv`.
- The name is the last path part of `argv[0]` without `.exe`. With no `argv`, it is `comm` (on Linux, `comm` of node is `node-MainThread`).
- A path that holds `/claude/versions/` gives the name `claude`.

Target:
- Only these launchers have one: `node bun bunx deno npm npx python python3 uv uvx sh bash pwsh powershell`. Compare in lower case. `python3.12` counts as `python3`.
- A script that ends in `npm/bin/npx-cli.js` or `npm/bin/npm-cli.js` is part of the launcher: skip it and continue.
- Inline code options give no target: `-c` (python, python3, sh, bash, pwsh, powershell), `-e` and `-p` (node, bun, deno), `-Command`, `-EncodedCommand`, `-e` (pwsh, powershell, any case).
- `-m` (python, python3): the next argument is the target.
- `-y`, `--yes`, `-u`, `-q` and each option that holds `=`: skip. Any other option: skip it and the next argument.
- `run`, `exec`, `x`, `tool`, `uvx`: skip.
- The first argument left is the candidate. An assignment (`^[A-Za-z_][A-Za-z0-9_]*=` not followed by `=`) gives no target.
- Shape: a URL loses user, password, query and fragment. A path with `node_modules/.bin/<x>` or `/bin/<x>` gives `<x>`. Another path with `node_modules/` gives the package name after the last one (two parts for `@scope`). Another path (`/` or `\`) gives its last two parts. Cut to 80.

- [ ] **Step 1:** Write the test as a table. All secrets here are fake.

```ts
test.each([
  ["uv", "/root/.local/bin/uv tool uvx --from authentik-mcp==0.1.2 --with mcp<2.0 authentik-mcp --token FAKE", "uv", "authentik-mcp"],
  ["uv", "uv tool uvx -p 3.13 --from git+https://github.com/o/serena serena start-mcp-server", "uv", "serena"],
  ["uv", "uv tool uvx mcp-grafana==2.1.1 --disable-write", "uv", "mcp-grafana==2.1.1"],
  ["python", "/c/v/bin/python /c/v/bin/authentik-mcp --token FAKE", "python", "authentik-mcp"],
  ["node-MainThread", "node /root/.npm/_npx/ab/node_modules/.bin/svelte-mcp", "node", "svelte-mcp"],
  ["node-MainThread", "node /usr/lib/node_modules/npm/bin/npx-cli.js -y some-mcp --token FAKE", "node", "some-mcp"],
  ["node-MainThread", "node /a/node_modules/@playwright/mcp/cli.js --api-key FAKE", "node", "@playwright/mcp"],
  ["node-MainThread", "node --key FAKE app.js", "node", "app.js"],
  ["python3.12", "python3.12 -m http.server", "python3.12", "http.server"],
  ["sh", "sh -c svelte-mcp", "sh", undefined],
  ["sh", "sh KEY=FAKE", "sh", undefined],
  ["git", "git clone https://tok@host/r", "git", undefined],
  ["2.1.332", "/root/.local/share/claude/versions/2.1.332 --print", "claude", undefined],
])("%s: %s", (comm, line, name, target) => {
  const label = labelOf(comm, line.split(" "));
  expect([label.name, label.target]).toEqual([name, target]);
});
```

Add three more tests: the npm title (`labelOf("npm exec @svelt", ["npm exec @sveltejs/mcp", "", ""])` gives `npm` and `@sveltejs/mcp`); `bun https://us:pw@host/x.js?t=1#f` gives `https://host/x.js`; a target of 200 characters is cut to 80.

- [ ] **Step 2:** `bun test server/test/sessions/target.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. Keep each function under the complexity limit.
- [ ] **Step 4:** Run the test again. Expected: PASS.
- [ ] **Step 5:** Commit `feat(server): process labels for the session process tree (#142)`.

### Task 2: Linux process reader

**Files:** Create `server/src/platform/linux/LinuxProcessReader.ts`, `server/test/platform/linux/LinuxProcessReader.test.ts`. Modify `server/src/platform/linux/memory.ts` (export `childMap`, `procMemoryReads`, `MemoryReads`).

**Interfaces:** consumes Task 1. Produces `class LinuxProcessReader implements ProcessReader { constructor(reads: MemoryReads = procMemoryReads) }`.

With `targets`, `name` and `target` come from `labelOf(comm, argv)`, where `argv` is `/proc/<pid>/cmdline` split at NUL. Without `targets`, `name` is `comm` and no `cmdline` is read. `bytes` is `RssAnon`. A process whose real uid is not `root.uid` is left out with its children. No `root.uid`: no entry. Do NOT call `processAnon`: it skips instance unit cgroups, where server sessions live.

- [ ] **Step 1:** Tests with fake reads (copy the `proc()` helper style of `memory.test.ts`): `returns the tree with names, bytes and targets`; `counts a process inside an instance unit cgroup`; `gives no entry for a root of another user`; `leaves out a child of another user and its children`; `skips a process that goes away`; `ends on a parent loop`; `reads no cmdline without targets`.
- [ ] **Step 2:** Run the file. Expected: FAIL.
- [ ] **Step 3:** Implement with one `childMap` for all roots and a `seen` set for each root.
- [ ] **Step 4:** Run again, and `memory.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit.

### Task 3: Windows process reader

**Files:** Create `server/src/platform/windows/WinProcessReader.ts`, `server/src/platform/windows/commandline.ts`, `server/test/platform/windows/processes.win.test.ts`. Modify `server/src/platform/windows/memory.ts` and `package.json`.

**Interfaces:**
- `WinProcess` gets `name: string` (`PROCESSENTRY32W.szExeFile`, UTF-16 at offset 44, 520 bytes, cut at the first NUL).
- `commandline.ts`: `splitCommandLine(line: string): string[]` (the `CommandLineToArgvW` quote and backslash rules) and `readCommandLine(pid: number): Promise<string | undefined>` with `NtQueryInformationProcess` from `ntdll.dll`, class 60, handle with `PROCESS_QUERY_LIMITED_INFORMATION`. The buffer starts with a `UNICODE_STRING`: length u16 at 0, buffer pointer at 8; the text follows in the same buffer at offset 16. Call once for the needed length, then again. Load `bun:ffi` inside the function with `once`.
- `class WinProcessReader implements ProcessReader { constructor(deps?: { snapshot: () => Promise<WinProcess[]>; commandLine: (pid: number) => Promise<string | undefined> }) }`.

`name` is the exe name without `.exe`. `target` is `labelOf(name, argv).target`.

Owner check: each process must belong to the user of the node. Add `ownerSid(pid: number): Promise<string | undefined>` (`OpenProcessToken`, `GetTokenInformation` with `TokenUser`; reuse what `platform/windows/token.ts` has) as a third dependency, and compare it with `ownerSid(process.pid)`. An unknown owner is refused. The restricted and admin instances of a Windows node are the same user, so this check does not separate them.

Rules: the root counts only if `String(created) === root.procStart`. A child with `created` before its parent is skipped.

- [ ] **Step 1:** Tests with a fake snapshot: tree and bytes; wrong or missing `procStart` gives no entry; a root of another user gives no entry and a child of another user is left out; older child skipped; parent loop ends; failed command line gives a name with no target; `splitCommandLine('"C:\\Program Files\\node.exe" a\\"b "c d"')` equals `["C:\\Program Files\\node.exe", 'a"b', "c d"]`.
- [ ] **Step 2:** Run the file. Expected: FAIL.
- [ ] **Step 3:** Implement. Add the test file to `test:win`.
- [ ] **Step 4:** Run it, `memory.win.test.ts` and `server/test/testwin.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit.

### Task 4: Totals on the session rows

**Files:** Create `server/src/shared/memorystep.ts`, `server/src/sessions/SessionMemory.ts`, `server/test/sessions/SessionMemory.test.ts`. Modify `sessions/live.ts`, `sessions/SessionCatalog.ts`, `sessions/SessionIndex.ts`, `instances/InstanceIndex.ts`, `platform/driver.ts`, both platform `index.ts`, `dependency-injection/{sessions,node,hub}.ts`, `server/test/wiring.ts`, and the existing `SessionIndex` tests file.

**Interfaces:**
- `memoryMoved(old: number | undefined, next: number | undefined, stepBytes = 16 * 1024 * 1024, part = 0.05): boolean`, moved out of `InstanceIndex.ts`.
- `listSessionProcesses(options): Promise<{ sessionId: string; pid: number; procStart?: string }[]>` in `live.ts`: as `listBackgroundProcesses` without the `kind` filter. Share the body. `SessionCatalog.processes(home)` calls it.
- `SessionRow.memory?: number`.
- `class SessionMemory { constructor(o: { catalog; reader: ProcessReader; timeoutMs?: number; ownUid?: () => number | undefined }); roots(home: SessionHome): Promise<Map<string, SessionRoot>>; totals(homes: Map<string, SessionHome>): Promise<Map<string, number>> }` where `SessionHome = { home: string; uid?: number }`, `homes` is by instance id, and the result key is `${instanceId}\u0000${sessionId}`. The uid is `claudeHome(id).identity?.uid ?? process.getuid?.()`.
- `PlatformDriver.processReader: () => ProcessReader`, and `processReader` as a replaceable part of the node and the hub. The test wiring gives a reader that returns an empty map.
- `SessionIndexOptions.memory?: Pick<SessionMemory, "totals">`.

Index rules: `setActive` stores the flag. `scanOnce` and `scanInstance` read totals only while active; while not active, rows have no memory. A `live` trigger keeps the numbers of the copy. `withLive` removes `memory` from a row that does not run. `canon` ignores `memory`; `differs` uses `memoryMoved` for it.

- [ ] **Step 1:** Tests. `SessionMemory`: sums a tree; a refused root has no entry; a read over `timeoutMs` gives an empty map; a second call during a hung read starts no new read. `SessionIndex`: `reads no memory while not active`; `puts memory on running rows only`; `emits no event for a move of 15 MB`; `emits for 16 MB and 5 percent`; `drops memory when the live file is gone`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement and wire.
- [ ] **Step 4:** `bun test server` and `bun run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit.

### Task 5: Watches on the node

**Files:** Create `server/src/sessions/ProcessWatches.ts`, `server/src/sessions/treecap.ts`, `server/src/sessions/api/handlers/processwatch.ts`, tests for the first two. Modify `hosts/NodeEvents.ts`, `hosts/api/handlers/nodeguards.ts`, `app.ts`, `dependency-injection/{sessions,node}.ts`.

**Interfaces:**

```ts
export type ProcessNode = ProcessRow & { total: number };
export type TreeState = "ok" | "ended" | "error";
export interface ProcessesPayload { instance: string; session: string; scannedAt: string; state: TreeState; processes: ProcessNode[]; truncated?: true }
export type ProcessesEvent = ProcessesPayload & { type: "processes" };
export function treeNodes(rows: ProcessRow[], max = 200): { processes: ProcessNode[]; truncated?: true };
export class ProcessWatches {
  constructor(o: { instances: Instances; memory: SessionMemory; reader: ProcessReader; emit(event: ProcessesEvent): void; timers?: Timers; now?: () => number });
  beat(instance: string, session: string): "ok" | "full";
  stop(): void;
}
```

- `treeNodes`: `total` is computed from all rows first. Then keep the largest by `bytes` with all their ancestors, never more than `max`.
- A new watch samples at once, then every 5 s, one read at a time. It emits on a new state, a changed set of pids or labels, or a move of 1 MB in any `bytes`. A beat on an existing watch emits the latest sample again. A watch ends 60 s after its last beat.
- No such instance, or no live file for the session: `ended`. A read that throws or takes over 3 s: `error`.
- `POST /api/process-watch`, body `{ instance, session }`: 400 for a bad id (instance `^[0-9a-f]{12}$`, session `SESSION_ID`), 429 for `full`, else 204. Add the path to `WATCH_PATHS`. The node lifecycle stops the watches.

- [ ] **Step 1:** Tests with injected timers: first sample at once; no event for a move under 1 MB; event at 1 MB; `ended` with an empty list when the live file goes; `error` for a hung read and no second read; expiry after 60 s; ninth watch is `full`; a beat resends. `treeNodes`: totals include cut rows; 500 rows give 200 with each parent present. Route: 204, 400, 429, no audit line.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement and wire (`emit` goes to `events.emit`).
- [ ] **Step 4:** Run server tests and typecheck. Expected: PASS.
- [ ] **Step 5:** Commit.

### Task 6: The hub stream

**Files:** Create `server/src/sessions/ProcessTreeHub.ts`, `server/src/sessions/api/handlers/processtree.ts`, tests for both. Modify `hosts/{eventPayloads,StreamEventRouter,NodeCallbacks}.ts`, `sessions/index.ts`, `roles.ts`, `app.ts`, `dependency-injection/{hosts,hub}.ts`.

**Interfaces:**

```ts
export interface TreeKey { host: string; instance: string; session: string }
export interface TreeUpdate { status: "loading" | TreeState | "offline" | "unsupported" | "busy"; scannedAt?: string; processes?: ProcessNode[]; truncated?: true }
export class ProcessTreeHub {
  constructor(o: { registry; presence; local: Pick<ProcessWatches, "beat">; timers?: Timers });
  watch(key: TreeKey, listener: (update: TreeUpdate) => void): () => void; // calls listener at once
  set(host: string, payload: ProcessesPayload): void;
  stop(): void;
}
```

- The first listener of a key beats at once and then every 20 s. The last release stops the timer and drops the stored sample.
- Remote beat: `client.call("POST", "/api/process-watch", { json: { instance, session }, timeoutMs: 3000 })`. Status 404 gives `unsupported`, 429 `busy`. A thrown call changes nothing. For a remote host, presence not `online` gives `offline` and no call; `online` again beats at once. `local` has no presence entry and is always online. Its `beat()` result `full` gives `busy`, as 429 does.
- `set` ignores an unwatched key. A sample equal to the stored one except `scannedAt` is not sent.
- `asProcesses(value: unknown): ProcessesPayload | undefined` in `eventPayloads.ts`; the router handles `processes`; `onProcesses?(host, payload)` in `NodeWatcherCallbacks`. The hub's own `ProcessWatches` emits into `set("local", ...)`.
- `GET /api/process-trees/events?host=&instance=&session=`: 400 bad ids, 404 unknown host (`local` is known). Events named `tree` with a `TreeUpdate`; keepalive comment every 15 s; release on abort, once. Use `sseResponse` as `StoreStream` does. Mount in `mountHubStreams` only (not `/cli/api`). Add `"/process-trees/events"` to the `read` rows.

- [ ] **Step 1:** Tests: one beat for two listeners; stops after the last release; status for 404, 429, offline; `local` is not offline and maps `full` to `busy`; new listener gets the stored sample; no resend for a new `scannedAt` only; router passes a valid event and drops a bad one; route 400, 404, first event, release on abort; the existing route table test.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement and wire; the hub lifecycle stops the hub part and the local watches.
- [ ] **Step 4:** Run server tests, typecheck and lint. Expected: PASS.
- [ ] **Step 5:** Commit.

### Task 7: Totals in the web app

**Files:** Modify `web/src/lib/features/sessions/{api.ts,SessionCard.svelte,SessionView.svelte}` and their tests.

**Interfaces:** `Session.memory?: number`. Text: `formatMemory(memory)` from `shared/memory`.

- [ ] **Step 1:** Tests: the card of a session with `memory: 314572800` shows `300 MB`; a card without memory shows none; the view header shows the same text.
- [ ] **Step 2:** `bun run --cwd web test`. Expected: FAIL.
- [ ] **Step 3:** Card: one more item in the detail line. Do not change `sessionDetail`. View: one more item in the header line after the time.
- [ ] **Step 4:** Tests, autofixer, `bun run --cwd web check`. Expected: PASS.
- [ ] **Step 5:** Commit.

### Task 8: The process tree dialog

**Files:** Create `web/src/lib/realtime/processtree.ts`, `web/src/lib/features/sessions/{processorder.ts,ProcessTree.svelte,ProcessTreeDialog.svelte}` with tests. Modify `sessions/api.ts` (types of Task 6) and `SessionView.svelte`.

**Interfaces:**
- `connectProcessTree(key: TreeKey, onUpdate: (update: TreeUpdate) => void, options?): () => void`, on `keepStream` as `realtime/sessions.ts` uses it, URL `/api/process-trees/events?` + `URLSearchParams`, listener `tree`. It gets the hidden-tab rule from `keepStream`.
- `processForest(processes: ProcessNode[]): TreeItem[]`, `TreeItem = ProcessNode & { children: TreeItem[] }`; siblings by `total`, largest first; a row whose parent is absent is a root.
- Row text: name, target in muted text, own memory, total with children. Labels for the two numbers: "Own" and "Total".
- Status texts: loading "Loading processes...", ended "This session no longer runs.", offline "The node is offline.", unsupported "Update this node to see processes.", busy "This node has too many open process trees.", error "The node could not read the processes.", truncated "Only the largest processes are shown."
- The view button has the text "Memory", shows for each role while `summary.live`, and the action row also renders for it.

- [ ] **Step 1:** Tests (use the `FakeES` pattern of `events.test.ts`): stream URL and close; forest order and orphan; each status text; an `ended` update removes the tree; a closed branch stays closed after an update; the button only for a running session; the stream opens with the dialog and closes with it.
- [ ] **Step 2:** Run web tests. Expected: FAIL.
- [ ] **Step 3:** Implement with the shadcn `dialog` and `collapsible` components. Branches start open; keep the set of closed pids in the dialog.
- [ ] **Step 4:** Web tests, autofixer, `check`, lint. Expected: PASS.
- [ ] **Step 5:** Commit.

### Task 9: Documentation and full check

**Files:** `docs/{api.md,web-ui.md,multi-host.md,session-files.md}`.

- [ ] **Step 1:** Document the node route, the hub stream and its statuses, the `memory` field, the button and dialog, the label rule and who sees it, and the older node case.
- [ ] **Step 2:** `bun run test && bun run typecheck && bun run lint && bun run --cwd web check && bun run build`. Expected: all pass.
- [ ] **Step 3:** With `bun run start:local`, open a running session. Compare the tree with `ps -o pid,ppid,rss,comm`. Take a screenshot of the dialog. Report what was not run (Windows node).
- [ ] **Step 4:** Commit `docs: session memory and process tree (#142)`.
