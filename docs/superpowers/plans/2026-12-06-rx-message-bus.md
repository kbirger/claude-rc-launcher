# Message bus on RxJS: implementation plan

> For agentic workers: REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

Goal: One typed RxJS message bus in each server process carries every in-process event. It replaces the nine listener sets, `NodeCallbacks`, `createWatchers` and the separate local path of the hub.

Architecture: `MessageBus<Topics>` keeps one `Subject` for each topic name. A node has a bus of `NodeTopics`, and the hub has a bus of `HubTopics`. The router of each node stream and the hub's own local producers publish through one adapter, `hostScoped(bus, host)`. Phase 1 changes only the in-process dispatch. Phase 2 moves the stream layer to RxJS operators and gets its own plan after Phase 1 merges.

Tech stack: Bun, TypeScript, Hono, RxJS 7 (`rxjs`, `rxjs/testing`), `bun test`.

Spec: `docs/superpowers/specs/2026-12-06-rx-message-bus-design.md`. Read it first. It has the diagrams of today and of the target, and the topic table.

## Global Constraints

- Add `rxjs` `^7.8.2` to `dependencies` in the root `package.json`.
- The wire formats do not change. The node route `GET /api/events` keeps its event names and data. The hub routes `/api/events`, `/api/sessions/events`, `/api/instances/events` and `/api/process-trees/events` keep theirs. A new hub works with an old node, and an old hub works with a new node.
- `installRxErrorLog` runs first in `startHub` and in `startNode`, before anything subscribes. Bus subjects never `error()`.
- Every subscription that a class makes ends in its `stop()` or in the function that `listen` returns.
- The whole suite passes after each task: `bun run test`, `bun run typecheck`, `bun run lint`, `bun run --cwd web check`.
- Lint limits: complexity 7 in `server/src`, 5 in `api` folders, 10 in tests. `id-length` refuses names of one character, also in arrow functions such as `(x) => x`. Warnings are capped at 0.
- Route handlers stay thin. Wiring goes in `server/src/dependency-injection/`. Logic goes in classes.
- Change code with the file tools or Serena, never with `sed`, Python or heredocs.
- `bun run build` and `bun run build:win` still succeed with `rxjs` bundled.
- Keep the test file `server/test/hosts/NodeEvents.test.ts` at this path. The `test:win` script names it.

## Review Focus

- A subscriber that throws: the other subscribers still get the value, the process does not exit, and one log line names the error. Task 1 tests this.
- A subscriber that publishes during a delivery: the nested message reaches all its subscribers, then the outer delivery continues. Task 1 tests this.
- An old node sends a snapshot without the `instances` field: the hub publishes `node.instances` with `value: undefined`, as `reportSnapshotInstances` does today. Task 4 tests this.
- A newer node sends an `ssh.` or `sudo.` event with a name that the hub does not know, or with a missing field: the router drops it and does not throw. Task 4 tests this.
- A subscriber changes the `UpdateEntry` that it got: the record does not change, because the record publishes a copy, as today. Task 6 tests this.

---

## Phase 1: the messaging layer

### Task 1: MessageBus and the RxJS error hook

Files:
- Modify: `package.json` (and `bun.lock` through `bun add rxjs@^7.8.2`)
- Create: `server/src/shared/MessageBus.ts`
- Create: `server/src/shared/rxErrors.ts`
- Modify: `server/src/hubmain.ts` (`startHub`), `server/src/nodemain.ts` (`startNode`)
- Create: `server/test/preload.ts`
- Modify: `bunfig.toml` (`[test]` section)
- Test: `server/test/shared/MessageBus.test.ts`, `server/test/shared/rxErrors.test.ts`

Interfaces:
- Produces, in `server/src/shared/MessageBus.ts`:
  - `type TopicName<Topics> = keyof Topics & string`
  - `type TopicMessage<Topics> = { [Name in TopicName<Topics>]: { name: Name; value: Topics[Name] } }[TopicName<Topics>]`
  - `class MessageBus<Topics extends object>` with:
    - `publish<Name extends TopicName<Topics>>(name: Name, value: Topics[Name]): void`
    - `on<Name extends TopicName<Topics>>(name: Name): Observable<Topics[Name]>`
    - `subscribe<Name extends TopicName<Topics>>(name: Name, listener: (value: Topics[Name]) => void): () => void`
    - `all(): Observable<TopicMessage<Topics>>`
    - `close(): void`
- Produces, in `server/src/shared/rxErrors.ts`: `installRxErrorLog(log: (line: string) => void): void`. The line is `rx subscriber failed: <message>`.

- [ ] Step 1: Write the failing tests in `server/test/shared/MessageBus.test.ts`. Use `type Topics = { alpha: number; beta: string }`.

```ts
test("delivers a value to every subscriber of its topic, in subscription order", () => {
  // two subscribers on "alpha" push "first:1" and "second:1" into one array
  expect(seen).toEqual(["first:1", "second:1"]);
});
test("does not deliver to the subscribers of another topic", () => {
  // a "beta" subscriber gets nothing after publish("alpha", 1)
  expect(betaSeen).toEqual([]);
});
test("all() gets every message with its name, in publish order", () => {
  expect(messages).toEqual([{ name: "alpha", value: 1 }, { name: "beta", value: "two" }]);
});
test("a subscriber that publishes during a delivery: the nested message comes first", () => {
  // subscriber A on "alpha" publishes "beta" "nested"; subscriber B on "alpha" runs after
  expect(order).toEqual(["A:alpha", "beta:nested", "B:alpha"]);
});
test("on() and all() subscribers share one subscription order", () => {
  // subscribe in this order: all() as "all", on("alpha") as "topic"
  expect(order).toEqual(["all:alpha", "topic:alpha"]);
});
test("a nested publish: an all() subscriber after A sees beta before alpha, as today", () => {
  // A on "alpha" publishes "beta"; then an all() subscriber records names
  expect(names).toEqual(["beta", "alpha"]);
});
test("the function that subscribe returns stops the delivery", () => {
  expect(seen).toEqual([1]);
});
test("close() completes the topics and ignores a later publish", () => {
  expect(completed).toBe(true);
  expect(seen).toEqual([]);
});
```

Add one line that typecheck must refuse: `// @ts-expect-error an unknown topic` above `bus.publish("gamma", 1)`.

- [ ] Step 2: Write the failing test in `server/test/shared/rxErrors.test.ts`.

```ts
test("a subscriber that throws: the others get the value and the log gets one line", () => {
  installRxErrorLog((line) => lines.push(line));
  // subscriber 1 throws new Error("bad listener"), subscriber 2 records the value
  bus.publish("alpha", 1);
  await Bun.sleep(0);
  expect(seen).toEqual([1]);
  expect(lines).toEqual(["rx subscriber failed: bad listener"]);
});
```

Save `config.onUnhandledError` in `beforeEach` and put it back in `afterEach`. Do not set it to `null`, because the test preload of Step 5 installs a hook that the later test files need.

- [ ] Step 3: Run `bun test server/test/shared/MessageBus.test.ts server/test/shared/rxErrors.test.ts`. Expected: FAIL, the modules do not exist.

- [ ] Step 4: Run `bun add rxjs@^7.8.2`. Implement `MessageBus` with one `Subject<TopicMessage<Topics>>` underneath. `all()` returns it as an observable. `on(name)` is that subject with `filter` on the name and `map` to the value. Do not make one subject for each topic: separate subjects break the shared subscription order of the two order tests. After `close()`, `publish` returns at once. Implement `installRxErrorLog` with `config.onUnhandledError`.

- [ ] Step 5: Call `installRxErrorLog((line) => console.error(line))` as the first statement of `startHub` and of `startNode`. Create `server/test/preload.ts` with the same call, and add `preload = ["./server/test/preload.ts"]` to the `[test]` section of `bunfig.toml`. Without it, a test with a listener that throws ends `bun test` with an unhandled error. Today such tests exist in `NodeEvents.test.ts`, `HostRegistry.events.test.ts`, `UpdateLog.test.ts` and `UpdateRecord.test.ts`.

- [ ] Step 6: Run the two test files again. Expected: PASS. Run `bun run typecheck`. Expected: no error, so the `@ts-expect-error` line holds.

- [ ] Step 7: Run `bun run build` and `bun run build:win`. Expected: both succeed.

- [ ] Step 8: Commit.

```bash
git add package.json bun.lock bunfig.toml server/src/shared/MessageBus.ts server/src/shared/rxErrors.ts server/src/hubmain.ts server/src/nodemain.ts server/test/preload.ts server/test/shared/MessageBus.test.ts server/test/shared/rxErrors.test.ts
git commit -m "feat(server): typed MessageBus on RxJS with an error log hook"
```

### Task 2: Topic maps and hostScoped

Files:
- Create: `server/src/hosts/NodeTopics.ts`, `server/src/hosts/HubTopics.ts`
- Modify: `server/src/hosts/index.ts` (export the new types)
- Test: `server/test/hosts/HubTopics.test.ts`

Interfaces:
- Consumes: `MessageBus`, `TopicName` from Task 1. `NodeEvent` from `server/src/hosts/NodeEvents.ts`.
- Produces, in `NodeTopics.ts`:
  - `type NodeTopics = { [Event in NodeEvent as Event["type"]]: Omit<Event, "type"> }`
  - `type NodeTopicName = TopicName<NodeTopics>`
  - `type NodeBus = MessageBus<NodeTopics>`
  - `interface NodeEventSink { publish<Name extends NodeTopicName>(name: Name, value: NodeTopics[Name]): void }`
- Produces, in `HubTopics.ts`:
  - `interface HostValue<Value> { host: string; value: Value }`
  - `type HubNodeTopics`: for each `NodeTopicName` other than `instances`, the key `` `node.${Name}` `` with `HostValue<NodeTopics[Name]>`. Plus `"node.instances": HostValue<InstancesPayload | undefined>`.
  - `interface HubOwnTopics` with the keys and values of the topic table in the spec: `host.presence`, `host.online`, `host.offline`, `host.removed`, `hosts.changed`, `update.entry`, `update.log`, `sessions.change`, `instances.change`.
  - `type HubTopics = HubNodeTopics & HubOwnTopics`
  - `type HubBus = MessageBus<HubTopics>`
  - `function hostScoped(bus: HubBus, host: string): NodeEventSink`

- [ ] Step 1: Write the failing tests.

```ts
test("hostScoped publishes a node topic with the node. prefix and the host", () => {
  hostScoped(bus, "local").publish("sessions", payload);
  expect(seen).toEqual([{ host: "local", value: payload }]);
});
test("hostScoped keeps the value of an ssh.request unchanged", () => {
  expect(seen).toEqual([{ host: "node-a", value: { requestId: "r1", instanceId: "i1", targetId: "t1" } }]);
});
```

Add `// @ts-expect-error` above `hostScoped(bus, "local").publish("sessions", { wrong: true })`.

- [ ] Step 2: Run `bun test server/test/hosts/HubTopics.test.ts`. Expected: FAIL.

- [ ] Step 3: Write the types and `hostScoped`. The template-literal key needs one cast in `hostScoped`. Keep that cast in this one function.

- [ ] Step 4: Run the test and `bun run typecheck`. Expected: PASS and no error.

- [ ] Step 5: Commit with the message `feat(server): node and hub topic maps, hostScoped adapter`.

### Task 3: The node publishes on its bus

Files:
- Modify: `server/src/hosts/NodeEvents.ts`, `server/src/hosts/api/handlers/nodeevents.ts`, `server/src/app.ts` (`mountNodeEvents`)
- Modify: `server/src/dependency-injection/node.ts`, `server/src/dependency-injection/sessions.ts`, `server/src/dependency-injection/hub.ts`, `server/src/dependency-injection/instances.ts`, `server/src/dependency-injection/feeds.ts`, `server/src/dependency-injection/ssh.ts`
- Modify: `server/src/instances/NodeInstanceFeed.ts`, `server/src/ssh/node/SshBroker.ts`, `server/src/ssh/node/PendingSigns.ts`, `server/src/ssh/node/types.ts`, `server/src/sudo/node/SudoBroker.ts`, `server/src/sudo/node/types.ts`, `server/src/platform/linux/LinuxSshControls.ts`, `server/src/platform/linux/LinuxNodeSsh.ts`, `server/src/platform/windows/WinSshNode.ts`
- Test: `server/test/hosts/NodeEvents.test.ts`, `server/test/app.node.test.ts`, the broker tests under `server/test/ssh/node/` and `server/test/sudo/node/`

Interfaces:
- Consumes: `NodeBus`, `NodeEventSink`, `NodeTopics` from Task 2.
- Produces:
  - `class NodeEvents` keeps its name. `constructor(bus: NodeBus, options?: { now?: () => Date; maxLines?: number })`. It subscribes to `bus.all()` in the constructor and keeps the state that it keeps today. It keeps `hooks()`, `snapshotUpdate()`, `latestSessions()`, `latestInstances()` and `lines()`. `hooks()` publishes `step` and `log` on the bus. It loses `emit` and `subscribe`. It gains `stop(): void`.
  - `nodeEventsRoute(options: { bus: NodeBus; state: NodeEvents; keepaliveMs?: number; hubStream?: () => () => void })`.
  - Every producer option `events: NodeEvents` becomes `events: NodeEventSink`. A call `events.emit({ type: "ssh.request", ...rest })` becomes `events.publish("ssh.request", rest)`.

- [ ] Step 1: Change the tests in `server/test/hosts/NodeEvents.test.ts` to publish through a `new MessageBus<NodeTopics>()`. Keep every assertion. Add:

```ts
test("the state is current before a later subscriber of the bus gets the message", () => {
  // NodeEvents built first; a later bus.subscribe("sessions", ...) reads state.latestSessions() inside its listener
  expect(readInside).toEqual(payload);
});
```

- [ ] Step 2: Add a route test in `server/test/app.node.test.ts`:

```ts
test("GET /api/events writes a bus message with the topic as the event name and the value as the data", async () => {
  bus.publish("ssh.instance-off", { instanceId: "i1" });
  expect(text).toContain('event: ssh.instance-off\ndata: {"instanceId":"i1"}');
});
```

- [ ] Step 3: Run `bun test server/test/hosts/NodeEvents.test.ts server/test/app.node.test.ts`. Expected: FAIL.

- [ ] Step 4: Implement the `NodeEvents` and route changes. The route keeps today's order: it queues the snapshot and the kept lines, then it subscribes to `bus.all()`, with no `await` in between.

- [ ] Step 5: In `dependency-injection/node.ts`, build the bus first, then `NodeEvents`, then everything that publishes. `sessionsParts` in `dependency-injection/sessions.ts` loses its `onEvent` and `onProcesses` options and gains `sink?: NodeEventSink`. It publishes `sessions` and `processes` on the sink. The node passes its bus as the sink. The hub keeps its current wiring for now through a small sink in `dependency-injection/hub.ts` that calls `sessionsStore.set(LOCAL_HOST, ...)` and `local.trees?.set(LOCAL_HOST, ...)`. Task 5 replaces that sink with `hostScoped`. The instance index keeps its `subscribe` until Task 7. `NodeInstanceFeed` wires it as `index.subscribe(({ type: _type, ...rest }) => events.publish("instances", rest))`.

- [ ] Step 6: Change every producer listed under Files to `NodeEventSink`.

- [ ] Step 7: On the hub, `localEvents` in `dependency-injection/ssh.ts` becomes a `NodeBus`. `forwardLocalSshEvents` and the `sudo.` filter in `dependency-injection/sudo.ts` subscribe to `localEvents.all()` for now. Task 5 removes them.

- [ ] Step 8: Run `bun run test`, `bun run typecheck` and `bun run lint`. Expected: all pass. The existing route tests in `app.node.test.ts` pass with no change. They prove that the wire format did not change.

- [ ] Step 9: Commit with the message `refactor(server): node producers publish on the node bus`.

### Task 4: The hub takes node events from the bus

Files:
- Modify: `server/src/hosts/StreamEventRouter.ts`, `server/src/hosts/eventPayloads.ts`, `server/src/hosts/PresenceBoard.ts`, `server/src/hosts/NodeWatcherFleet.ts`, `server/src/hosts/HostStreamWatcher.ts`
- Delete: `server/src/hosts/NodeCallbacks.ts`
- Modify: `server/src/dependency-injection/hosts.ts`, `server/src/dependency-injection/hub.ts`, `server/src/dependency-injection/updates.ts`
- Modify: `server/src/sessions/SessionsStore.ts`, `server/src/instances/HubInstanceFeed.ts`, `server/src/sessions/ProcessTreeHub.ts`, `server/src/ssh/hub/SshService.ts`, `server/src/sudo/hub/SudoService.ts`
- Test: `server/test/hosts/StreamEventRouter.test.ts`, `server/test/hosts/NodeWatcherFleet.test.ts`, `server/test/hosts/nodewatcher.test.ts`, `server/test/hosts/nodewatchers.ts`, `server/test/dependency-injection/hub.test.ts`, and a `listen` test for each consumer next to its existing tests

Interfaces:
- Consumes: `HubBus`, `hostScoped`, `NodeEventSink` from Task 2.
- Produces:
  - `StreamEventRouterDeps` loses `callbacks` and gains `sink: NodeEventSink`. The router publishes `sessions`, `instances`, `processes`, `step` and the typed `ssh.` and `sudo.` events on the sink. `log` and `snapshot` stay inside the router.
  - In `eventPayloads.ts`: `asSshEvent(name: string, record: Record<string, unknown>): SshNodeMessage | undefined` and `asSudoEvent(name: string, record: Record<string, unknown>): SudoNodeMessage | undefined`. `SshNodeMessage` is `{ [Name in "ssh.request" | "ssh.sign" | "ssh.instance-off"]: { name: Name; value: NodeTopics[Name] } }[...]`, and `SudoNodeMessage` is the same for the three `sudo.` names. The required fields are the non-optional fields of `NodeEvent`. A wrong type of an optional field also gives `undefined`.
  - `PresenceBoard` constructor: `(bus: HubBus, clock: NodeClock)`. It publishes `host.presence`, then `host.online` or `host.offline` on a transition.
  - `NodeWatcherFleet` options lose `callbacks` and gain `bus: HubBus`. It publishes `host.removed` where it called `callbacks.removed` (`NodeWatcherFleet.ts:88`).
  - `listen(bus: HubBus): () => void` on `SessionsStore` (`node.sessions` to `set`), `HubInstanceFeed` (`node.instances` to `set`), `ProcessTreeHub` (`node.processes` to `set`), `SshService` (`node.ssh.*` to `onNodeEvent`, `host.offline` to `onNodeOffline`, `host.removed` to `onNodeRemoved`) and `SudoService` (`node.sudo.*` to `onNodeEvent`, `host.offline` and `host.removed` to `onNodeOffline`).
  - In `dependency-injection/hosts.ts`: `listenHubConsumers(bus: HubBus, parts: WatcherDeps): () => void`. It calls each `listen`. It also subscribes `host.online` to `announceOnline(ssh, host)`, `host.presence` to `PresenceBroadcaster.publish`, and `node.step` to `writeStep(host, value)`. `createWatchers` keeps only the registry, the log, the bus and the watcher time options.

- [ ] Step 1: Write the failing router tests in `server/test/hosts/StreamEventRouter.test.ts`. Use a real `HubBus` and `hostScoped(bus, "node-a")`.

```ts
test("a sessions event becomes node.sessions with the host", () => {
  expect(seen).toEqual([{ host: "node-a", value: payload }]);
});
test("a snapshot without an instances field becomes node.instances with value undefined", () => {
  expect(seen).toEqual([{ host: "node-a", value: undefined }]);
});
test("a sudo.request with all fields becomes node.sudo.request", () => {
  expect(seen).toEqual([{ host: "node-a", value: { requestId: "r1", instanceId: "i1", nonce: "n1" } }]);
});
test("an ssh event with an unknown name is dropped without an error", () => {
  expect(() => router.handle({ event: "ssh.future", data: "{}" })).not.toThrow();
  expect(all).toEqual([]);
});
test("an ssh.sign without flags is dropped", () => {
  expect(all).toEqual([]);
});
```

- [ ] Step 2: Write the failing `PresenceBoard` tests: `host.online` once when a host turns online, `host.offline` when an online host turns to another status, and no message for the same presence twice.

- [ ] Step 3: Write one failing `listen` test for each of the five consumers. Each test publishes one message on a real bus and checks the effect that the old callback had. For example, `SessionsStore`: after `node.sessions` for `node-a`, `answer()` lists the rows of `node-a`.

- [ ] Step 4: Run the new tests. Expected: FAIL.

- [ ] Step 5: Implement the router, the parsers, the board, the fleet and the five `listen` methods. Delete `NodeCallbacks.ts` and `NodeWatcherCallbacks`. Move `safely` out with it, because the bus error hook now does that job.

- [ ] Step 6: In `dependency-injection/hub.ts`, build the `HubBus` first. Call `listenHubConsumers` after every consumer exists and before the fleet starts. Call the returned function in `stop()`, then `bus.close()`.

- [ ] Step 7: Change `server/test/hosts/nodewatchers.ts` and the tests that build a fleet or a watcher with callbacks. They read from a bus now.

- [ ] Step 8: Run `bun run test`, `bun run typecheck` and `bun run lint`. Expected: all pass.

- [ ] Step 9: Commit with the message `refactor(server): hub consumers listen on the hub bus, remove NodeCallbacks`.

### Task 5: One path for the hub's own events

Files:
- Modify: `server/src/dependency-injection/ssh.ts` (remove `localEvents` and `forwardLocalSshEvents`), `server/src/dependency-injection/sudo.ts` (remove the `sudo.` filter), `server/src/dependency-injection/hub.ts` (remove `onEvent`, `onProcesses` and the `local.trees` holder), `server/src/dependency-injection/sessions.ts`, `server/src/dependency-injection/feeds.ts`, `server/src/dependency-injection/updates.ts`
- Modify: `server/src/instances/HubInstanceFeed.ts` (remove the subscription in the constructor)
- Test: `server/test/dependency-injection/hub.test.ts`, `server/test/app.sessionwiring.test.ts`

Interfaces:
- Consumes: `hostScoped`, `LOCAL_HOST` from `server/src/shared/hostid.ts`.
- Produces: the hub replaces the temporary sink of Task 3, Step 5 and passes `hostScoped(bus, LOCAL_HOST)` to the local SSH broker, the local sudo broker, the local session index, the local process watches, the local instance index and the hub updater. The hub updater publishes `step` on the sink instead of `writeStep("local", event)`.

- [ ] Step 1: Write the failing tests in `server/test/dependency-injection/hub.test.ts`:

```ts
test("a local ssh.request reaches the SSH service with the host local", () => {
  expect(received).toEqual([{ host: "local", name: "ssh.request" }]);
});
test("a scan of the local session index sets the local list in the sessions store", () => {
  expect(store.answer().hosts.find((host) => host.id === "local")?.status).toBe("online");
});
test("a local update step reaches the update record", () => {
  expect(record.list().find((entry) => entry.host === "local")?.step).toBe("downloading");
});
```

- [ ] Step 2: Run them. Expected: they pass today through the old paths. Keep them as the guard for the change.

- [ ] Step 3: Remove the old paths and give each local producer `hostScoped(bus, LOCAL_HOST)`.

- [ ] Step 4: Run `bun run test`, `bun run typecheck` and `bun run lint`. Expected: all pass, the three guard tests included.

- [ ] Step 5: Run `grep -rn "LOCAL_HOST" server/src/dependency-injection`. Expected: only `hostScoped(bus, LOCAL_HOST)` calls, the SSH client lookup and the host list in `ssh.ts`, the node name in `sudo.ts`, `announceOnline(hubSsh.service, LOCAL_HOST)` in `hub.ts` and `endRestartingOnSettle` in `hosts.ts`.

- [ ] Step 6: Commit with the message `refactor(server): the hub's own events take the node path`.

### Task 6: Registry, presence and updates on the bus

Files:
- Modify: `server/src/hosts/HostRegistry.ts`, `server/src/updates/UpdateRecord.ts`, `server/src/updates/UpdateLog.ts`
- Delete: `server/src/hosts/PresenceBroadcaster.ts`, `server/test/hosts/PresenceBroadcaster.test.ts`
- Modify every caller of `registry.onChange`, `presence.onChange`, `record.onChange` and `updateLog.onLine`. Find them with `grep -rnE "\.(onChange|onLine)\(" server/src`. Today they are in `sessions/SessionsStore.ts`, `instances/InstancesStore.ts`, `sessions/HeartbeatLoop.ts`, `sessions/ProcessTreeHub.ts`, `hosts/NodeWatcherFleet.ts`, `updates/HubEventsService.ts`, `updates/NodeUpdateTracker.ts`, `dependency-injection/hosts.ts`, `dependency-injection/hub.ts`, `dependency-injection/updates.ts` and `dependency-injection/feeds.ts`.
- Test: `server/test/hosts/HostRegistry.events.test.ts`, the `UpdateRecord` and `UpdateLog` tests, and the tests of each changed caller

Interfaces:
- Consumes: `HubBus`.
- Produces:
  - `HostRegistry`, `UpdateRecord` and `UpdateLog` take `bus: HubBus` in their constructor options. They publish `hosts.changed`, `update.entry` and `update.log`. They lose `onChange` and `onLine`.
  - The structural type `{ list(): Presence[]; onChange(fn): () => void }` becomes `{ list(): Presence[] }` plus a `bus: HubBus` option. The presence list comes from `NodeWatcherFleet.presence()`, as `PresenceBroadcaster.list` does today.
  - `PresenceLog.listen(bus: HubBus): () => void` in `server/src/hosts/PresenceLog.ts`, with the log function of `dependency-injection/hosts.ts` that `PresenceBroadcaster` gets today.

- [ ] Step 1: Write the failing tests:

```ts
test("HostRegistry.add publishes hosts.changed with type added", () => {
  expect(seen).toEqual([{ type: "added", id: "node-a" }]);
});
test("UpdateRecord.set publishes a copy: a subscriber that changes it does not change the record", () => {
  expect(record.list()[0].status).toBe("running");
});
test("UpdateLog.add publishes update.log with the host, the line and the time", () => {
  expect(seen).toEqual([{ host: "node-a", line: "hello", at: "2026-12-06T00:00:00.000Z" }]);
});
test("PresenceLog writes one line for each host.presence", () => {
  expect(lines).toEqual(["host node-a: online"]);
});
```

- [ ] Step 2: Run them. Expected: FAIL.

- [ ] Step 3: Implement the three publishers and `PresenceLog`. Delete `PresenceBroadcaster`. Change each caller to `bus.subscribe(topic, listener)` and keep the returned function where it kept the old one.

- [ ] Step 4: Run `bun run test`, `bun run typecheck` and `bun run lint`. Expected: all pass.

- [ ] Step 5: Commit with the message `refactor(server): registry, presence and updates publish on the hub bus`.

### Task 7: Stores and indexes on the bus

Files:
- Modify: `server/src/sessions/SessionsStore.ts`, `server/src/instances/InstancesStore.ts`, `server/src/sessions/SessionIndex.ts`, `server/src/instances/InstanceIndex.ts`
- Modify: `server/src/shared/StoreStream.ts`, `server/src/sessions/api/handlers/stream.ts`, `server/src/instances/api/handlers/events.ts`, `server/src/instances/NodeInstanceFeed.ts`, `server/src/instances/HubInstanceFeed.ts`
- Modify: `server/src/dependency-injection/node.ts`, `server/src/dependency-injection/hub.ts`, `server/src/dependency-injection/sessions.ts`, `server/src/dependency-injection/instances.ts`, `server/src/dependency-injection/feeds.ts`
- Modify: `server/CLAUDE.md` (a short "Events" section)
- Test: `server/test/app.sessionindex.test.ts`, `server/test/app.instanceindex.test.ts`, the store and index tests, the `StoreStream` route tests

Interfaces:
- Consumes: `HubBus`, `NodeEventSink`.
- Produces:
  - `SessionsStore` and `InstancesStore` publish `sessions.change` and `instances.change`. They lose `subscribe`.
  - `StreamedStore<Part>` in `StoreStream.ts` becomes `{ answer(): unknown; changes(listener: (change: { type: "host"; part: Part } | { type: "reset" }) => void): () => void }`. The composition root passes `(listener) => bus.subscribe("sessions.change", listener)`.
  - `SessionIndex` and `InstanceIndex` take `sink: NodeEventSink` and publish `sessions` and `instances` on it. They lose `subscribe`. The wiring from Task 3, Step 5 goes away.
  - The new "Events" section in `server/CLAUDE.md` says: a class publishes and subscribes only through the bus of its process. A new event type is a new key in `NodeTopics` or `HubTopics`. A new subscriber ends its subscription in `stop()` or through `listen`.

- [ ] Step 1: Write the failing tests: `SessionsStore.set` publishes `sessions.change` with `type: "host"` for that host, a registry change publishes `type: "reset"`, and a `SessionIndex` scan publishes `sessions` on the sink with the scan result.

- [ ] Step 2: Run them. Expected: FAIL.

- [ ] Step 3: Implement. Keep the order in `StoreStream`: it subscribes to `changes` before it reads `answer()`.

- [ ] Step 4: Write the "Events" section in `server/CLAUDE.md`.

- [ ] Step 5: Run `grep -rnE "new Set<\(" server/src`. Expected: one match only, the listener set of each watched tree in `server/src/sessions/ProcessTreeHub.ts`. Phase 2 replaces it.

- [ ] Step 6: Run `bun run test`, `bun run typecheck`, `bun run lint`, `bun run --cwd web check`, `bun run build` and `bun run build:win`. Expected: all pass.

- [ ] Step 7: Commit with the message `refactor(server): stores and indexes publish on the bus`.

---

## Phase 2: the stream layer (outline)

Phase 2 gets its own detailed plan after Phase 1 merges. Each task below is gated by the existing tests of the helper that it replaces. Those tests must pass with no change to their assertions. If the RxJS version of a helper is not shorter or clearer than today's class, the task keeps the class and says so in the PR.

Time in Phase 2 tests is virtual, through `TestScheduler.run` from `rxjs/testing`. A class with `Timers` or `NodeClock` keeps that option until its own task moves it.

1. `sseFrom(context: Context, source: Observable<{ event: string; data: unknown }>, options: { name: string; keepaliveMs?: number }): Response` in `server/src/shared/sseFrom.ts`. It merges a keepalive comment every `keepaliveMs`, logs the open count, and unsubscribes on abort. The node `/api/events` route, `StoreStream`, `HubEventsService` and `serveTree` move to it. The gate is the route tests of all four.
2. `snapshotThenChanges(answer: () => Snapshot, changes: Observable<Change>): Observable<...>`. It subscribes to the changes before it reads the answer, as today. The two store streams and the hub `/api/events` move to it.
3. `whileWatched(beats: Observable<never>)`, a custom operator that runs one shared beat while at least one stream is open. It beats at once for the first viewer, and at once for a node that comes online while somebody watches. `HeartbeatLoop`, the `Viewers` of `StoreStream` and the per-tree listener sets of `ProcessTreeHub` move to it. A watched tree becomes `shareReplay({ bufferSize: 1, refCount: true })` with `LOADING` as the first value. The gate is the `HeartbeatLoop` and `ProcessTreeHub` tests.
4. Node polling, as in the spec section "Node polling in the target". Split the node topics into `NodeWireTopics` (from `NodeEvent`) and `NodeLocalTopics` (`sessions.watch`, `instances.watch`), and make the `/api/events` route write only wire topics. The heartbeat routes publish the local topics. `watched(beats, windowMs)` and `pollTriggers(active, intervals)` in `server/src/shared/pollTriggers.ts` replace `WatchFlag` and `PollSource`. `SessionIndex` and `InstanceIndex` keep their handling of a request during a running scan. The gate is the `WatchFlag`, `PollSource` and index tests, plus a route test that a local topic never reaches `/api/events`.
5. The node stream reader in `HostStreamWatcher` becomes an observable. Silence counts bytes through `onActivity`, keepalive comments included, not parsed events. The reconnect wait keeps the reset after `STABLE_MS` and the cap of the restart window. `NodeWatcherFleet.supervise` keeps its crash wait. This task has the highest risk and the least gain, so it goes last.

At the end of Phase 2, a test makes sure that `stop()` of the hub and of a node leaves no RxJS timer behind. The test fails if a timer still runs.
