# Shared contracts for the browser streams

Date: 2026-12-08. Status: design, approved in conversation, not built.

This is the follow-up that the section "Follow-up after Phase 2: shared wire types" in `docs/superpowers/plans/2026-12-07-rx-stream-layer.md` names. That section fixed the order and the scope. This document holds the design.

## Intent

The web UI keeps its own copies of the wire types. A wire type is the shape of the data that the server sends over HTTP. Nothing ties the copies to the server types, so a renamed or retyped field compiles on both sides and fails only on the page. The web reads each stream event as `JSON.parse(data) as SomeType`, which hides the problem.

The goal is one definition of each wire type. The server and the web both import it. A change to a wire type then fails `bun run typecheck` or `bun run --cwd web check` where the other side does not follow.

## Goals

1. One definition of each type that the four browser streams carry:
   - `GET /api/sessions/events`
   - `GET /api/instances/events`
   - `GET /api/events` (also read by the CLI at `/cli/api/events`)
   - `GET /api/process-trees/events`
2. One event map for each of the four streams. An event map is a type that names each SSE event of a stream and the type of its data. The server route and the web listener both use it, so a wrong event name fails too.
3. The web imports the contracts with `import type` only. No contract code reaches the browser bundle.

## Non-goals

- The REST answer types. They follow in later pull requests, one feature at a time.
- The node stream from a node to the hub (`NodeWireTopics`). It is a wire format too, but the browser does not read it.
- Runtime validation that comes from the types, such as a schema library.
- Changes to what the server sends. The wire format stays byte for byte the same.

## Anti-goals

The work fails, even if it compiles, in these cases:

- Server code reaches the browser bundle, or the web check starts to read files that need the Bun types.
- The web loses a guard against an older node or an older hub.
- Two definitions of one wire type remain, for example a server copy kept "for now".

## Constraints

- `server/CLAUDE.md` sets the server layout and import rules. Its lint rule (b) says that `server/src/shared/` imports nothing outside `server/src/shared/`.
- The root `tsconfig.json` covers only `server`, `cli` and `scripts`, with `"types": ["bun"]`.
- The root lint ignores `web/**`. The web has its own lint and its own `tsconfig.json`, which has one alias, `#lib/*`.
- `web/src/lib/boundaries.test.ts` checks the import rules between web features.
- Hubs and nodes of different versions run together during an update. A newer field can be absent.

## Current state

The four streams carry about fifteen types. On the server they sit in eight files of four features. In the web they sit in the `api.ts` files of the features and in `web/src/lib/realtime/`.

| Stream | Events | Server types and files | Web copies |
|---|---|---|---|
| sessions | `snapshot`, `host` | `HubSessions`, `HostPart`, `HostSessionsStatus`, `HubSession` (`sessions/SessionsStore.ts`); `SessionRow` (`sessions/SessionIndex.ts`); `SessionSummary` (`sessions/SessionCatalog.ts`) | `AllSessions`, `HostPart`, `HostSessions`, `GlobalSession`, `Session`, `SessionOrigin` (`features/sessions/api.ts`) |
| instances | `snapshot`, `host` | `InstanceHostPart`, `InstanceHostStatus` (`instances/InstancesStore.ts`); `Instance` (`instances/types.ts`); `InstanceSettings` (`instances/settings.ts`); the snapshot `{ hosts }` is inline in `InstancesStore.answer()` | `Instance`, `InstanceSettings` (`features/instances/api.ts`); `InstanceHostStatus` and a local `HostPart` (`realtime/instances.ts`) |
| hub events | `snapshot`, `update`, `log`, `presence` | `UpdateEntry`, `UpdateStatus` (`updates/UpdateRecord.ts`); `LogLine` (`updates/UpdateLog.ts`); `Presence` (`shared/presence.ts`); the log event `{ host, line, at }` is inline in `HubOwnTopics`; the snapshot is inline in `HubEventsService.snapshot()` | `UpdateEntry`, `LogLine` (`features/updates/api.ts`); `Presence` (`realtime/events.ts`); the log event and the snapshot are inline in `realtime/events.ts` |
| process trees | `tree` | `TreeUpdate` (`sessions/ProcessTreeHub.ts`); `TreeState` (`sessions/ProcessWatches.ts`); `ProcessNode` and `ProcessRow` (`sessions/treecap.ts`) | `TreeUpdate`, `ProcessNode` (`features/sessions/api.ts`) |

Most copies match field for field. Three fields differ, and each one is a field that an older node does not send. The server has it as required, and the web has it as optional:

- `remoteControl` on a session.
- `sshRequests` and `sudoRequests` in the instance settings.

The server does not type what it writes at the SSE edge. `SseMessage` in `server/src/shared/SseEdge.ts` is `{ event: string; data: unknown }`. The event names are plain strings on both sides.

## Approaches

1. Move the types into one shared folder. The server and the web import them, and the web copies go away. Chosen by the owner: the plan is to share the types.
2. Keep both copies and add a compile-time test that checks that each copy fits the other. It costs less, but two definitions stay, which is an anti-goal.
3. Generate the web copies from the server types. It adds a build step and gives nothing that a plain type import does not give.

## Decisions

These were decided in the conversation of 2026-12-08.

1. Approach 1: the types move into one folder.
2. The folder is `shared/contracts/` at the repository root, chosen by the owner. `shared/` leaves room for other shared code later. The rules in this document hold for `shared/contracts/` only. Later shared code that runs in both places gets its own rules when it arrives.
3. A shared type describes what a reader can receive from a mix of versions. A field that an older node or an older hub does not send is optional in the shared type. The server code that writes the field still compiles, because a value always fits an optional field.
4. Each stream gets an event map in `shared/contracts/`.
5. The `/api/events` snapshot, the instances snapshot and the log event get named types.
6. The CLI reads `/api/events` through the same contract.
7. The browser keeps its runtime shape checks. The types cannot protect the page from an older hub during an update.
8. The gate is `bun run typecheck` and `bun run --cwd web check`, with the hand check below.

## Design

### The folder

`shared/contracts/` holds `.ts` files with types only: `interface`, `type` and nothing that emits JavaScript. A file imports only other files in `shared/contracts/`, and only with `import type`. It uses no Bun types, no DOM types and no package.

One file for each stream, and one for the common pieces:

- `shared/contracts/sessions.ts`: the session row types, the host status, the host part, the full list and `SessionsStreamEvents`.
- `shared/contracts/instances.ts`: `Instance`, `InstanceSettings`, `SpawnMode`, the host status, the host part, the snapshot and `InstancesStreamEvents`.
- `shared/contracts/hubEvents.ts`: `UpdateEntry`, `UpdateStatus`, `LogLine`, the log event, `Presence`, the snapshot and `HubStreamEvents`.
- `shared/contracts/processTrees.ts`: `TreeUpdate`, `TreeState`, `ProcessNode` and `ProcessTreeStreamEvents`.
- `shared/contracts/stream.ts`: the generic helper types below.

`shared/contracts/` has no `index.ts`. Each import names the file it needs.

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

- The types move from the eight server files into `shared/contracts/`. The server files import them from there. No server file keeps its own copy or a re-export under another name.
- Server code that needs a field that the contract marks optional derives a type from the contract, for example `Required<InstanceSettings>`. It never writes a second copy. A derived type still breaks when the contract changes.
- Each stream route builds `StreamMessage<...Events>` values. `SseEdge` keeps `SseMessage` as its input, because `StreamMessage` fits `SseMessage`. The type check then happens where the route builds the message.
- Server code that reads one of these types handles the fields that became optional. The main case is `remoteControl`, and the hub, which passes on rows from older nodes.
- `HubOwnTopics["update.log"]` uses the named log event type.

### The web side

- Each wire type in the web is imported from `#contracts/...`. The web copies in the feature `api.ts` files and in `realtime/` go away.
- A feature `api.ts` can re-export a contract type for its own feature, so that the other web code keeps importing through the feature. It re-exports with `export type`, under the same name.
- Each stream in `realtime/` types its listeners with `StreamListeners<...Events>`. The parse and the shape check stay in front of each listener. `keepStream` itself keeps its string listeners: a small adapter, or the existing `listen` and `skipIfBroken` helpers, parses the data and calls the typed listener.
- The runtime shape checks stay as they are, for example `isComplete` in `realtime/instances.ts` and `typeof update?.status === "string"` in `realtime/processtree.ts`.

### The CLI

`cli/src/updateall.ts` reads `log` and `update` events from `/cli/api/events`. It types them with `HubStreamEvents` from `shared/contracts/hubEvents.ts`. The CLI already imports from `server/src`, so it needs no new alias.

### Names

When the server and the web use different names for one type, the contract uses the web name, because about 22 web files use the web names and 3 server files use the server names. `HubSessions` becomes `AllSessions`, `HostSessionsStatus` becomes `HostSessions`, and `HubSession` becomes `GlobalSession`. For instances, the contract uses `InstanceHostStatus` and `InstanceHostPart`, because the web's local `HostPart` in `realtime/instances.ts` clashes with the sessions `HostPart`.

### Configuration and checks

- `tsconfig.json` at the root: add `shared` to `include`, and add the alias `#contracts/*` to `shared/contracts/*`. The server files can use the alias or a relative path. The builder picks one and uses it everywhere.
- `web/tsconfig.json`: add the alias `#contracts/*` to `../shared/contracts/*`. If SvelteKit needs it, also set the alias in `web/svelte.config.js` (`kit.alias`), which is where SvelteKit expects aliases.
- `web/tsconfig.json` `include` stays as it is. The web check reads the contract files only through the imports, and the contract files need no Bun types.
- Root lint: `eslint.config.js` covers `shared/contracts/**`. It refuses an import from outside `shared/contracts/` and a value import inside it. Rule (b) for `server/src/shared/` makes an exception for `shared/contracts/`, because `server/src/shared/presence.ts` and `SseEdge.ts` use contract types.
- Web: `web/src/lib/boundaries.test.ts` or the web lint refuses an import from `#contracts` that is not `import type` or `export type`.
- A test checks that each file in `shared/contracts/` emits no JavaScript. One way is to transpile each file and check that the output is empty apart from comments and `export {}`.

## Gate and hand check

Before the pull request:

- `bun run test`, `bun run typecheck`, `bun run lint` and `bun run --cwd web check` pass.
- `bun run build` passes, and the browser bundle holds no text from `shared/contracts/`.
- Hand check, written in the pull request: rename one field in `shared/contracts/sessions.ts`, run both checks and make sure that both fail. Then rename one event in `SessionsStreamEvents` and make sure that both fail again. Undo both changes.

## Left to the builder

- The order of the moves. One stream per commit keeps each commit small.
- Whether the server uses the alias or relative paths.
- The exact form of the web adapter between `keepStream` and the typed listeners.
- Which lint rule or test enforces `import type` in the web.
- Doc comments: each moved type keeps the longer of its two comments, and a field that an older version does not send says so.

## Risks

- Bun resolves a `paths` alias at run time. If a server file imports a contract only as a type, nothing is resolved at run time. A value import from `shared/contracts/` would break this, and the lint refuses it.
- `svelte-check` can report errors from the contract files if they use a feature that the web compiler options refuse. The contract files use plain types only, so this is unlikely. The gate shows it at once.
- A field that becomes optional can reveal server code that assumed it. The typecheck shows each place.
