# Message bus and stream layer on RxJS: design

Date: 2026-12-06. Status: approved by the owner on 2026-12-06. Plan: `docs/superpowers/plans/2026-12-06-rx-message-bus.md`.

## Goal

One typed message bus in each server process carries every in-process event. RxJS (a library of push streams, called observables, with operators) is the event model in both layers. The wire formats do not change.

The design has two layers.

- The messaging layer is the dispatch inside one process: which part tells which other part about an event. Phase 1 replaces it with the bus.
- The stream layer is the long-lived connections and what keeps them alive: SSE (Server-Sent Events, a one-way HTTP stream), keepalive comments, reconnect waits, silence detection and viewer counting. Phase 2 moves it to RxJS operators.

## Decisions

1. The event model is RxJS 7 in both layers. Bus topics are `Subject`s. The owner chose this on 2026-12-06 over a plain emit/on bus.
2. Each process has one bus. A node has a `MessageBus<NodeTopics>`. The hub has a `MessageBus<HubTopics>`.
3. The hub's own local producers publish on the hub bus through the same adapter as the remote nodes. The adapter is `hostScoped(bus, host)`. The hub has no separate `localEvents` object and no separate local wiring.
4. The node bus has two topic maps. The wire topics come from the `NodeEvent` union: their names are the SSE event names of today, and their values are the SSE data of today. The local topics stay inside the node, for example the heartbeats of a watching hub. The node stream route writes only wire topics, one SSE event for each message, so the wire format stays the same. In Phase 1 every node topic is a wire topic. Phase 2 adds the first local topics.
5. A stateful class keeps its own state. The bus carries changes only. The `snapshot` + per-host `host` protocol of the browser streams stays.
6. A subscriber that throws does not stop the other subscribers and does not stop the process. The composition root sets `rxjs` `config.onUnhandledError` to a log function once, before anything subscribes. A test preload in `bunfig.toml` sets the same hook for `bun test`. Bus subjects never error and never complete until `close()`.
7. Classes that get calls from `createWatchers` today get a `listen(bus): () => void` method. Classes that already subscribe in their constructor take a `bus` option instead of `onChange` sources.

## Non-goals

- The browser code in `web/src/lib/realtime` does not change. `keepStream` keeps its retries and the hidden-tab close.
- The CLI does not change.
- The calls from the hub to a node stay request and response over HTTP.
- No change to what any event means, or to when the nodes poll.

## Facts that the design depends on

These were checked on 2026-12-06 with Bun 1.4.4 and rxjs 7.8.2.

- Without `config.onUnhandledError`, an observer that throws makes RxJS rethrow the error on a timer, and the Bun process exits with code 1. With the hook, the other observers get every value, the hook gets the error, and the process continues.
- An observer that throws stays subscribed. It gets the next value too. This is the same as the listener sets of today.
- `TestScheduler.run` from `rxjs/testing` gives virtual time under `bun test`.

## Today

### The listener sets

Nine classes each keep their own set of listener functions. The names and the error rules differ.

| Class | File | Method | Payload | On a throw |
|---|---|---|---|---|
| `SessionIndex` | `server/src/sessions/SessionIndex.ts` | `subscribe` | `SessionsEvent` | logs |
| `InstanceIndex` | `server/src/instances/InstanceIndex.ts` | `subscribe` | `InstancesEvent` | logs |
| `SessionsStore` | `server/src/sessions/SessionsStore.ts` | `subscribe` | `StoreChange` | ignores |
| `InstancesStore` | `server/src/instances/InstancesStore.ts` | `subscribe` | `InstanceStoreChange` | ignores |
| `NodeEvents` | `server/src/hosts/NodeEvents.ts` | `subscribe` | `NodeEvent` | ignores |
| `HostRegistry` | `server/src/hosts/HostRegistry.ts` | `onChange` | `HostChange` | ignores |
| `PresenceBroadcaster` | `server/src/hosts/PresenceBroadcaster.ts` | `onChange` | `Presence` | ignores |
| `UpdateLog` | `server/src/updates/UpdateLog.ts` | `onLine` | log line | ignores |
| `UpdateRecord` | `server/src/updates/UpdateRecord.ts` | `onChange` | `UpdateEntry` | ignores |

`ProcessTreeHub` also keeps one listener set for each watched process tree. `NodeCallbacks` and `createWatchers` (`server/src/dependency-injection/hosts.ts`) are a fixed table of callbacks with one consumer for each event type.

### Hub and node today

A node publishes on `NodeEvents`. The hub holds one SSE connection to each node. The hub calls the node over HTTP for everything in the other direction.

```mermaid
flowchart LR
  subgraph Node["Node process"]
    WR["POST /api/sessions/watch"] --> WF["WatchFlag"]
    WF -->|"setActive, trigger"| PS["PollSource"]
    PS --> SI["SessionIndex"]
    IWR["POST /api/instance-watch"] --> NIF["NodeInstanceFeed"]
    NIF --> II["InstanceIndex"]
    PWR["POST /api/process-watch"] --> PW["ProcessWatches"]
    SI -->|"onEvent option (node.ts)"| NE
    II -->|"subscribe (NodeInstanceFeed)"| NE
    PW -->|"onProcesses option (node.ts)"| NE
    UPH["updater hooks"] --> NE
    SB["SshBroker, PendingSigns,<br/>LinuxSshControls, WinSshNode"] --> NE
    SUB["SudoBroker"] --> NE
    NE["NodeEvents<br/>listener set + kept state"] --> NER["GET /api/events"]
  end
  subgraph Hub["Hub process"]
    HSW["HostStreamWatcher<br/>SilenceGuard, ReconnectBackoff"] --> SER["StreamEventRouter"]
    SER --> NC["NodeCallbacks"]
    SER --> PBD["PresenceBoard"]
    NC --> CW["createWatchers<br/>callback table"]
    PBD --> NC
    CW --> SS["SessionsStore"]
    CW --> IF["HubInstanceFeed"]
    CW --> PTH["ProcessTreeHub"]
    CW --> SSH["SshService"]
    CW --> SUDO["SudoService"]
    CW --> WS["writeStep to UpdateRecord"]
    CW --> PBR["PresenceBroadcaster"]
    HB1["HeartbeatLoop sessions"]
    HB2["HeartbeatLoop instances"]
  end
  NER == "SSE: snapshot, log, step, sessions, instances,<br/>processes, ssh.*, sudo.*" ==> HSW
  HB1 -- "POST" --> WR
  HB2 -- "POST" --> IWR
  PTH -- "POST" --> PWR
  SSH -- "/api/ssh/*" --> SB
  SUDO -- "/api/sudo/*" --> SUB
```

### The hub's own local path today

The hub runs sessions and instances too. Its own events do not go through the router. Each kind has its own wiring in a different file.

```mermaid
flowchart LR
  subgraph Hub["Hub process"]
    subgraph Remote["Remote nodes"]
      SER["StreamEventRouter"] --> NC["NodeCallbacks"] --> CW["createWatchers"]
    end
    subgraph Local["Local producers"]
      LSB["local SshBroker"] --> LE["localEvents: NodeEvents"]
      LSUB["local SudoBroker"] --> LE
      LSI["local SessionIndex"]
      LPW["local ProcessWatches"]
      LII["local InstanceIndex"]
      LUP["hub updater"]
    end
    LE -->|"forwardLocalSshEvents (ssh.ts)"| SSH["SshService"]
    LE -->|"sudo. filter (sudo.ts)"| SUDO["SudoService"]
    LSI -->|"onEvent (hub.ts)"| SS["SessionsStore"]
    LPW -->|"onProcesses (hub.ts)"| PTH["ProcessTreeHub"]
    LII -->|"HubInstanceFeed constructor"| IS["InstancesStore"]
    LUP -->|"writeStep('local') (updates.ts)"| UR["UpdateRecord"]
    CW --> SSH
    CW --> SUDO
    CW --> SS
    CW --> PTH
    CW --> IS
    CW --> UR
  end
```

### Hub and browser today

The hub serves four SSE routes. The CLI reads only `/api/events`. Each open stream is a viewer, and the viewer count decides whether the hub sends heartbeats to the nodes.

```mermaid
flowchart LR
  subgraph Hub["Hub process"]
    SS["SessionsStore"] -->|subscribe| SST["StoreStream sessions"]
    IS["InstancesStore"] -->|subscribe| IST["StoreStream instances"]
    UR["UpdateRecord"] -->|onChange| HES["HubEventsService"]
    UL["UpdateLog"] -->|onLine| HES
    PBR["PresenceBroadcaster"] -->|onChange| HES
    PTH["ProcessTreeHub<br/>listener set per tree"] -->|watch| ST["serveTree"]
    SST --> R1["GET /api/sessions/events"]
    IST --> R2["GET /api/instances/events"]
    HES --> R3["GET /api/events"]
    ST --> R4["GET /api/process-trees/events"]
    SST -.->|"opened, closed"| HB1["HeartbeatLoop<br/>POST /api/sessions/watch"]
    IST -.->|"opened, closed"| HB2["HeartbeatLoop<br/>POST /api/instance-watch"]
    PTH -.->|"first watcher"| PB["beat per tree<br/>POST /api/process-watch"]
  end
  subgraph Browser
    KS["keepStream<br/>EventSource, retries, hidden tab"] --> QC["query cache and realtime stores"]
  end
  R1 --> KS
  R2 --> KS
  R3 --> KS
  R4 --> KS
  CLI["claude-rc CLI"] --> R3
```

Each SSE route has its own copy of the keepalive timer, the open count and the close logic: `StoreStream`, `HubEventsService`, `serveTree` and the node route `nodeEventsRoute`.

### One session change today

A viewer opens the sessions page. Then a session changes on a node.

```mermaid
sequenceDiagram
  participant B as Browser
  participant SST as StoreStream (hub)
  participant HB as HeartbeatLoop (hub)
  participant WF as WatchFlag (node)
  participant SI as SessionIndex (node)
  participant NE as NodeEvents (node)
  participant HSW as HostStreamWatcher + Router (hub)
  participant CW as NodeCallbacks + createWatchers (hub)
  participant SS as SessionsStore (hub)
  B->>SST: GET /api/sessions/events
  SST->>SS: subscribe
  SST->>HB: opened()
  SST-->>B: snapshot
  HB->>WF: POST /api/sessions/watch
  WF->>SI: setActive(true), trigger all
  SI->>NE: onEvent option calls emit(sessions)
  NE-->>HSW: SSE event "sessions"
  HSW->>CW: callbacks.sessions(host, payload)
  CW->>SS: store.set(host, payload)
  SS->>SST: listener(host change)
  SST-->>B: SSE event "host"
```

## Target

### The bus

`MessageBus<Topics>` lives in `server/src/shared/MessageBus.ts`. It has one `Subject` underneath for all messages. A topic is a filtered view of that subject. Thus all subscribers of a bus share one subscription order, as the one listener set of `NodeEvents` does today, and a nested publish keeps today's order. Its methods are `publish`, `on` (an `Observable`), `subscribe` (a listener, returns the unsubscribe function), `all` (every message with its name, in order) and `close`.

The node topics come from the `NodeEvent` union: each `type` is a topic name, and the rest of the object is the value. The hub topics are the node topics with a `node.` prefix and a `host` field, plus the hub's own topics.

| Hub topic | Value | Publisher |
|---|---|---|
| `node.sessions` | `{ host, value: SessionsPayload }` | router, local `SessionIndex` |
| `node.instances` | `{ host, value: InstancesPayload \| undefined }` | router, local `InstanceIndex` |
| `node.processes` | `{ host, value: ProcessesPayload }` | router, local `ProcessWatches` |
| `node.step` | `{ host, value: StepEvent }` | router, hub updater |
| `node.ssh.request`, `node.ssh.sign`, `node.ssh.instance-off` | `{ host, value }` | router, local SSH broker |
| `node.sudo.request`, `node.sudo.instance-off`, `node.sudo.cancel` | `{ host, value }` | router, local sudo broker |
| `host.presence` | `Presence` | `PresenceBoard` |
| `host.online`, `host.offline`, `host.removed` | `{ host }` | `PresenceBoard`, `NodeWatcherFleet` |
| `hosts.changed` | `HostChange` | `HostRegistry` |
| `update.entry` | `UpdateEntry` | `UpdateRecord` |
| `update.log` | `{ host, line, at }` | `UpdateLog` |
| `sessions.change` | `StoreChange` | `SessionsStore` |
| `instances.change` | `InstanceStoreChange` | `InstancesStore` |

`value: undefined` on `node.instances` means that the node is too old to send an instance list. The `log` and `snapshot` events of a node stay inside the router, as today, because they belong to one connection.

### Hub and node in the target

Phase 1 changes the middle of each process. Phase 2 changes the edges, marked "phase 2".

```mermaid
flowchart LR
  subgraph Node["Node process"]
    WR["POST /api/sessions/watch,<br/>/api/instance-watch, /api/process-watch"] --> ACT["active$ (phase 2)<br/>was WatchFlag + PollSource"]
    ACT --> SI["SessionIndex"]
    ACT --> II["InstanceIndex"]
    ACT --> PW["ProcessWatches"]
    SI --> NB
    II --> NB
    PW --> NB
    UPH["updater hooks"] --> NB
    SB["SSH broker"] --> NB
    SUB["sudo broker"] --> NB
    NB(["NodeBus<br/>MessageBus of NodeTopics"]) -->|"all()"| SSE1["sseFrom (phase 2)<br/>GET /api/events"]
    NB --> NS["NodeEvents<br/>kept state for the snapshot"]
    NS --> SSE1
  end
  subgraph Hub["Hub process"]
    RD["node stream as Observable (phase 2)<br/>silence on bytes, reconnect waits"] --> SER["StreamEventRouter<br/>parse and validate"]
    SER -->|"hostScoped(bus, host)"| HB
    SER --> PBD["PresenceBoard"]
    PBD --> HB
    HB(["HubBus<br/>MessageBus of HubTopics"])
    HB -->|"node.sessions"| SS["SessionsStore"]
    HB -->|"node.instances"| IS["InstancesStore"]
    HB -->|"node.processes"| PTH["ProcessTreeHub"]
    HB -->|"node.ssh.*, host.*"| SSH["SshService"]
    HB -->|"node.sudo.*, host.*"| SUDO["SudoService"]
    HB -->|"node.step"| UR["UpdateRecord"]
    BEATS["whileWatched beats (phase 2)<br/>was HeartbeatLoop x2"]
  end
  SSE1 == "SSE, same event names and data as today" ==> RD
  BEATS -- "POST /api/sessions/watch,<br/>/api/instance-watch" --> WR
  PTH -- "POST /api/process-watch" --> WR
  SSH -- "/api/ssh/*" --> SB
  SUDO -- "/api/sudo/*" --> SUB
```

### The hub's own local path in the target

The local producers publish on the hub bus with the host `local`. The consumers cannot tell a local event from a remote one.

```mermaid
flowchart LR
  subgraph Hub["Hub process"]
    SER["StreamEventRouter"] -->|"hostScoped(bus, 'a-node')"| HB
    LSB["local SSH broker"] -->|"hostScoped(bus, 'local')"| HB
    LSUB["local sudo broker"] -->|"hostScoped(bus, 'local')"| HB
    LSI["local SessionIndex"] -->|"hostScoped(bus, 'local')"| HB
    LPW["local ProcessWatches"] -->|"hostScoped(bus, 'local')"| HB
    LII["local InstanceIndex"] -->|"hostScoped(bus, 'local')"| HB
    LUP["hub updater"] -->|"hostScoped(bus, 'local')"| HB
    HB(["HubBus"]) --> SSH["SshService"]
    HB --> SUDO["SudoService"]
    HB --> SS["SessionsStore"]
    HB --> PTH["ProcessTreeHub"]
    HB --> IS["InstancesStore"]
    HB --> UR["UpdateRecord"]
  end
```

### Hub and browser in the target

The stores keep their state. Each route builds one observable: the snapshot, then the changes from the bus. One `sseFrom` edge writes any observable to SSE with the keepalive. The viewer count becomes a reference count on a shared beat observable.

```mermaid
flowchart LR
  subgraph Hub["Hub process"]
    HB(["HubBus"])
    HB -->|"sessions.change"| S1["snapshotThenChanges<br/>SessionsStore.answer"]
    HB -->|"instances.change"| S2["snapshotThenChanges<br/>InstancesStore.answer"]
    HB -->|"update.entry, update.log, host.presence"| S3["snapshotThenChanges<br/>updates, logs, presence"]
    PTH["ProcessTreeHub<br/>tree$ per key, shared"] --> S4["tree$(key)"]
    S1 --> W1["whileWatched(sessionBeats$)"]
    S2 --> W2["whileWatched(instanceBeats$)"]
    W1 --> E1["sseFrom: GET /api/sessions/events"]
    W2 --> E2["sseFrom: GET /api/instances/events"]
    S3 --> E3["sseFrom: GET /api/events"]
    S4 --> E4["sseFrom: GET /api/process-trees/events"]
  end
  subgraph Browser["Browser, unchanged"]
    KS["keepStream"] --> QC["query cache and realtime stores"]
  end
  E1 --> KS
  E2 --> KS
  E3 --> KS
  E4 --> KS
  CLI["claude-rc CLI, unchanged"] --> E3
```

`whileWatched` is a custom operator. It must beat at once for the first viewer and at once for a node that comes online while somebody watches, as `HeartbeatLoop` does today. Plain `share()` does neither.

### One session change in the target

```mermaid
sequenceDiagram
  participant B as Browser
  participant R as sessions route (hub)
  participant HB as HubBus (hub)
  participant SS as SessionsStore (hub)
  participant NB as NodeBus (node)
  participant SER as StreamEventRouter (hub)
  B->>R: GET /api/sessions/events
  R->>HB: subscribe sessions.change
  R-->>B: snapshot (SessionsStore.answer)
  R->>R: first viewer, so beat at once
  Note over NB: SessionIndex publishes "sessions"
  NB-->>SER: SSE event "sessions"
  SER->>HB: publish node.sessions {host, value}
  HB->>SS: listener sets the host list
  SS->>HB: publish sessions.change {type: host}
  HB->>R: sessions.change
  R-->>B: SSE event "host"
```

## Node polling in the target

The node never sees a browser stream. Interest reaches it as heartbeats: while a browser stream is open, the hub sends `POST /api/sessions/watch` or `POST /api/instance-watch` every 20 seconds. The node counts as watched until 60 seconds after the last heartbeat. Today `WatchFlag` and `PollSource` decide the poll times:

| Index | Not watched | Watched |
|---|---|---|
| Sessions | full scan every 300 s | live refresh every 3 s, full scan every 10 s |
| Instances | full scan every 300 s | full scan every 5 s |

In Phase 2 the heartbeat routes publish the local topics `sessions.watch` and `instances.watch` on the node bus. Two functions in `server/src/shared/pollTriggers.ts` replace `WatchFlag` and `PollSource`:

```ts
/** True from the first heartbeat until `windowMs` after the last one. */
export function watched(beats: Observable<unknown>, windowMs: number): Observable<boolean> {
  return beats.pipe(
    switchMap(() => concat(of(true), timer(windowMs).pipe(map(() => false)))),
    startWith(false),
    distinctUntilChanged(),
  );
}

/** The scan requests of an index: slow while nobody watches, fast while a hub does. */
export function pollTriggers(active: Observable<boolean>, intervals: PollIntervals): Observable<Trigger> {
  return active.pipe(
    switchMap((isActive) =>
      isActive
        ? merge(
            of(ALL),
            interval(intervals.activeLiveMs).pipe(map(() => LIVE)),
            interval(intervals.activeAllMs).pipe(map(() => ALL)),
          )
        : interval(intervals.passiveAllMs).pipe(map(() => ALL)),
    ),
  );
}
```

The index subscribes in `start()` and unsubscribes in `stop()`. It adds `startWith(ALL)` for the first full scan at start, as today.

These functions keep today's behavior:

- `switchMap` stops the old timers and starts new ones when the state changes, as `PollSource.setActive` does.
- `distinctUntilChanged` ignores a heartbeat while the node is already watched, so the timers do not start again every 20 seconds.
- `of(ALL)` asks for a full scan at once when watching starts, as `WatchFlag.beat` does.

The index keeps its own handling of a request that comes during a running scan: it marks one more scan and runs it when the current scan ends. `exhaustMap` would drop that scan, and `concatMap` would queue every request, so neither replaces it.

## Where the stock operators differ

Phase 2 cannot swap each helper for one stock operator. Each of these keeps its current behavior, in a custom operator or in the current class.

- `ReconnectBackoff` resets only after a connection that sent a snapshot and then lived `STABLE_MS`. The restart window also caps the wait. `retry({ resetOnSuccess: true })` resets on the first value.
- `SilenceGuard` counts bytes through `onActivity`, keepalive comments included. A `timeout()` on the parsed events would drop an idle, healthy node after 45 seconds. Each byte moves a deadline, and a wait that wakes before the deadline waits again. A fresh 45 second wait for each byte would be wrong: a sleep that wakes early (the end to end tests use one) would end a healthy stream.
- `HeartbeatLoop` beats at once for the first viewer and for a node that comes online. See `whileWatched` above.
- `NodeClock` unrefs its timers, so a timer does not keep the process alive. RxJS timers do not unref. Every subscription must end at `stop()`.

## Risks

- A wrong topic name is a silent loss. The topic map is a TypeScript type, so `publish` and `subscribe` accept only known names. The tests check each publisher and each consumer through a real bus.
- Delivery order. A `Subject` delivers to its subscribers in subscription order, as the `Set` of today does. The bus has one subject underneath, so this order holds across topics and `all()`. `NodeEvents` must subscribe before the `/api/events` route, so that the kept state is current before the route sends it. The composition root builds `NodeEvents` before it mounts the route.
- Re-entrant publish. A subscriber that publishes another topic gets nested, synchronous delivery, as today.
- The node stream reader stays as classes (`HostStreamWatcher`, `SilenceGuard`, `NodeWatcherFleet`). A spike moved it to RxJS on the local branch `refactor/rx-node-stream-reader-spike` (d7b7541d). The two watcher test files passed with no change, and so did the full suite. The three files went from 254 to 234 code lines. But a fresh reviewer did not find the Rx version clearer. The stop logic sat in three places: a `takeUntil` on the abort, an `EMPTY` delay in `repeat`, and an early `EMPTY` in the connection. One connection was 44 lines with about 13 operator steps, among them two `ignoreElements`, a `take(1)` that did nothing and an `endWith(undefined)` for a clean close. The silence loop could also spin on microtasks if its signal were ever aborted while it ran. The plan's silence shape, `activity.pipe(startWith(null), switchMap(() => wait(SILENCE_MS)))`, failed `e2e.test.ts`. The hub there sleeps at most 20 ms, so each early wake counted as 45 seconds of silence. The shape also leaves one 45 second wait for each byte chunk, because `NodeClock` does not cancel a sleep. A later attempt needs a deadline shape for the silence check, split events and silence into their own methods, and keep `watch()` private.
