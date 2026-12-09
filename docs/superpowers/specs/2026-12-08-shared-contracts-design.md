# Shared contracts for the browser streams

Date: 2026-12-08. Status: design, decisions 1-12 approved by the owner on 2026-12-08; built on branch refactor/shared-contracts.

This is the follow-up that the section "Follow-up after Phase 2: shared wire types" in `docs/superpowers/plans/2026-12-07-rx-stream-layer.md` names. That section fixed the order and the scope. This document holds the design.

## Intent

The web UI keeps its own copies of the wire types. A wire type is the shape of the data that the server sends over HTTP. Nothing ties the copies to the server types, so a renamed or retyped field compiles on both sides and fails only on the page. The web reads each stream event as `JSON.parse(data) as SomeType`, which hides the problem.

The goal is one definition of each wire type. The server and the web both import it. A change to a wire type then fails `bun run typecheck` or `bun run --cwd web check` where the other side does not follow.

## Goals

1. One definition of each type that the four browser streams carry:
   - `GET /api/sessions/events`
   - `GET /api/instances/events`
   - `GET /api/events` (the CLI also reads it at `/cli/api/events`)
   - `GET /api/process-trees/events`
2. One event map for each of the four streams. An event map is a type that names each SSE event of a stream and the type of its data. The server code that builds the messages and the web listener both use it, so a wrong event name fails too.
3. The web imports the contracts with `import type` only. No contract code reaches the browser bundle.

## Non-goals

- The REST answer types. They follow in later pull requests, one feature at a time. This includes the CLI's own `Instance` and `Settings` in `cli/src/commandrun.ts`, which describe a REST answer.
- The node stream from a node to the hub (`NodeWireTopics`). It is a wire format too, but the browser does not read it.
- Runtime validation that comes from the types, such as a schema library.
- Changes to what the server sends, or to how the server or the page behaves. The wire format stays byte for byte the same.

## Anti-goals

The work fails, even if it compiles, in these cases:

- Server code reaches the browser bundle, or the web check starts to read files that need the Bun types.
- The web loses a guard against an older node or an older hub.
- Two definitions of one stream type remain, for example a server copy kept "for now". A derived type, such as `Omit<Session, "memory">`, is not a second definition. A REST copy is out of scope until its own pull request.
- Node code changes behavior because a field became optional in its type.

## Constraints

- `server/CLAUDE.md` sets the server layout and import rules.
- The root `tsconfig.json` covers only `server`, `cli` and `scripts`, with `"types": ["bun"]`.
- The root lint ignores `web/**`. The web has its own lint and its own `tsconfig.json`.
- The web runs SvelteKit 3. Its options are in `web/kit.config.ts`, not in a `svelte.config.js`. The web alias `#lib/*` is set in `web/package.json` (`"imports"`) and in `web/tsconfig.json` (`paths`).
- `web/src/lib/boundaries.test.ts` checks the import rules between web features.
- Hubs and nodes of different versions run together during an update. A newer field can be absent.

## Current state

The four streams carry about fifteen types. On the server they sit in about thirteen files. In the web they sit in the `api.ts` files of the features and in `web/src/lib/realtime/`.

| Stream | Events | Server types and files | Web copies |
|---|---|---|---|
| sessions | `snapshot`, `host` | `HubSessions`, `HostPart`, `HostSessionsStatus`, `HubSession` (`sessions/SessionsStore.ts`); `SessionRow` (`sessions/SessionIndex.ts`); `SessionSummary` (`sessions/SessionCatalog.ts`) | `AllSessions`, `HostPart`, `HostSessions`, `GlobalSession`, `Session`, `SessionOrigin` (`features/sessions/api.ts`) |
| instances | `snapshot`, `host` | `InstanceHostPart`, `InstanceHostStatus` (`instances/InstancesStore.ts`); `Instance` (`instances/types.ts`); `InstanceSettings` (`instances/settings.ts`); the snapshot `{ hosts }` is inline in `InstancesStore.answer()` | `Instance`, `InstanceSettings` (`features/instances/api.ts`); `InstanceHostStatus` and a local `HostPart` (`realtime/instances.ts`) |
| hub events | `snapshot`, `update`, `log`, `presence` | `UpdateEntry`, `UpdateStatus` (`updates/UpdateRecord.ts`); `LogLine` (`updates/UpdateLog.ts`); `Presence` (`shared/presence.ts`); the log event `{ host, line, at }` is inline in `HubOwnTopics`; the snapshot is inline in `HubEventsService.snapshot()` | `UpdateEntry`, `LogLine` (`features/updates/api.ts`); `Presence` (`realtime/events.ts`); the log event and the snapshot are inline in `realtime/events.ts` |
| process trees | `tree` | `TreeUpdate` (`sessions/ProcessTreeHub.ts`); `TreeState` (`sessions/ProcessWatches.ts`); `ProcessNode` (`sessions/treecap.ts`); `ProcessRow` (`sessions/processes.ts`) | `TreeUpdate`, `ProcessNode` (`features/sessions/api.ts`) |

Most copies match field for field. These are the differences:

- Three fields are required on the server and optional in the web, because an older node does not send them: `remoteControl` on a session, and `sshRequests` and `sudoRequests` in the instance settings.
- The session rows are layered in a different way. The server has `SessionSummary` (no `memory`), then `SessionRow` (adds `instance` and `memory?`), then `HubSession` (adds `host`). The web has `Session` (with `memory?`), then `GlobalSession` (adds `instance` and `host`).
- The web checks `snap.logs` of the `/api/events` snapshot on its own, apart from the other snapshot fields (`isPlainObject(snap.logs)` in `realtime/events.ts`).

The server does not type what it writes at the SSE edge. `SseMessage` in `server/src/shared/SseEdge.ts` is `{ event: string; data: unknown }`. The sessions and instances streams build their messages in the generic `server/src/shared/StoreStream.ts`, where `StreamedStore.answer()` returns `unknown`. The hub events stream builds them in `HubEventsService.topic(name, event: string)`. Only the process tree route builds its messages in the route. The event names are plain strings on both sides.

## Approaches

1. Move the types into one shared folder. The server and the web import them, and the web copies go away. Chosen by the owner: the plan is to share the types.
2. Keep both copies and add a compile-time test that checks that each copy fits the other. It costs less, but two definitions stay, which is an anti-goal.
3. Generate the web copies from the server types. It adds a build step and gives nothing that a plain type import does not give.

## Decisions

The owner decided these in the conversation of 2026-12-08:

1. Approach 1: the types move into one folder.
2. The folder is `shared/contracts/` at the repository root. `shared/` leaves room for other shared code later. The rules in this document hold for `shared/contracts/` only. Later shared code that runs in both places gets its own rules when it arrives.
3. A shared type describes what a reader can receive from a mix of versions. A field that an older node or an older hub does not send is optional in the shared type.
4. Each stream gets an event map in `shared/contracts/`.
5. The `/api/events` snapshot, the instances snapshot and the log event get named types.
6. The CLI reads `/api/events` through the same contract.
7. The browser keeps its runtime shape checks. The types cannot protect the page from an older hub during an update.
8. The gate is `bun run typecheck` and `bun run --cwd web check`, with the hand check below.

The design calls these points (the owner approved them on 2026-12-08):

9. Node code that builds and reads its own data keeps the fields required, through a type derived from the contract. Only code that reads data from another process uses the optional contract type. See "Optional fields inside the server".
10. The session types follow the web layering. See "Names and layering".
11. The contract declares `ProcessNode` with its own fields. The server derives `ProcessRow` from it.
12. A field of a snapshot type is optional when the web guards it at runtime today, unless the git history shows that every hub that a current node can meet sends it.

## Design

### The folder

`shared/contracts/` holds `.ts` files with types only: `interface`, `type` and nothing that emits JavaScript. A file imports only other files in `shared/contracts/`, and only with `import type`. It uses no Bun types, no DOM types and no package.

One file for each stream, and one for the common pieces:

- `shared/contracts/sessions.ts`: `Session`, `SessionOrigin`, `SessionRow`, `GlobalSession`, `HostSessions`, `HostPart`, `AllSessions` and `SessionsStreamEvents`.
- `shared/contracts/instances.ts`: `Instance`, `InstanceSettings`, `SpawnMode`, `InstanceHostStatus`, `InstanceHostPart`, `InstancesSnapshot` and `InstancesStreamEvents`.
- `shared/contracts/hubEvents.ts`: `UpdateEntry`, `UpdateStatus`, `LogLine`, `HostLogLine`, `Presence`, `HubSnapshot` and `HubStreamEvents`.
- `shared/contracts/processTrees.ts`: `TreeUpdate`, `TreeState`, `ProcessNode` and `ProcessTreeStreamEvents`.
- `shared/contracts/stream.ts`: the generic helper types below.

`shared/contracts/` has no `index.ts`. Each import names the file it needs.

### Names and layering

When the server and the web use different names for one type, the contract uses the web name. The web uses its names in about 14 files, and the server uses its names in 1 file (`SessionsStore.ts`).

The session types follow the web layering, with one added level for the node rows:

```ts
/** One session as the node lists it. `memory`: only while the session runs and somebody watches. */
export interface Session { id: string; root: string; /* ... */ remoteControl?: boolean; memory?: number }
/** A row of a node list: the session and its instance. */
export type SessionRow = Session & { instance: { id: string; name: string; path: string; state: string } };
/** A row of the hub list: the row and its host. */
export type GlobalSession = SessionRow & { host: { id: string; name: string } };
```

On the server, `SessionRow` and `GlobalSession` come from the contract. `SessionSummary` stays a server name, derived from the contract: `Omit<Session, "memory">`, with `remoteControl` required (see the next section). `HubSessions` becomes `AllSessions`, `HostSessionsStatus` becomes `HostSessions`, and `HubSession` becomes `GlobalSession`.

For instances, the contract uses `InstanceHostStatus` and `InstanceHostPart`, because the web's local `HostPart` in `realtime/instances.ts` clashes with the sessions `HostPart`.

The contract declares `ProcessNode` with all its fields. On the server, `sessions/processes.ts` derives `ProcessRow` as `Omit<ProcessNode, "total">`. The process readers in the platform folders keep their import of `ProcessRow` through `sessions/index.ts`.

### Optional fields inside the server

A field that becomes optional in the contract can change node behavior without a type error. Two examples:

- `instances/ChangeLock.ts` compares `instanceSettings.sshRequests === right.sshRequests`. With an optional field, `undefined` against `false` counts as a change.
- `platform/linux/unit.ts` checks `!settings?.sshRequests`. Other readers check `=== true`.

So node code keeps the fields required. The server derives the types that it uses inside the node from the contract, for example:

```ts
/** The settings of an instance on this node: every field is known. */
export type NodeInstanceSettings = Required<InstanceSettings>;
export type NodeInstance = Omit<Instance, "settings"> & { settings?: NodeInstanceSettings };
```

The names are the builder's choice. The rule is: code that builds the data, or reads data that its own process built, uses a derived type with the fields required. Code that reads data from another process uses the contract type. That second group is the hub, which passes on node rows, and the web. A derived type still breaks when the contract renames a field.

The hub code that reads the newly optional fields is checked by hand, because a comparison or an `=== true` compiles either way. The plan lists each such read and its test.

### The event maps and the helper types

An event map is an interface whose keys are the SSE event names and whose values are the data types:

```ts
export interface SessionsStreamEvents {
  snapshot: AllSessions;
  host: HostPart;
}
```

`stream.ts` holds the types that turn a map into the shapes that each side uses:

```ts
/** One SSE message of a stream: an event name of the map and its data. */
export type StreamMessage<Events> = {
  [Name in keyof Events & string]: { event: Name; data: Events[Name] };
}[keyof Events & string];

/** One listener for each event of the map, called with the parsed data. */
export type StreamListeners<Events> = {
  [Name in keyof Events & string]: (data: Events[Name]) => void;
};
```

### The server side

- The types move from the server files into `shared/contracts/`. The server files import them from there, or derive from them as the sections above say. No server file keeps its own copy or a re-export under another name.
- The type check happens where the server builds a message:
  - `server/src/shared/StoreStream.ts` becomes generic over a snapshot type and a part type, or over an event map, so that `answer()` and `part` are typed and the event names `snapshot` and `host` are checked against `SessionsStreamEvents` and `InstancesStreamEvents`. The `watched` operator follows the new message type.
  - `HubEventsService.topic()` takes the event name as a key of `HubStreamEvents`, and its data type must match the bus topic.
  - The process tree route builds `StreamMessage<ProcessTreeStreamEvents>`.
- `SseEdge` keeps `SseMessage` as its input, because `StreamMessage` fits `SseMessage`.
- `HubOwnTopics["update.log"]` uses `HostLogLine`.

### The web side

- Each wire type in the web is imported from `#contracts/...`. The web copies in the feature `api.ts` files and in `realtime/` go away.
- A feature `api.ts` can re-export a contract type for its own feature, so that the other web code keeps importing through the feature. It re-exports with `export type`, under the same name.
- Each stream in `realtime/` types its listeners with `StreamListeners<...Events>`. The parse and the shape check stay in front of each listener. `keepStream` itself keeps its string listeners. A small adapter, or the existing `listen` and `skipIfBroken` helpers, parses the data and calls the typed listener.
- The runtime shape checks stay as they are, for example `isComplete` in `realtime/instances.ts`, `isPlainObject(snap.logs)` in `realtime/events.ts` and `typeof update?.status === "string"` in `realtime/processtree.ts`.

### The CLI

`cli/src/updateall.ts` reads only the `log` event of `/cli/api/events` (`logLineOf`). It types the parsed data as `HostLogLine` from `shared/contracts/hubEvents.ts`, and keeps its runtime check. The CLI already imports from `server/src`, so it can use a relative path.

### Configuration and checks

- Root `tsconfig.json`: add `shared` to `include`. The server and the CLI reach the contracts by relative path or by a `paths` alias. The builder picks one and uses it everywhere.
- `web/tsconfig.json`: add `"#contracts/*": ["../shared/contracts/*"]` to `paths`. The web imports contracts as types only, and type imports are erased before Vite resolves anything, so `web/package.json` `"imports"` and `web/kit.config.ts` need no entry.
- `web/tsconfig.json` `include` stays as it is. The web check reads the contract files only through the imports, and the contract files need no Bun types.
- Root lint: `eslint.config.js` covers `shared/contracts/**`. It refuses an import from outside `shared/contracts/` and a value import inside it.
- The server layout rule (b) in `scripts/eslint/serverlayout.js` already lets `server/src/shared/` import a path outside `server/src`. So the rule needs no change. The prose in `server/CLAUDE.md` and the comment in `eslint.config.js` say that `server/src/shared/` can import `shared/contracts/`.
- Web: `web/src/lib/boundaries.test.ts` or the web lint refuses an import from `#contracts` that is not `import type` or `export type`.
- A test checks that each file in `shared/contracts/` emits no JavaScript. One way is to transpile each file and check that the output is empty apart from comments and `export {}`.

## Gate and hand check

Before the pull request:

- `bun run test`, `bun run typecheck`, `bun run lint` and `bun run --cwd web check` pass.
- `bun run build` passes, and the browser bundle holds no text from `shared/contracts/`.
- Hand check, written in the pull request: rename one field in `shared/contracts/sessions.ts`, run both checks and make sure that both fail. Then rename the `host` event in `SessionsStreamEvents` and make sure that both fail again. Undo both changes.

## Left to the builder

- The order of the moves. One stream per commit keeps each commit small.
- Whether the server and the CLI use an alias or relative paths.
- The names of the derived node types.
- Whether `StoreStream` becomes generic over an event map or over the snapshot and part types.
- The exact form of the web adapter between `keepStream` and the typed listeners.
- Which lint rule or test enforces `import type` in the web.
- Doc comments: each moved type keeps the longer of its two comments, and a field that an older version does not send says so.

## Risks

- Bun resolves a `paths` alias at run time. A type import resolves nothing at run time. A value import from `shared/contracts/` would break this, and the lint refuses it.
- `svelte-check` can report errors from the contract files if they use a feature that the web compiler options refuse. The contract files use plain types only, so this is unlikely. The gate shows it at once.
- A field that becomes optional can change behavior in code that reads it without a type error, for example in a comparison. Decision 9 keeps node code on required fields. The plan lists each hub read of such a field and checks it by hand.
