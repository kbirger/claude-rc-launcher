# Live Instance List With Memory Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show one memory number on each instance card, and push the instance list to the browser over SSE.

**Architecture:** Each platform reports memory per instance. A node-side `InstanceIndex` samples while watched and sends `instances` events on the existing node stream. The hub stores the last list of each host and serves `GET /api/instances/events`. This copies the session pipeline (`SessionIndex`, `SessionsStore`, `sessionsStream`, `connectSessions`).

**Tech Stack:** Bun, Hono, SvelteKit, TanStack Query, `bun:ffi` on Windows.

**Spec:** `docs/superpowers/specs/2026-12-04-live-instances-design.md`. Read it and `docs/superpowers/specs/2026-11-19-session-events-design.md` before Task 1.

## Global Constraints

- Explore and edit code with Serena (see `CLAUDE.md`). Follow `server/CLAUDE.md` import rules. Use `export PATH="$HOME/.bun/bin:$PATH"`.
- `Instance.memory?: number`, in bytes. `memory(background: Map<string, number[]>): Promise<Map<string, number>>` is required on `Instances`.
- Linux: cgroup `anon`, plus `RssAnon` of background process trees. Windows: `PrivateUsage`. Never `MemoryCurrent`.
- `GET /instances` stays a plain array. `list()` reads no memory.
- A node never opens a connection to the hub. An instance heartbeat starts no session scan.
- Intervals: 5000 ms watched, 300000 ms unwatched. Watch window 60000 ms.
- Memory change threshold: 16 MiB **and** 5 percent.
- Format: below 1 GiB `300 MB`, from 1 GiB `1.2 GB` (powers of 1024).
- The Windows node keeps feature parity.
- After a Svelte change, run the Svelte autofixer.
- Commit messages end with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.
- Before the end: `bun run test`, `bun run typecheck`, `bun run lint`, `bun run --cwd web check`. Run test files one at a time if the host is short of memory.

## Review Focus

- A memory read fails or hangs for one instance: the list still answers, and only that card has no memory.
- A live file names a dead or reused process id: it adds nothing.
- Two instances find the same background session: it counts once.
- A pushed list older than the last HTTP read arrives after a stop: the stopped instance does not come back.
- A node is older than the hub: its list loads and shows no error.

Each line has a test in Task 2, 1, 1, 7 and 6 or 7.

---

### Task 1: Background process lookup

**Files:**
- Modify: `server/src/sessions/live.ts`, `server/src/sessions/index.ts`
- Create: `server/src/sessions/backgroundpids.ts`
- Test: `server/test/sessions/backgroundpids.test.ts`

**Interfaces:**
- Produces, in `live.ts`: `listBackgroundProcesses(options: { home; fs?; alive?; proc?; host? }): Promise<{ sessionId: string; pid: number }[]>`. It returns the `newest(liveEntries(options))` entries with `kind === "bg"`.
- Produces, exported from `sessions/index.ts`: `backgroundPids(targets: { id: string; path: string; home: string }[], deps?): Promise<Map<string, number[]>>`, keyed by instance id.

The lookup of the owner is `scan({ home, path, fs, only: sessionId })` from `scan.ts`. It is the lookup of the session list, limited to one id, so it stays cheap. Process targets in id order, and count each session id and each pid once.

- [ ] **Step 1: Write failing tests** with fake `fs` and `proc`, as in the existing live tests:
  `a bg session goes to the instance that holds its transcript`, `a worktree transcript counts for the parent instance`, `an interactive entry is ignored`, `a dead or reused pid is ignored`, `two instances with the same transcript count it once, first by id`, `a home that cannot be read gives no entry and no throw`.
- [ ] **Step 2: Run** `bun test server/test/sessions/backgroundpids.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement both functions.**
- [ ] **Step 4: In the spec**, replace `(\`InstanceSessions.list\`)` with `(\`scan\` with one session id)`.
- [ ] **Step 5: Run the test.** Expected: PASS. Commit `feat(sessions): find the processes of background sessions`.

### Task 2: Memory on Linux

**Files:**
- Modify: `server/src/instances/types.ts`, `server/src/platform/linux/LinuxInstances.ts`, `server/src/platform/windows/WinInstances.ts`, `server/src/ssh/node/syncing.ts` and each other wrapper of `Instances` that the type check reports
- Create: `server/src/platform/linux/memory.ts`
- Test: `server/test/platform/linux/memory.test.ts`

**Interfaces:**
- Consumes: the `background` map of Task 1.
- Produces: `Instance.memory?: number`, `Instances.memory(background)`.
- Produces, in `memory.ts`: `interface MemoryReads { readFile(path: string): Promise<string>; pids(): Promise<number[]> }` and `instanceMemory(units: { id: string; cgroup: string }[], background: Map<string, number[]>, reads: MemoryReads): Promise<Map<string, number>>`.

`LinuxInstances.memory` gets `ControlGroup` and `ActiveState` with `systemctl show` for each managed unit, and passes active units only. Add `memoryReads?: MemoryReads` to its constructor `deps`. Do not add `ControlGroup` to `show()`, because `memory()` has its own call (change the spec line that says so).

Reads: `/sys/fs/cgroup<group>/memory.stat` line `anon N`; `/proc/<pid>/status` line `RssAnon: N kB`; `/proc/<pid>/stat` for the parent id (count fields after the last `)`); `/proc/<pid>/cgroup` to skip a process in any `claude-rc-<12 hex>.service`.

`WinInstances.memory` returns an empty map until Task 3. `withSync` forwards `memory`.

- [ ] **Step 1: Write failing tests:**
  `anon is the unit part` (`anon 1000\nfile 9000` gives 1000); `background tree adds RssAnon of the process and its child` (RssAnon 10 kB and 5 kB give 1000 + 15360); `a process in an instance unit is not added again`; `one pid listed for two instances counts once`; `a vanished process adds nothing`; `an unreadable memory.stat leaves only that instance out`; `a paused unit has no entry`.
- [ ] **Step 2: Run** `bun test server/test/platform/linux/memory.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Add `memory: () => Promise.resolve(new Map())` to test fakes only where a test calls it.
- [ ] **Step 4: Run** the test and `bun run typecheck`. Expected: PASS. Commit `feat(instances): report memory on Linux`.

### Task 3: Memory on Windows

**Files:**
- Create: `server/src/platform/windows/memory.ts`
- Modify: `server/src/platform/windows/WinInstances.ts`, `package.json` (`test:win`)
- Test: `server/test/platform/windows/memory.win.test.ts`

**Interfaces:**
- Produces: `interface WinProcess { pid: number; ppid: number; created: bigint; privateBytes: number }`, `processSnapshot(): Promise<WinProcess[]>`, `treeMemory(processes: WinProcess[], roots: Map<string, number>, background: Map<string, number[]>): Map<string, number>`.
- `WinDeps` gets `snapshot: () => Promise<WinProcess[]>`, default `processSnapshot`. The roots are `entry.proc.pid` of entries with state `active`.

FFI, loaded inside the function as in `pipe.ts`: `CreateToolhelp32Snapshot(2, 0)`, `Process32FirstW`/`NextW` with `PROCESSENTRY32W` (size 568; pid at 8, parent at 32), `OpenProcess(0x1000, 0, pid)`, `GetProcessTimes` (creation time), `K32GetProcessMemoryInfo` with `PROCESS_MEMORY_COUNTERS_EX` (size 80; `PrivateUsage` at 72), `CloseHandle` for each handle. A process that cannot be opened is left out. These offsets are for x64 and need a check on a real node.

- [ ] **Step 1: Write failing tests** for `treeMemory`: `sums the root and all descendants`; `a child older than its parent is a reused pid and is skipped`; `background trees are added once, also when inside the instance tree`; `a root that is not in the snapshot gives no entry`; `a parent cycle ends`. Add the file to `test:win`.
- [ ] **Step 2: Run** `bun test server/test/platform/windows/memory.win.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** If the snapshot throws, `WinInstances.memory` returns an empty map.
- [ ] **Step 4: Run** the test, `server/test/testwin.test.ts`, `server/test/platform-boundary.test.ts`. Expected: PASS. Commit `feat(instances): report memory on Windows`.

### Task 4: InstanceIndex and list with memory

**Files:**
- Create: `server/src/instances/memorylist.ts`, `server/src/instances/InstanceIndex.ts`
- Modify: `server/src/instances/index.ts`
- Test: `server/test/instances/InstanceIndex.test.ts`

**Interfaces:**
- Produces: `type BackgroundLookup = (list: Instance[]) => Promise<Map<string, number[]>>`
- `listWithMemory(instances: Instances, background: BackgroundLookup, timeoutMs = 3000): Promise<Instance[]>`
- `interface InstancesPayload { scannedAt: string; instances: Instance[] }`, `type InstancesEvent = InstancesPayload & { type: "instances" }`
- `class InstanceIndex` with `constructor({ instances, background, source?, timers?, now?, combineMs?, log? })`, `start()`, `stop()`, `trigger(t: Trigger)`, `setActive(active: boolean)`, `subscribe(fn)`, `latest(): InstancesEvent | undefined`.

The default source is `new PollSource({ activeAllMs: 5000, passiveAllMs: 300_000, activeLiveMs: 5000, timers })`. The index ignores the `live` scope. `scannedAt` is taken before `list()` runs. A trigger during a scan causes one more scan. The composition root builds the lookup from `claudeHome(id)` and `backgroundPids` (Task 5), so `instances/` does not import `sessions/` for it.

- [ ] **Step 1: Write failing tests** with fake timers:
  `memory is merged by id`; `a failing or hanging memory read gives the list without memory`; `a failing lookup still gives unit memory`; `first scan emits`; `no change emits nothing`; `a state change emits`; `memory change of 20 MiB on 1 GiB emits nothing` (below 5 percent); `20 MiB on 100 MiB emits`; `10 MiB on 100 MiB emits nothing`; `memory that appears or disappears emits`; `scannedAt is the start of the scan`; `a trigger during a scan scans again`; `a failing list keeps the last event`.
- [ ] **Step 2: Run** `bun test server/test/instances/InstanceIndex.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**, with the compare against the last emitted event.
- [ ] **Step 4: Run.** Expected: PASS. Commit `feat(instances): add an instance index`.

### Task 5: Node wiring

**Files:**
- Modify: `server/src/app.ts` (`instanceApi`, `createNodeApp`), `server/src/hosts/NodeEvents.ts`, `server/src/sessions/WatchFlag.ts` (only if its `Target` type does not accept `InstanceIndex`)
- Test: `server/test/app.instanceindex.test.ts`, `server/test/hosts/NodeEvents.test.ts`

**Interfaces:**
- `NodeEvents.latestInstances(): InstancesPayload | null`; `NodeEvent` gets `InstancesEvent`.
- Node routes: `POST /api/instance-watch` answers 204. The stream `snapshot` gets `instances`, which is `null` before the first scan.
- `GET /instances` answers `listWithMemory(...)` and the header `x-instances-read-at` (ISO time taken before the read).
- `instanceApi` deps get `instanceIndex?: InstanceIndex`.

The `/instances/*` middleware triggers both indexes. Add the exact path `/api/instance-watch` to the audit exception.

- [ ] **Step 1: Write failing tests:** `GET /instances has memory and the read header`; `snapshot has instances null, then the list`; `instance-watch answers 204 and writes no audit line`; `instance-watch starts no session scan`; `a pause triggers an instance scan`; `latestInstances keeps the newest payload`.
- [ ] **Step 2: Run** both files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** both files and `server/test/app.node.test.ts`. Expected: PASS. Commit `feat(node): send the instance list on the node stream`.

### Task 6: Hub

**Files:**
- Create: `server/src/instances/InstancesStore.ts`, `server/src/instances/api/stream.ts`
- Modify: `server/src/hosts/nodewatcher.ts`, `server/src/hosts/client.ts`, `server/src/hosts/api/forward.ts`, `server/src/sessions/beat.ts`, `server/src/app.ts`, `server/src/hubmain.ts`, `server/src/roles.ts`
- Test: `server/test/instances/InstancesStore.test.ts`, `server/test/instances/api/stream.test.ts`, and the existing watcher, forward, beat and role tests

**Interfaces:**
- Watcher option `onInstances?(host: string, payload: InstancesPayload | undefined): void`. `undefined` means that the snapshot has no `instances` key (an older node). A `null` value calls nothing.
- `InstanceHostPart = { host: { id; name; status: "ok"|"offline"|"error"|"loading"|"unsupported"; error?; scannedAt? }; instances: Instance[] }`
- `InstancesStore`: `set(host, payload | undefined)`, `answer(): { hosts: InstanceHostPart[] }`, `subscribe`, `stop`. Model it on `SessionsStore`.
- `GET /api/instances/events`: events `snapshot` (`answer()`) and `host` (one part). Role `read`. Not under `/cli/api`.
- `createBeatLoop` option `path?: string`, default `/api/sessions/watch`. A second loop uses `/api/instance-watch`.

If `beat.ts` must be used by both features, export it from `sessions/index.ts` or move it to `shared/`, as the lint demands. `HostClient.call` replies must carry the response headers, and `forward` passes `x-instances-read-at` only. Check both the remote and the local client. The hub's own index for `local` is built and started next to its session index, and its `/instances/*` middleware triggers it.

- [ ] **Step 1: Write failing tests:** `an old node snapshot gives unsupported`; `a null snapshot field stays loading`; `an offline node gives offline and no instances`; `a node that returns uses its next list`; `a removed host is dropped`; `stream sends snapshot then host`; `closing the stream releases the viewer`; `the instance loop posts /api/instance-watch`; `forward passes the read header`; `the role row for /instances/events is read`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the changed tests and `server/test/e2e.test.ts`. Expected: PASS. Commit `feat(hub): stream the instance lists to browsers`.

### Task 7: Web stream and query

**Files:**
- Create: `web/src/lib/realtime/instances.ts`
- Modify: `web/src/lib/features/instances/api.ts`, `queries.ts`, `queries.test.ts`, `web/src/lib/shared/http.ts` (only to expose response headers)
- Test: `web/src/lib/realtime/instances.test.ts`

**Interfaces:**
- `Instance.memory?: number`.
- `connectInstances(client: QueryClient): () => void`, counted, built on `keepStream`, as `connectSessions`.
- `lastReadAt: Map<string, string>` in `api.ts`, set by `listInstances` from `x-instances-read-at`.
- Query `["instance-status", host]` holds the `host` object of the stream.

A stream part with status `ok` replaces `["instances", host]`, unless `scannedAt < lastReadAt.get(host)`. Other statuses leave the list data. `instancesQuery.refetchInterval` returns 30000 if the status is `unsupported`, else `false`. `SudoRequestRow` and `GlobalSessionList` keep working with the query as it is.

- [ ] **Step 1: Write failing tests** with the `FakeES` pattern: `two callers share one stream`; `snapshot fills each host`; `host event replaces one host`; `an older list than the last read is dropped`; `an offline part keeps the data and sets the status`; `unsupported polls every 30000, ok does not poll`.
- [ ] **Step 2: Run** `bun run --cwd web test instances`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS. Commit `feat(web): receive the instance list live`.

### Task 8: Card and list rules

**Files:**
- Create: `web/src/lib/shared/memory.ts`
- Modify: `web/src/lib/features/instances/InstanceList.svelte`, `model.svelte.ts`
- Test: `web/src/lib/shared/memory.test.ts`, `InstanceList.test.ts`

**Interfaces:** `formatMemory(bytes: number): string`.

`InstanceList` calls `connectInstances` in `onMount`. The line is `[user, uptime, formatMemory(memory)]` joined with ` · `, shown if any part exists. `model.now` comes from a 30 s page timer. A stop error hides at the next change of the list data or after 10000 ms. The errors include the stream error when the status is `offline` or `error`.

- [ ] **Step 1: Write failing tests:** `314572800 is "300 MB"`; `1288490189 is "1.2 GB"`; `card shows memory`; `card without memory has no extra separator`; `uptime advances with no new data`; `stop error leaves after 10 s with no new data`; `offline status shows an error`; `unsupported shows none`.
- [ ] **Step 2: Run** `bun run --cwd web test`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement**, then run the Svelte autofixer on `InstanceList.svelte` and `model.svelte.ts`.
- [ ] **Step 4: Run** `bun run --cwd web test` and `bun run --cwd web check`. Expected: PASS. Commit `feat(web): show memory on instance cards`.

### Task 9: CLI, docs and live check

**Files:**
- Modify: `cli/src/commands.ts` (the list case), `docs/api.md`, `docs/web-ui.md`, `docs/multi-host.md`, `docs/cli.md`
- Test: the existing CLI command tests

- [ ] **Step 1: Write failing tests:** `list shows a MEMORY column with "300 MB" and "-"`; `list from an old node has no MEMORY column`.
- [ ] **Step 2: Run** `bun test ./cli`. Expected: FAIL.
- [ ] **Step 3: Implement** the column after `STATE`, with the same format rule. Update the four docs.
- [ ] **Step 4: Run** all four commands of the global constraints. Expected: PASS. Commit `feat(cli): show instance memory`.
- [ ] **Step 5: Run the app** (`bun run start:local`), open the instance page, and look for live updates.
- [ ] **Step 6: Ask the owner** before these hand checks: a real background session counted once; a Windows node build; the time of one sample on aihub.
