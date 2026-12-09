# Shared Contracts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One definition of each type that the four browser streams carry, in `shared/contracts/`, imported by the server, the CLI and the web.

**Architecture:** A root folder `shared/contracts/` holds type-only files, one for each stream, and `stream.ts` with the generic helper types. The server, the CLI and the web import it through the alias `#contracts/*`, with `import type` only. Each stream gets an event map. The server types the messages that it builds against that map, and the web types its listeners with it.

**Tech Stack:** Bun, TypeScript (`tsc` through `bun run typecheck`), Hono, RxJS 7, SvelteKit 3 with `svelte-check`, Vitest for the web, `bun test` for the server.

**Spec:** `docs/superpowers/specs/2026-12-08-shared-contracts-design.md`. Read it before you start. Decisions 1 to 12 in it are approved.

## Global Constraints

- The wire format does not change. The server sends the same bytes as before, and the node and the page behave as before.
- `shared/contracts/` holds types only. A file there imports only other files in `shared/contracts/`, with `import type`. It uses no Bun types, no DOM types and no package.
- Every import of a contract uses `import type` or `export type`. The alias is `#contracts/<file>`, with no file extension, for example `#contracts/sessions`.
- When the server and the web use different names for one type, the contract uses the web name (spec, "Names and layering").
- Node code keeps the fields that a contract marks optional as required, through a type derived from the contract. Such a derived type keeps the current server name: `InstanceSettings`, `Instance` and `SessionSummary` in `server/src`. Only code that reads data from another process uses the optional contract type.
- No server or web file keeps a copy of a contract type. A same-name re-export (`export type { X } from "#contracts/..."`) is allowed, for example in a feature `index.ts`, a feature `api.ts` or `server/src/shared/presence.ts`.
- The browser keeps every runtime shape check that it has today.
- Lint limits: complexity 7 in `server/src`, 5 in `api/` folders, 10 in tests. No one-letter names. Run lint as `bun run lint`, never `bunx eslint`.
- Change code with the Read, Edit and Write tools or with Serena. Do not use `sed`, `awk`, Python or heredocs to change files.
- Commit footer: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. A session row from an older node has no `remoteControl`. The page shows the row as before. Task 5 adds a web test for it.
2. An instance from an older node has settings without `sshRequests` and `sudoRequests`. The node's own `ChangeLock` compares settings as before, because node code keeps the fields required. Task 4 keeps the existing `ChangeLock` tests unchanged and adds a web test for an instance without the two fields.
3. An event whose data does not parse, or a listener that throws, is skipped, and the stream goes on. Task 1 tests the web adapter for both.
4. A value import from `#contracts` slips in. The compiled binary then fails at start, because nothing resolves the alias at run time. Task 1 adds the lint rule, and Task 6 builds and starts the binaries.
5. An older hub sends a snapshot without `logs`. The page applies the rest. The existing test "a snapshot with logs null or an array still applies the rest" in `web/src/lib/realtime/events.test.ts` covers it and must stay unchanged.

---

### Task 1: The contracts folder, its checks and the web adapter

**Files:**
- Create: `shared/contracts/stream.ts`
- Create: `server/test/contracts/folder.test.ts`
- Create: `web/src/lib/realtime/parsedListeners.ts`
- Create: `web/src/lib/realtime/parsedListeners.test.ts`
- Modify: `tsconfig.json` (root)
- Modify: `web/tsconfig.json`
- Modify: `eslint.config.js` (root), `web/eslint.config.js`
- Modify: `server/CLAUDE.md`, `web/CLAUDE.md`, `CLAUDE.md` (root)

**Interfaces:**
- Produces, in `shared/contracts/stream.ts`:
  - `StreamMessage<Events>` and `StreamListeners<Events>`, exactly as in the spec section "The event maps and the helper types".
  - `StoreStreamEvents<Snapshot, Part> = { snapshot: Snapshot; host: Part }`: the event map of a hub store stream (sessions and instances).
- Produces, in `web/src/lib/realtime/parsedListeners.ts`: `parsedListeners<Events>(listeners: StreamListeners<Events>): Record<string, (data: string) => void>`.

- [ ] **Step 1: Write the folder test**

`server/test/contracts/folder.test.ts` scans `shared/contracts/*.ts` (resolve the folder from `import.meta.dir`). Two tests:

```ts
test("each contract file emits no JavaScript", () => {
  // For each file: new Bun.Transpiler({ loader: "ts" }).transformSync(text), with comments,
  // whitespace and a bare `export {}` removed, is "".
});
test("a contract file imports only other contract files, as types", () => {
  // For each import or export-from in each file: the statement starts with `import type` or `export type`,
  // and the specifier starts with "./".
});
```

The test also fails when the folder holds no `.ts` file, so that a wrong path cannot pass.

- [ ] **Step 2: Run it and make sure it fails**

Run: `bun test server/test/contracts/folder.test.ts`
Expected: FAIL, because the folder does not exist.

- [ ] **Step 3: Create `shared/contracts/stream.ts`**

It holds the three types of the Interfaces block, each with a one-line doc comment.

- [ ] **Step 4: Add the alias and the folder to both configurations**

- Root `tsconfig.json`: add `"shared"` to `include`, and add `"paths": { "#contracts/*": ["./shared/contracts/*"] }` to `compilerOptions`.
- `web/tsconfig.json`: add `"#contracts/*": ["../shared/contracts/*"]` to `paths`. Do not change `web/package.json` or `web/kit.config.ts`.

- [ ] **Step 5: Add the lint rules**

- Root `eslint.config.js`, for `server/**/*.ts`, `cli/**/*.ts` and `scripts/**/*.ts`: `"@typescript-eslint/no-restricted-imports": ["error", { patterns: [{ group: ["#contracts/*"], allowTypeImports: true, message: "Import a contract with import type." }] }]`.
- `web/eslint.config.js`, for `src/**/*.ts` and `src/**/*.svelte`: the same rule.
- Root `eslint.config.js`: change the comment of rule (b) to say that `server/src/shared/` can import `shared/contracts/`. `scripts/eslint/serverlayout.js` needs no change, because it does not check a specifier that does not start with `.`.

- [ ] **Step 6: Write the failing adapter tests**

`web/src/lib/realtime/parsedListeners.test.ts`, with a map `type Events = { tick: { count: number } }`:

```ts
test("calls the listener of the event with the parsed data", () => {
  // parsedListeners<Events>({ tick: spy }).tick('{"count":2}') → spy called once with { count: 2 }
});
test("skips data that does not parse", () => {
  // .tick("{not json") → spy not called, no throw
});
test("skips a listener that throws", () => {
  // a listener that throws → calling .tick('{"count":1}') does not throw
});
```

- [ ] **Step 7: Run them and make sure they fail**

Run: `bun run --cwd web test src/lib/realtime/parsedListeners.test.ts`
Expected: FAIL, because the module does not exist.

- [ ] **Step 8: Write `parsedListeners`**

For each key of the given listeners, the result has a function that runs `JSON.parse(data)` and calls the listener with the result, typed as `Events[Name]`. A throw in the parse or in the listener is caught and skipped, like `skipIfBroken` in `realtime/events.ts`. Import `StreamListeners` with `import type { StreamListeners } from "#contracts/stream"`.

- [ ] **Step 9: Document the folder**

- `server/CLAUDE.md`, section "Imports": `shared/` imports nothing outside `shared/`, except types from the root folder `shared/contracts/`.
- `web/CLAUDE.md`: one paragraph. The wire types of the browser streams come from `#contracts/...`, with `import type` only. Do not declare a copy in the web.
- Root `CLAUDE.md`, the first paragraph: name `shared/contracts/` next to `server/`, `cli/` and `web/`, as the type-only wire contracts.

- [ ] **Step 10: Run the checks**

Run: `bun test server/test/contracts/folder.test.ts && bun run --cwd web test src/lib/realtime/parsedListeners.test.ts && bun run typecheck && bun run lint && bun run --cwd web check`
Expected: all pass.

- [ ] **Step 11: Commit**

`feat(shared): a type-only contracts folder for the browser streams`

---

### Task 2: The process tree stream

**Files:**
- Create: `shared/contracts/processTrees.ts`
- Modify: `server/src/sessions/processes.ts`, `treecap.ts`, `ProcessWatches.ts`, `ProcessTreeHub.ts`, `index.ts`, `api/handlers/processtree.ts`
- Modify: `web/src/lib/features/sessions/api.ts`, `web/src/lib/realtime/processtree.ts`

**Interfaces:**
- Consumes: `StreamMessage`, `parsedListeners` (Task 1).
- Produces, in `shared/contracts/processTrees.ts`:
  - `TreeState = "ok" | "ended" | "error"`
  - `ProcessNode { pid: number; ppid: number; name: string; target?: string; bytes: number; total: number }`
  - `TreeUpdate { status: "loading" | TreeState | "offline" | "unsupported" | "busy"; scannedAt?: string; processes?: ProcessNode[]; truncated?: true }`
  - `ProcessTreeStreamEvents { tree: TreeUpdate }`

- [ ] **Step 1: Create the contract file**

Use the types of the Interfaces block. Each type keeps the longer doc comment of its two copies.

- [ ] **Step 2: Move the server to the contract**

- `processes.ts`: `export type ProcessRow = Omit<ProcessNode, "total">`, with the doc comment that says that it is one row of a reader.
- `treecap.ts`, `ProcessWatches.ts`, `ProcessTreeHub.ts`: delete the local `ProcessNode`, `TreeState` and `TreeUpdate`, and import them from `#contracts/processTrees`.
- `sessions/index.ts`: export `ProcessNode`, `TreeState` and `TreeUpdate` with `export type { ... } from "#contracts/processTrees"`. The platform folders keep their import of `ProcessRow` through `sessions/index.ts`.
- `api/handlers/processtree.ts`: the `map` builds `StreamMessage<ProcessTreeStreamEvents>`.

- [ ] **Step 3: Move the web to the contract**

- `features/sessions/api.ts`: delete the local `ProcessNode` and `TreeUpdate`. Add `export type { ProcessNode, TreeUpdate } from "#contracts/processTrees"`.
- `realtime/processtree.ts`: `listeners: parsedListeners<ProcessTreeStreamEvents>({ tree(update) { ... } })`. Keep the check `typeof update?.status === "string"`.

- [ ] **Step 4: Run the checks**

Run: `bun run typecheck && bun run --cwd web check && bun test server/test/sessions && bun run --cwd web test src/lib/realtime/processtree.test.ts && bun run lint`
Expected: all pass, with no change to a test file.

- [ ] **Step 5: Commit**

`refactor: the process tree stream uses the shared contract`

---

### Task 3: The hub events stream and the CLI log reader

**Files:**
- Create: `shared/contracts/hubEvents.ts`
- Modify: `server/src/updates/UpdateRecord.ts`, `UpdateLog.ts`, `HubEventsService.ts`, `index.ts`
- Modify: `server/src/shared/presence.ts`, `server/src/hosts/hubTopics.ts`
- Modify: `cli/src/updateall.ts`
- Modify: `web/src/lib/features/updates/api.ts`, `web/src/lib/realtime/events.ts`

**Interfaces:**
- Consumes: `StreamMessage`, `parsedListeners` (Task 1).
- Produces, in `shared/contracts/hubEvents.ts`:
  - `UpdateStatus = "running" | "updated" | "up-to-date" | "failed" | "rolled back" | "unknown"`
  - `UpdateEntry`: the fields of the server `UpdateEntry` today, with `status: UpdateStatus`.
  - `LogLine { line: string; at: string }` and `HostLogLine = LogLine & { host: string }`
  - `Presence { host: string; status: "online" | "offline" | "restarting" | "error"; version?: string; reason?: string; at: string }`
  - `HubSnapshot { updates: UpdateEntry[]; logs?: Record<string, LogLine[]>; presence: Presence[] }`. `logs` is optional, because the web guards it (spec decision 12).
  - `HubStreamEvents { snapshot: HubSnapshot; update: UpdateEntry; log: HostLogLine; presence: Presence }`

- [ ] **Step 1: Create the contract file**

Use the types of the Interfaces block.

- [ ] **Step 2: Move the server to the contract**

- `UpdateRecord.ts`, `UpdateLog.ts`: delete the local types and import them from `#contracts/hubEvents`. `updates/index.ts` exports them as before, with `export type ... from "#contracts/hubEvents"` where it exported them from the deleted declarations.
- `shared/presence.ts`: its body becomes `export type { Presence } from "#contracts/hubEvents";`. Its 18 importers do not change.
- `hubTopics.ts`: `"update.log": HostLogLine`.
- `HubEventsService.ts`: `snapshot(): HubSnapshot`. The stream is `Observable<StreamMessage<HubStreamEvents>>`. `topic` gets this signature, so that a renamed event or a data type that does not fit the bus topic fails the typecheck:

```ts
type TopicCarrying<Value> = { [Name in TopicName<HubTopics>]: HubTopics[Name] extends Value ? Name : never }[TopicName<HubTopics>];
private topic<Event extends Exclude<keyof HubStreamEvents, "snapshot">>(
  event: Event,
  name: TopicCarrying<HubStreamEvents[Event]>,
): Observable<StreamMessage<HubStreamEvents>>
```

- [ ] **Step 3: Type the CLI log reader**

`cli/src/updateall.ts`, `logLineOf`: after the `isObject` check, read the data as `Partial<HostLogLine>` (imported with `import type` from `#contracts/hubEvents`). The runtime checks of `host` and `line` stay. `logLineOf` still reads only the `log` event.

- [ ] **Step 4: Move the web to the contract**

- `features/updates/api.ts`: delete the local `UpdateEntry` and `LogLine`. Add `export type { LogLine, UpdateEntry } from "#contracts/hubEvents"`.
- `realtime/events.ts`: delete the local `Presence`. Keep `export type { Presence } from "#contracts/hubEvents"`, because one file imports it from here. `EventCacheWriter.listeners()` returns `parsedListeners<HubStreamEvents>({ ... })`. The handlers take the typed data, and `#onLog` takes a `HostLogLine`. Delete `skipIfBroken` when nothing else uses it. Keep every shape check: `Array.isArray(snap.updates)`, `Array.isArray(snap.presence)` and `isPlainObject(snap.logs)`.

- [ ] **Step 5: Run the checks**

Run: `bun run typecheck && bun run --cwd web check && bun test server/test/updates server/test/hosts ./cli && bun run --cwd web test src/lib/realtime/events.test.ts && bun run lint`
Expected: all pass, with no change to a test file.

- [ ] **Step 6: Commit**

`refactor: the hub events stream and the CLI log reader use the shared contract`

---

### Task 4: The instances stream and a typed store stream

**Files:**
- Create: `shared/contracts/instances.ts`
- Modify: `server/src/shared/StoreStream.ts`
- Modify: `server/src/instances/settings.ts`, `types.ts`, `InstancesStore.ts`, `index.ts`, `api/handlers/events.ts`
- Modify: `server/src/sessions/api/handlers/stream.ts` (generic arguments only)
- Modify: `web/src/lib/features/instances/api.ts`, `web/src/lib/realtime/instances.ts`
- Test: `web/src/lib/realtime/instances.test.ts`

**Interfaces:**
- Consumes: `StreamMessage`, `StoreStreamEvents`, `parsedListeners` (Task 1).
- Produces, in `shared/contracts/instances.ts`:
  - `SpawnMode = "same-dir" | "worktree"`
  - `InstanceSettings { createSession: boolean; spawnMode: SpawnMode; sshRequests?: boolean; sudoRequests?: boolean }`
  - `Instance { id: string; path: string; name: string; state: string; startedAt: string | null; user?: string; settings?: InstanceSettings; memory?: number }`
  - `InstanceHostStatus { id: string; name: string; status: "ok" | "offline" | "error" | "loading" | "unsupported"; error?: string; scannedAt?: string }`
  - `InstanceHostPart { host: InstanceHostStatus; instances: Instance[] }`
  - `InstancesSnapshot { hosts: InstanceHostPart[] }`
  - `InstancesStreamEvents = StoreStreamEvents<InstancesSnapshot, InstanceHostPart>`
- Produces, in `server/src/shared/StoreStream.ts`: `StoreStream<Snapshot, Part>`, `StreamedStore<Snapshot, Part> { answer(): Snapshot; changes: Observable<StoreChange<Part>> }` and `StoreStreamOptions<Snapshot, Part>`. The messages are `StreamMessage<StoreStreamEvents<Snapshot, Part>>`. `watched` stays `MonoTypeOperatorFunction<SseMessage>`.

- [ ] **Step 1: Write the failing web test**

`web/src/lib/realtime/instances.test.ts`:

```ts
test("a host event from an older node without the SSH and sudo settings is applied", () => {
  // send a host event whose instance has settings { createSession: true, spawnMode: "same-dir" }
  // → the cached list of that host holds the instance with exactly those settings
});
```

- [ ] **Step 2: Run it**

Run: `bun run --cwd web test src/lib/realtime/instances.test.ts`
Expected: PASS already, because the web type has the fields optional today. The test pins the behavior through the move. If it fails, stop and report: the page then has a bug today.

- [ ] **Step 3: Create the contract file**

Use the types of the Interfaces block.

- [ ] **Step 4: Make `StoreStream` typed**

Change `StoreStream.ts` as the Interfaces block says. In `sessions/api/handlers/stream.ts`, use `StoreStream<HubSessions, HostPart>` for now. Task 5 changes the names.

- [ ] **Step 5: Move the server to the contract**

- `settings.ts`: `SpawnMode` comes from the contract. The server `InstanceSettings` becomes `export type InstanceSettings = Required<ContractInstanceSettings>`, where `ContractInstanceSettings` is the contract type imported under that local name. Its doc comment says: "The settings of an instance on this node: every field is known."
- `types.ts`: `export type Instance = Omit<ContractInstance, "settings"> & { settings?: InstanceSettings }`, in the same way.
- `InstancesStore.ts`: delete the local `InstanceHostStatus` and `InstanceHostPart`, and import them from `#contracts/instances`. These hold node data on the hub, so they use the contract `Instance`. `answer(): InstancesSnapshot`.
- `instances/index.ts`: `SpawnMode` and `InstanceHostPart` are re-exported from the contract under the same names. The server `InstanceSettings` and `Instance` stay exported from their files.
- `api/handlers/events.ts`: `StoreStream<InstancesSnapshot, InstanceHostPart>`.

No file in `server/src/platform/` and no other node file changes.

- [ ] **Step 6: Move the web to the contract**

- `features/instances/api.ts`: delete the local `SpawnMode`, `InstanceSettings` and `Instance`. Add `export type { Instance, InstanceSettings, SpawnMode } from "#contracts/instances"`. `DEFAULT_SETTINGS` stays.
- `realtime/instances.ts`: delete the local `InstanceHostStatus` and `HostPart`. Keep `export type { InstanceHostStatus } from "#contracts/instances"`, and use `InstanceHostPart` where the file used `HostPart`. The listeners become `parsedListeners<InstancesStreamEvents>({ snapshot, host })`. `isComplete` stays in front of `apply`.

- [ ] **Step 7: Check the hub reads of the optional fields**

Run: `grep -rn "sshRequests\|sudoRequests" server/src --include=*.ts`
Expected: each hit is in `instances/settings.ts`, `instances/ChangeLock.ts`, `instances/requests.ts`, `instances/InstanceStarter.ts` or `server/src/platform/`. They all use the server `InstanceSettings`, which has the fields required. A hit in a file that uses the contract type is a hub read: name it in the commit message with how it handles `undefined`.

- [ ] **Step 8: Run the checks**

Run: `bun run typecheck && bun run --cwd web check && bun test server/test/instances server/test/sessions server/test/shared && bun run --cwd web test src/lib/realtime && bun run lint`
Expected: all pass. The only test change is the new web test of Step 1.

- [ ] **Step 9: Commit**

`refactor: the instances stream uses the shared contract, StoreStream is typed`

---

### Task 5: The sessions stream

**Files:**
- Create: `shared/contracts/sessions.ts`
- Modify: `server/src/sessions/SessionCatalog.ts`, `SessionIndex.ts`, `SessionsStore.ts`, `index.ts`, `api/handlers/stream.ts`
- Modify: `web/src/lib/features/sessions/api.ts`, `web/src/lib/realtime/sessions.ts`
- Test: `web/src/lib/realtime/sessions.test.ts`

**Interfaces:**
- Consumes: `StoreStream<Snapshot, Part>` (Task 4), `StoreStreamEvents`, `parsedListeners` (Task 1).
- Produces, in `shared/contracts/sessions.ts`:
  - `SessionOrigin = "server" | "background" | "terminal" | "script"`
  - `Session`: the fields of the web `Session` today: `id`, `root`, `name?`, `branch?`, `startedAt`, `lastActiveAt`, `memory?`, `live?`, `origin?: SessionOrigin`, `remoteControl?: boolean`, `claudeUrl?`, `earlier?`.
  - `SessionRow = Session & { instance: { id: string; name: string; path: string; state: string } }`
  - `GlobalSession = SessionRow & { host: { id: string; name: string } }`
  - `HostSessions`: the fields of the server `HostSessionsStatus` today.
  - `HostPart { host: HostSessions; rows: GlobalSession[] }`
  - `AllSessions { sessions: GlobalSession[]; hosts: HostSessions[] }`
  - `SessionsStreamEvents = StoreStreamEvents<AllSessions, HostPart>`

- [ ] **Step 1: Write the failing web test**

`web/src/lib/realtime/sessions.test.ts`:

```ts
test("a host event from an older node without remoteControl is applied", () => {
  // after a snapshot, send a host event whose row has no remoteControl field
  // → the cached sessions hold that row, without a remoteControl field
});
```

- [ ] **Step 2: Run it**

Run: `bun run --cwd web test src/lib/realtime/sessions.test.ts`
Expected: PASS already, as in Task 4 Step 2. If it fails, stop and report.

- [ ] **Step 3: Create the contract file**

Use the types of the Interfaces block. Each type keeps the longer doc comment of its two copies. The doc comment of `remoteControl` says that an older node does not send it.

- [ ] **Step 4: Move the server to the contract**

- `SessionCatalog.ts`: `export type SessionSummary = Omit<Session, "memory" | "remoteControl"> & { remoteControl: boolean }`, with the doc comment of the current interface.
- `SessionIndex.ts`: delete the local `SessionRow`, and import it from `#contracts/sessions`.
- `SessionsStore.ts`: delete `HostSessionsStatus`, `HubSession`, `HubSessions` and `HostPart`. Use `HostSessions`, `GlobalSession`, `AllSessions` and `HostPart` from the contract. `answer(): AllSessions`.
- `sessions/index.ts`: re-export `HostPart` from the contract under the same name.
- `api/handlers/stream.ts`: `StoreStream<AllSessions, HostPart>`.

- [ ] **Step 5: Check the hub reads of `remoteControl`**

Run: `grep -rn "remoteControl" server/src/sessions/SessionsStore.ts server/src/hosts server/src/sessions/api`
Expected: no hit. A hit is a hub read of an optional field: handle `undefined` as `false`, and name it in the commit message.

- [ ] **Step 6: Move the web to the contract**

- `features/sessions/api.ts`: delete the local `SessionOrigin`, `Session`, `GlobalSession`, `HostSessions`, `AllSessions` and `HostPart`. Add `export type { AllSessions, GlobalSession, HostPart, HostSessions, Session, SessionOrigin } from "#contracts/sessions"`. `features/sessions/index.ts` does not change.
- `realtime/sessions.ts`: `listeners: parsedListeners<SessionsStreamEvents>({ snapshot(snap) { ... }, host(item) { ... } })`. Keep both shape checks.

- [ ] **Step 7: Run the checks**

Run: `bun run typecheck && bun run --cwd web check && bun test server/test/sessions server/test/hosts && bun run --cwd web test src/lib/realtime src/lib/features/sessions && bun run lint`
Expected: all pass. The only test change is the new web test of Step 1.

- [ ] **Step 8: Commit**

`refactor: the sessions stream uses the shared contract`

---

### Task 6: The gate and the hand check

**Files:**
- Modify: `docs/superpowers/plans/2026-12-07-rx-stream-layer.md` (one line under the follow-up heading: done in this plan)

- [ ] **Step 1: Run the full suite**

Run: `bun run test && bun run typecheck && bun run lint && bun run --cwd web check`
Expected: all pass.

- [ ] **Step 2: Build and start the binaries**

Run: `bun run build && bun run build:cli && bun run build:win && ./dist/claude-rc-launcher --version`
Expected: the builds pass, and the binary prints its version. A value import of `#contracts` would fail here.

- [ ] **Step 3: Make sure that the browser bundle holds no contract code**

Run: `grep -rl "StoreStreamEvents\|HubStreamEvents\|shared/contracts" web/dist`
Expected: no file. `web/dist` is the output folder of the web build (`web/kit.config.ts`).

- [ ] **Step 4: Do the hand check**

1. In `shared/contracts/sessions.ts`, rename the field `rows` of `HostPart` to `items`. Run `bun run typecheck` and `bun run --cwd web check`. Both must fail.
2. Undo it. Rename the key `host` of `StoreStreamEvents` in `shared/contracts/stream.ts` to `part`. Run both checks. Both must fail.
3. Undo it. Make sure that `git status` shows no change.

Write the four results (which check failed, with the first error line) for the pull request body.

- [ ] **Step 5: Commit**

`docs: the shared wire types follow-up is done`

## Self-review notes

- Spec coverage: the folder and its rules (Task 1), the event maps and helper types (Tasks 1 to 5), the server message typing in the process tree route, `HubEventsService` and `StoreStream` (Tasks 2 to 4), the web re-exports and typed listeners (Tasks 2 to 5), the CLI (Task 3), decisions 9 to 12 (Tasks 2, 3, 4, 5), the gate and the hand check (Task 6).
- Renaming the `host` key in the hand check changes both store streams at once, because both maps come from `StoreStreamEvents`. That is the intended single definition.
