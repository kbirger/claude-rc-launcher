# Stream layer on RxJS: implementation plan (Phase 2)

> For agentic workers: REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

Goal: The long-lived streams of the server and their timers run on RxJS: one SSE edge, one "snapshot, then changes" helper, one viewer beat, and node polling from the heartbeat topics.

Architecture: Phase 1 put one `MessageBus` in each process. This phase changes the edges of each process. Every SSE route builds one `Observable<SseMessage>` and gives it to `SseEdge`. Viewer counting is a shared subscription. Node polling is two pure functions over the heartbeat topics of the bus. All RxJS time runs on one scheduler adapter over the project's `Timers`, so the tests keep their fake timers.

Tech stack: Bun, TypeScript, Hono, RxJS 7 (`rxjs`, `rxjs/testing`), `bun test`.

Spec: `docs/superpowers/specs/2026-12-06-rx-message-bus-design.md`. Read the sections "Hub and browser in the target", "Node polling in the target" and "Where the stock operators differ". Phase 1 is `docs/superpowers/plans/2026-12-06-rx-message-bus.md` (PR #181).

Branch: start `refactor/rx-stream-layer` from `refactor/rx-message-bus`. If PR #181 merged, start it from `main`. Tasks 1 to 5 and Task 7 go in one PR. Task 6 goes in its own PR.

## Departures from the spec

The code showed six points where the spec text does not fit. The owner must approve them with this plan.

1. Time. The spec says that Phase 2 tests use `TestScheduler.run`. The route tests read a real stream with `await`, so a synchronous virtual clock cannot drive them. Task 1 adds `TimersScheduler`, an RxJS scheduler over the `Timers` interface. The existing fake timers then drive RxJS time, and the real scheduler unrefs its timers as today. `TestScheduler` stays for the tests of the pure operators.
2. `sseFrom` is a class, `SseEdge`. The hub `/api/events` count in the log covers the browser route and the CLI route together, and the node route has a cap of 8 streams. A class holds that count.
3. `snapshotThenChanges` takes a list of snapshot messages, because the node route sends the snapshot and then the kept log lines.
4. `ProcessTreeHub` keeps one `Subject` for each watched tree, not `shareReplay`. A new viewer must get the newest `scannedAt`, which `shareReplay` does not keep. The beat state machine of the class stays.
5. `whileWatched` gets an owner class, `NodeHeartbeat`. The hub must end the beats at `stop()` while a stream is still open, as `HeartbeatLoop.stop()` does today.
6. The hub's own session index and instance index get their heartbeats as the topics `sessions.watch` and `instances.watch` on the hub bus. The hub has no node bus, and the rule is one bus for each process.

## Global Constraints

- The wire formats do not change: the node `GET /api/events`, and the hub `/api/events`, `/api/sessions/events`, `/api/instances/events` and `/api/process-trees/events`. A new hub works with an old node, and an old hub works with a new node.
- No RxJS time operator runs on the default scheduler. Each `timer`, `interval`, `delay`, `debounceTime` or `timeout` in `server/src` gets a scheduler argument. Task 1 adds a lint rule for `timer` and `interval`.
- The production scheduler is `realScheduler` (Task 1). Its timers unref, as `realTimers` does today.
- Every subscription ends in a `stop()`, in the function that a `listen` method returns, or at the abort of its stream.
- The poll values do not change. Sessions: a full scan every 300 s while nobody watches, a live refresh every 3 s and a full scan every 10 s while a hub watches. Instances: 300 s and 5 s. Watch window: 60 s after the last heartbeat. Hub beat: every 20 s. Keepalive comment: every 15 s. Node stream cap: 8.
- Two kinds of test gates. A route or integration test stays unchanged. A unit test of a deleted class moves to the new code with the same scenario names and the same numbers. Each task lists both.
- The whole suite passes after each task: `bun run test`, `bun run typecheck`, `bun run lint`, `bun run --cwd web check`. Run lint through `bun run`, not `bunx`.
- Lint limits: complexity 7 in `server/src`, 5 in `api` folders, 10 in tests, no names of one character, 0 warnings.
- A file named in PascalCase exports a class of that name. A file without a class has a lowercase or camelCase name.
- Change code with the file tools or Serena, never with `sed`, Python or heredocs.

## Review Focus

- A change arrives while the stream reads its snapshot. The browser gets the snapshot first and the change after it. Task 3 tests this.
- The source of a stream throws, for example `answer()`. The edge logs one line, ends that stream and lowers the open count. The other streams go on. Task 2 tests this.
- A browser aborts before the first write. The close runs once, the viewer beat ends, and the open count is right. Tasks 2 and 4 test this.
- A local topic reaches the node stream. It never does, also for a local topic that is added later. Task 5 tests each name of `NODE_LOCAL_TOPICS`.
- A local tree beat sends its sample during the first `watch` of that tree. The first viewer gets the sample. Task 4 tests this.

---

### Task 1: The timer seam

Files:
- Create: `server/src/shared/timers.ts` (move `Timers` and `realTimers` from `PollSource.ts`)
- Create: `server/src/shared/TimersScheduler.ts`
- Modify: every importer of `Timers` or `realTimers` (about 20 files, `grep -rn "Timers\|realTimers" server/src server/test`)
- Modify: `eslint.config.js`
- Test: `server/test/shared/TimersScheduler.test.ts`

Interfaces:
- Produces: `class TimersScheduler implements SchedulerLike { constructor(timers: Timers, now?: () => number) }`. The default for `now` is `Date.now`.
- Produces: `export const realScheduler: TimersScheduler`, over `realTimers`.
- Produces: `Timers` and `realTimers` from `shared/timers.ts`. `PollSource.ts` keeps `PollSource`, `ChangeSource` and `Trigger` until Task 5.

- [ ] Step 1: Write the failing tests in `TimersScheduler.test.ts`, on `fakeTimers()`:
  - "interval fires at each period": `interval(3000, scheduler)` gives values at 3000, 6000 and 9000.
  - "unsubscribe leaves no timer": after `unsubscribe()`, `timers.pending()` is 0.
  - "an action that reschedules itself runs again": `scheduler.schedule(function (count) { if (count < 2) this.schedule(count + 1, 100) }, 100, 0)` runs 3 times by 300.
  - "now() reads the given clock": `new TimersScheduler(fake, fake.now).now()` follows `fake.advance`.
  - "an action cancelled before it is due never runs".
- [ ] Step 2: Run `bun test ./server/test/shared/TimersScheduler.test.ts`. Expected: FAIL, the module does not exist.
- [ ] Step 3: Move `Timers` and `realTimers` to `shared/timers.ts` and update the importers. Implement `TimersScheduler`. `schedule(work, delay, state)` returns a `Subscription` that is also the `SchedulerAction`. The action's `schedule(state, delay)` arms one new timer. Unsubscribe clears the timer. A prototype of 20 lines passed these cases on 2026-12-07.
- [ ] Step 4: Add a `no-restricted-syntax` rule for `server/src`: a call of `timer` or `interval` with fewer than 2 arguments. The message names `realScheduler`.
- [ ] Step 5: Run the tests and the whole suite. Expected: PASS, lint clean.
- [ ] Step 6: Commit: `refactor(server): an RxJS scheduler over the Timers interface`.

### Task 2: One SSE edge

Files:
- Create: `server/src/shared/SseEdge.ts`
- Modify: `server/src/hosts/api/handlers/nodeevents.ts`, `server/src/shared/StoreStream.ts`, `server/src/updates/HubEventsService.ts`, `server/src/updates/api/handlers/events.ts`, `server/src/sessions/api/handlers/processtree.ts`
- Test: `server/test/shared/SseEdge.test.ts`

Interfaces:
- Consumes: `realScheduler`, `TimersScheduler` (Task 1).
- Produces:

```ts
export interface SseMessage { event: string; data: unknown }
export interface SseEdgeOptions {
  /** The log name. Without it the edge writes no log lines. */
  name?: string;
  keepaliveMs?: number; // default 15_000
  scheduler?: SchedulerLike; // default realScheduler
  /** More open streams than this give 429 `{ error: "too many event connections" }`. */
  maxOpen?: number;
}
export class SseEdge {
  constructor(options: SseEdgeOptions);
  respond(context: Context, source: Observable<SseMessage>): Response;
  open(): number;
}
```

Behavior of `respond`:
- It counts the stream as open before the response starts, as the node route does today.
- It registers the abort before any await. It subscribes to `source` once, at the start of the stream, and writes each message as `writeSSE({ event, data: JSON.stringify(data) })`. A failed write is ignored.
- It writes `": keepalive\n\n"` every `keepaliveMs` on the scheduler.
- One close runs for the abort, the end of the source and an error. It unsubscribes the source and the keepalive, lowers the count and logs. A second close does nothing.
- With a `name`, it logs `[name] stream opened (N open)` and `[name] stream closed after Ns (N open)`, the lines of today.
- An error of the source logs `[name] stream failed: <message>` and ends the stream.

Moves:
- The node route: one `SseEdge({ maxOpen: 8, keepaliveMs })`, without a name. The source is `defer` of the snapshot and the kept lines, then `events.bus.all()`, through `concat`. `hubStream()` runs in the `defer`, and its end function runs in `finalize`. The `defer` reads the state at subscribe time.
- `StoreStream`: the source is the snapshot, then the changes mapped to `host` or `snapshot`. In this task, `viewers.opened()` runs in a `defer` and `viewers.closed()` in a `finalize`. Task 4 replaces them.
- `HubEventsService`: `serve(stream)` becomes `respond(context: Context): Response`. One `SseEdge({ name: "events" })` serves both routes. `hubEventsRoute` calls `service.respond(context)`.
- `serveTree`: the source is `new Observable` around `trees.watch(key, listener)`. Its teardown calls the release function. Each update is a `tree` message.
- Each route keeps its `timers?: Timers` option and builds `new TimersScheduler(timers)` from it.

- [ ] Step 1: Write the failing tests in `SseEdge.test.ts`, with a Hono app, `trackStreams` and `fakeTimers`:
  - "writes each message as one event, in order".
  - "sends a keepalive comment every keepaliveMs": two comments after 2 × 1000.
  - "an abort closes once, unsubscribes and leaves no timer": `pending()` is 0, the source teardown ran once.
  - "an abort before the first write still closes once".
  - "a source error logs one line and ends the stream, and the open count drops".
  - "the stream over maxOpen is 429", with the error body of today.
  - "the open count covers every route of one edge".
- [ ] Step 2: Run `bun test ./server/test/shared/SseEdge.test.ts`. Expected: FAIL.
- [ ] Step 3: Implement `SseEdge` and move the four routes to it.
- [ ] Step 4: Run the unchanged gates: `server/test/sessions/api/stream.test.ts`, `server/test/sessions/api/processtree.test.ts`, `server/test/instances/api/events.test.ts`, `server/test/app.node.test.ts`, `server/test/sudo/api/node.test.ts`, `server/test/app.test.ts`, `server/test/e2e.test.ts`. Expected: PASS with no change to these files. Then run the whole suite.
- [ ] Step 5: Commit: `refactor(server): one SSE edge for the event routes`.

### Task 3: Snapshot, then changes

Files:
- Create: `server/src/shared/snapshotThenChanges.ts`
- Modify: `server/src/shared/StoreStream.ts`, `server/src/updates/HubEventsService.ts`, `server/src/hosts/api/handlers/nodeevents.ts`, `server/src/dependency-injection/hub.ts` (the `changes` of `hubApp`)
- Modify: `server/src/hosts/nodeTopics.ts`, `server/src/hosts/NodeStreamState.ts`, `server/src/hosts/StreamEventRouter.ts` (the named snapshot type)
- Test: `server/test/shared/snapshotThenChanges.test.ts`, `server/test/hosts/NodeStreamState.test.ts`, `server/test/hosts/StreamEventRouter.test.ts`

Interfaces:
- Consumes: `SseMessage` (Task 2).
- Produces: `snapshotThenChanges(snapshot: () => SseMessage[], changes: Observable<SseMessage>): Observable<SseMessage>`.
- Produces: `StreamedStore<Part>.changes` becomes `Observable<{ type: "host"; part: Part } | { type: "reset" }>`. `hubApp` passes `bus.on("sessions.change")` and `bus.on("instances.change")`.
- Produces: `HubEventSources.bus` becomes `Pick<HubBus, "on">`.
- Produces in `nodeTopics.ts`, the contract of the first event of the node stream:

```ts
export interface NodeSnapshot {
  version: string;
  /** The running update, or null. Its output lines follow the snapshot as `log` events. */
  update: { step: StepName; to?: string; startedAt: string } | null;
  /** Null before the first scan. The same type as the data of the `sessions` event. */
  sessions: SessionsPayload | null;
  /** Null before the first scan. An old node leaves the field out. */
  instances: InstancesPayload | null;
}
```

- Produces: `NodeStreamState.snapshot(): NodeSnapshot`. The node route sends it and builds no object inline.
- Produces: `StreamEventRouter` reads the parsed snapshot as `{ [Field in keyof NodeSnapshot]?: unknown }`, not `Record<string, unknown>`. A renamed field then fails to compile on the hub. The router keeps each check of today, because the data comes from another machine.

Behavior: at subscribe time it subscribes to `changes` first and holds what arrives. Then it calls `snapshot()`, sends those messages, sends the held changes, and then passes the changes through. Unsubscribe ends the changes subscription.

- [ ] Step 1: Write the failing tests:
  - "the snapshot comes first, then the changes".
  - "a change published during snapshot() comes after the snapshot".
  - "the snapshot is read at subscribe time, not at creation".
  - "unsubscribe ends the subscription to the changes": a `Subject` has `observed` false.
  - In `NodeStreamState.test.ts`: "snapshot() holds the version, the update and the last lists". Before any list it holds `sessions: null` and `instances: null`.
  - In `StreamEventRouter.test.ts`: "a snapshot from NodeStreamState reaches the hub bus unchanged". Build the snapshot with `NodeStreamState.snapshot()` after one `sessions` and one `instances` message. Give it to the router as an SSE event. The `node.sessions` and `node.instances` values equal the payloads that the node published.
- [ ] Step 2: Run the tests. Expected: FAIL.
- [ ] Step 3: Add `NodeSnapshot` and `NodeStreamState.snapshot()`, and type the snapshot fields in the router. Implement `snapshotThenChanges`. Move `StoreStream`, `HubEventsService` and the node route to it. `HubEventsService` merges `bus.on("update.entry")` as `update`, `bus.on("update.log")` as `log` and `bus.on("host.presence")` as `presence`.
- [ ] Step 4: Run the gates of Task 2 unchanged, and the whole suite. In `stream.test.ts`, the `fakeStore()` helper gives `changes` as a `Subject`. Only the helper changes, not a test.
- [ ] Step 5: Commit: `refactor(server): streams send the snapshot, then the changes`.

### Task 4: Viewer beats and tree streams

Files:
- Create: `server/src/shared/whileWatched.ts`
- Create: `server/src/sessions/NodeHeartbeat.ts`
- Delete: `server/src/sessions/HeartbeatLoop.ts`, `server/src/sessions/beat.ts`
- Modify: `server/src/shared/StoreStream.ts`, `server/src/instances/HubInstanceFeed.ts`, `server/src/sessions/ProcessTreeHub.ts`, `server/src/sessions/api/handlers/processtree.ts`, `server/src/sessions/index.ts`, `server/src/dependency-injection/hub.ts`, `server/src/dependency-injection/feeds.ts`
- Test: `server/test/shared/whileWatched.test.ts`, `server/test/sessions/NodeHeartbeat.test.ts` (port of `beat.test.ts`), `server/test/sessions/ProcessTreeHub.test.ts`

Interfaces:
- Consumes: `SseMessage`, `realScheduler`.
- Produces: `whileWatched<T>(beats: Observable<unknown>): MonoTypeOperatorFunction<T>`. One call makes one shared subscription to `beats`. It is open while at least one stream that uses the operator is open. `shared/` knows nothing of hosts.
- Produces: `class NodeHeartbeat { constructor(options: NodeHeartbeatOptions); readonly watched: MonoTypeOperatorFunction<SseMessage>; stop(): void }`. The options are those of `BeatOptions` today (`registry`, `presence`, `bus: Pick<HubBus, "on">`, `local: { beat(): void }`, `intervalMs?`, `path?`), with `scheduler?: SchedulerLike` in place of `timers`. `BEAT_MS` (20 000) moves here.
- Produces: `StoreStreamOptions.watched?: MonoTypeOperatorFunction<SseMessage>` in place of `viewers`. `HubInstanceFeed.viewers` becomes `Pick<NodeHeartbeat, "watched" | "stop">`. The hub part keeps the name `beatLoop` in `STOP_ORDER`.
- Produces: `ProcessTreeHub.watch(key: TreeKey): Observable<TreeUpdate>`, in place of `watch(key, listener)`.

The beats of `NodeHeartbeat` are a merge of two parts, which end at `stop()`:
- `timer(0, intervalMs, scheduler)`: the local beat and a POST to each online remote node, at once and every 20 s.
- `bus.on("host.presence")` for a remote node that turns online: one POST to that node.

Each watched tree holds a `Subject<TreeUpdate>` and its `latest`. `watch(key)` returns an Observable that sends `latest` first, then subscribes to the subject. Only after that does it beat a new tree, so a local sample during that beat reaches the first viewer. The tree ends when its subject has no observer. The 404, 429, recover and presence logic of the class does not change.

- [ ] Step 1: Write the failing tests of `whileWatched` with `TestScheduler.run`:
  - "the first subscriber starts the beats, at once".
  - "a second subscriber shares the beats".
  - "the last unsubscribe ends the beats, and a new subscriber starts them again".
- [ ] Step 2: Port `beat.test.ts` to `NodeHeartbeat.test.ts`, on `fakeTimers` through `TimersScheduler`. Keep these names and numbers: "a loop with its own path posts to it", "the first opened() beats at once" (as "the first stream beats at once"), "it beats every 20 s while a viewer is open", "two viewers give one loop", "closed() of the last viewer stops the loop", "a node that is not online gets no beat", "a node that turns online gets a beat at once while a viewer is open", "a node that turns online gets no beat with no viewer", "the local flag gets a beat with no network call", "a failed call does not stop the loop", "stop() clears the timer and the presence subscription". Drop "closed() below zero keeps the count at zero": no count remains. Add "stop() ends the beats while a stream is open".
- [ ] Step 3: In `ProcessTreeHub.test.ts`, change each `watch(key, listener)` to `watch(key).subscribe(listener)` and each release to `unsubscribe()`. Change no assertion. Add "a local sample during the first beat reaches the first viewer".
- [ ] Step 4: Run these tests. Expected: FAIL.
- [ ] Step 5: Implement `whileWatched`, `NodeHeartbeat` and the tree subjects. Wire them in `hub.ts` and `feeds.ts`. The local beat stays `sessions.sessionWatch` and the local `WatchFlag` of the instance feed until Task 5.
- [ ] Step 6: In `stream.test.ts`, `setup()` gives `watched` built from `whileWatched` over a counting observable. The tests "opening calls opened() once, and an abort calls closed() once" and "a close that runs twice calls closed() once" keep their names and counts, as subscribe and unsubscribe counts. The `describe("the sessions stream in createApp")` block stays unchanged.
- [ ] Step 7: Run the gates of Task 2 and the whole suite. Expected: PASS.
- [ ] Step 8: Commit: `refactor(server): viewer beats and tree streams on RxJS`.

### Task 5: Node polling from the heartbeat topics

Files:
- Create: `server/src/shared/pollTriggers.ts`
- Delete: `server/src/sessions/WatchFlag.ts`, `server/src/shared/PollSource.ts`, `server/test/sessions/WatchFlag.test.ts`, `server/test/shared/PollSource.test.ts`, `server/test/shared/PollSource.contract.ts`
- Modify: `server/src/hosts/nodeTopics.ts`, `server/src/hosts/hubTopics.ts`, `server/src/hosts/NodeStreamState.ts`, `server/src/hosts/api/handlers/nodeevents.ts`, `server/src/sessions/SessionIndex.ts`, `server/src/instances/InstanceIndex.ts`, `server/src/instances/NodeInstanceFeed.ts`, `server/src/app.ts`, `server/src/dependency-injection/sessions.ts`, `server/src/dependency-injection/feeds.ts`, `server/src/dependency-injection/hub.ts`, `server/src/dependency-injection/node.ts`, `server/test/wiring.ts`, `server/CLAUDE.md` (Events section)
- Test: `server/test/shared/pollTriggers.test.ts`, `server/test/hosts/nodeTopics.test.ts`, `server/test/app.node.test.ts`, `server/test/sessions/SessionIndex.test.ts`, the instance index tests

Interfaces:
- Produces in `nodeTopics.ts`:

```ts
export const NODE_LOCAL_TOPICS = ["sessions.watch", "instances.watch"] as const;
export type WatchBeat = Record<string, never>;
export type NodeLocalTopics = { [Name in (typeof NODE_LOCAL_TOPICS)[number]]: WatchBeat };
export type NodeWireTopics = { [Event in NodeEvent as Event["type"]]: Omit<Event, "type"> };
export type NodeTopics = NodeWireTopics & NodeLocalTopics;
export function isWireMessage(message: TopicMessage<NodeTopics>): message is TopicMessage<NodeWireTopics>;
```

- Produces: `NodeEventSink`, `publishMessage`, `hostScoped` and `HubNodeTopics` take only `NodeWireTopics`. `HubOwnTopics` adds `NodeLocalTopics`, for the hub's own indexes.
- Produces in `pollTriggers.ts`: `Trigger` (moved from `PollSource.ts`), `ALL`, `LIVE`, `PollIntervals { passiveAllMs; activeLiveMs; activeAllMs }`, `SESSION_POLL` (300 000, 3000, 10 000), `INSTANCE_POLL` (300 000, 5000, 5000), `WATCH_WINDOW_MS` (60 000), and:
  - `watched(beats: Observable<unknown>, windowMs: number, scheduler: SchedulerLike): Observable<boolean>`
  - `pollTriggers(active: Observable<boolean>, intervals: PollIntervals, scheduler: SchedulerLike): Observable<Trigger>`
  - The bodies are the ones of the spec, with the scheduler added to each `timer` and `interval`.
- Produces: the index options lose `source: ChangeSource` and gain `beats: Observable<unknown>`, `intervals?: PollIntervals` and `scheduler?: SchedulerLike`. `start()` subscribes to `pollTriggers(watched(beats, WATCH_WINDOW_MS, scheduler).pipe(tap(set active)), intervals, scheduler).pipe(startWith(ALL))`, and `stop()` unsubscribes. `setActive` goes away. `SessionIndex` still reads memory only while active. `trigger()` stays public, and the running and dirty handling stays.
- Produces: the beat routes keep `{ beat(): void }`. On a node, the wiring gives `() => nodeBus.publish("sessions.watch", {})`. `NodeInstanceFeed.beat()` publishes `instances.watch` on the node bus. On the hub, `NodeHeartbeat.local` publishes the same topic on the hub bus, and the hub's session index reads `bus.on("sessions.watch")`. The hub instance feed does the same with `instances.watch`.
- Produces in `test/wiring.ts`: `pollScheduler?: SchedulerLike` in place of `sessionSource` and `instanceSource`.

- [ ] Step 1: Port `WatchFlag.test.ts` and `PollSource.test.ts` to `pollTriggers.test.ts`, with `TestScheduler.run` and the same numbers. Keep these names: "the first beat sets active and triggers all", "a second beat inside the window triggers nothing more", "60 s with no beat sets active false", "a beat at 59 s keeps it active for another 60 s", "a beat after a quiet time triggers all again", "passive: one all trigger each 300 s and no live trigger", "active: live each 3 s and all each 10 s", "setActive(false) goes back to the passive rate" (as "the end of the window goes back to the passive rate"). Port the two cases of `PollSource.contract.ts` as "unsubscribe fires nothing more".
- [ ] Step 2: Write the topic tests:
  - In `nodeTopics.test.ts`: "isWireMessage is false for each name of NODE_LOCAL_TOPICS".
  - In `app.node.test.ts`: "a local topic never reaches /api/events". Publish each local name, then one `step`. The stream holds the `step` event only.
  - In the `NodeStreamState` test: "a local topic changes no kept state".
- [ ] Step 3: Run these tests. Expected: FAIL.
- [ ] Step 4: Implement the topic split, `pollTriggers.ts`, the index changes and the wiring. Delete `WatchFlag`, `PollSource`, `ChangeSource` and `instanceChangeSource`. Update the Events section of `server/CLAUDE.md`: a local topic is a name in `NODE_LOCAL_TOPICS`, and the node stream never sends it.
- [ ] Step 5: Update the index tests that gave a fake `ChangeSource`. They give `beats` as a `Subject` and a `TimersScheduler` over `fakeTimers`, and they keep their assertions. In `stream.test.ts`, "an open sessions stream beats the local flag" now expects one `sessions.watch` message on the hub bus, in place of `active` equal to `[true]`. This is the only changed assertion of an integration test.
- [ ] Step 6: Run the whole suite. Expected: PASS.
- [ ] Step 7: Commit: `refactor(server): node polling from the heartbeat topics`.

### Task 6: The node stream reader (own PR)

Files:
- Modify: `server/src/hosts/HostStreamWatcher.ts`, `server/src/hosts/SilenceGuard.ts`, `server/src/hosts/NodeWatcherFleet.ts`
- Test: `server/test/hosts/nodewatcher.test.ts`, `server/test/hosts/NodeWatcherFleet.test.ts`, both unchanged

This task has the highest risk and the least gain. It starts with a spike on its own branch, and the spike ends with a verdict in the PR.

Target shape, if the verdict is to move:
- `HostStreamWatcher.watch(): Observable<never>`, in place of `run(): Promise<void>`. One connection is `defer(() => this.connection())`, followed by `repeat({ delay: () => this.waitBeforeRetry() })`, and it ends at the abort of `signal`.
- Silence counts bytes. Each `onActivity` call is one value of an activity subject. The guard is `activity.pipe(startWith(null), switchMap(() => wait(SILENCE_MS)))`, with `SILENCE_MS` 45 000. A `timeout()` on the parsed events is wrong, because a healthy idle node sends only keepalive comments.
- The reconnect wait stays `ReconnectBackoff`, with waits of 1000, 2000, 5000, 10 000 and 30 000 ms and 20% jitter. It resets only after a connection that sent a snapshot and lived `STABLE_MS` (30 000). The restart window still caps the wait. `retry({ resetOnSuccess })` is wrong here.
- `NodeWatcherFleet.supervise` keeps `CRASH_WAIT_MS` (30 000).
- Time comes from `NodeClock`. It has a promise `sleep`, not `Timers`, so each wait is `defer(() => clock.wait(ms, signal))`.

- [ ] Step 1: Spike the target shape.
- [ ] Step 2: Run the two test files with no change. Expected: PASS.
- [ ] Step 3: Apply the rule. Keep the Rx version only if the tests pass unchanged, the three files together are not longer, and a fresh reviewer finds it clearer. Otherwise keep the classes, and write the reason in the PR and in the Risks section of the spec.
- [ ] Step 4: Commit the verdict: `refactor(server): the node stream reader on RxJS`, or `docs: keep the node stream reader as a class`.

### Task 7: No timer left after stop

Files:
- Test: `server/test/dependency-injection/hub.test.ts`, `server/test/dependency-injection/node.test.ts`

- [ ] Step 1: Write the tests:
  - "hub stop() leaves no timer": build the hub with one `fakeTimers()` for every timer option and its scheduler. Open a sessions stream, an instances stream and a tree stream. Call `stop()`. `pending()` is 0.
  - "node stop() leaves no timer": the same for a node, with one hub stream open and one heartbeat.
- [ ] Step 2: Run them. If a test fails, find the subscription that `stop()` misses and end it in its owner. Expected at the end: PASS.
- [ ] Step 3: Run `grep -rn "setInterval\|setTimeout(" server/src`. Each hit is in `shared/timers.ts`, `NodeClock.ts`, `stopServer` or a platform file, or it has a comment with its reason.
- [ ] Step 4: Run the whole suite and both builds: `bun run build` and `bun run build:win`.
- [ ] Step 5: Commit: `test(server): stop leaves no timer`.

---

## Follow-up after Phase 2: shared wire types (own PR, own plan)

Done in `docs/superpowers/plans/2026-12-08-shared-contracts.md`.

This work is not part of Phase 2. It starts after the Phase 2 PR merges, because it moves types that Tasks 3 and 4 edit. The owner chose this order on 2026-12-07.

The problem: the web UI keeps its own copies of the wire types in each `web/src/lib/features/*/api.ts`. Nothing imports the server types, and no test compares the copies. The stream code reads each event as `JSON.parse(data) as HostPart`. A renamed or retyped field on the server therefore compiles on both sides and fails only on the page. The CLI does not have this problem, because it imports from `server/src`.

The goal: one definition of each wire type, imported by the server and by the web. The web imports with `import type` only, so no server code reaches the browser bundle.

Scope of the first PR: the types of the four browser streams.

- `/api/sessions/events`: `AllSessions`, `HostPart` and the row types.
- `/api/instances/events`: the instance answer and its host part.
- `/api/events`: the snapshot and the `update`, `log` and `presence` events.
- `/api/process-trees/events`: `TreeUpdate`.

The REST answer types follow in later PRs, one feature at a time.

Points for its plan to decide:

- Where the types live. A folder that server code imports must follow `server/CLAUDE.md`. A folder at the repository root, next to `server/` and `web/`, avoids that, but it needs its own lint rules. Either way the folder holds types only and imports nothing outside itself. The types move into it, and the server imports them from there. The folder must not re-export server types, because the web check would then read server files that need the Bun types.
- How the web reaches the folder: a path alias in `web/tsconfig.json`, and a rule in `web/src/lib/boundaries.test.ts` or the web lint that allows only `import type` from it.
- Whether the browser keeps its runtime shape checks. The shared types catch drift at build time. The checks still guard against an older hub during an update.
- The gate: `bun run typecheck` and `bun run --cwd web check` pass. As a hand check in the PR, rename one field in the shared folder and make sure that both checks then fail.
